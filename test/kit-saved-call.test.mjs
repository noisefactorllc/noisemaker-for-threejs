import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Saved-call regressions (2.x): `let` may bind a bare effect name (an alias) and a call result,
// and a later `let` of the same name rebinds it. A saved call is not a snapshot of a seed: the
// rebinding is re-evaluated against whatever `a` names when `d()` runs. With the second `let a`
// a chain (`noise()`) the captured call draws 60; with a bare alias (`noise`) it draws 32. A
// chain is not itself callable, so `a()` after `let a = noise().noise()` stays S001.
// Driven through the real compileGraph and the shipped export-kit definitions; no stand-in
// effects and no `three` import.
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
  const { default: instance } = await import('../export-kit/engine/effects/synth/noise.js')
  await registerEffectInstance(core, 'synth', 'noise', instance, choices)
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

// `search synth` / `seed 7` / <statements> / `render(o0)`, exactly as shipped.
async function compile (statements) {
  const core = await boot()
  const graph = core.compileGraph([
    'search synth',
    'seed 7',
    ...statements,
    'render(o0)',
  ].join('\n'))
  assert.deepEqual(graph.diagnostics ?? [], [])
  assert.equal(graph.renderSurface, 'o0')
  return graph
}

const noiseSeeds = graph =>
  graph.passes.filter(pass => pass.effectFunc === 'noise').map(pass => pass.uniforms.seed)

test('a bare alias is callable through a saved call: `let a = noise`, `let d = a()`, `d()` seeds 50', async () => {
  const graph = await compile([
    'let a = noise',
    'let d = a()',
    'd().write(o0)',
  ])

  const noise = graph.passes.filter(pass => pass.effectFunc === 'noise')
  assert.equal(noise.length, 1, 'the alias resolves to exactly one synth.noise pass')
  assert.equal(noise[0].effectKey, 'synth.noise')
  assert.deepEqual(noiseSeeds(graph), [50], 'the aliased call draws the alias-site seed')
  assert.deepEqual(noise[0].outputs, { fragColor: 'node_0_out' })

  // The saved call reached the render surface through d(), not as a dangling chain.
  const write = graph.passes.find(pass => pass.inputs.src === 'node_0_out')
  assert.equal(write?.outputs.color, 'global_o0')
})

test('`let d = c` re-evaluates the call captured in `c` using the new `a`: rebinding to `noise()` draws 60', async () => {
  const graph = await compile([
    'let a = noise().noise()',
    'let c = a()',
    'let a = noise()',
    'let d = c',
    'd().write(o0)',
  ])

  assert.deepEqual(noiseSeeds(graph), [60], 'd = c re-evaluates the saved call using the new a')
  const noise = graph.passes.find(pass => pass.effectFunc === 'noise')
  assert.equal(noise.effectKey, 'synth.noise')
  assert.deepEqual(noise.outputs, { fragColor: 'node_0_out' })

  const write = graph.passes.find(pass => pass.inputs.src === 'node_0_out')
  assert.equal(write?.outputs.color, 'global_o0')
})

test('a chain is still not callable: `let a = noise().noise()` then `a()` stays S001', async () => {
  const core = await boot()

  assert.throws(() => core.compileGraph([
    'search synth',
    'seed 7',
    'let a = noise().noise()',
    'a()',
    'render(o0)',
  ].join('\n')), err => {
    assert.equal(err.code, 'ERR_COMPILATION_FAILED')
    assert.ok(err.diagnostics.some(d => d.code === 'S001' && d.identifier === 'a'),
      JSON.stringify(err.diagnostics))
    assert.ok(err.diagnostics.some(d => d.message === 'Chain must have explicit write() or write3d() target'),
      JSON.stringify(err.diagnostics))
    return true
  })

  // Even with a write target the call is unknown as an effect, never replayed as a saved chain.
  assert.throws(() => core.compileGraph([
    'search synth',
    'seed 7',
    'let a = noise().noise()',
    'a().write(o0)',
    'render(o0)',
  ].join('\n')), err => {
    assert.equal(err.code, 'ERR_COMPILATION_FAILED')
    assert.ok(err.diagnostics.some(d => d.code === 'S001' && d.message === "Unknown effect: 'a'"),
      JSON.stringify(err.diagnostics))
    return true
  })
})
