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
