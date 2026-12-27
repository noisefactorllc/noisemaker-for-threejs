import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Regression (2.x): an alias of a `let` binding keeps a seed identity of its own, separate from
// the nested noise() call that an explicit `let b = a()` / `let b = a(_id: "q")` declaration
// captures. `let b = a` aliases the declaration itself, so calling it re-seeds the aliased
// noise from the alias site: 96. Writing `let b = a()` consumes the inline-expansion seed 22,
// and tagging the declaration with _id: "q" moves that same expansion to 88.
// Drives the shipped export-kit engine, booted the same way as test/seed-held.test.mjs.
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

const NOISE = 'let a = noise()'

function compile (core, binding) {
  return core.compileGraph([
    'search synth',
    'seed 7',
    NOISE,
    binding,
    'b().write(o0)',
    'render(o0)',
  ].join('\n'))
}

function noiseSeeds (graph) {
  return graph.passes.filter(pass => pass.effectFunc === 'noise').map(pass => pass.uniforms.seed)
}

test('an alias keeps a seed identity separate from a nested noise() call', { skip }, async () => {
  const core = await boot()

  const alias = compile(core, 'let b = a')
  const call = compile(core, 'let b = a()')
  const tagged = compile(core, 'let b = a(_id: "q")')

  for (const graph of [alias, call, tagged]) {
    assert.equal(graph.renderSurface, 'o0')
    assert.deepEqual(graph.passes.map(pass => pass.nodeId), ['node_0', 'node_1'])
    assert.deepEqual(graph.passes[0].outputs, { fragColor: 'node_0_out' })
    assert.deepEqual(graph.passes[1].inputs, { src: 'node_0_out' })
    assert.deepEqual(graph.passes[1].outputs, { color: 'global_o0' })
  }

  // Actual compiled pass values: the alias re-seeds at the alias site (96); the explicit
  // call consumes the declaration's inline expansion (22); _id: "q" shifts it to 88.
  assert.deepEqual(noiseSeeds(alias), [96])
  assert.deepEqual(noiseSeeds(call), [22])
  assert.deepEqual(noiseSeeds(tagged), [88])

  // The alias is not a copy of the call: the seed identities stay distinct.
  assert.notEqual(noiseSeeds(alias)[0], noiseSeeds(call)[0])
  assert.notEqual(noiseSeeds(call)[0], noiseSeeds(tagged)[0])
  assert.notEqual(noiseSeeds(alias)[0], noiseSeeds(tagged)[0])
})
