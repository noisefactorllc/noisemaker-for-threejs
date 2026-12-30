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

// Same program body as above, but with the `seed` directive spelled explicitly so boundary
// values can be exercised without touching the shared `compile` helper.
function compileSeeded (core, seed, binding) {
  return core.compileGraph([
    'search synth',
    `seed ${seed}`,
    NOISE,
    binding,
    'b().write(o0)',
    'render(o0)',
  ].join('\n'))
}

// The alias, the explicit call and the tagged call, in the order their values are asserted.
const BINDINGS = ['let b = a', 'let b = a()', 'let b = a(_id: "q")']

test('seed directive bounds 0 and 4294967295 keep alias and call identities distinct', { skip }, async () => {
  const core = await boot()

  // Lower bound of the accepted seed range.
  const zero = BINDINGS.map(binding => noiseSeeds(compileSeeded(core, 0, binding))[0])
  assert.deepEqual(zero, [40, 90, 89])

  // Upper bound (2^32 - 1) of the accepted seed range.
  const max = BINDINGS.map(binding => noiseSeeds(compileSeeded(core, 4294967295, binding))[0])
  assert.deepEqual(max, [30, 72, 98])

  for (const seeds of [zero, max]) {
    assert.equal(new Set(seeds).size, 3, 'alias, call and tagged call must not collide')
  }
  // Boundary seeds do not collapse the three forms onto one value.
  assert.notDeepEqual(zero, max)
})

test('leading zeros in the seed directive are the same seed', { skip }, async () => {
  const core = await boot()
  const plain = BINDINGS.map(binding => noiseSeeds(compile(core, binding))[0])
  const padded = BINDINGS.map(binding => noiseSeeds(compileSeeded(core, '007', binding))[0])
  assert.deepEqual(plain, [96, 22, 88])
  assert.deepEqual(padded, plain)
})

test('out-of-range and non-integer seeds are rejected before any pass is built', { skip }, async () => {
  const core = await boot()
  const rejected = ['-1', '4294967296', '1.5', '"abc"', '+7']
  for (const seed of rejected) {
    assert.throws(
      () => compileSeeded(core, seed, 'let b = a'),
      err => err instanceof SyntaxError && /whole number from 0 to \d+/.test(err.message),
      `seed ${seed} should be rejected`,
    )
  }
  // Just inside the upper bound is still accepted.
  assert.deepEqual(noiseSeeds(compileSeeded(core, 2147483648, 'let b = a')), [13])
})

test('distinct noise instances keep independent alias and call identities', { skip }, async () => {
  const core = await boot()
  const program = (first, second) => core.compileGraph([
    'search synth',
    'seed 7',
    first,
    second,
    'render(o0)',
  ].join('\n'))

  const ALIAS = ['let a = noise()', 'let b = a', 'b().write(o0)'].join('\n')
  const CALL = ['let c = noise()', 'let d = c()', 'd().write(o1)'].join('\n')
  const TAGGED_A = ['let a = noise()', 'let b = a(_id: "q")', 'b().write(o0)'].join('\n')
  const TAGGED_C = ['let c = noise()', 'let d = c(_id: "r")', 'd().write(o1)'].join('\n')

  // Order of declaration must not change the identity each form receives.
  const aliasThenCall = program(ALIAS, CALL)
  const callThenAlias = program(CALL, ALIAS)
  assert.deepEqual(noiseSeeds(aliasThenCall), [96, 71])
  assert.deepEqual(noiseSeeds(callThenAlias), [50, 39])
  assert.deepEqual(noiseSeeds(program(TAGGED_A, TAGGED_C)), [88, 9])

  for (const graph of [aliasThenCall, callThenAlias]) {
    assert.equal(graph.renderSurface, 'o0')
    assert.deepEqual(graph.passes.map(pass => pass.nodeId), ['node_0', 'node_1', 'node_2', 'node_3'])
    assert.deepEqual(graph.passes.filter(pass => pass.effectFunc === 'noise').length, 2)
  }
})

test('a reused alias or call keeps one stable seed across repeated writes', { skip }, async () => {
  const core = await boot()
  const reuse = binding => core.compileGraph([
    'search synth',
    'seed 7',
    NOISE,
    binding,
    'b().write(o0)',
    'b().write(o1)',
    'render(o0)',
  ].join('\n'))

  // Both writes resolve the same binding, so the same noise instance is seeded identically
  // and the alias value never drifts toward the explicit-call value.
  assert.deepEqual(noiseSeeds(reuse('let b = a')), [96, 96])
  assert.deepEqual(noiseSeeds(reuse('let b = a()')), [22, 22])
})

test('alias and call differ only in the noise seed value', { skip }, async () => {
  const core = await boot()
  const withoutSeed = graph => {
    const uniforms = { ...graph.passes[0].uniforms }
    delete uniforms.seed
    return uniforms
  }

  const alias = compile(core, 'let b = a')
  const call = compile(core, 'let b = a()')
  const tagged = compile(core, 'let b = a(_id: "q")')

  assert.deepEqual(withoutSeed(alias), withoutSeed(call))
  assert.deepEqual(withoutSeed(call), withoutSeed(tagged))
  assert.notDeepEqual(alias.passes[0].uniforms, call.passes[0].uniforms)
})
