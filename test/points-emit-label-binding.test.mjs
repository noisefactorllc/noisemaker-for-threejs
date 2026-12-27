import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Regression (2.x W14): the whole labelled particle program, compiled end to end by the shipped
// export-kit compiler, must bind the emitter's element-scoped xyz/vel/rgba through life() into
// every pointsRender deposit and out the write() blit, while trail/life state stays chain-scoped.
// The unlabelled control keeps node_1 for agent state. The other particle tests assert the
// emit/life/deposit identities, seeds and stepStateKeys; this file adds the pass-by-pass binding
// across the whole graph (including the terminal write blit and the vel reader) plus the
// labelled-vs-unlabelled equality of every non-state slot.
const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
if (!existsSync(CORE)) {
  throw new Error(`kit engine missing at ${CORE} — run \`bash vendor/fetch.sh\``)
}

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
async function boot() {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [
    ['synth', 'noise'],
    ['render', 'pointsEmit'],
    ['points', 'life'],
    ['render', 'pointsRender'],
  ]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

// `search synth, points, render` / `seed 7` / <chain> / `render(o0)`, exactly as shipped.
async function compile(chain) {
  const core = await boot()
  const graph = core.compileGraph([
    'search synth, points, render',
    'seed 7',
    chain,
    'render(o0)',
  ].join('\n'))
  assert.deepEqual(graph.diagnostics ?? [], [])
  assert.equal(graph.renderSurface, 'o0')
  return graph
}

const one = (graph, effectFunc, name) => {
  const found = graph.passes.filter(pass => pass.effectFunc === effectFunc && pass.name === name)
  assert.equal(found.length, 1, `exactly one ${effectFunc}/${name} pass`)
  return found[0]
}

const LABELLED = 'noise().pointsEmit(_id: "emit").life().pointsRender().write(o0)'
const PLAIN = 'noise().pointsEmit().life().pointsRender().write(o0)'
const ID = 'id_emit@render.pointsEmit'

// The label must not change the graph: identical pass list, programs, draw modes, and every
// slot that is not agent state. `stateAt` maps the three agent surfaces onto the scope the
// graph claims, so a misbound slot in either compile shows up as an inequality.
function nonStateSlots(graph, xyz, vel, rgba) {
  const normalize = value => {
    if (typeof value !== 'string') return value
    if (value === xyz) return '<xyz>'
    if (value === vel) return '<vel>'
    if (value === rgba) return '<rgba>'
    return value
  }
  return graph.passes.map(pass => ({
    id: pass.id.replace(/^node_\d+/, 'node'),
    effectFunc: pass.effectFunc,
    name: pass.name,
    drawMode: pass.drawMode,
    program: pass.program,
    inputs: Object.fromEntries(Object.entries(pass.inputs || {}).map(([k, v]) => [k, normalize(v)])),
    outputs: Object.fromEntries(Object.entries(pass.outputs || {}).map(([k, v]) => [k, normalize(v)])),
  }))
}

function assertWholeChain(graph, xyz, vel, rgba, ownerKey) {
  const emit = one(graph, 'pointsEmit', 'init')
  assert.deepEqual(emit.outputs, { outXYZ: xyz, outVel: vel, outRGBA: rgba })

  // life() reads the emitter's three surfaces and republishes them, vel included.
  const life = one(graph, 'life', 'agent')
  assert.equal(life.inputs.dataTex, 'global_life_data_chain_0', 'agent reads chain-scoped life data')
  assert.deepEqual(
    { xyzTex: life.inputs.xyzTex, velTex: life.inputs.velTex, rgbaTex: life.inputs.rgbaTex },
    { xyzTex: xyz, velTex: vel, rgbaTex: rgba },
  )
  assert.deepEqual(
    { outXYZ: life.outputs.outXYZ, outVel: life.outputs.outVel, outRGBA: life.outputs.outRGBA },
    { outXYZ: xyz, outVel: vel, outRGBA: rgba },
  )

  // No pass between emit and pointsRender rebinds vel to anything else.
  for (const pass of graph.passes) {
    if (pass.inputs.velTex) assert.equal(pass.inputs.velTex, vel, `${pass.id} vel input`)
    if (pass.outputs.outVel) assert.equal(pass.outputs.outVel, vel, `${pass.id} vel output`)
  }

  // Every deposit reads the same agent xyz/rgba and never the velocity channel; the terminal
  // blit carries pointsRender's out.
  const deposits = graph.passes.filter(pass => /^deposit_/.test(pass.name || ''))
  assert.equal(deposits.length, 3)
  for (const pass of deposits) {
    assert.equal(pass.inputs.xyzTex, xyz, `${pass.name} xyz`)
    assert.equal(pass.inputs.rgbaTex, rgba, `${pass.name} rgba`)
    assert.equal(pass.inputs.velTex, undefined, `${pass.name} must not read vel`)
    assert.equal(pass.drawMode, 'points')
  }
  const blit = graph.passes.find(pass => /write_blit$/.test(pass.id))
  assert.ok(blit, 'write(o0) emits a blit pass')
  assert.deepEqual(blit.outputs, { color: 'global_o0' })
  assert.equal(blit.inputs.src, one(graph, 'pointsRender', 'blend').outputs.fragColor)
  for (const value of Object.values(blit.inputs)) assert.ok(!String(value).includes(ID))

  // Trail and life state are chain-scoped on both compiles, never agent-scoped.
  const diffuse = one(graph, 'pointsRender', 'diffuse')
  assert.equal(diffuse.inputs.trailTex, 'global_points_trail_chain_0')
  assert.equal(diffuse.outputs.fragColor, 'global_points_trail_chain_0')
  assert.equal(life.outputs.outData, 'global_life_data_chain_0')
  assert.equal(one(graph, 'life', 'baseColor').outputs.fragColor, 'global_life_base_color_chain_0')
  const matrix = one(graph, 'life', 'matrix')
  assert.deepEqual(matrix.outputs, { fragColor: 'node_2_forceMatrix' })
  assert.equal(one(graph, 'life', 'agent').inputs.forceMatrix, 'node_2_forceMatrix')

  // Ownership metadata names the emitter as the owner of the agent state.
  const lifeStep = Object.values(graph.stepStateKeys).find(step => step.op === 'points.life')
  for (const [resource, key] of [['global_xyz', xyz], ['global_vel', vel], ['global_rgba', rgba]]) {
    const shared = lifeStep.shared[resource]
    assert.equal(shared.key, key, `life shares ${resource}`)
    assert.equal(shared.ownerOp, 'render.pointsEmit')
    assert.equal(shared.ownerKey, ownerKey)
    assert.equal(shared.role, 'reader-writer')
  }
}

test('labelled pointsEmit binds xyz/vel/rgba through life into pointsRender and the write blit', async () => {
  const graph = await compile(LABELLED)
  const xyz = `global_xyz_${ID}`
  const vel = `global_vel_${ID}`
  const rgba = `global_rgba_${ID}`
  assert.deepEqual(graph.elementKeys, {
    emit: {
      op: 'render.pointsEmit',
      key: ID,
      state: { global_xyz: xyz, stateSize: `stateSize_${ID}`, global_vel: vel, global_rgba: rgba },
    },
  })
  assertWholeChain(graph, xyz, vel, rgba, ID)
})

test('the unlabelled control binds node_1 and matches the labelled graph slot for slot', async () => {
  const labelled = await compile(LABELLED)
  const plain = await compile(PLAIN)
  assert.equal(plain.elementKeys, undefined)
  assertWholeChain(plain, 'global_xyz_node_1', 'global_vel_node_1', 'global_rgba_node_1', null)

  const labelledSlots = nonStateSlots(
    labelled,
    `global_xyz_${ID}`,
    `global_vel_${ID}`,
    `global_rgba_${ID}`,
  )
  const plainSlots = nonStateSlots(plain, 'global_xyz_node_1', 'global_vel_node_1', 'global_rgba_node_1')
  assert.deepEqual(plainSlots, labelledSlots, 'label changes only the agent state scope')
})
