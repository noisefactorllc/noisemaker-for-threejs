import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Regression (2.x): copying a blend that carries an inline argument onto a second use.
// `let a = blendMode(blendTex: noise())` / `let b = a` expands the declaration once per use,
// but the copied inline `noise()` is seeded once, at the original declaration — the second use
// reuses that seed instead of drawing a fresh one. Runs the shipped export-kit engine, booted
// the same way as test/seed-held.test.mjs.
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

async function compile (use) {
  const core = await boot()
  const graph = core.compileGraph([
    'search synth, mixer',
    'seed 7',
    'let a = blendMode(blendTex: noise())',
    'let b = a',
    `${use}.noise().write(o0)`,
    'render(o0)',
  ].join('\n'))
  return graph
}

const funcs = (graph, name) => graph.passes.filter(pass => pass.effectFunc === name)
const seeds = (graph, name) => funcs(graph, name).map(pass => pass.uniforms.seed)

test('a copied inline argument keeps its declaration seed across both uses', { skip }, async () => {
  const single = await compile('noise().b()')
  assert.equal(single.renderSurface, 'o0')

  const singleNoise = funcs(single, 'noise')
  const singleBlend = funcs(single, 'blendMode')
  assert.equal(singleNoise.length, 3, 'outer source, one inline copy, trailing source')
  assert.equal(singleBlend.length, 1, 'one use expands the declaration once')

  // node_0 is the outer noise, node_1 the copied inline argument, node_3 the trailing noise.
  // Outer seeds with one use: leading source 22, trailing source 61.
  assert.deepEqual([singleNoise[0].uniforms.seed, singleNoise[2].uniforms.seed], [22, 61])
  assert.equal(singleNoise[1].uniforms.seed, 61)
  assert.deepEqual(singleBlend[0].inputs, { inputTex: 'node_0_out', tex: 'node_1_out' })

  const doubled = await compile('noise().b().b()')
  assert.equal(doubled.renderSurface, 'o0')

  const noise = seeds(doubled, 'noise')
  assert.deepEqual(doubled.passes.map(pass => pass.nodeId),
    ['node_0', 'node_1', 'node_2', 'node_3', 'node_4', 'node_5', 'node_6'])
  assert.equal(noise.length, 4, 'outer source, two inline copies, trailing source')
  assert.equal(funcs(doubled, 'blendMode').length, 2, 'the copy expands once per use')

  // Both inline copies keep the seed the declaration gave them (61) — the second use draws no
  // new seed for the copied argument — so the outer seeds stay [22, 61] as in the single use.
  assert.deepEqual(noise, [22, 61, 61, 61])
  assert.deepEqual([noise[0], noise[3]], [22, 61], 'outer seeds are unchanged by the second use')

  const pass = id => doubled.passes.find(p => p.nodeId === id)
  assert.deepEqual(pass('node_2').inputs, { inputTex: 'node_0_out', tex: 'node_1_out' })
  assert.deepEqual(pass('node_4').inputs, { inputTex: 'node_2_out', tex: 'node_3_out' })
  assert.equal(pass('node_5').uniforms.seed, 61)
  assert.deepEqual(pass('node_6').inputs, { src: 'node_5_out' })
  assert.deepEqual(pass('node_6').outputs, { color: 'global_o0' })
})
