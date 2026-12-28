// Malformed argument-list handling for the stable 2.x DSL parser.
//
// Ground truth: reference/01-dsl-frontend.md §4.2 (parseCall/parseKwarg) and §9
// rule 13. A keyword needs an expression after `COLON`, otherwise the parser
// raises P001 "Expected expression after '='" at the offending token. A comma
// must be followed by an argument or by `)`; anything else is P001 "Unexpected
// token COMMA" (or P007 when the comma turns the list into a mixed
// positional/keyword list). A single trailing comma before `)` is allowed and
// is not part of the AST.
//
// Every malformed form below must produce the same parser diagnostic on every
// run, must throw SyntaxError (never TypeError/RangeError), must not hang, and
// must never be silently accepted.
import test from 'node:test'
import assert from 'node:assert/strict'

globalThis.HTMLElement = class {}
globalThis.customElements = { define() {}, get() {}, whenDefined() { return Promise.resolve() } }
globalThis.window = globalThis
globalThis.document = {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}
const { bootCore, finalizeEnums, registerEffectInstance } = await import('../src/effects/register-effect.js')
const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
await bootCore(core)
const choices = {}
const { default: noise } = await import('../export-kit/engine/effects/synth/noise.js')
await registerEffectInstance(core, 'synth', 'noise', noise, choices)
await finalizeEnums(core, choices)

// Malformed forms sit on line 3, after the pragma and seed statements.
const program = (body) => ['search synth', 'seed 7', body, 'render(o0)'].join('\n')
const parseProgram = (src) => core.parse(core.lex(src))
const thrown = (src) => {
  try { parseProgram(src); return null } catch (err) { return err }
}
const parsed = (body) => parseProgram(program(body)).plans[0].chain[0]
const diags = (body) => (core.compile(program(body)).diagnostics ?? [])
  .map(d => `${d.code}@${d.location.line}:${d.location.column}`)

const expectParseError = (body, { code, column, text, line = 3 }) => {
  const src = program(body)
  const started = Date.now()
  const first = thrown(src)
  const second = thrown(src)
  assert.ok(first, `expected a parse error for ${JSON.stringify(body)}`)
  assert.ok(first instanceof SyntaxError, `${JSON.stringify(body)} must throw a SyntaxError`)
  assert.equal(first.diagnostic?.code, code, `${JSON.stringify(body)} -> ${first.message}`)
  assert.equal(first.diagnostic.stage, 'parser')
  assert.equal(first.diagnostic.severity, 'error')
  assert.deepEqual(first.diagnostic.location, { line, column })
  assert.equal(src.slice(first.diagnostic.span.start, first.diagnostic.span.end), text)
  assert.deepEqual(second.diagnostic, first.diagnostic, 'same input must yield the same diagnostic')
  assert.ok(Date.now() - started < 1000, 'malformed arguments must not hang the parser')
  return first.diagnostic
}

test('missing value after colon is P001 at the token that follows the colon', () => {
  const alone = expectParseError('noise(scale:)', { code: 'P001', column: 13, text: ')' })
  assert.match(alone.message, /Expected expression after '='/)
  // Whitespace after the colon changes nothing but the column.
  expectParseError('noise(scale: )', { code: 'P001', column: 14, text: ')' })
  // The next keyword is never consumed as this keyword's value: the comma is
  // the offending token, so no silent `scale: 2` / `octaves: 2` re-binding.
  expectParseError('noise(scale:, octaves: 2)', { code: 'P001', column: 13, text: ',' })
  expectParseError('noise(scale:,)', { code: 'P001', column: 13, text: ',' })
  expectParseError('noise(octaves: 2, scale:)', { code: 'P001', column: 25, text: ')' })
  expectParseError('noise(scale:: 1)', { code: 'P001', column: 13, text: ':' })
})

test('leading or empty comma is P001 Unexpected token COMMA', () => {
  for (const body of ['noise(,)', 'noise(, )', 'noise(, 1)', 'noise(, scale: 1)']) {
    const diag = expectParseError(body, { code: 'P001', column: 7, text: ',' })
    assert.match(diag.message, /Unexpected token COMMA/)
  }
})

test('double comma reports one error and drops no argument', () => {
  const diag = expectParseError('noise(1,,2)', { code: 'P001', column: 9, text: ',' })
  assert.match(diag.message, /Unexpected token COMMA/)
  expectParseError('noise(1, ,2)', { code: 'P001', column: 10, text: ',' })
  expectParseError('noise(,,)', { code: 'P001', column: 7, text: ',' })
  expectParseError('noise(1,,)', { code: 'P001', column: 9, text: ',' })
  // The same rule holds inside an array literal argument.
  expectParseError('noise([1,,2])', { code: 'P001', column: 10, text: ',' })
})

test('a stray comma in a keyword list is P007, not a positional argument', () => {
  // §4.2 step 4: after the comma the parser requires another `IDENT`+`COLON`,
  // so a comma run in a keyword list is a mixed-list error. Reported, never
  // reinterpreted as a positional argument.
  for (const [body, column] of [
    ['noise(scale: 1,,)', 16],
    ['noise(scale: 1, ,)', 17],
    ['noise(scale: 1,, octaves: 2)', 16],
    ['noise(scale: 1, , octaves: 2)', 17],
  ]) {
    const diag = expectParseError(body, { code: 'P007', column, text: ',' })
    assert.match(diag.message, /Cannot mix positional and keyword arguments/)
  }
})

test('a list left open at EOF is a parser diagnostic, not a crash or a hang', () => {
  const kw = thrown('search synth\nseed 7\nnoise(scale: 1,')
  assert.ok(kw instanceof SyntaxError)
  assert.equal(kw.diagnostic.code, 'P007')
  assert.deepEqual(kw.diagnostic.location, { line: 3, column: 16 })
  assert.deepEqual(kw.diagnostic.span, { start: 35, end: 35 })
  const positional = thrown('search synth\nseed 7\nnoise(1,')
  assert.ok(positional instanceof SyntaxError)
  assert.equal(positional.diagnostic.code, 'P001')
  assert.deepEqual(positional.diagnostic.location, { line: 3, column: 9 })
  assert.deepEqual(positional.diagnostic.span, { start: 28, end: 28 })
})

test('trailing comma is accepted exactly once and does not change the call', () => {
  assert.deepEqual(parsed('noise(scale: 1,)'), parsed('noise(scale: 1)'))
  assert.deepEqual(parsed('noise(octaves: 2, )'), parsed('noise(octaves: 2)'))
  assert.deepEqual(parsed('noise(1,)'), parsed('noise(1)'))
  assert.deepEqual(parsed('noise(1, 2,)'), parsed('noise(1, 2)'))
  assert.deepEqual(parsed('noise(scale: 1, octaves: 2,)'), parsed('noise(scale: 1, octaves: 2)'))
  assert.deepEqual(parsed('noise(scale: [1,2,])'), parsed('noise(scale: [1,2])'))
  // The trailing comma adds no phantom argument or keyword.
  assert.equal(parsed('noise(1,)').args.length, 1)
  assert.deepEqual(Object.keys(parsed('noise(scale: 1,)').kwargs), ['scale'])
  // Two trailing commas are not one trailing comma.
  for (const body of ['noise(1,,)', 'noise(scale: 1,,)', 'noise(scale: 1, ,)']) {
    assert.ok(thrown(program(body)), `${JSON.stringify(body)} must be rejected`)
  }
})

test('trailing-comma calls compile like the unterminated form', () => {
  assert.deepEqual(diags('noise(scale: 1,).write(o0)'), diags('noise(scale: 1).write(o0)'))
  assert.deepEqual(diags('noise(1,).write(o0)'), diags('noise(1).write(o0)'))
})

test('the error formatter puts the caret on the offending argument token', () => {
  for (const body of ['noise(scale:)', 'noise(,)', 'noise(1,,2)']) {
    const src = program(body)
    const out = core.formatDslError(src, thrown(src))
    assert.ok(out.includes('  --> line 3, column'), out)
    assert.equal(out.split('\n').filter(l => l.includes('^--')).length, 1, out)
    assert.ok(out.includes(`3 | ${body}`), out)
  }
})

test('compile surfaces each malformed form as a thrown parser diagnostic', () => {
  for (const body of ['noise(scale:).write(o0)', 'noise(scale:, octaves: 2)', 'noise(,)', 'noise(1,,2)']) {
    assert.throws(() => core.compile(program(body)), (err) => {
      assert.ok(err instanceof SyntaxError, 'compile throws a SyntaxError')
      assert.equal(err.diagnostic.stage, 'parser')
      assert.equal(err.diagnostic.location.line, 3)
      return true
    })
  }
})
