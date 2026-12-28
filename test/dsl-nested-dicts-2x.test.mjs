import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Shipped-compiler coverage for dict/object-literal syntax on the 2.x DSL:
// `{}` in expression position, nested object literals, trailing commas in the
// brace-delimited key/value container that does exist (call keyword arguments
// and `subchain(...)` attributes), and duplicate-key handling.
//
// Observed grammar, read from the shipped engine rather than assumed: a braced
// object literal is not an expression form. The lexer emits LBRACE/RBRACE, and
// the expression parser rejects a leading `{` with P001 "Unexpected token
// LBRACE". Braces only open statement bodies, where `.name(` elements are
// required. Keyed values are therefore only expressible as call keyword
// arguments or `subchain(...)` attributes, and those are the containers whose
// trailing-comma and duplicate-key behavior is pinned below. No mocks: every
// assertion reads the real export-kit engine.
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
async function boot() {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [
    ['synth', 'solid'],
    ['filter', 'invert'],
  ]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

// `search synth, filter` / seed / <chain>.write(o0) / `render(o0)`, as shipped.
// The chain always lands on line 3, so every location below is line 3.
function program(chain) {
  return ['search synth, filter', 'seed 7', `${chain}.write(o0)`, 'render(o0)'].join('\n')
}

async function parse(chain) {
  const core = await boot()
  return core.parse(core.lex(program(chain)))
}

async function compile(chain, options) {
  const core = await boot()
  return core.compile(program(chain), options)
}

function codes(result) {
  return (result.diagnostics ?? []).map((d) => d.code)
}

function step(result, op) {
  const found = result.plans.flatMap((plan) => plan.chain ?? []).find((node) => node.op === op)
  assert.ok(found, `expected a ${op} step in the compiled plan`)
  return found
}

// Asserts a parse-time P001 brace rejection and returns the diagnostic.
async function expectBraceRejection(chain, column) {
  const core = await boot()
  let caught = null
  try {
    core.parse(core.lex(program(chain)))
  } catch (error) {
    caught = error
  }
  assert.ok(caught, `${chain} must be rejected at parse time`)
  assert.equal(caught.name, 'SyntaxError', `${chain} throws a SyntaxError`)
  assert.equal(caught.diagnostic?.code, 'P001', `${chain} reports P001`)
  assert.equal(caught.diagnostic?.stage, 'parser', `${chain} fails in the parser stage`)
  assert.equal(caught.diagnostic?.severity, 'error', `${chain} is an error`)
  assert.match(caught.message, /Unexpected token LBRACE/, chain)
  assert.deepEqual(caught.diagnostic?.location, { line: 3, column }, `${chain} points at the '{'`)
  return caught
}

test('an empty dict literal as a keyword value is rejected by the parser', async () => {
  await expectBraceRejection('solid(color: {})', 14)
})

test('an empty dict literal as a positional argument is rejected by the parser', async () => {
  await expectBraceRejection('solid({})', 7)
})

test('an empty dict literal as a bound value and as an array element is rejected', async () => {
  await expectBraceRejection('let settings = {}', 16)
  await expectBraceRejection('solid(color: [{}])', 15)
})

test('a brace pair is tokenized, so the rejection is a parser decision', async () => {
  const core = await boot()
  const braces = core
    .lex(program('solid(color: {})'))
    .filter((token) => token.type === 'LBRACE' || token.type === 'RBRACE')
  assert.deepEqual(braces.map((t) => [t.type, t.lexeme, t.line, t.col]), [
    ['LBRACE', '{', 3, 14],
    ['RBRACE', '}', 3, 15],
  ])
})

test('a nested dict literal fails on the outer brace, not the inner one', async () => {
  await expectBraceRejection('solid(color: {a: {b: 1}})', 14)
  await expectBraceRejection('solid(color: {a: {b: {c: 1}}})', 14)
  await expectBraceRejection('solid(color: [[{}]])', 16)
  await expectBraceRejection('solid(color: [{}, []])', 15)
})

test('a bare brace block in statement position is not a dict literal', async () => {
  const core = await boot()
  assert.throws(
    () => core.parse(core.lex(program('\n{}'))),
    (error) => {
      assert.equal(error.diagnostic?.code, 'P001')
      assert.match(error.message, /Expected identifier/)
      assert.deepEqual(error.diagnostic?.location, { line: 4, column: 1 })
      return true
    },
  )
})

test('trailing comma inside the subchain key/value container is accepted', async () => {
  const result = await compile('read(o0).subchain(name: "first", id: "k",) { .invert() }')
  assert.deepEqual(codes(result), [])
  assert.deepEqual(step(result, '_subchain_begin').args, { name: 'first', id: 'k' })

  const spaced = await compile('read(o0).subchain( name: "a" , ) { .invert() }')
  assert.deepEqual(codes(spaced), [])
  assert.equal(step(spaced, '_subchain_begin').args.name, 'a')

  const multiline = await compile('read(o0).subchain(name: "a"\n) { .invert() }')
  assert.deepEqual(codes(multiline), [])
  assert.equal(step(multiline, '_subchain_begin').args.name, 'a')
})

test('an empty key/value container is accepted where the grammar allows it', async () => {
  const args = await compile('read(o0).subchain() { .invert() }')
  assert.deepEqual(codes(args), [])
  assert.deepEqual(step(args, '_subchain_begin').args, { name: null, id: null })

  const keyword = await compile('solid(color: [0.2, 0.4, 0.6],)')
  assert.deepEqual(codes(keyword), [])
  assert.deepEqual(step(keyword, 'synth.solid').args.color, [0.2, 0.4, 0.6])
})

test('a trailing comma does not rescue an empty dict literal', async () => {
  await expectBraceRejection('solid(color: {}, alpha: 0.5)', 14)
  await expectBraceRejection('solid(color: {},)', 14)
})

test('an empty dict literal in a subchain attribute slot is a value-type error', async () => {
  await assert.rejects(
    () => compile('read(o0).subchain(name: "a", attrs: {},) { .invert() }'),
    (error) => {
      assert.equal(error.name, 'SyntaxError')
      assert.equal(error.diagnostic?.code, 'P006')
      assert.equal(error.diagnostic?.location.column, 37)
      assert.match(error.message, /Expected string value for subchain attrs/)
      return true
    },
  )
})

test('duplicate subchain keys warn once per repeat and the last value wins', async () => {
  const once = await compile('read(o0).subchain(name: "first", name: "second") { .invert() }')
  assert.deepEqual(codes(once), ['P009'])
  const [diag] = once.diagnostics
  assert.equal(diag.severity, 'warning')
  assert.deepEqual(diag.location, { line: 3, column: 34 })
  assert.match(diag.message, /Duplicate subchain argument 'name'/)
  assert.match(diag.message, /last value wins/)
  assert.equal(step(once, '_subchain_begin').args.name, 'second')

  const twice = await compile('read(o0).subchain(name: "a", name: "b", name: "c") { .invert() }')
  assert.deepEqual(codes(twice), ['P009', 'P009'])
  assert.deepEqual(twice.diagnostics.map((d) => d.location.column), [30, 41])
  assert.equal(step(twice, '_subchain_begin').args.name, 'c')
})

test('duplicate keys are tracked per key name and mirrored into the AST', async () => {
  const result = await compile('read(o0).subchain(id: "i", id: "j", name: "n") { .invert() }')
  assert.deepEqual(codes(result), ['P009'])
  assert.match(result.diagnostics[0].message, /Duplicate subchain argument 'id'/)
  assert.deepEqual(step(result, '_subchain_begin').args, { name: 'n', id: 'j' })

  const ast = await parse('read(o0).subchain(name: "first", name: "second") { .invert() }')
  const node = ast.plans[0].chain.find((entry) => entry.type === 'Subchain')
  assert.ok(node, 'expected a Subchain node in the AST')
  assert.equal(node.name, 'second')
  const [raw] = node.subchainArgumentDiagnostics
  assert.equal(raw.code, 'P009')
  assert.equal(raw.severity, 'warning')
  assert.deepEqual(raw.location, { line: 3, column: 34 })
})

test('strict subchain arguments turn a duplicate key into a thrown P009', async () => {
  await assert.rejects(
    () => compile('read(o0).subchain(name: "first", name: "second") { .invert() }', { subchainArguments: 'strict' }),
    (error) => {
      assert.equal(error.name, 'SyntaxError')
      assert.equal(error.diagnostic?.code, 'P009')
      assert.match(error.message, /Duplicate subchain argument 'name'/)
      return true
    },
  )
})

test('duplicate keys in an effect call are last-wins without a diagnostic', async () => {
  // The shipped resolver treats call keyword arguments as a plain keyed object,
  // so a repeat silently overwrites and only the final value is validated.
  const result = await compile('solid(color: [1, 0, 0], color: [0, 0, 1], alpha: 0.5, alpha: 0.9)')
  assert.deepEqual(codes(result), [])
  const args = step(result, 'synth.solid').args
  assert.deepEqual(args.color, [0, 0, 1])
  assert.equal(args.alpha, 0.9)
})

test('a duplicated array-valued key keeps only the last literal', async () => {
  const result = await compile('solid(color: [[1, 2]], color: [[3, 4]])')
  assert.deepEqual(codes(result), ['S002'])
  assert.deepEqual(step(result, 'synth.solid').args.color, [0])
})

test('a repeated _id key is a syntax error, not a duplicate-key warning', async () => {
  await assert.rejects(
    () => compile('solid(color: [1]).write(o0, _id: "a", _id: "b")'),
    (error) => {
      assert.equal(error.diagnostic?.code, 'P002')
      assert.match(error.message, /Expect '\)'/)
      return true
    },
  )
})

test('an empty subchain body is rejected while its attribute container may be empty', async () => {
  for (const body of ['{ }', '{\n}']) {
    await assert.rejects(
      () => compile(`read(o0).subchain(name: "a") ${body}`),
      (error) => {
        assert.equal(error.diagnostic?.code, 'P006')
        assert.match(error.message, /Subchain body cannot be empty/)
        return true
      },
    )
  }
})
