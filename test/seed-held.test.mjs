import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Regression (2.x): a `let` binding whose inline arguments contain effect calls keeps the
// arguments BOUND TO THE DECLARATION when the binding is used more than once. Each use
// re-expands the declaration — including the nested inline noise() — and the seeds follow
// the CPU 2.x order: outer noise 22, inline noise of the first expansion 60, outer noise of
// the repeated use 61 — the declaration's own inline noise stays 60 in every expansion.
// Drives the shipped export-kit engine, booted the same way as test/inline-volume.test.mjs.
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
  for (const [ns, eff] of [['synth', 'noise'], ['mixer', 'blendMode']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

test('an inline argument stays bound to its declaration across repeated use', { skip }, async () => {
  const core = await boot()
  const graph = core.compileGraph([
    'search synth, mixer',
    'seed 7',
    'let c = blendMode(blendTex: noise())',
    'noise().c().c().noise().write(o0)',
    'render(o0)',
  ].join('\n'))
  assert.equal(graph.renderSurface, 'o0')

  const noise = graph.passes.filter(pass => pass.effectFunc === 'noise')
  const blend = graph.passes.filter(pass => pass.effectFunc === 'blendMode')
  assert.equal(noise.length, 4, 'outer noise twice plus the declaration inline noise twice')
  assert.equal(blend.length, 2, 'the declaration expands once per use')

  // Outer sources and the repeated use: 22, 61. Both expansions keep the declaration's
  // inline noise at 60 — it is bound to the declaration, not re-seeded per use.
  assert.deepEqual(noise.map(pass => pass.uniforms.seed), [22, 60, 60, 61])

  // node_0 is the outer noise (22), node_1 is the first expansion's inline noise (60);
  // the second use is node_3 (inline, still 60) / node_5 (trailing outer noise, 61).
  const [n0, n1, n3, n5] = ['node_0', 'node_1', 'node_3', 'node_5']
  assert.deepEqual(
    graph.passes.map(pass => pass.nodeId),
    ['node_0', 'node_1', 'node_2', 'node_3', 'node_4', 'node_5', 'node_6'],
  )
  const pass = id => graph.passes.find(p => p.nodeId === id)
  assert.deepEqual(pass(n0).outputs, { fragColor: 'node_0_out' })
  assert.deepEqual(pass(n1).outputs, { fragColor: 'node_1_out' })
  assert.equal(pass(n0).uniforms.seed, 22)
  assert.equal(pass(n1).uniforms.seed, 60)

  // First use of c (node_2) blends the outer noise into the declaration's inline noise;
  // the repeated use (node_4) blends the first result into a fresh inline noise (node_3).
  assert.deepEqual(pass('node_2').inputs, { inputTex: 'node_0_out', tex: 'node_1_out' })
  assert.deepEqual(pass('node_4').inputs, { inputTex: 'node_2_out', tex: 'node_3_out' })
  assert.equal(pass(n3).uniforms.seed, 60)
  assert.equal(pass(n5).uniforms.seed, 61)

  assert.deepEqual(pass('node_6').inputs, { src: 'node_5_out' })
  assert.deepEqual(pass('node_6').outputs, { color: 'global_o0' })
})
