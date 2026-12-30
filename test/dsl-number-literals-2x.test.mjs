// Numeric-literal boundary contract for the 2.x DSL lexer, read from the shipped
// export-kit engine (no mocks, no NM_REFERENCE_ROOT needed).
//
// Grammar: Number ::= Digit+ ( '.' Digit+ )? | '.' Digit+
// A '.' joins the literal only when a digit follows it, and there is no exponent
// suffix, so the lexer never fuses a tail into the NUMBER; the tail is re-lexed as
// its own token (DOT, IDENT, MINUS, ...). Values are asserted through the AST, not
// through the token, because the token carries no numeric value field.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
if (!existsSync(CORE)) throw new Error(`kit engine missing at ${CORE}`)

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || {
  define() {}, get() {}, whenDefined() { return Promise.resolve() },
}
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}

const core = await import(CORE)
// [type, lexeme, line, col] for every token, EOF included.
const tokens = src => core.lex(src).map(({ type, lexeme, line, col }) => [type, lexeme, line, col])
const lexemes = src => core.lex(src).map(t => [t.type, t.lexeme])
// AST value of a literal, read through the parser only (no effect registration needed).
const numberValue = lit => core.parse(core.lex(
  ['search synth', `solid(color: [${lit}, 0, 0]).write(o0)`, 'render(o0)'].join('\n'),
)).plans[0].chain[0].kwargs.color.elements
const lexError = src => { try { core.lex(src); return null } catch (err) { return err } }

test('integer, decimal and leading-dot literals are one NUMBER token with exact line/col', () => {
  assert.deepEqual(tokens('0'), [['NUMBER', '0', 1, 1], ['EOF', '', 1, 2]])
  assert.deepEqual(tokens('42'), [['NUMBER', '42', 1, 1], ['EOF', '', 1, 3]])
  assert.deepEqual(tokens('a 0.5 b'), [['IDENT', 'a', 1, 1], ['NUMBER', '0.5', 1, 3], ['IDENT', 'b', 1, 7], ['EOF', '', 1, 8]])
  assert.deepEqual(tokens('a 12.34 b'), [['IDENT', 'a', 1, 1], ['NUMBER', '12.34', 1, 3], ['IDENT', 'b', 1, 9], ['EOF', '', 1, 10]])
  assert.deepEqual(tokens('.5'), [['NUMBER', '.5', 1, 1], ['EOF', '', 1, 3]])
  assert.deepEqual(tokens('.25 .5'), [['NUMBER', '.25', 1, 1], ['NUMBER', '.5', 1, 5], ['EOF', '', 1, 7]])
})

test('line/col stay accurate across lines for every literal shape', () => {
  assert.deepEqual(tokens('a 0.5\n  .25 12.34'), [
    ['IDENT', 'a', 1, 1], ['NUMBER', '0.5', 1, 3],
    ['NUMBER', '.25', 2, 3], ['NUMBER', '12.34', 2, 7], ['EOF', '', 2, 12],
  ])
})

test('a trailing dot is not consumed: NUMBER then DOT', () => {
  assert.deepEqual(tokens('12.'), [['NUMBER', '12', 1, 1], ['DOT', '.', 1, 3], ['EOF', '', 1, 4]])
  assert.deepEqual(tokens('12.foo'), [
    ['NUMBER', '12', 1, 1], ['DOT', '.', 1, 3], ['IDENT', 'foo', 1, 4], ['EOF', '', 1, 7],
  ])
  assert.deepEqual(tokens('0..5'), [
    ['NUMBER', '0', 1, 1], ['DOT', '.', 1, 2], ['NUMBER', '.5', 1, 3], ['EOF', '', 1, 5],
  ])
})

test('a second dot opens a new leading-dot NUMBER instead of extending the first', () => {
  assert.deepEqual(tokens('1.2.3'), [['NUMBER', '1.2', 1, 1], ['NUMBER', '.3', 1, 4], ['EOF', '', 1, 6]])
  assert.deepEqual(lexemes('1.2.3.4'), [['NUMBER', '1.2'], ['NUMBER', '.3'], ['NUMBER', '.4'], ['EOF', '']])
})

test('no exponent suffix: `e`/`E` starts an IDENT after the digits', () => {
  assert.deepEqual(tokens('1e5'), [['NUMBER', '1', 1, 1], ['IDENT', 'e5', 1, 2], ['EOF', '', 1, 4]])
  assert.deepEqual(tokens('1.5e-3'), [
    ['NUMBER', '1.5', 1, 1], ['IDENT', 'e', 1, 4], ['MINUS', '-', 1, 5], ['NUMBER', '3', 1, 6], ['EOF', '', 1, 7],
  ])
  assert.deepEqual(lexemes('.5e3'), [['NUMBER', '.5'], ['IDENT', 'e3'], ['EOF', '']])
  assert.deepEqual(lexemes('1.e5'), [['NUMBER', '1'], ['DOT', '.'], ['IDENT', 'e5'], ['EOF', '']])
})

test('NUMBER values reach the AST as exact finite floats', () => {
  const src = ['search synth', 'solid(color: [42, 0.5, .25, 12.34]).write(o0)', 'render(o0)'].join('\n')
  const ast = core.parse(core.lex(src))
  const el = ast.plans[0].chain[0].kwargs.color.elements
  assert.deepEqual(el.map(e => [e.type, e.value]), [['Number', 42], ['Number', 0.5], ['Number', 0.25], ['Number', 12.34]])
  for (const e of el) assert.ok(Number.isFinite(e.value))
})

test('sweep over every string of digits, dots and exponent letters (len<=4) splits per grammar', () => {
  const CANON = /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/
  const alphabet = '0123456789.eE'
  let cases = 0
  const stack = ['']
  while (stack.length) {
    const s = stack.pop()
    if (s) {
      cases++
      const toks = core.lex(s)
      // Nothing dropped, nothing merged inside a token: lexemes reparate the source.
      assert.equal(toks.filter(t => t.type !== 'EOF').map(t => t.lexeme).join(''), s, `RECON ${s}`)
      for (const t of toks) {
        if (t.type === 'NUMBER') assert.match(t.lexeme, CANON, `NUMLEX ${s}: ${t.lexeme}`)
      }
    }
    if (s.length < 4) for (const ch of alphabet) stack.push(s + ch)
  }
  assert.equal(cases, 30940)
})

test('within the sweep alphabet every token starts at the previous token end + 1', () => {
  // `col` is 1-based and every token of this alphabet advances it by exactly its lexeme
  // length (no multi-byte or whitespace input), so the whole token stream is a chain:
  // col(token k+1) === col(token k) + lexeme(token k).length, and EOF sits one past the end.
  const alphabet = '0123456789.eE'
  let cases = 0
  const stack = ['']
  while (stack.length) {
    const s = stack.pop()
    if (s) {
      cases++
      let offset = 0
      for (const t of core.lex(s)) {
        assert.equal(t.line, 1, `${s}: ${t.type} on the wrong line`)
        assert.equal(t.col, offset + 1, `${s}: ${t.type} '${t.lexeme}' column`)
        if (t.type === 'EOF') assert.equal(t.lexeme, '', s)
        else offset += t.lexeme.length
      }
      assert.equal(offset, s.length, `${s}: token lexemes did not cover the source`)
    }
    if (s.length < 4) for (const ch of alphabet) stack.push(s + ch)
  }
  assert.equal(cases, 30940)
})

test('whitespace advances col by one per character: tab, lone CR, CRLF and blank lines', () => {
  // Reference §1 rule 1: space, tab and CR advance `col` by 1 and are skipped; only LF
  // starts a new line. So a tab or a lone CR is a column step, not a line break.
  assert.deepEqual(tokens('a\t\t0.5'), [['IDENT', 'a', 1, 1], ['NUMBER', '0.5', 1, 4], ['EOF', '', 1, 7]])
  assert.deepEqual(tokens('a  \t 0.5'), [['IDENT', 'a', 1, 1], ['NUMBER', '0.5', 1, 6], ['EOF', '', 1, 9]])
  assert.deepEqual(tokens('a\r.25'), [['IDENT', 'a', 1, 1], ['NUMBER', '.25', 1, 3], ['EOF', '', 1, 6]])
  // CRLF: the CR is a skipped column and the LF opens line 2 at col 1, so a literal two
  // columns into the next line still reports col 3.
  assert.deepEqual(tokens('a 0.5\r\n  .25'), [
    ['IDENT', 'a', 1, 1], ['NUMBER', '0.5', 1, 3],
    ['NUMBER', '.25', 2, 3], ['EOF', '', 2, 6],
  ])
  // A blank line resets col to 1 even though the CR before the LF still counted.
  assert.deepEqual(tokens('0.5\n\r.25'), [
    ['NUMBER', '0.5', 1, 1], ['NUMBER', '.25', 2, 2], ['EOF', '', 2, 5],
  ])
})

test('a literal is closed by the next character class: no operator, ref or hex may fuse into it', () => {
  // A NUMBER stops at the first character that is not a digit and not a dot-with-digit, so
  // signs, surface refs and hex colours are separate tokens and are re-lexed in full.
  assert.deepEqual(lexemes('1-2'), [['NUMBER', '1'], ['MINUS', '-'], ['NUMBER', '2'], ['EOF', '']])
  assert.deepEqual(lexemes('1+2'), [['NUMBER', '1'], ['PLUS', '+'], ['NUMBER', '2'], ['EOF', '']])
  assert.deepEqual(lexemes('0.5o0'), [['NUMBER', '0.5'], ['OUTPUT_REF', 'o0'], ['EOF', '']])
  assert.deepEqual(lexemes('12s3'), [['NUMBER', '12'], ['SOURCE_REF', 's3'], ['EOF', '']])
  assert.deepEqual(lexemes('0.5#fff'), [['NUMBER', '0.5'], ['HEX', '#fff'], ['EOF', '']])
  // Nothing is glued onto the front either: the sign belongs to the parser's unary rule.
  assert.deepEqual(tokens('+0.25 -.5'), [
    ['PLUS', '+', 1, 1], ['NUMBER', '0.25', 1, 2],
    ['MINUS', '-', 1, 7], ['NUMBER', '.5', 1, 8], ['EOF', '', 1, 10],
  ])
  // A dot is only a literal start when a digit follows it.
  assert.deepEqual(lexemes('.e5'), [['DOT', '.'], ['IDENT', 'e5'], ['EOF', '']])
  assert.deepEqual(lexemes('.'), [['DOT', '.'], ['EOF', '']])
})

test('leading zeros are kept in the lexeme and are decimal, never octal or hex', () => {
  assert.deepEqual(tokens('00'), [['NUMBER', '00', 1, 1], ['EOF', '', 1, 3]])
  assert.deepEqual(tokens('00 000.000 .0'), [
    ['NUMBER', '00', 1, 1], ['NUMBER', '000.000', 1, 4], ['NUMBER', '.0', 1, 12], ['EOF', '', 1, 14],
  ])
  // A leading zero does not switch the literal to base 8/16 at either end of the pipeline.
  assert.deepEqual(numberValue('00').map(e => e.value), [0, 0, 0])
  assert.deepEqual(numberValue('007').map(e => e.value), [7, 0, 0])
  assert.deepEqual(numberValue('017').map(e => e.value), [17, 0, 0])
  assert.deepEqual(numberValue('000.000').map(e => e.value), [0, 0, 0])
  assert.deepEqual(numberValue('.0').map(e => e.value), [0, 0, 0])
})

test('signed zero keeps its sign through unary minus, and both zeros fold as doubles', () => {
  const [negative, positive, leadingDot] = numberValue('-0.0').concat(numberValue('0.0')).concat(numberValue('.0'))
  assert.ok(Object.is(negative.value, -0), `-0.0 became ${String(negative.value)}`)
  assert.ok(Object.is(positive.value, 0), `0.0 became ${String(positive.value)}`)
  assert.ok(Object.is(leadingDot.value, 0), `.0 became ${String(leadingDot.value)}`)
  // Unary plus is identity: `+0.25` is the same NUMBER value as `0.25`.
  assert.deepEqual(numberValue('+0.25').map(e => e.value), [0.25, 0, 0])
  assert.deepEqual(numberValue('-.5').map(e => e.value), [-0.5, 0, 0])
})

test('literal values past the double range saturate to ±Infinity or 0 with no lexer error', () => {
  // parseFloat semantics (reference §4.3): the lexeme is a well-formed NUMBER of any
  // length, so an over-range magnitude is a value question, not a syntax error. The
  // longest exactly-representable magnitude stays finite and above the safe-integer limit.
  assert.equal(numberValue('1' + '0'.repeat(308))[0].value, 1e308)
  assert.equal(numberValue('1' + '0'.repeat(400))[0].value, Infinity)
  // Underflow to +0, not to a denormal surprise and not to NaN.
  const underflow = numberValue('0.' + '0'.repeat(400) + '1')[0].value
  assert.equal(underflow, 0)
  assert.ok(Object.is(underflow, 0))
  // Beyond 2^53 the double is rounded (documented JS behaviour), and stays finite.
  assert.equal(numberValue('9007199254740993')[0].value, 9007199254740992)
  assert.equal(lexError('1' + '0'.repeat(400)), null)
})

test('non-ASCII digits and whitespace are rejected at the exact column, never coerced', () => {
  // `isDigit` is ASCII 0-9 and whitespace is exactly space, tab, CR and LF, so Arabic-Indic
  // digits, fullwidth digits, a fullwidth dot, NBSP, BOM, NUL, FF, VT and U+2028 are all
  // lexer errors located on the offending character — they never become numbers or spaces.
  const cases = [
    ['\u0661\u0662', 1], ['\uFF11\uFF12', 1], ['9\uFF0E5', 2],
    ['a 1\u00A00.5', 4], ['\uFEFF0.5', 1], ['a\u00000.5', 2],
    ['a\f0.5', 2], ['a\v0.5', 2], ['a\u20280.5', 2],
  ]
  for (const [src, column] of cases) {
    const err = lexError(src)
    assert.ok(err, `${JSON.stringify(src)} lexed but must be rejected`)
    assert.equal(err.name, 'SyntaxError', JSON.stringify(src))
    const diagnostic = err.diagnostic
    assert.ok(diagnostic, `${JSON.stringify(src)}: no .diagnostic on ${err.name}`)
    assert.equal(diagnostic.code, 'L001')
    assert.equal(diagnostic.severity, 'error')
    assert.deepEqual(diagnostic.location, { line: 1, column }, JSON.stringify(src))
    assert.deepEqual(diagnostic.span, { start: column - 1, end: column }, JSON.stringify(src))
    // The reported column is the 0-based source index of that same character.
    assert.equal(src[column - 1], src.slice(diagnostic.span.start, diagnostic.span.end), JSON.stringify(src))
    // The message names the character between quotes; the column suffix is exact. It is
    // compared with startsWith/endsWith because U+2028 is itself a regex line terminator.
    assert.ok(diagnostic.message.startsWith('Unexpected character '), diagnostic.message)
    assert.ok(diagnostic.message.endsWith(` at line 1 col ${column}`), JSON.stringify(diagnostic.message))
  }
})

test('a lone dot inside an argument list is a rejected DOT, not a half-built literal', () => {
  // `.` with no digit after it never starts a NUMBER (rule 13), so the parser sees a stray
  // DOT at the exact column instead of a zero-valued literal.
  for (const body of ['solid(color: [., 0, 0]).write(o0)', 'solid(color: [.e5, 0, 0]).write(o0)']) {
    const source = ['search synth', body, 'render(o0)'].join('\n')
    const err = (() => { try { core.parse(core.lex(source)); return null } catch (e) { return e } })()
    assert.ok(err, `${body} parsed but must be rejected`)
    assert.equal(err.diagnostic.code, 'P001')
    assert.deepEqual(err.diagnostic.location, { line: 2, column: 15 })
    assert.deepEqual(err.diagnostic.span, { start: 27, end: 28 })
    assert.equal(source.slice(27, 28), '.')
    assert.match(err.message, /Unexpected token DOT at line 2 col 15$/)
    // No AST is returned, so no NaN or zero placeholder can leak into a plan.
    assert.equal(err.diagnostic.message, 'Unexpected token DOT at line 2 col 15')
  }
})
