import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Regression (2.x): the draw for a particle emitter's seed is taken per call, so labelling the
// emitter moves the stream. In `search synth, points, render` / `seed 7` /
// `noise().pointsEmit(_id: "emit").life().pointsRender().write(o0)` the emitter gets seed 39 and
// life's matrixSeed is 210. Without `_id` the same chain gives the emitter seed 93, matrixSeed 210.
// Life and pointsRender inherit the emitter's seed; matrixSeed is life's own draw and never moves.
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
