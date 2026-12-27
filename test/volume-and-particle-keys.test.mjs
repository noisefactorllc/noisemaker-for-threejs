import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Regression (2.x): the shipped export-kit compiler (319588ff expander contract) must keep
// (1) distinct write3d/read3d volume buffers isolated by volume name — the `vol0`/`vol1`/`vol2`
// globals are separate textures, each fed by its own chain's volume cache — and
// (2) multiple labelled particle emitters independent: each `pointsEmit(_id: ...)` owns its own
// global_xyz/global_vel/global_rgba state keys, with no collision onto one texture or onto the
// node-index fallback used by the unlabelled control.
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
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [
    ['synth3d', 'noise3d'],
    ['render', 'render3d'],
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

async function graphOf (lines) {
  const core = await boot()
  const graph = core.compileGraph(lines.join('\n'))
  assert.deepEqual(graph.diagnostics ?? [], [], `program compiles cleanly:\n${lines.join('\n')}`)
  return graph
}

// Blit passes that land on a named 3D global (volume or geometry).
const blitsTo = (graph, name) => graph.passes.filter(pass => pass.program === 'blit' && pass.outputs?.color === name)
const statesOf = (graph, op) => Object.values(graph.stepStateKeys).filter(entry => entry.op === op).map(entry => entry.state)

const VOLUME_PROGRAM = [
  'search synth, synth3d, render',
  'noise3d(volumeSize: x16).write3d(vol0, geo0)',
  'noise3d(volumeSize: x32).write3d(vol1, geo1)',
  'read3d(vol0, geo0).write3d(vol2, geo2)',
  'read3d(vol1, geo1).render3d().write(o0)',
  'render(o0)',
]

test('write3d volumes with distinct names get distinct buffers, not one aliased global', async () => {
  const graph = await graphOf(VOLUME_PROGRAM)

  // Each volume name is written by exactly one blit, and each blit copies that chain's own
  // volume cache — vol0 from node_0, vol1 from node_2 — so the names never share a source.
  for (const [name, src] of [['global_vol0', 'node_0_volumeCache'], ['global_vol1', 'node_2_volumeCache']]) {
    const blits = blitsTo(graph, name)
    assert.equal(blits.length, 1, `${name} is written by exactly one blit`)
    assert.deepEqual(blits[0].inputs, { src }, `${name} is fed by ${src}`)
  }
  assert.notEqual(
    blitsTo(graph, 'global_vol0')[0].inputs.src,
    blitsTo(graph, 'global_vol1')[0].inputs.src,
    'vol0 and vol1 do not alias one volume cache',
  )

  // All three volume globals are registered as separate textures, and none of them is
  // overwritten by a different name (every global_volN is the output of exactly one blit).
  const volumes = ['global_vol0', 'global_vol1', 'global_vol2']
  for (const name of volumes) assert.ok(graph.textures.has(name), `${name} is a declared texture`)
  assert.equal(new Set(volumes).size, volumes.length)
  for (const name of volumes) assert.equal(graph.textures.get(name).format, 'rgba16f', `${name} keeps the volume format`)
  assert.equal(
    graph.passes.filter(pass => volumes.includes(pass.outputs?.color)).length,
    volumes.length,
    'one write per volume name, no double-target blit',
  )

  // The geometry lane is isolated too: geo0/geo1 come from their own chains.
  assert.equal(blitsTo(graph, 'global_geo0')[0].inputs.src, 'node_0_geoBuffer')
  assert.equal(blitsTo(graph, 'global_geo1')[0].inputs.src, 'node_2_geoBuffer')

  // read3d(vol0, geo0).write3d(vol2, geo2) copies the vol0 global into vol2 rather than
  // collapsing vol2 onto vol0, so the source volume survives the copy.
  const copy = blitsTo(graph, 'global_vol2')
  assert.equal(copy.length, 1)
  assert.deepEqual(copy[0].inputs, { src: 'global_vol0' })
  assert.notEqual(copy[0].outputs.color, copy[0].inputs.src)

  // read3d(volN) selects the requested volume and that volume's own size: vol1 down into
  // render3d carries x32, while reading vol0 carries x16.
  const renderVol1 = graph.passes.find(pass => pass.effectFunc === 'render3d')
  assert.ok(renderVol1, 'render3d pass is emitted')
  assert.equal(renderVol1.inputs.volumeCache, 'global_vol1')
  assert.equal(renderVol1.uniforms.volumeSize, 32)
  assert.notEqual(renderVol1.inputs.volumeCache, 'global_vol0')

  const renderVol0 = (await graphOf([
    'search synth, synth3d, render',
    'noise3d(volumeSize: x16).write3d(vol0, geo0)',
    'noise3d(volumeSize: x32).write3d(vol1, geo1)',
    'read3d(vol0, geo0).render3d().write(o0)',
    'render(o0)',
  ])).passes.find(pass => pass.effectFunc === 'render3d')
  assert.equal(renderVol0.inputs.volumeCache, 'global_vol0')
  assert.equal(renderVol0.uniforms.volumeSize, 16)

  // Non-vacuity: the per-chain volume state really is keyed per chain, so the blit sources
  // asserted above are distinct steps rather than one state rendered twice.
  assert.deepEqual(
    statesOf(graph, 'synth3d.noise3d').map(state => state.volumeSize),
    ['volumeSize_chain_0', 'volumeSize_chain_1'],
  )
})

const PARTICLE_HEAD = 'search synth, points, render'
const EMITTER_KEYS = label => ['global_xyz', 'global_vel', 'global_rgba']
  .map(surface => `${surface}_id_${label}@render.pointsEmit`)

test('two labelled particle emitters keep independent xyz/vel/rgba state keys', async () => {
  const graph = await graphOf([
    PARTICLE_HEAD,
    'noise().pointsEmit(_id: "a").life().pointsRender().write(o0)',
    'noise().pointsEmit(_id: "b").life().pointsRender().write(o1)',
    'render(o0)',
  ])

  assert.deepEqual(Object.keys(graph.elementKeys).sort(), ['a', 'b'], 'both labels register as elements')
  const emits = statesOf(graph, 'render.pointsEmit')
  assert.equal(emits.length, 2, 'both emitters are present, not deduped into one')

  const A = EMITTER_KEYS('a')
  const B = EMITTER_KEYS('b')
  for (const [index, keys] of [[0, A], [1, B]]) {
    const state = emits[index]
    assert.equal(state.global_xyz, keys[0])
    assert.equal(state.global_vel, keys[1])
    assert.equal(state.global_rgba, keys[2])
    // The state size is label-scoped as well, so two emitters cannot size one buffer twice.
    assert.match(state.stateSize, /^stateSize_id_[ab]@render\.pointsEmit$/)
  }
  assert.notEqual(emits[0].stateSize, emits[1].stateSize, 'each label sizes its own agent buffers')

  // Pairwise distinct: no key is shared between the two emitters, and none falls back to the
  // node index that unlabelled emitters use.
  assert.equal(new Set([...A, ...B]).size, 6, 'all six keys are distinct')
  for (const key of [...A, ...B]) {
    assert.ok(!key.includes('node_'), `${key} is label-keyed, not index-keyed`)
  }
  for (const key of A) assert.ok(!B.includes(key), `${key} never collides with emitter b`)

  // The labelled agent textures exist separately, one trio per label, with the same formats.
  for (const keys of [A, B]) {
    for (const [index, key] of keys.entries()) {
      assert.ok(graph.textures.has(key), `${key} is a declared texture`)
      assert.equal(graph.textures.get(key).format, index === 2 ? 'rgba8' : 'rgba32f', `${key} keeps its format`)
    }
  }

  // Each emitter pass reads and writes only its own agent keys.
  const emitPasses = graph.passes.filter(pass => pass.effectFunc === 'pointsEmit' && pass.outputs?.outXYZ)
  assert.equal(emitPasses.length, 2, 'one agent-writing emit pass per emitter')
  for (const [index, keys] of [[0, A], [1, B]]) {
    const pass = emitPasses[index]
    assert.equal(pass.outputs.outXYZ, keys[0])
    assert.equal(pass.outputs.outVel, keys[1])
    assert.equal(pass.outputs.outRGBA, keys[2])
    assert.equal(pass.inputs.xyzTex, keys[0])
    assert.equal(pass.inputs.velTex, keys[1])
    assert.equal(pass.inputs.rgbaTex, keys[2])
  }
  assert.notEqual(emitPasses[0].nodeId, emitPasses[1].nodeId, 'the emitters remain separate steps')

  // Control: the unlabelled emitters key by node index, so the label (not the emitter kind)
  // produces the `id_...` keys asserted above — and even then the two never merge.
  const plain = await graphOf([
    PARTICLE_HEAD,
    'noise().pointsEmit().life().pointsRender().write(o0)',
    'noise().pointsEmit().life().pointsRender().write(o1)',
    'render(o0)',
  ])
  const plainEmits = statesOf(plain, 'render.pointsEmit')
  assert.equal(plainEmits.length, 2)
  assert.deepEqual(plainEmits.map(state => state.global_xyz), ['global_xyz_node_1', 'global_xyz_node_6'])
  assert.notEqual(plainEmits[0].global_xyz, plainEmits[1].global_xyz)
})
