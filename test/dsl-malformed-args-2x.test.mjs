// Malformed argument lists in the stable 2.x DSL parser (Three.js backend).
//
// Canonical contract: reference/01-dsl-frontend.md §4.2 (parseCall / parseKwarg)
// and §9 rule 13.
//   * A keyword requires an expression after `COLON`; otherwise P001
//     "Expected expression after '='" at the token that follows the colon.
//   * A comma must be followed by an argument or by `)`; a leading, empty or
//     doubled comma is P001 "Unexpected token COMMA".
//   * Exactly one trailing comma before `)` is allowed and contributes no
//     argument or keyword to the AST.
//
// Each malformed form must yield the same parser diagnostic on every run, must
// raise a SyntaxError (never TypeError/RangeError), must not hang, and must
// never be silently accepted.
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

// Malformed call sits on line 3, after the pragma and the seed statement.
const program = (body) => ['search synth', 'seed 7', body, 'render(o0)'].join('\n')
const parse = (src) => core.parse(core.lex(src))
const thrown = (src) => {
  try { parse(src); return null } catch (err) { return err }
}
const parsed = (body) => parse(program(body)).plans[0].chain[0]
const diags = (body) => (core.compile(program(body)).diagnostics ?? [])
  .map(d => `${d.code}@${d.location.line}:${d.location.column}`)

const expectParseError = (body, { code, column, text, line = 3 }) => {
  const src = program(body)
  const started = Date.now()
  const first = thrown(src)
  assert.ok(first, `expected a parse error for ${JSON.stringify(body)}`)
  assert.ok(first instanceof SyntaxError, `${JSON.stringify(body)} must throw a SyntaxError`)
  assert.equal(first.name, 'SyntaxError', `${JSON.stringify(body)} error name`)
  assert.equal(first.diagnostic?.code, code, `${JSON.stringify(body)} -> ${first.message}`)
  assert.equal(first.diagnostic.stage, 'parser')
  assert.equal(first.diagnostic.severity, 'error')
  assert.deepEqual(first.diagnostic.location, { line, column })
  assert.equal(src.slice(first.diagnostic.span.start, first.diagnostic.span.end), text)
  assert.ok(Date.now() - started < 1000, 'malformed arguments must not hang the parser')
  // Determinism: the same source yields the same diagnostic on every parse.
  for (let i = 0; i < 4; i++) {
    const again = thrown(src)
    assert.deepEqual(again.diagnostic, first.diagnostic, 'same input must yield the same diagnostic')
  }
  return first.diagnostic
}

test('missing value after colon is P001 at the token that follows the colon', () => {
  const alone = expectParseError('noise(scale:)', { code: 'P001', column: 13, text: ')' })
  assert.match(alone.message, /Expected expression after '='/)
  // Whitespace after the colon changes only the column.
  expectParseError('noise(scale: )', { code: 'P001', column: 14, text: ')' })
  // A following keyword is never consumed as this keyword's value: the comma is
  // the offending token, so there is no silent `scale: 2` / `octaves: 2` rebind.
  const beforeNext = expectParseError('noise(scale:, octaves: 2)', { code: 'P001', column: 13, text: ',' })
  assert.match(beforeNext.message, /Expected expression after '='/)
  expectParseError('noise(octaves: 2, scale:)', { code: 'P001', column: 25, text: ')' })
  expectParseError('noise(scale: ,)', { code: 'P001', column: 14, text: ',' })
})

test('leading, empty and doubled commas are P001, never a reinterpreted argument', () => {
  for (const body of ['noise(,)', 'noise(, )', 'noise(,1)']) {
    const diag = expectParseError(body, { code: 'P001', column: 7, text: ',' })
    assert.match(diag.message, /Unexpected token COMMA/)
  }
  for (const [body, column] of [['noise(1,,2)', 9], ['noise(1, ,2)', 10], ['noise(1,,)', 9]]) {
    const diag = expectParseError(body, { code: 'P001', column, text: ',' })
    assert.match(diag.message, /Unexpected token COMMA/)
  }
})

test('malformed argument lists never crash with TypeError/RangeError and never hang', () => {
  for (const body of ['noise(scale:)', 'noise(scale:, octaves: 2)', 'noise(,)', 'noise(1,,2)']) {
    const started = Date.now()
    const err = thrown(program(body))
    assert.ok(err, `${JSON.stringify(body)} must be rejected`)
    assert.ok(!(err instanceof TypeError), `${JSON.stringify(body)} must not be a TypeError`)
    assert.ok(!(err instanceof RangeError), `${JSON.stringify(body)} must not be a RangeError`)
    assert.ok(Date.now() - started < 1000, `${JSON.stringify(body)} must not hang`)
    // The public compile() path surfaces the same parser diagnostic.
    assert.throws(() => core.compile(program(body)), (thrownErr) => {
      assert.ok(thrownErr instanceof SyntaxError, 'compile throws a SyntaxError')
      assert.equal(thrownErr.diagnostic.stage, 'parser')
      assert.equal(thrownErr.diagnostic.location.line, 3)
      return true
    })
  }
})

test('a single trailing comma before ) is accepted and adds nothing to the AST', () => {
  // Keyword form: `noise(scale: 1,)` parses exactly like `noise(scale: 1)`.
  assert.deepEqual(parsed('noise(scale: 1,)'), parsed('noise(scale: 1)'))
  assert.deepEqual(Object.keys(parsed('noise(scale: 1,)').kwargs), ['scale'])
  // Positional form: `noise(1,)` parses exactly like `noise(1)`.
  assert.deepEqual(parsed('noise(1,)'), parsed('noise(1)'))
  assert.equal(parsed('noise(1,)').args.length, 1)
  // Nothing is left over after the accepted trailing comma.
  assert.equal(parsed('noise(scale: 1,)').args.length, 0)
  // The accepted trailing comma compiles to the same diagnostics as its clean twin.
  assert.deepEqual(diags('noise(scale: 1,).write(o0)'), diags('noise(scale: 1).write(o0)'))
  assert.deepEqual(diags('noise(1,).write(o0)'), diags('noise(1).write(o0)'))
})

test('two trailing commas are not one trailing comma', () => {
  for (const body of ['noise(scale: 1,,)', 'noise(1,,)']) {
    const err = thrown(program(body))
    assert.ok(err instanceof SyntaxError, `${JSON.stringify(body)} must be rejected`)
    assert.equal(err.diagnostic.stage, 'parser')
  }
})

test('a value followed by more tokens is P002 at the leftover token, not P001', () => {
  // §4.2: after a complete argument the loop only continues on `COMMA`; any
  // other token leaves the argument list unfinished, so `expect RPAREN` is
  // what fires. The span starts at the leftover token even when the lexeme is
  // longer than one character, and the completed argument is never dropped.
  for (const [body, column, text] of [
    ['noise(1 2)', 9, '2'],
    ['noise(1 2 3)', 9, '2'],
    ['noise(scale 1)', 13, '1'],
    ['noise(scale: 1 octaves: 2)', 16, 'octaves'],
    ['noise(scale: 1, octaves: 2 3)', 28, '3'],
    ['noise(scale: 1; octaves: 2)', 15, ';'],
    ['noise(1;)', 8, ';'],
  ]) {
    const diag = expectParseError(body, { code: 'P002', column, text })
    assert.match(diag.message, /Expect '\)'/, body)
    // Determinism across a fresh parse of the same source.
    assert.deepEqual(thrown(program(body)).diagnostic.span, diag.span)
  }
  // The run stops at the first leftover token: a long run reports once.
  const long = expectParseError('noise(1 2 3 4 5)', { code: 'P002', column: 9, text: '2' })
  assert.equal(long.span.end - long.span.start, 1)
})

test('a missing ) reports the first token after the argument list, not EOF', () => {
  // The next statement's head is the token `expect RPAREN` consumes, so the
  // span covers that identifier and the location is its line, not the end of
  // the call. `(` grouping that is never closed lands on the same token.
  for (const [body, line, column, text] of [
    ['noise(1', 4, 1, 'render'],
    ['noise(1, 2', 4, 1, 'render'],
    ['noise((1)', 4, 1, 'render'],
    ['noise(1).write(o0', 4, 1, 'render'],
  ]) {
    expectParseError(body, { code: 'P002', column, text, line })
  }
  // A doubled `)` is P001 "Expected identifier": the parser starts a new chain
  // element at the stray close rather than treating it as the list's `)`.
  const stray = expectParseError('noise(1))', { code: 'P001', column: 9, text: ')' })
  assert.match(stray.message, /Expected identifier/)
})

test('a trailing comma before EOF is not a trailing comma before )', () => {
  // §4.2 allows exactly one trailing comma when `)` follows; at EOF the comma
  // still asks the list for another argument and reports at EOF itself. The
  // positional/`)`-adjacent cases above cover the plain form, so this pins the
  // EOF variants: an empty span, and the report tracking skipped trivia.
  const kw = thrown('search synth\nseed 7\nnoise(scale: 1,')
  assert.ok(kw instanceof SyntaxError)
  assert.equal(kw.diagnostic.code, 'P007')
  assert.deepEqual(kw.diagnostic.span, { start: 35, end: 35 }, 'span is empty at EOF')
  const positional = thrown('search synth\nseed 7\nnoise(1,')
  assert.ok(positional instanceof SyntaxError)
  assert.equal(positional.diagnostic.code, 'P001')
  assert.deepEqual(positional.diagnostic.location, { line: 3, column: 9 })
  assert.deepEqual(positional.diagnostic.span, { start: 28, end: 28 }, 'span is empty at EOF')
  // Both stay deterministic and distinct: the mode decides the code.
  assert.notEqual(kw.diagnostic.code, positional.diagnostic.code)
  assert.deepEqual(thrown('search synth\nseed 7\nnoise(1,').diagnostic, positional.diagnostic)
  // Only whitespace before EOF moves the report; a trailing newline puts it at
  // the start of the next line, still with an empty span.
  const nl = thrown('search synth\nseed 7\nnoise(scale: 1,\n')
  assert.equal(nl.diagnostic.code, 'P007')
  assert.deepEqual(nl.diagnostic.location, { line: 4, column: 1 })
  assert.deepEqual(nl.diagnostic.span, { start: 36, end: 36 })
  // A comment after the comma is skipped, so the report stays at EOF past it.
  const commented = thrown('search synth\nseed 7\nnoise(scale: 1, /*c*/')
  assert.equal(commented.diagnostic.code, 'P007')
  assert.deepEqual(commented.diagnostic.location, { line: 3, column: 22 })
  assert.deepEqual(commented.diagnostic.span, { start: 41, end: 41 })
})

test('comments around the comma do not move the offending token', () => {
  // collectComments runs inside the argument loop, so a comment before the
  // bracket is legal and leaves the AST untouched, while a comment between two
  // commas still leaves the second comma as the offending token.
  assert.deepEqual(parsed('noise(1, /*c*/)'), parsed('noise(1)'))
  assert.deepEqual(parsed('noise(scale: 1, /*c*/)'), parsed('noise(scale: 1)'))
  assert.deepEqual(parsed('noise(1, // c\n)'), parsed('noise(1)'))
  assert.equal(parsed('noise(1, /*c*/)').args.length, 1)
  expectParseError('noise(1, /*c*/, 2)', { code: 'P001', column: 15, text: ',' })
  expectParseError('noise(scale: 1, /*c*/,)', { code: 'P007', column: 22, text: ',' })
  // A comment after the colon does not supply the missing value.
  const blank = expectParseError('noise(scale: /*c*/)', { code: 'P001', column: 19, text: ')' })
  assert.match(blank.message, /Expected expression after '='/)
  // A comment before a leading comma moves only the column, not the code.
  expectParseError('noise(/*c*/,)', { code: 'P001', column: 12, text: ',' })
})

test('malformed nested argument lists report the inner token, never the outer call', () => {
  // The inner call is parsed before the outer `)`, so its own malformed list
  // wins. The span points inside the inner list and the outer call is not
  // reported twice.
  const outer = 'noise(1, noise(, 2))'
  const src = program(outer)
  const inner = thrown(src)
  assert.ok(inner instanceof SyntaxError)
  assert.equal(inner.diagnostic.code, 'P001')
  assert.deepEqual(inner.diagnostic.location, { line: 3, column: 16 })
  assert.equal(src.slice(inner.diagnostic.span.start, inner.diagnostic.span.end), ',')
  for (const [body, column, text] of [
    ['noise(1, noise(, 2))', 16, ','],
    ['noise(1, osc(,))', 14, ','],
    ['noise(1, noise(scale:, 2))', 22, ','],
    ['noise(1, noise(scale:))', 22, ')'],
  ]) {
    expectParseError(body, { code: 'P001', column, text })
  }
  // A valid inner trailing comma stays valid; only the inner list owns it.
  assert.deepEqual(parsed('noise(1, noise(2,))'), parsed('noise(1, noise(2))'))
  assert.equal(parsed('noise(1, noise(2,))').args.length, 2)
})

test('malformed argument lists stay bounded on long, deep and repeated input', () => {
  const started = Date.now()
  // 2000 positional arguments with an accepted trailing comma: every element
  // survives and the last value is not lost by the closing comma branch.
  const many = Array.from({ length: 2000 }, (_, i) => String((i % 97) + 1))
  const wide = parsed(`noise(${many.join(',')},)`)
  assert.equal(wide.args.length, 2000)
  assert.equal(wide.args[0].value, 1)
  assert.equal(wide.args.at(-1).value, Number(many.at(-1)))
  assert.equal(wide.args[1].value, 2, 'no argument is shifted by the trailing comma')
  // A 20000-comma run is still exactly one P001 at the first comma.
  const commas = expectParseError(`noise(${','.repeat(20000)})`, { code: 'P001', column: 7, text: ',' })
  assert.match(commas.message, /Unexpected token COMMA/)
  // Malformed deep nesting fails closed: a diagnostic or an engine limit, but
  // never a silently accepted program and never a hang.
  const deep = `noise(${'('.repeat(512)}1,,2${')'.repeat(512)})`
  let deepErr = null
  try { core.parse(core.lex(program(deep))) } catch (err) { deepErr = err }
  assert.ok(deepErr, '512-deep malformed grouping must not parse')
  assert.ok(!(deepErr instanceof TypeError), `deep nesting gave ${deepErr?.constructor.name}`)
  assert.ok(Date.now() - started < 2000, 'bounded malformed input must not hang')
})

test('only the call argument list allows a trailing comma', () => {
  // §4.2 trailing comma belongs to parseCall. write()/render() are closed by
  // their own `expect RPAREN`, so the comma is left inside and reported there:
  // P002 for a stray comma, P005 when it is the first token of the list.
  for (const [body, code, column] of [
    ['noise(1).write(o0,)', 'P002', 18],
    ['read(o0,).write(o0,)', 'P002', 19],
    ['render(o0,)', 'P002', 10],
  ]) {
    const src = program(body)
    let err = null
    try { core.parse(core.lex(src)) } catch (e) { err = e }
    assert.ok(err instanceof SyntaxError, `${JSON.stringify(body)} must be rejected`)
    assert.equal(err.diagnostic.code, code, `${JSON.stringify(body)}: ${err.message}`)
    assert.deepEqual(err.diagnostic.location, { line: 3, column })
    assert.equal(src.slice(err.diagnostic.span.start, err.diagnostic.span.end), ',')
  }
  // read() does accept exactly one trailing comma like any plain call.
  assert.equal(parsed('read(o0,)').type, 'Read')
  expectParseError('read(o0,,)', { code: 'P001', column: 9, text: ',' })
  expectParseError('read(,o0)', { code: 'P001', column: 6, text: ',' })
})
