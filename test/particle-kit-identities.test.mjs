import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

// Particle ownership regression (2.x): the emit writes, the life pass reads back, and every
// pointsRender reader must all name the same xyz/velocity/rgba identities — element-scoped when
// pointsEmit is labelled with `_id`, node-scoped when it is not. Drives the shipped export-kit
// definitions through the real compileGraph; no stand-in effects and no `three` import.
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
async function boot () {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  const { bootCore, finalizeEnums, registerEffectInstance } = await import('../src/effects/register-effect.js')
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
async function compile (chain) {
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

// Shared assertions: emit owns the state, life reads it back unchanged, pointsRender reads it.
function assertOwnership (graph, xyz, vel, rgba, label) {
  const emit = one(graph, 'pointsEmit', 'init')
  // The labelled/unlabelled emit writes the three state surfaces...
  assert.deepEqual(emit.outputs, { outXYZ: xyz, outVel: vel, outRGBA: rgba }, `${label} emit writes`)
  // ...and reads them back for its accumulator, so read identity == write identity.
  assert.equal(emit.inputs.xyzTex, xyz, `${label} emit reads xyz`)
  assert.equal(emit.inputs.velTex, vel, `${label} emit reads vel`)
  assert.equal(emit.inputs.rgbaTex, rgba, `${label} emit reads rgba`)
  assert.equal(emit.inputs.inputTex, 'node_0_out', `${label} emit consumes the noise producer`)
  assert.match(graph.programs[emit.program].glsl, /xyzTex/, `${label} emit shader samples xyzTex`)
  assert.match(graph.programs[emit.program].glsl, /velTex/, `${label} emit shader samples velTex`)

  // points/life agent pass reads exactly those outputs and republishes them untouched.
  const life = one(graph, 'life', 'agent')
  assert.equal(life.inputs.xyzTex, emit.outputs.outXYZ, `${label} life reads emit xyz`)
  assert.equal(life.inputs.velTex, emit.outputs.outVel, `${label} life reads emit vel`)
  assert.equal(life.inputs.rgbaTex, emit.outputs.outRGBA, `${label} life reads emit rgba`)
  assert.equal(life.outputs.outXYZ, emit.outputs.outXYZ, `${label} life republishes xyz`)
  assert.equal(life.outputs.outVel, emit.outputs.outVel, `${label} life republishes vel`)
  assert.equal(life.outputs.outRGBA, emit.outputs.outRGBA, `${label} life republishes rgba`)
  assert.match(graph.programs[life.program].glsl, /velTex/, `${label} life shader samples velTex`)

  // Every pointsRender pass that touches position also reads the same rgba, unrewritten.
  const readers = graph.passes.filter(pass => pass.effectFunc === 'pointsRender' && pass.inputs.xyzTex)
  assert.equal(readers.length, 3, `${label} pointsRender xyz readers`)
  for (const pass of readers) {
    assert.equal(pass.inputs.xyzTex, emit.outputs.outXYZ, `${label} pointsRender ${pass.name} xyz`)
    assert.equal(pass.inputs.rgbaTex, emit.outputs.outRGBA, `${label} pointsRender ${pass.name} rgba`)
  }
  assert.deepEqual(
    readers.map(pass => pass.name),
    ['deposit_0', 'deposit_1', 'deposit_2'],
    `${label} pointsRender deposit passes`,
  )

  // Nothing else in the graph invents a rival position/velocity producer or reader.
  for (const pass of graph.passes) {
    if (pass.inputs.xyzTex) assert.equal(pass.inputs.xyzTex, xyz, `${label} ${pass.id} xyz producer`)
    if (pass.inputs.velTex) assert.equal(pass.inputs.velTex, vel, `${label} ${pass.id} vel producer`)
    if (pass.outputs.outXYZ) assert.equal(pass.outputs.outXYZ, xyz, `${label} ${pass.id} xyz writer`)
    if (pass.outputs.outVel) assert.equal(pass.outputs.outVel, vel, `${label} ${pass.id} vel writer`)
    if (pass.outputs.outRGBA) assert.equal(pass.outputs.outRGBA, rgba, `${label} ${pass.id} rgba writer`)
  }
}

test('labelled pointsEmit: life and pointsRender read the emit\'s element-scoped xyz/vel/rgba', async () => {
  const graph = await compile('noise().pointsEmit(_id: "emit").life().pointsRender().write(o0)')
  const key = 'id_emit@render.pointsEmit'
  const xyz = `global_xyz_${key}`
  const vel = `global_vel_${key}`
  const rgba = `global_rgba_${key}`

  assert.equal(graph.elementKeys.emit.key, key)
  assert.deepEqual(graph.elementKeys.emit.state, {
    global_xyz: xyz,
    stateSize: `stateSize_${key}`,
    global_vel: vel,
    global_rgba: rgba,
  })

  assertOwnership(graph, xyz, vel, rgba, 'labelled')

  // The synth producer is separate from the state scope.
  assert.deepEqual(one(graph, 'noise', 'render').outputs, { fragColor: 'node_0_out' })
})

test('unlabelled pointsEmit: life and pointsRender read the same node-scoped xyz/vel/rgba', async () => {
  const graph = await compile('noise().pointsEmit().life().pointsRender().write(o0)')
  assert.equal(graph.elementKeys, undefined, 'no element scope without a label')
  assertOwnership(graph, 'global_xyz_node_1', 'global_vel_node_1', 'global_rgba_node_1', 'unlabelled')
})
