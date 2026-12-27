import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Regression (2.x, GAP-064 / 5846547e / 8b73a6a4 / 47b2cb68): a surface argument that names a
// saved call (`let d = blendMode(blendTex: c)`) binds to the draw the call already produced. After
// `let a = noise().noise()` / `let c = a()` the saved call is re-evaluated against whatever `a`
// names — here a bare alias rebinds it to the aliased noise, seed 32 — and blendTex must consume
// that single draw, not a second expansion of the call. The graph is compared against the direct
// `let t = c` / `blendTex: t` control: one noise pass, one blendMode pass, same wiring, same
// uniforms. Driven through the real compileGraph and the shipped export-kit definitions.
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
  for (const [ns, eff] of [['synth', 'noise'], ['synth', 'solid'], ['mixer', 'blendMode']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

// `search synth, mixer` / `seed 7` / the partial call and its saved draw / <binding> /
// `solid().d().write(o0)` / `render(o0)`, exactly as shipped.
function compile (core, binding) {
  const graph = core.compileGraph([
    'search synth, mixer',
    'seed 7',
    'let a = noise().noise()',
    'let c = a()',
    'let a = noise',
    ...binding,
    'solid().d().write(o0)',
    'render(o0)',
  ].join('\n'))
  assert.deepEqual(graph.diagnostics ?? [], [])
  assert.equal(graph.renderSurface, 'o0')
  return graph
}

const shape = graph => graph.passes.map(pass => ({
  nodeId: pass.nodeId,
  effectFunc: pass.effectFunc,
  inputs: pass.inputs,
  outputs: pass.outputs,
  uniforms: pass.uniforms,
}))

test('a saved draw bound as blendTex matches the direct control', { skip }, async () => {
  const core = await boot()

  const saved = compile(core, ['let d = blendMode(blendTex: c)'])
  const control = compile(core, ['let t = c', 'let d = blendMode(blendTex: t)'])
  const expanded = compile(core, ['let a = noise()', 'let d = blendMode(blendTex: c)'])

  // Wiring: solid chain source, the saved call's single draw, one blend, one blit to o0.
  assert.deepEqual(saved.passes.map(pass => pass.nodeId), ['node_0', 'node_1', 'node_2', 'node_3'])
  assert.deepEqual(saved.passes.map(pass => pass.effectFunc), ['solid', 'noise', 'blendMode', undefined])
  assert.deepEqual(saved.passes.map(pass => pass.program), [
    'node_0_solid',
    'node_1_noise__COLOR_MODE_1__LOOP_OFFSET_300__NOISE_TYPE_10',
    'node_2_blendMode',
    'blit',
  ])
  assert.deepEqual(saved.passes[1].outputs, { fragColor: 'node_1_out' })
  assert.deepEqual(saved.passes[2].inputs, { inputTex: 'node_0_out', tex: 'node_1_out' })
  assert.deepEqual(saved.passes[2].outputs, { fragColor: 'node_2_out' })
  assert.deepEqual(saved.passes[3].inputs, { src: 'node_2_out' })
  assert.deepEqual(saved.passes[3].outputs, { color: 'global_o0' })

  // One noise draw only: the saved call is evaluated once, not re-expanded by the argument.
  assert.equal(saved.passes.filter(pass => pass.effectFunc === 'noise').length, 1)
  assert.equal(saved.passes.filter(pass => pass.effectFunc === 'blendMode').length, 1)

  // The draw carries the alias-site seed and its noise uniforms inside the blend pass.
  const noise = saved.passes[1]
  const blend = saved.passes[2]
  assert.equal(noise.uniforms.seed, 32)
  assert.equal(blend.uniforms.seed, 32)
  assert.equal(blend.uniforms.type, 10)
  assert.equal(blend.uniforms.octaves, 2)
  assert.equal(blend.uniforms.colorMode, 1)
  assert.equal(blend.uniforms.mode, 0)
  assert.equal(blend.uniforms.mixAmt, 0)

  // Same graph as naming the saved draw directly — the blendTex binding adds no pass.
  assert.deepEqual(shape(saved), shape(control))

  // The saved call is re-evaluated, not snapshotted: rebinding a to noise() draws 58 instead.
  assert.equal(expanded.passes[1].uniforms.seed, 58)
  assert.deepEqual(expanded.passes[2].inputs, { inputTex: 'node_0_out', tex: 'node_1_out' })
})
