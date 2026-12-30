import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Regression (2.x): the draw for a particle emitter's seed is taken per call, so labelling the
// emitter moves the stream. In `search synth, points, render` / `seed 7` /
// `noise().pointsEmit(_id: "emit").life().pointsRender().write(o0)` the emitter gets seed 39.
// Without `_id` the same chain gives the emitter seed 93. Both keep life's matrixSeed at 210.
// pointsEmit, life and pointsRender inherit the emitter's seed, so all three follow it; matrixSeed
// is life's own draw, so it keeps 210 whatever the emitter's seed is. (life's matrixSeed declares
// inheritsSeed:true upstream, but that marker only breaks the seed tie when matrixSeed is left
// unset — a `seed 7` chain still draws it, and the value stays put because it does not move with
// the emitter's inherited seed.)
// Drives the shipped export-kit engine, booted the same way as test/seed-held.test.mjs.
const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
const skip = existsSync(CORE) ? false : 'kit engine missing — run `bash vendor/fetch.sh`'

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || {
  define() {},
  get() {},
  whenDefined() { return Promise.resolve() },
}
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } },
  head: { appendChild() {} },
  body: { appendChild() {} },
}

let engine = null
async function boot () {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [
    ['synth', 'noise'],
    ['points', 'life'],
    ['render', 'pointsEmit'],
    ['render', 'pointsRender'],
  ]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

async function compile (body) {
  const core = await boot()
  return core.compileGraph([
    'search synth, points, render',
    'seed 7',
    body,
    'render(o0)',
  ].join('\n'))
}

const LABELLED = 'noise().pointsEmit(_id: "emit").life().pointsRender().write(o0)'
const PLAIN = 'noise().pointsEmit().life().pointsRender().write(o0)'
const AGENT = 'id_emit@render.pointsEmit'

const passes = (graph, nodeId, effectFunc) =>
  graph.passes.filter(pass => pass.nodeId === nodeId && pass.effectFunc === effectFunc)

const passOf = (graph, nodeId, passName) => {
  const pass = graph.passes.find(p => p.nodeId === nodeId && p.name === passName)
  assert.ok(pass, `missing pass ${nodeId}/${passName}`)
  return pass
}

test('a labelled pointsEmit takes its own seed; life inherits it and keeps matrixSeed 210', { skip }, async () => {
  const labelled = await compile(LABELLED)
  const plain = await compile(PLAIN)

  assert.equal(labelled.renderSurface, 'o0')
  assert.equal(plain.renderSurface, 'o0')

  // The label routes agent state through the element-id scope; the plain node stays node-scoped.
  assert.equal(labelled.elementKeys.emit.key, AGENT)
  assert.equal(labelled.elementKeys.emit.state.global_xyz, `global_xyz_${AGENT}`)
  assert.equal(plain.elementKeys, undefined)

  // Emitter seeds: 39 when labelled, 93 when not — one draw from `seed 7` either way.
  for (const passName of ['init', 'passthrough']) {
    assert.equal(passOf(labelled, 'node_1', passName).uniforms.seed, 39, `labelled pointsEmit ${passName}`)
    assert.equal(passOf(plain, 'node_1', passName).uniforms.seed, 93, `plain pointsEmit ${passName}`)
  }

  // Life inherits the emitter's seed on every pass, and its own matrixSeed stays 210.
  assert.equal(passes(labelled, 'node_2', 'life').length, 4)
  for (const pass of passes(labelled, 'node_2', 'life')) {
    assert.equal(pass.uniforms.seed, 39, `labelled life ${pass.name}`)
    assert.equal(pass.uniforms.matrixSeed, 210, `labelled life ${pass.name}`)
  }
  for (const pass of passes(plain, 'node_2', 'life')) {
    assert.equal(pass.uniforms.seed, 93, `plain life ${pass.name}`)
    assert.equal(pass.uniforms.matrixSeed, 210, `plain life ${pass.name}`)
  }

  // pointsRender reads the particles, so it carries the same inherited seed.
  assert.ok(passes(labelled, 'node_3', 'pointsRender').length > 0)
  for (const pass of passes(labelled, 'node_3', 'pointsRender')) {
    assert.equal(pass.uniforms.seed, 39, `labelled pointsRender ${pass.name}`)
  }
  for (const pass of passes(plain, 'node_3', 'pointsRender')) {
    assert.equal(pass.uniforms.seed, 93, `plain pointsRender ${pass.name}`)
  }

  // Same chain shape either way: the label changes the seed stream, not the graph.
  const shape = graph => graph.passes.map(pass => `${pass.nodeId}:${pass.effectFunc}:${pass.name}`)
  assert.deepEqual(shape(labelled), shape(plain))
})

// The owner map is only a claim about who owns the particles; nothing above reads what the graph's
// consumers actually point at. These checks take the textures the pointsEmit node itself writes as
// the owner's ground truth, then require life and every pointsRender deposit stage to consume
// exactly that xyz/vel/rgba — so a wrong consumer input fails even when elementKeys and seeds match.
const SLOTS = ['xyzTex', 'velTex', 'rgbaTex']

const OWNER = {
  labelled: { key: AGENT, xyz: `global_xyz_${AGENT}`, vel: `global_vel_${AGENT}`, rgba: `global_rgba_${AGENT}` },
  plain: { key: 'node_1', xyz: 'global_xyz_node_1', vel: 'global_vel_node_1', rgba: 'global_rgba_node_1' },
}

// The emitter's own write is the only thing that proves which textures are "its" state.
const writtenState = (graph, nodeId) => {
  const init = passOf(graph, nodeId, 'init')
  assert.ok(init.outputs, `pointsEmit ${nodeId} writes no state textures`)
  return { xyz: init.outputs.outXYZ, vel: init.outputs.outVel, rgba: init.outputs.outRGBA }
}

test('life and pointsRender deposit stages consume the textures their pointsEmit owner writes', { skip }, async () => {
  const graphs = { labelled: await compile(LABELLED), plain: await compile(PLAIN) }

  for (const [kind, graph] of Object.entries(graphs)) {
    const owner = OWNER[kind]
    const state = writtenState(graph, 'node_1')
    assert.deepEqual(state, { xyz: owner.xyz, vel: owner.vel, rgba: owner.rgba },
      `${kind} pointsEmit owner must be ${owner.key}`)

    const label = `${kind} (${owner.key})`

    // Life's agent pass feeds off the emitter's particles: it must read all three of its textures.
    const agent = passOf(graph, 'node_2', 'agent')
    for (const slot of SLOTS) {
      assert.equal(agent.inputs[slot], state[slot.replace('Tex', '')], `life ${label} ${slot}`)
    }
    assert.match(agent.inputs.dataTex, /^global_life_data_chain_\d+$/, `life ${label} keeps its own state`)

    // Every other life pass that declares an agent input reads the same owner, never a rival one.
    for (const pass of passes(graph, 'node_2', 'life')) {
      for (const slot of SLOTS) {
        if (pass.inputs[slot] === undefined) continue
        assert.equal(pass.inputs[slot], state[slot.replace('Tex', '')], `life ${label} ${pass.name} ${slot}`)
      }
    }

    // pointsRender's deposit stages are what paints the particles: same xyz and rgba, no vel.
    const deposits = graph.passes.filter(pass =>
      pass.nodeId === 'node_3' && pass.effectFunc === 'pointsRender' && /^deposit_/.test(pass.name))
    assert.equal(deposits.length, 3, `${label} pointsRender deposit stages`)
    for (const pass of deposits) {
      assert.equal(pass.inputs.xyzTex, state.xyz, `deposit ${label} ${pass.name} xyzTex`)
      assert.equal(pass.inputs.rgbaTex, state.rgba, `deposit ${label} ${pass.name} rgbaTex`)
      assert.equal(pass.inputs.velTex, undefined, `deposit ${label} ${pass.name} must not read vel`)
    }

    // Consumers must not silently read the other scope's state.
    const rival = kind === 'labelled' ? OWNER.plain : OWNER.labelled
    const consumed = [...passes(graph, 'node_2', 'life'), ...deposits]
      .flatMap(pass => Object.values(pass.inputs))
      .filter(tex => typeof tex === 'string')
    for (const tex of [rival.xyz, rival.vel, rival.rgba]) {
      assert.ok(!consumed.includes(tex), `${label} consumers must not read ${tex}`)
    }
  }
})

// Regression (2.x): registerEffectInstance rebuilds each arg from the effect's globals and used to
// keep only type/default/min/max/uniform/choices, dropping the numeric hints the compiler's op
// schema carries. The graph still compiles, so the loss only showed up as missing UI increments
// and `random(...)` ranges. The registered op must reproduce them, and the chained graph keeps
// compiling with the same seeds.
test('registered args keep the declared step/randomness metadata', { skip }, async () => {
  const core = await boot()
  const registered = []
  const probe = { ...core, registerOp: (name, def) => { registered.push([name, def]); core.registerOp(name, def) } }
  const choices = {}
  for (const [ns, eff] of [['points', 'life'], ['render', 'pointsRender']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(probe, ns, eff, instance, choices)
  }
  const argsOf = name => registered.find(([op]) => op === name)[1].args
  const arg = (op, name) => argsOf(op).find(a => a.name === name)

  assert.equal(arg('points.life', 'typeCount').step, 1)
  assert.equal(arg('points.life', 'matrixSeed').step, 1)
  assert.equal(arg('points.life', 'maxSpeed').step, 0.0001)
  assert.equal(arg('points.life', 'matrixSeed').inheritsSeed, true)
  assert.equal(arg('render.pointsRender', 'zoom').step, 0.01)

  const labelled = await compile(LABELLED)
  assert.equal(passOf(labelled, 'node_1', 'init').uniforms.seed, 39)
  for (const pass of passes(labelled, 'node_2', 'life')) assert.equal(pass.uniforms.matrixSeed, 210)
})
