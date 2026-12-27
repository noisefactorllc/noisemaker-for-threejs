// Multi-output clear isolation in the shipped 2.x core (contract c1a79725).
//
// Clearing one buffer must stay scoped to that buffer: an effect's private clear pass
// may only target that effect's own surface, write(o0)/write(o1) keep distinct
// producer textures, and passes that read a freshly cleared buffer run after the
// clear while sibling outputs keep their own writers.

import test from 'node:test'
import assert from 'node:assert/strict'

// The shipped core touches browser globals at load time; stub the minimum.
globalThis.HTMLElement = class {}
globalThis.customElements = { define () {}, get () {}, whenDefined () { return Promise.resolve() } }
globalThis.window = globalThis
globalThis.document = {
  createElement () { return { style: {}, getContext () { return null }, appendChild () {}, setAttribute () {} } },
  createElementNS () { return { style: {} } },
  head: { appendChild () {} },
  body: { appendChild () {} },
}

const core = await import(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
const { bootCore, registerEffectInstance, finalizeEnums } = await import('../src/effects/register-effect.js')
await bootCore(core)
const choices = {}
for (const [ns, name, path] of [
  ['synth', 'noise', '../export-kit/engine/effects/synth/noise.js'],
  ['filter', 'wormhole', '../export-kit/engine/effects/filter/wormhole.js'],
  ['filter', 'invert', '../export-kit/engine/effects/filter/invert.js'],
]) {
  const { default: instance } = await import(new URL(path, import.meta.url))
  await registerEffectInstance(core, ns, name, instance, choices)
}
await finalizeEnums(core, choices)

const compile = (lines) => core.compileGraph(lines.join('\n'))
const GLOBAL = /^global_o[0-7]$/
const writersOf = (graph, target) =>
  graph.passes.filter((p) => Object.values(p.outputs || {}).includes(target))

test('write(o0) and write(o1) keep isolated producer buffers', () => {
  const graph = compile(['search synth', 'noise().write(o0)', 'noise().write(o1)', 'render(o0)'])
  const o0 = writersOf(graph, 'global_o0')
  const o1 = writersOf(graph, 'global_o1')
  assert.equal(o0.length, 1)
  assert.equal(o1.length, 1)
  assert.notEqual(o0[0].id, o1[0].id)
  assert.notEqual(o0[0].inputs.src, o1[0].inputs.src)
  for (const pass of graph.passes) {
    const globals = Object.values(pass.outputs || {}).filter((t) => GLOBAL.test(t))
    assert.ok(globals.length <= 1, `${pass.id} writes several output surfaces`)
  }
})

test('sequential writes in one chain stay per-output', () => {
  const graph = compile(['search filter, synth', 'noise().write(o0).invert().write(o1)', 'render(o0)'])
  const o0 = writersOf(graph, 'global_o0')
  const o1 = writersOf(graph, 'global_o1')
  assert.equal(o0.length, 1)
  assert.equal(o1.length, 1)
  // o0 is written before the invert that feeds o1, so the invert never rewrites o0.
  assert.ok(graph.passes.indexOf(o0[0]) < graph.passes.indexOf(o1[0]))
  assert.notEqual(o0[0].inputs.src, o1[0].inputs.src)
})

test('an effect clear pass clears only its private buffer, not sibling outputs', () => {
  const graph = compile(['search filter, synth', 'noise().wormhole().write(o0)', 'noise().write(o1)', 'render(o0)'])
  const id = graph.passes.find((p) => p.program === 'node_1_clear')?.id
  assert.ok(id, 'wormhole emits a clear pass')
  const clear = graph.passes.find((p) => p.id === id)
  const clearOut = Object.values(clear.outputs)
  assert.deepEqual(clearOut, ['node_1_wormhole_accum'])
  assert.ok(!clearOut.some((t) => GLOBAL.test(t)), 'clear pass targets no global output')

  // The cleared buffer is read by the effect's own blend, after the clear.
  const blend = graph.passes.find((p) => p.program === 'node_1_blend')
  assert.ok(graph.passes.indexOf(clear) < graph.passes.indexOf(blend))
  assert.equal(blend.inputs.accumTex, 'node_1_wormhole_accum')

  // Sibling o1 and o0 are written by their own blits, none reading the cleared buffer.
  for (const target of ['global_o0', 'global_o1']) {
    const w = writersOf(graph, target)
    assert.equal(w.length, 1)
    assert.notEqual(w[0].id, id)
    assert.notEqual(w[0].inputs.src, 'node_1_wormhole_accum')
  }
  assert.equal(writersOf(graph, 'global_o1')[0].inputs.src, 'node_3_out')
})

test('two cleared effect instances get distinct private buffers', () => {
  const graph = compile(['search filter, synth', 'noise().wormhole().write(o0)', 'noise().wormhole().write(o1)', 'render(o0)'])
  const clears = graph.passes.filter((p) => /_clear$/.test(p.program))
  assert.equal(clears.length, 2)
  const [a, b] = clears.map((p) => Object.values(p.outputs)[0])
  assert.notEqual(a, b, 'each instance clears its own accumulation buffer')
  assert.equal(writersOf(graph, 'global_o0')[0].inputs.src, 'node_1_out')
  assert.equal(writersOf(graph, 'global_o1')[0].inputs.src, 'node_4_out')
})
