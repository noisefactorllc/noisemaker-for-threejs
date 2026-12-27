import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// First-declaration bare-alias cycle detection (2.x): a `let` may bind a bare effect name, and a
// later `let` of the same name rebinds it. `let a = noise` then `let noise = a` closes a cycle at
// the SECOND declaration, so S001 must be raised where the alias closes — not where an alias is
// called. The diagnostic carries no location; a call-site S001 always has one.
// Driven through the shipped export-kit core and definitions; no stand-in effects, no `three`.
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

const CYCLE_MESSAGE = 'Automation cycle detected: noise -> a -> noise'

test('the first closing declaration raises the alias cycle: `let a = noise`, `let noise = a` is S001', async () => {
  const core = await boot()

  // Control: the same program WITHOUT the closing declaration is clean, so the S001 below is
  // attributable to `let noise = a` and not to the bare alias itself.
  const aliasOnly = core.compile(['search synth', 'seed 7', 'let a = noise', 'render(o0)'].join('\n'))
  assert.deepEqual(aliasOnly.diagnostics.map(d => d.code), [], 'a bare alias that never closes is legal')
  const aliasGraph = core.compileGraph(['search synth', 'seed 7', 'let a = noise', 'a().write(o0)', 'render(o0)'].join('\n'))
  assert.equal(aliasGraph.passes.filter(pass => pass.effectKey === 'synth.noise').length, 1)

  // The closing declaration alone is enough: S001 is not deferred to `noise()`.
  const declarationOnly = core.compile([
    'search synth',
    'seed 7',
    'let a = noise',
    'let noise = a',
    'render(o0)',
  ].join('\n'))
  assert.deepEqual(declarationOnly.diagnostics.map(d => d.code), ['S001'])
  const closing = declarationOnly.diagnostics[0]
  assert.equal(closing.message, CYCLE_MESSAGE, 'cycle names the alias and what it closes onto')
  assert.equal(closing.identifier, 'noise', 'the cycle is reported against the rebound name')
  assert.equal(closing.severity, 'error')
  assert.equal(closing.location, undefined, 'a declaration-site S001 carries no call-site location')

  // With the call present, the same single diagnostic is still the declaration cycle: line 5
  // (`noise().write(o0)`) contributes nothing.
  assert.throws(() => core.compileGraph([
    'search synth',
    'seed 7',
    'let a = noise',
    'let noise = a',
    'noise().write(o0)',
    'render(o0)',
  ].join('\n')), err => {
    assert.equal(err.code, 'ERR_COMPILATION_FAILED')
    assert.deepEqual(err.diagnostics.map(d => d.code), ['S001'], JSON.stringify(err.diagnostics))
    assert.equal(err.diagnostics[0].message, CYCLE_MESSAGE)
    assert.equal(err.diagnostics[0].identifier, 'noise')
    assert.equal(err.diagnostics[0].location, undefined, 'the call at line 5 is not blamed')
    return true
  })
})

test('a rebinding alias loop that never closes onto the effect compiles: `let b = noise`, `let c = b`, `let b = c`', async () => {
  const core = await boot()

  const graph = core.compileGraph([
    'search synth',
    'seed 7',
    'let b = noise',
    'let c = b',
    'let b = c',
    'b().write(o0)',
    'render(o0)',
  ].join('\n'))

  assert.deepEqual(graph.diagnostics ?? [], [], 'alias-only rebinding is not a cycle')
  assert.equal(graph.renderSurface, 'o0')

  // Unaliased baseline for the same `seed 7`, so the control is compared against the shipped
  // behaviour rather than a hard-coded number.
  const direct = core.compileGraph([
    'search synth',
    'seed 7',
    'noise().write(o0)',
    'render(o0)',
  ].join('\n'))
  const seedOf = g => g.passes.filter(pass => pass.effectFunc === 'noise').map(pass => pass.uniforms.seed)

  const noise = graph.passes.filter(pass => pass.effectFunc === 'noise')
  assert.equal(noise.length, 1, 'the rebound alias resolves to exactly one synth.noise pass')
  assert.equal(noise[0].effectKey, 'synth.noise')
  assert.deepEqual(seedOf(graph), seedOf(direct), 'the rebound call draws the same seed as a direct call')
  assert.deepEqual(seedOf(graph), [8], 'seed 7 under `search synth` resolves to noise seed 8')

  const write = graph.passes.find(pass => pass.inputs.src === noise[0].outputs.fragColor)
  assert.equal(write?.outputs.color, 'global_o0', 'the rebound call reaches the render surface')
})
