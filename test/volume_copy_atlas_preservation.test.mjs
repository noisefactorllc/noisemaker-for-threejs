// Volume/geometry copy must preserve the source atlas size after the source is
// overwritten by a producer with a different volumeSize (noisemaker 2.x
// expander copy-producer capture; f20e9567).
import test from 'node:test'
import assert from 'node:assert/strict'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || { define() {}, get() {}, whenDefined() { return Promise.resolve() } }
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}

let core
async function load() {
  if (core) return core
  core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [['synth3d', 'noise3d'], ['render', 'render3d']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  return core
}

function compile(lines) {
  return core.compileGraph(['search synth3d, render', ...lines].join('\n'))
}

// `read3d(...)` never produces a pass of its own: its consumer pass carries the
// atlas size of the surface it samples. Returns that consumer's volumeSize.
function consumerVolumeSize(graph, readSurface) {
  // Skip `blit` copy passes: they sample a surface but carry no atlas uniforms.
  const pass = graph.passes.find(p => p.program !== 'blit' && Object.values(p.inputs ?? {}).some(v => v === readSurface))
  assert.ok(pass, `no pass consumes ${readSurface}`)
  return { volumeSize: pass.uniforms?.volumeSize, pass }
}

test('copy preserves atlas size when the source is later overwritten larger', async () => {
  await load()
  const graph = compile([
    'noise3d(volumeSize: x16).write3d(vol0, geo0)',
    'read3d(vol0, geo0).write3d(vol1, geo1)',
    'noise3d(volumeSize: x64).write3d(vol0, geo0)',
    'read3d(vol1, geo1).render3d().write(o0)',
    'read3d(vol0, geo0).render3d().write(o1)',
  ])
  assert.deepEqual(graph.diagnostics ?? [], [])
  assert.equal(consumerVolumeSize(graph, 'global_vol1').volumeSize, 16, 'copied surface keeps 16 after source overwritten with 64')
  assert.equal(consumerVolumeSize(graph, 'global_vol0').volumeSize, 64, 'overwritten source reads as 64')
})

test('copy preserves atlas size when the source is later overwritten smaller', async () => {
  await load()
  const graph = compile([
    'noise3d(volumeSize: x64).write3d(vol0, geo0)',
    'read3d(vol0, geo0).write3d(vol1, geo1)',
    'noise3d(volumeSize: x16).write3d(vol0, geo0)',
    'read3d(vol1, geo1).render3d().write(o0)',
  ])
  assert.deepEqual(graph.diagnostics ?? [], [])
  assert.equal(consumerVolumeSize(graph, 'global_vol1').volumeSize, 64, 'copied surface keeps 64 after source overwritten with 16')
})

test('copy blit passes carry the source atlas params and geometry copy exists', async () => {
  await load()
  const graph = compile([
    'noise3d(volumeSize: x16).write3d(vol0, geo0)',
    'read3d(vol0, geo0).write3d(vol1, geo1)',
    'noise3d(volumeSize: x64).write3d(vol0, geo0)',
    'read3d(vol1, geo1).render3d().write(o0)',
  ])
  const blits = graph.passes.filter(p => p.program === 'blit')
  const copies = blits.filter(p => String(p.outputs?.color).startsWith('global_vol1') || String(p.outputs?.color).startsWith('global_geo1'))
  assert.equal(copies.length, 2, 'volume and geometry copy blits both emitted')
  assert.ok(copies.every(p => p.inputs?.src === 'global_vol0' || p.inputs?.src === 'global_geo0'))
})

test('forward read resolves before any producer', async () => {
  await load()
  const graph = compile([
    'read3d(vol1, geo1).render3d().write(o0)',
    'noise3d(volumeSize: x32).write3d(vol0, geo0)',
    'read3d(vol0, geo0).write3d(vol1, geo1)',
  ])
  assert.deepEqual(graph.diagnostics ?? [], [])
  const forward = consumerVolumeSize(graph, 'global_vol1')
  assert.ok(Number.isFinite(forward.volumeSize), 'forward read has a numeric atlas size')
  assert.equal(forward.volumeSize, 32, 'forward read matches the size of the volume copied into vol1')
  assert.ok(graph.passes.filter(p => p.program === 'blit').length >= 4)
})
