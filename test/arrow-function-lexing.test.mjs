// Arrow-function body lexing for the shipped 2.x DSL frontend.
//
// Ground truth: the canonical lexer inside the shipped engine
// (export-kit/engine/noisemaker-shaders-core.esm.min.js). The reference source
// shaders/src/lang/lexer.js (scanArrowSource) is submodule content and absent
// from this checkout, so every expectation below was read off the real engine.
//
// Arrow rule precedence (before the single-char punctuation rules, so `()` is
// not LPAREN+RPAREN): `(` + `)` + spaces/tabs + `=>` starts a FUNC token. The
// body is a raw source span scanned with three depth counters (paren, bracket,
// brace); at depth 0 an unmatched `)`/`]`/`}` or a `,` `;` `\n` ends the span.
// Inside the span, strings (single, double, template) and comments are consumed
// as whole units, so their contents never affect depth. The FUNC lexeme is the
// trimmed span, delimiters of the body included.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
if (!existsSync(CORE)) throw new Error(`kit engine missing at ${CORE} — run \`bash vendor/fetch.sh\``)

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || { define() {}, get() {}, whenDefined() { return Promise.resolve() } }
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}

const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')

const tokens = (src) => core.lex(src).map((t) => [t.type, t.lexeme, t.line, t.col])
const only = (src) => {
  const t = tokens(src)
  assert.equal(t.length, 2, src)
  assert.deepEqual(t[0], ['FUNC', src.slice(5).trim(), 1, 1], src)
  assert.equal(t[1][0], 'EOF', src)
  assert.equal(t[1][1], '', src)
  // A single-token span consumes the whole source, so EOF sits one past the end.
  if (!src.includes('\n')) assert.equal(t[1][3], src.length + 1, src)
  return t[0][1]
}
const throws = (src, message) => {
  try {
    core.lex(src)
  } catch (err) {
    assert.equal(err.name, 'SyntaxError', src)
    assert.equal(err.message, message, src)
    return
  }
  assert.fail(`expected SyntaxError for ${JSON.stringify(src)}`)
}

test('balanced nested delimiters stay inside one FUNC span', () => {
  assert.deepEqual(tokens('() => (time * 2 + Math.sin(time))'), [
    ['FUNC', '(time * 2 + Math.sin(time))', 1, 1],
    ['EOF', '', 1, 34],
  ])
  assert.deepEqual(tokens('() => [1, 2][0]'), [
    ['FUNC', '[1, 2][0]', 1, 1],
    ['EOF', '', 1, 16],
  ])
  assert.equal(only('() => f(a, (b))'), 'f(a, (b))')
  assert.equal(only('() => (() => a)'), '(() => a)')
  assert.equal(only('() => ((a), [b, {c: d}])'), '((a), [b, {c: d}])')
})

test('top-level comma, semicolon, closing paren and newline end the span', () => {
  assert.deepEqual(tokens('() => a, b'), [
    ['FUNC', 'a', 1, 1],
    ['COMMA', ',', 1, 8],
    ['IDENT', 'b', 1, 10],
    ['EOF', '', 1, 11],
  ])
  assert.deepEqual(tokens('() => a; b'), [
    ['FUNC', 'a', 1, 1],
    ['SEMICOLON', ';', 1, 8],
    ['IDENT', 'b', 1, 10],
    ['EOF', '', 1, 11],
  ])
  assert.deepEqual(tokens('() => a\nb'), [
    ['FUNC', 'a', 1, 1],
    ['IDENT', 'b', 2, 1],
    ['EOF', '', 2, 2],
  ])
  assert.deepEqual(tokens('() => 1)'), [
    ['FUNC', '1', 1, 1],
    ['RPAREN', ')', 1, 8],
    ['EOF', '', 1, 9],
  ])
  // The body span is trimmed: surrounding whitespace/tabs are not part of the lexeme.
  assert.deepEqual(tokens('() => a\t,\t'), [
    ['FUNC', 'a', 1, 1],
    ['COMMA', ',', 1, 9],
    ['EOF', '', 1, 11],
  ])
})

test('quoted strings shield commas, parens, braces and // from depth tracking', () => {
  assert.deepEqual(tokens('() => "a,b(c){d}//e" , 1'), [
    ['FUNC', '"a,b(c){d}//e"', 1, 1],
    ['COMMA', ',', 1, 22],
    ['NUMBER', '1', 1, 24],
    ['EOF', '', 1, 25],
  ])
  // Escaped single quote consumes two characters, so the quote does not close early.
  assert.equal(only("() => 'it\\'s , ok' + 1"), "'it\\'s , ok' + 1")
  assert.equal(only('() => "a\\"b ) ," + 1'), '"a\\"b ) ," + 1')
  // A template string may span a newline; the newline is part of the span, not a terminator.
  assert.deepEqual(tokens('() => `a\nb,c` + 1'), [
    ['FUNC', '`a\nb,c` + 1', 1, 1],
    ['EOF', '', 2, 9],
  ])
})

test('comments inside the body are skipped for depth; line comments stop at the newline', () => {
  assert.equal(only('() => a /* c, ) ] } */ + b'), 'a /* c, ) ] } */ + b')
  assert.equal(only('() => a /* // */ + b'), 'a /* // */ + b')
  assert.equal(only('() => a / b'), 'a / b')
  assert.deepEqual(tokens('() => a // c, ) ] }\nb'), [
    ['FUNC', 'a // c, ) ] }', 1, 1],
    ['IDENT', 'b', 2, 1],
    ['EOF', '', 2, 2],
  ])
  assert.deepEqual(tokens('() => "" // x\n,'), [
    ['FUNC', '"" // x', 1, 1],
    ['COMMA', ',', 2, 1],
    ['EOF', '', 2, 2],
  ])
})

test('malformed bodies match reference termination and error handling', () => {
  // Unbalanced openers run to end of source: the span simply ends there.
  assert.deepEqual(tokens('() => (a'), [
    ['FUNC', '(a', 1, 1],
    ['EOF', '', 1, 9],
  ])
  assert.deepEqual(tokens('() => [a'), [
    ['FUNC', '[a', 1, 1],
    ['EOF', '', 1, 9],
  ])
  // A brace block is not an expression, but the lexer keeps it whole: `;` is
  // only a terminator at depth 0.
  assert.equal(only('() => {a; b}'), '{a; b}')
  assert.equal(only('() => (a,] a)'), '(a,] a)')
  // Empty body, and a newline immediately after `=>`.
  assert.deepEqual(tokens('() => '), [
    ['FUNC', '', 1, 1],
    ['EOF', '', 1, 7],
  ])
  assert.deepEqual(tokens('() => \n a'), [
    ['FUNC', '', 1, 1],
    ['IDENT', 'a', 2, 2],
    ['EOF', '', 2, 3],
  ])
  // String and block-comment errors surface from inside the span with the
  // location of the offending opener.
  throws('() => "a\nb"', 'Unterminated string literal at line 1 col 7')
  throws('() => a /* open', 'Unterminated comment at line 1 col 9')
  // `( )` is not an arrow head; `()` short-circuits instead of LPAREN+RPAREN.
  throws('( ) => a', "Unexpected character '>' at line 1 col 6")
  assert.deepEqual(tokens('f()'), [
    ['IDENT', 'f', 1, 1],
    ['LPAREN', '(', 1, 2],
    ['RPAREN', ')', 1, 3],
    ['EOF', '', 1, 4],
  ])
})
