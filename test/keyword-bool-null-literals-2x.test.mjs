// Boolean literals, null/none and keyword case-sensitivity in the shipped 2.x DSL lexer.
//
// Canonical oracle: noisemaker 2.x shaders/src/lang/lexer.js (the exact behaviour that the
// engine image in export-kit/engine reproduces):
//   true  -> TRUE("true")      false -> FALSE("false")
//   null  -> IDENT("null")     none  -> IDENT("none")
//   shaders -> IDENT("shaders")  SHADERS -> IDENT("SHADERS")
//   keywords are lowercase-only and looked up exactly, so SEARCH/Search/LET/RENDER/
//   WRITE/SUBCHAIN/True/FALSE/NULL/None are all IDENT.
//   The canonical reserved table has no `read` entry (reference/01-dsl-frontend.md §1.3
//   lists let, render, write, write3d, true, false, if, elif, else, break, continue,
//   return, search, subchain), so lowercase `read` -> IDENT("read") and `read3d` ->
//   IDENT("read3d"); both are call names resolved later by the transform stage, not
//   reserved keywords.
//   The identifier rule scans maximally and only then looks the whole lexeme up, so
//   keyword-prefixed identifiers (true1, null_x) are one IDENT and never split.
import test from 'node:test'
import assert from 'node:assert/strict'

globalThis.HTMLElement = class {}
globalThis.customElements = { define() {}, get() {}, whenDefined() { return Promise.resolve() } }
globalThis.window = globalThis
globalThis.document = {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}
const { bootCore } = await import('../src/effects/register-effect.js')
const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
await bootCore(core)

const tokens = src => core.lex(src).map(t => [t.type, t.lexeme])
const body = src => tokens(src).slice(0, -1) // drop the trailing EOF

test('true and false lex as the TRUE/FALSE boolean tokens, keeping their lexeme', () => {
  assert.deepEqual(body('true'), [['TRUE', 'true']])
  assert.deepEqual(body('false'), [['FALSE', 'false']])
  assert.deepEqual(body('true false'), [['TRUE', 'true'], ['FALSE', 'false']])
  assert.deepEqual(body('write(true)'), [['WRITE', 'write'], ['LPAREN', '('], ['TRUE', 'true'], ['RPAREN', ')']])
  assert.deepEqual(body('x = false'), [['IDENT', 'x'], ['EQUAL', '='], ['FALSE', 'false']])
})

test('boolean lexemes are exact: no other casing is a boolean token', () => {
  for (const [src, type, lexeme] of [
    ['True', 'IDENT', 'True'], ['TRUE', 'IDENT', 'TRUE'], ['truE', 'IDENT', 'truE'],
    ['False', 'IDENT', 'False'], ['FALSE', 'IDENT', 'FALSE'], ['FaLse', 'IDENT', 'FaLse'],
  ]) {
    assert.deepEqual(body(src), [[type, lexeme]], `${src} must be ${type}`)
  }
})

test('null and none are plain identifiers, never keyword or literal tokens', () => {
  assert.deepEqual(body('null'), [['IDENT', 'null']])
  assert.deepEqual(body('none'), [['IDENT', 'none']])
  assert.deepEqual(body('null none'), [['IDENT', 'null'], ['IDENT', 'none']])
  assert.deepEqual(body('write(null)'), [['WRITE', 'write'], ['LPAREN', '('], ['IDENT', 'null'], ['RPAREN', ')']])
  for (const src of ['NULL', 'Null', 'None', 'NONE', 'nOne']) {
    assert.deepEqual(body(src), [['IDENT', src]], `${src} must stay IDENT`)
  }
})

test('shaders / SHADERS are identifiers in both cases', () => {
  assert.deepEqual(body('shaders'), [['IDENT', 'shaders']])
  assert.deepEqual(body('SHADERS'), [['IDENT', 'SHADERS']])
  assert.deepEqual(body('Shaders'), [['IDENT', 'Shaders']])
})

test('lowercase keywords lex to their keyword token', () => {
  for (const [lexeme, type] of [
    ['search', 'SEARCH'], ['let', 'LET'], ['render', 'RENDER'],
    ['write', 'WRITE'], ['subchain', 'SUBCHAIN'],
  ]) {
    assert.deepEqual(body(lexeme), [[type, lexeme]], `${lexeme} must lex as ${type}`)
  }
})

test('read / read3d are call names, not reserved keywords, in every casing', () => {
  // Card oracle says `read -> READ`; the canonical 2.x reserved table (§1.3) has no
  // `read` entry and the live lexer returns IDENT. Pin the canonical behaviour.
  assert.deepEqual(body('read'), [['IDENT', 'read']])
  assert.deepEqual(body('read3d'), [['IDENT', 'read3d']])
  for (const src of ['read', 'READ', 'Read', 'read3d', 'READ3D']) {
    assert.deepEqual(body(src), [['IDENT', src]], `${src} must be IDENT`)
  }
  assert.deepEqual(body('write(read(xs))'), [
    ['WRITE', 'write'], ['LPAREN', '('], ['IDENT', 'read'], ['LPAREN', '('],
    ['IDENT', 'xs'], ['RPAREN', ')'], ['RPAREN', ')'],
  ])
})

test('the same words in other casings are IDENT, never keywords', () => {
  for (const src of [
    'SEARCH', 'Search', 'LET', 'Let', 'RENDER', 'Render',
    'WRITE', 'Write', 'SUBCHAIN', 'Subchain', 'READ', 'Read',
  ]) {
    assert.deepEqual(body(src), [['IDENT', src]], `${src} must be IDENT`)
  }
})

test('keyword prefixes are never split off an identifier', () => {
  assert.deepEqual(body('true1'), [['IDENT', 'true1']])
  assert.deepEqual(body('null_x'), [['IDENT', 'null_x']])
  assert.deepEqual(body('falsey'), [['IDENT', 'falsey']])
  assert.deepEqual(body('searchIndex'), [['IDENT', 'searchIndex']])
  assert.deepEqual(body('render2d'), [['IDENT', 'render2d']])
  assert.deepEqual(body('subchain0'), [['IDENT', 'subchain0']])
  // A real keyword still ends at the identifier boundary when followed by a delimiter.
  assert.deepEqual(body('true.foo'), [['TRUE', 'true'], ['DOT', '.'], ['IDENT', 'foo']])
})

test('literals and look-alikes in one stream keep their own token types', () => {
  assert.deepEqual(body('true false null none True shaders'), [
    ['TRUE', 'true'], ['FALSE', 'false'], ['IDENT', 'null'],
    ['IDENT', 'none'], ['IDENT', 'True'], ['IDENT', 'shaders'],
  ])
})
