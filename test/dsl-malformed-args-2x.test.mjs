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
