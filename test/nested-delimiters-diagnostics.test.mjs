import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Delimiter nesting in the 2.x DSL: `(`, `[` and `{` open, `)`, `]` and `}`
// close, and every unmatched open or stray close is a parser diagnostic.
//
// Grammar (reference/01-dsl-frontend.md §3, §4.4), confirmed against the
// shipped engine rather than assumed:
//   Primary ::= ... | '(' Additive ')' | '[' (expr (',' expr)*)? ']'
//   `(` groups any additive expression, `[` builds an ArrayLiteral whose
//   elements are full expressions (so arrays nest freely), and a call argument
//   is any of those. A `{` in expression position is P001 "Unexpected token
//   LBRACE": braces open statement bodies only, never a value, so an object
//   literal in a keyword position is rejected at the brace itself.
// Diagnostics are P001 for an unexpected token and P002 for a missing one; the
// location is 1-based line and column and the span covers exactly the
// offending token. No mocks: every assertion reads the real export-kit engine.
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

const core = await import(CORE)
await bootCore(core)
const choices = {}
for (const [ns, effect] of [['synth', 'noise'], ['synth', 'solid']]) {
  const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${effect}.js`)
  await registerEffectInstance(core, ns, effect, instance, choices)
}
await finalizeEnums(core, choices)

// `render(o0)` closes the parse, so a stray delimiter can never be explained
// away as a swallowed trailing statement. Bodies live on line 2.
const program = (body) => ['search synth, filter', body, 'render(o0)'].join('\n')
const parse = (src) => core.parse(core.lex(src))
const statement = (body) => parse(program(body)).plans[0]

// Structured diagnostic the engine attaches to thrown SyntaxErrors.
const diagnostic = (body) => {
  const src = program(body)
  const started = Date.now()
  let error = null
  try {
    parse(src)
  } catch (caught) {
    error = caught
  }
  assert.ok(error, `${body} should not parse`)
  assert.ok(error instanceof SyntaxError, `${body} should throw a SyntaxError`)
  assert.equal(error.name, 'SyntaxError')
  const diag = error.diagnostic
  assert.ok(diag, `${body} should carry a diagnostic`)
  assert.equal(diag.stage, 'parser')
  assert.equal(diag.severity, 'error')
  assert.ok(Date.now() - started < 1000, `${body} must not hang the parser`)
  // Determinism: the same source yields the same diagnostic on every parse.
  for (let i = 0; i < 4; i++) {
    let again = null
    try {
      parse(src)
    } catch (caught) {
      again = caught
    }
    assert.deepEqual(again.diagnostic, diag, `${body} must yield the same diagnostic on every parse`)
  }
  return { diag, text: src.slice(diag.span.start, diag.span.end) }
}

const expectDiagnostic = (body, { code, line, column, text }) => {
  const { diag } = diagnostic(body)
  assert.equal(diag.code, code, `${body} -> ${diag.message}`)
  assert.deepEqual(diag.location, { line, column }, `${body} location`)
  assert.equal(diagnostic(body).text, text, `${body} span must cover exactly the offending token`)
  return diag
}

test('deeply nested parentheses parse cleanly and fold to one literal', () => {
  const stmt = statement('noise(scale: (((((1 + 2)))) )).write(o0)')
  // `(((((1+2)))))` is five open parens before `1` and five closes after `2`.
  assert.deepEqual(stmt.chain[0].kwargs.scale, { type: 'Number', value: 3, loc: { line: 2, col: 19 } })
  assert.deepEqual(stmt.write, { type: 'OutputRef', name: 'o0' })
  // Parenthesized call arguments nest: `vec4((0.5))` reaches the same literal
  // as `vec4(0.5)`, and a grouped call is still a Call node.
  const grouped = statement('noise(scale: ((vec4(0.5)))).write(o0)').chain[0].kwargs.scale
  assert.equal(grouped.name, 'vec4')
  assert.deepEqual(grouped.args.map((arg) => arg.value), [0.5])
  // A keyword label is not an expression, so it cannot sit inside a group.
  expectDiagnostic('noise(scale: ((((octaves: 2)))))', { code: 'P002', line: 2, column: 25, text: ':' })
  // One level less and one level more must agree: no depth limit at 2..6.
  for (const depth of [2, 3, 4, 6]) {
    const open = '('.repeat(depth)
    const close = ')'.repeat(depth)
    const nested = statement(`noise(scale: ${open}1 + 2${close}).write(o0)`)
    assert.equal(nested.chain[0].kwargs.scale.value, 3, `${depth} nested parens`)
  }
})

test('nested calls parse cleanly and keep their inner keyword arguments', () => {
  const call = statement('blend(a: noise(octaves: 2), b: solid(color: vec4(0.1, 0.2, 0.3, 1.0))).write(o0)')
    .chain[0]
  assert.equal(call.name, 'blend')
  assert.deepEqual(call.args, [])
  assert.deepEqual(Object.keys(call.kwargs), ['a', 'b'])
  assert.equal(call.kwargs.a.name, 'noise')
  assert.equal(call.kwargs.a.kwargs.octaves.value, 2)
  assert.equal(call.kwargs.b.name, 'solid')
  assert.equal(call.kwargs.b.kwargs.color.name, 'vec4')
  assert.deepEqual(call.kwargs.b.kwargs.color.args.map((arg) => arg.value), [0.1, 0.2, 0.3, 1])
  // Three levels deep: the innermost call is still reached.
  const deep = statement('blend(a: noise(color: vec4(0.1)), b: solid(color: vec4(1.0))).write(o0)').chain[0]
  assert.equal(deep.kwargs.a.kwargs.color.name, 'vec4')
})

test('nested arrays parse cleanly into nested ArrayLiteral nodes', () => {
  const points = statement('noise(points: [[1, 2], [3, [4, 5]]]).write(o0)').chain[0].kwargs.points
  assert.equal(points.type, 'ArrayLiteral')
  assert.equal(points.elements.length, 2)
  assert.deepEqual(points.elements[0].elements.map((el) => el.value), [1, 2])
  assert.deepEqual(points.elements[1].elements[0].value, 3)
  assert.deepEqual(points.elements[1].elements[1].elements.map((el) => el.value), [4, 5])
  // An array of arrays of arrays still closes: brackets are counted, not matched pairwise.
  const deep = statement('noise(points: [[[[1]]]]).write(o0)').chain[0].kwargs.points
  assert.equal(deep.elements[0].elements[0].elements[0].elements[0].value, 1)
})

test('an unclosed grouped paren is P002 at the token after the group', () => {
  const diag = expectDiagnostic('noise(scale: (1 + 2).write(o0))', { code: 'P002', line: 2, column: 21, text: '.' })
  assert.match(diag.message, /Expect '\)'/)
})

test('an extra closing paren is P001 at the stray paren', () => {
  const diag = expectDiagnostic('noise(scale: 1)).write(o0)', { code: 'P001', line: 2, column: 16, text: ')' })
  assert.match(diag.message, /Expected identifier/)
})

test('an unclosed array bracket is P001 at the token that closes nothing', () => {
  const diag = expectDiagnostic('noise(color: [1, 2).write(o0)', { code: 'P001', line: 2, column: 19, text: ')' })
  assert.match(diag.message, /Expected '\]'/)
  // The matched form of the same body parses, so the rejection is the bracket.
  assert.equal(statement('noise(color: [1, 2]).write(o0)').chain[0].kwargs.color.type, 'ArrayLiteral')
})

test('an unclosed object brace is P001 at the opening brace', () => {
  // A `{` is never a value in this DSL: braces open statement bodies only, so
  // the diagnostic points at the brace itself, not at the `)` after `1`.
  const diag = expectDiagnostic('noise(cfg: { a: 1 ).write(o0)', { code: 'P001', line: 2, column: 12, text: '{' })
  assert.match(diag.message, /Unexpected token LBRACE/)
})
