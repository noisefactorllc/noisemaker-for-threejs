// Reserved keyword and identifier boundaries in the stable 2.x DSL lexer.
//
// Canonical contract: reference/01-dsl-frontend.md §1.3 (RESERVED_KEYWORDS table)
// and §1.4 rule 18 — an identifier is `[A-Za-z_]` then `[A-Za-z0-9_]*`, scanned
// maximally; only the whole lexeme is looked up in RESERVED_KEYWORDS, and that
// lookup is exact (case-sensitive). So a keyword-prefixed identifier is one IDENT
// token, and a differently-cased spelling is never a keyword.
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

const tokens = src => core.lex(src).map(t => [t.type, t.lexeme])
const body = src => tokens(src).slice(0, -1) // drop the trailing EOF
const pairs = entries => entries.map(([lexeme, type]) => [type, lexeme])

// Exactly the §1.3 table, in table order.
const KEYWORDS = [
  ['let', 'LET'],
  ['render', 'RENDER'],
  ['write', 'WRITE'],
  ['write3d', 'WRITE3D'],
  ['true', 'TRUE'],
  ['false', 'FALSE'],
  ['if', 'IF'],
  ['elif', 'ELIF'],
  ['else', 'ELSE'],
  ['break', 'BREAK'],
  ['continue', 'CONTINUE'],
  ['return', 'RETURN'],
  ['search', 'SEARCH'],
  ['subchain', 'SUBCHAIN'],
]

test('each standalone reserved keyword is one keyword token, never IDENT', () => {
  for (const [lexeme, type] of KEYWORDS) {
    assert.deepEqual(body(lexeme), [[type, lexeme]], `${lexeme} must lex as ${type}`)
    // Surrounding whitespace and a following token do not change the type.
    assert.deepEqual(body(`${lexeme} x`), [[type, lexeme], ['IDENT', 'x']], `${lexeme} before an identifier`)
    assert.deepEqual(body(`x ${lexeme}`), [['IDENT', 'x'], [type, lexeme]], `${lexeme} after an identifier`)
  }
})

test('the whole keyword set lexes in one stream with one token per word', () => {
  const stream = KEYWORDS.map(([lexeme]) => lexeme).join(' ')
  assert.deepEqual(body(stream), pairs(KEYWORDS))
  // No keyword token is ever an empty or multi-word lexeme.
  for (const [type, lexeme] of body(stream)) {
    assert.ok(KEYWORDS.some(([word]) => word === lexeme), `${type} lexeme ${lexeme}`)
    assert.doesNotMatch(lexeme, /\s/)
  }
})

test('keyword-prefix identifiers lex as a single IDENT carrying the full lexeme', () => {
  const prefixed = ['trueValue', 'falsehood', 'searchPath', 'let_1', 'renderTarget', 'writeMode', 'if_cond', 'returnVal']
  for (const lexeme of prefixed) {
    assert.deepEqual(body(lexeme), [['IDENT', lexeme]], `${lexeme} must be one IDENT`)
    // Nothing is split off the front: the stream never starts with a keyword token.
    for (const [type] of body(lexeme)) assert.equal(type, 'IDENT', `${lexeme} produced ${type}`)
    // The boundary also holds next to real keywords on both sides.
    assert.deepEqual(body(`let ${lexeme} = 1`), [['LET', 'let'], ['IDENT', lexeme], ['EQUAL', '='], ['NUMBER', '1']])
    assert.deepEqual(body(`${lexeme} return`), [['IDENT', lexeme], ['RETURN', 'return']])
  }
})

test('every keyword doubled into a longer identifier stays one IDENT', () => {
  // Rule 18 is maximal-munch over [A-Za-z0-9_]*: an appended letter, digit or
  // underscore always defeats the keyword lookup.
  for (const [lexeme, type] of KEYWORDS) {
    for (const suffix of ['x', 'X', '0', '9', '_', '_x1']) {
      const long = lexeme + suffix
      assert.deepEqual(body(long), [['IDENT', long]], `${long} must be one IDENT, not ${type}`)
    }
  }
})

test('keyword lookup is exact and case-sensitive: other casings are IDENT', () => {
  for (const lexeme of ['TRUE', 'FALSE', 'True', 'Search', 'Let']) {
    assert.deepEqual(body(lexeme), [['IDENT', lexeme]], `${lexeme} must be IDENT`)
  }
  // Every keyword has all three off-casings rejected, and none leaks a keyword token.
  for (const [lexeme] of KEYWORDS) {
    const variants = [lexeme.toUpperCase(), lexeme[0].toUpperCase() + lexeme.slice(1), lexeme[0] + lexeme.slice(1).toUpperCase()]
    for (const variant of variants) {
      if (variant === lexeme) continue
      assert.deepEqual(body(variant), [['IDENT', variant]], `${variant} must be IDENT`)
    }
  }
})

test('keywords and prefixed identifiers keep distinct types in a mixed stream', () => {
  assert.deepEqual(body('true trueValue false falsehood let let_1 return returnVal'),
    [['TRUE', 'true'], ['IDENT', 'trueValue'], ['FALSE', 'false'], ['IDENT', 'falsehood'],
      ['LET', 'let'], ['IDENT', 'let_1'], ['RETURN', 'return'], ['IDENT', 'returnVal']])
})

test('a prefixed identifier is usable as a let name and keeps its lexeme in the plan', () => {
  const src = ['search synth', 'let trueValue = 33', 'noise(loopScale: trueValue).write(o0)'].join('\n')
  const result = core.compile(src)
  const step = result.plans[0].chain.find(s => s.op === 'synth.noise')
  assert.ok(step, 'synth.noise missing from plan')
  assert.deepEqual(result.diagnostics ?? [], [])
  // The binding is keyed by the whole identifier and resolves to its value.
  assert.equal(step.args.loopScale._varRef, 'trueValue')
  assert.equal(step.args.loopScale.value, 33)
})
