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
const HEADER = ['search synth', 'seed 7']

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

// --- Boundary and state edges of the same closing declaration ---------------------------------

const cycleOf = (core, lines) => core.compile([...HEADER, ...lines, 'render(o0)'].join('\n')).diagnostics
const codesOf = (core, lines) => cycleOf(core, lines).map(d => [d.code, d.identifier])

test('the closing cycle is directional: swapping the two declarations moves the reported name', async () => {
  const core = await boot()

  // Alias-first order closes the same loop but blames `a`, the name declared second.
  const aliasFirst = cycleOf(core, ['let noise = a', 'let a = noise'])
  assert.deepEqual(aliasFirst.map(d => [d.code, d.identifier]), [['S001', 'a']])
  assert.equal(aliasFirst[0].message, 'Automation cycle detected: a -> noise -> a')
  assert.equal(aliasFirst[0].location, undefined)

  // Rebinding the alias name to a number never closes onto the effect: no cycle.
  assert.deepEqual(cycleOf(core, ['let a = noise', 'let noise = 0.5']), [])
  // Repeating the same declaration is a duplicate, not a cycle.
  assert.deepEqual(cycleOf(core, ['let a = noise', 'let a = noise']), [])

  // A declaration that points a name at itself is the shortest cycle: the effect name rebound
  // onto itself is reported, and so is a plain alias rebound onto itself.
  assert.deepEqual(cycleOf(core, ['let noise = noise']).map(d => [d.code, d.identifier, d.severity]),
    [['S001', 'noise', 'error']])
  assert.deepEqual(cycleOf(core, ['let noise = noise']).map(d => d.message),
    ['Automation cycle detected: noise -> noise'])
  assert.deepEqual(cycleOf(core, ['let b = noise', 'let b = b']).map(d => d.message),
    ['Automation cycle detected: b -> b'])
})

test('only the closing declarations are reported, once each, in declaration order', async () => {
  const core = await boot()

  // Re-closing the same loop on a later line is deduplicated: one report for `noise`.
  assert.deepEqual(codesOf(core, ['let a = noise', 'let noise = a', 'let a = noise', 'let noise = a']),
    [['S001', 'noise']])
  assert.deepEqual(cycleOf(core, ['let a = noise', 'let b = noise', 'let noise = a', 'let noise = b'])
    .map(d => d.message), [
    'Automation cycle detected: noise -> a -> noise',
    'Automation cycle detected: noise -> b -> noise',
  ])

  // A longer alias link is traced from the rebound effect name, naming the link that closes it.
  assert.deepEqual(cycleOf(core, ['let a = noise', 'let b = a', 'let noise = b'])
    .map(d => d.message), ['Automation cycle detected: noise -> b -> noise'])
})

test('the cycle is /not/ affected by how the declarations are laid out or by how long the link is', async () => {
  const core = await boot()
  const closing = [['S001', 'noise']]

  // Statement separators, comments and CRLF line endings are all equivalent to plain newlines.
  assert.deepEqual(codesOf(core, ['let a = noise; let noise = a']), closing)
  assert.deepEqual(codesOf(core, ['let a = noise', '// the alias below closes the loop', 'let noise = a']), closing)
  assert.deepEqual(core.compile([...HEADER, 'let a = noise', 'let noise = a', 'render(o0)'].join('\r\n'))
    .diagnostics.map(d => [d.code, d.identifier]), closing)

  // A long link reports once, naming only the link that closes the loop.
  const n = 64
  const chain = ['let a0 = noise']
  for (let i = 1; i < n; i++) chain.push(`let a${i} = a${i - 1}`)
  chain.push(`let noise = a${n - 1}`)
  assert.deepEqual(cycleOf(core, chain).map(d => [d.code, d.identifier, d.message]),
    [['S001', 'noise', `Automation cycle detected: noise -> a${n - 1} -> noise`]])

  // The name match is exact: `Noise` is a different binding, so this closes the loop through it.
  assert.deepEqual(cycleOf(core, ['let Noise = noise', 'let noise = Noise']).map(d => d.message),
    ['Automation cycle detected: noise -> Noise -> noise'])
})

test('a malformed closing declaration is a parser diagnostic, not a cycle, and the next compile is clean', async () => {
  const core = await boot()

  const malformed = [
    ['let a = noise', 'let noise =', "Expected expression after '='"],
    ['let a = noise', 'let noise', "Expect '='"],
    ['let a = noise', 'let = a', 'Expected identifier'],
    ['let a = noise', 'let noise = a)', 'Expected identifier'],
  ]
  for (const [before, bad, expected] of malformed) {
    assert.throws(() => core.compile([...HEADER, before, bad, 'render(o0)'].join('\n')), err => {
      assert.ok(err instanceof SyntaxError, `${bad}: expected the lexer/parser SyntaxError`)
      assert.equal(err.diagnostic?.code, 'P001', `${bad}: parser code`)
      assert.equal(err.diagnostic?.stage, 'parser')
      assert.equal(err.diagnostic?.severity, 'error')
      assert.ok(err.diagnostic?.message.startsWith(expected),
        `${bad}: ${JSON.stringify(err.diagnostic?.message)}`)
      assert.equal(typeof err.diagnostic?.location?.line, 'number')
      return true
    })
  }
  // The reported column is the offending token, not the start of the line, e.g. the `=` in `let = a`.
  assert.throws(() => core.compile([...HEADER, 'let a = noise', 'let = a', 'render(o0)'].join('\n')),
    err => err.diagnostic.location.column === 5)

  // A rejected declaration leaves no half-applied state: the same cycle is reported again,
  // unchanged and with no duplicate, on the following compile.
  const cyclic = ['let a = noise', 'let noise = a']
  assert.deepEqual(codesOf(core, cyclic), [['S001', 'noise']])
  assert.deepEqual(cycleOf(core, cyclic), cycleOf(core, cyclic))
})
