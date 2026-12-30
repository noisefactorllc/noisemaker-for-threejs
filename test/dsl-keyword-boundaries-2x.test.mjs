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

test('a keyword token spans exactly its own code units and stops at the boundary', () => {
  // Maximal munch must end on the last identifier char: never one code unit short
  // (which would split `letx`) and never one past it (which would eat the next token).
  const separators = ['{', '}', '(', ')', ',', ':', '.', ';', '=', '+', '-', '*', '/', '[', ']']
  for (const [lexeme, type] of KEYWORDS) {
    const [tok, eof] = core.lex(lexeme)
    assert.deepEqual(tok.position, { line: 1, column: 1, start: 0, end: lexeme.length }, `${lexeme} span`)
    assert.equal(eof.type, 'EOF')
    assert.equal(eof.position.start, lexeme.length, `${lexeme} EOF start`)
    for (const sep of separators) {
      const [head, next] = core.lex(`${lexeme}${sep}x`)
      assert.deepEqual([head.type, head.lexeme, head.position.end], [type, lexeme, lexeme.length], `${lexeme}${sep}x head`)
      assert.deepEqual([next.lexeme, next.position.start, next.col], [sep, lexeme.length, lexeme.length + 1], `${lexeme}${sep}x next`)
    }
  }
})

test('non-ASCII neighbours are L001 at the offending code unit, never an IDENT tail', () => {
  // §1.4 parity hazard: `isLetter` is ASCII-only, so a Unicode letter directly
  // after a keyword is "anything else", not part of a longer identifier.
  const cases = [['let\u00e9', 3], ['true\u00fc', 4], ['l\u0435t', 1], ['tr\u03c5e', 2], ['\uff4c\uff45\uff54', 0], ['if\u043b', 2]]
  for (const [src, index] of cases) {
    assert.throws(() => core.lex(src), err => {
      assert.equal(err.diagnostic.code, 'L001', src)
      assert.deepEqual(err.diagnostic.location, { line: 1, column: index + 1 }, src)
      assert.deepEqual(err.diagnostic.span, { start: index, end: index + 1 }, src)
      return true
    }, `expected L001 for ${JSON.stringify(src)}`)
  }
  // A Unicode letter cannot start an identifier either.
  for (const src of ['\u00e9', '\u0435', '\uff45']) {
    assert.throws(() => core.lex(src), /Unexpected character/, JSON.stringify(src))
  }
})

test('empty and whitespace-only sources lex to one zero-width EOF at 1:1', () => {
  assert.deepEqual(tokens(''), [['EOF', '']])
  const [eof] = core.lex('')
  assert.deepEqual([eof.lexeme, eof.line, eof.col, eof.position], ['', 1, 1, { line: 1, column: 1, start: 0, end: 0 }])
  // Rule 1: space, \t and \r are plain whitespace — only \n advances the line.
  for (const blank of [' ', '\t', '\r', ' \t\r']) {
    const stream = core.lex(blank)
    assert.deepEqual(stream.map(t => t.type), ['EOF'], JSON.stringify(blank))
    assert.deepEqual([stream[0].line, stream[0].col], [1, blank.length + 1], JSON.stringify(blank))
  }
  assert.deepEqual(core.lex('let\r').map(t => [t.type, t.line, t.col]),
    [['LET', 1, 1], ['EOF', 1, 5]])
})

test('Object.prototype member names are IDENT and bind as ordinary names', () => {
  // The keyword lookup must be an own-key test: these names are real identifiers,
  // and a prototype lookup would also poison the let-binding environment.
  for (const name of ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__', 'prototype']) {
    assert.deepEqual(body(name), [['IDENT', name]], `${name} must be IDENT`)
    const src = ['search synth', `let ${name} = 33`, `noise(loopScale: ${name}).write(o0)`].join('\n')
    const result = core.compile(src)
    assert.deepEqual(result.diagnostics ?? [], [], name)
    const step = result.plans[0].chain.find(s => s.op === 'synth.noise')
    assert.equal(step.args.loopScale._varRef, name, `${name} varRef`)
    assert.equal(step.args.loopScale.value, 33, `${name} must resolve to its own binding, not a prototype member`)
  }
})

test('identifiers built on a keyword’s trailing digits stay whole', () => {
  // `write3d` is the only keyword ending in a digit, so `write3…` is the case a
  // prefix-only boundary check would wrongly split.
  for (const lexeme of ['write3', 'write33d', 'write3d2', 'write_3d']) {
    const stream = core.lex(lexeme)
    assert.deepEqual(stream.map(t => [t.type, t.lexeme]), [['IDENT', lexeme], ['EOF', '']], lexeme)
  }
})

test('mixed-case flips of every keyword are IDENT whatever letters are flipped', () => {
  for (const [lexeme] of KEYWORDS) {
    const chars = [...lexeme]
    const variants = [...new Set([
      chars.map((c, i) => (i % 2 === 1 ? c.toUpperCase() : c)).join(''),
      chars.slice(0, -1).join('') + chars[chars.length - 1].toUpperCase(),
      chars[0].toUpperCase() + chars.slice(1).join(''),
    ])].filter(v => v !== lexeme)
    assert.ok(variants.length > 0, `${lexeme} needs at least one off-cased spelling`)
    for (const variant of variants) {
      assert.deepEqual(body(variant), [['IDENT', variant]], `${variant} must be IDENT, not a keyword`)
    }
  }
})

test('a keyword stays a keyword inside a dotted member path, and only the enum lookup rejects it', () => {
  assert.deepEqual(body('noise.true'), [['IDENT', 'noise'], ['DOT', '.'], ['TRUE', 'true']])
  const result = core.compile(['search synth', 'noise(loopScale: noise.true).write(o0)'].join('\n'))
  // The lexer boundary does not split `noise.true`; the failure is a resolver diagnostic.
  assert.deepEqual(result.diagnostics.map(d => [d.code, d.identifier]), [['S001', 'noise.true']])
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
