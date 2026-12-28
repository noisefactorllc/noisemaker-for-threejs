// Surface-reference boundaries, identifier shape and unexpected-character lexing in the 2.x DSL.
//
// Canonical contract: reference/01-dsl-frontend.md §1.4 rules 4-10 (surface refs), 18 (identifier
// shape) and 19 (catch-all), as implemented by the shipped 2.x engine lexer: a ref rule fires on
// "prefix-letters + immediate digit", consumes the whole digit run greedily, and is then ABANDONED
// (falling through to rule 18) if the very next char is `[A-Za-z0-9_]` — so `o0a` and `o0_foo` are
// one IDENT, never OUTPUT_REF + suffix. Only OUTPUT_REF is range-checked (o0-o7, L004), and that
// check is skipped when the ref sits directly after a DOT (member path segment); the check compares
// the full digit-run lexeme, so `o08` is L004 while `o8_custom` is a plain IDENT. Rules 4-10 and 18
// are lowercase-only by construction, so "O0"/"S0"/"Vol0" and every off-casing of a keyword is an
// IDENT. Rule 19 reports the exact offending line/column/span.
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

const lex = src => core.lex(src)
const tokens = src => lex(src).map(t => [t.type, t.lexeme])
const body = src => tokens(src).slice(0, -1) // drop the trailing EOF
const lexError = (src) => {
  try { lex(src); return null } catch (err) { return err }
}

// prefix, digit-bearing family head length, token type
const FAMILIES = [
  ['o', 'OUTPUT_REF'], ['s', 'SOURCE_REF'], ['vol', 'VOL_REF'], ['geo', 'GEO_REF'],
  ['xyz', 'XYZ_REF'], ['vel', 'VEL_REF'], ['rgba', 'RGBA_REF'], ['mesh', 'MESH_REF'],
]

test('every surface family lexes prefix+digit 0-7 to its own ref type', () => {
  for (const [prefix, type] of FAMILIES) {
    for (let d = 0; d <= 7; d++) {
      const lexeme = `${prefix}${d}`
      assert.deepEqual(body(lexeme), [[type, lexeme]], `${lexeme} must lex as ${type}`)
      // The lexeme is never split: no IDENT prefix, no trailing NUMBER.
      assert.deepEqual(body(`${lexeme} x`), [[type, lexeme], ['IDENT', 'x']], `${lexeme} before an identifier`)
      assert.deepEqual(body(`x ${lexeme}`), [['IDENT', 'x'], [type, lexeme]], `${lexeme} after an identifier`)
    }
  }
})

test('a ref is suppressed by any following [A-Za-z0-9_], so prefix-digit-word is one IDENT', () => {
  const cases = ['o0_foo', 'o0a', 's1_copy', 'vol0_tmp', 'geo1x', 'xyz0_pos', 'vel2_in', 'rgba0_bg', 'mesh0_hi']
  for (const lexeme of cases) {
    assert.deepEqual(body(lexeme), [['IDENT', lexeme]], `${lexeme} must be one IDENT`)
  }
  // No prefix of the word leaks a ref token: the stream is exactly one IDENT.
  assert.deepEqual(body('o0_foo o0a s1_copy vol0_tmp geo1x xyz0_pos vel2_in rgba0_bg mesh0_hi'),
    cases.map(lexeme => ['IDENT', lexeme]))
})

test('the boundary holds for every family, every digit and every trailing word char', () => {
  // A same-length ref and the word that follows it must behave differently in one stream.
  const words = ['x', 'X', '_', 'a1', 'Z9', '_tmp', '_0']
  for (const [prefix, type] of FAMILIES) {
    for (let d = 0; d <= 7; d++) {
      const ref = `${prefix}${d}`
      for (const suffix of words) {
        const word = ref + suffix
        assert.deepEqual(body(word), [['IDENT', word]], `${word} must be one IDENT, not ${type}`)
      }
      const stream = [ref, ...words.map(s => ref + s)]
      assert.deepEqual(body(stream.join(' ')), [[type, ref], ...words.map(s => ['IDENT', ref + s])],
        `${prefix}${d} ref/word stream`)
    }
  }
  // A trailing DIGIT is swallowed by the ref rule itself, so it is a longer ref lexeme, not a word:
  // for o*/s* the digit run is the ref, and only o* is range-checked.
  assert.deepEqual(body('vol09'), [['VOL_REF', 'vol09']])
  assert.deepEqual(body('mesh09'), [['MESH_REF', 'mesh09']])
  assert.deepEqual(body('s09'), [['SOURCE_REF', 's09']])
  // A trailing DIGIT is swallowed by the ref rule itself (greedy digits), never left as a NUMBER.
  assert.deepEqual(body('vol07'), [['VOL_REF', 'vol07']])
  assert.deepEqual(body('s07'), [['SOURCE_REF', 's07']])
  // Any number of digits is consumed; only o* is range-checked, so long runs stay whole lexemes.
  for (const [word, type] of [['s123', 'SOURCE_REF'], ['vol123', 'VOL_REF'], ['geo123', 'GEO_REF'],
    ['xyz123', 'XYZ_REF'], ['vel123', 'VEL_REF'], ['rgba12345', 'RGBA_REF'], ['mesh1234', 'MESH_REF']]) {
    assert.deepEqual(body(word), [[type, word]], `${word} must lex whole as ${type}`)
  }
})

test('out-of-range output refs raise L004 alone; source and 3d refs are never range-checked', () => {
  for (const lexeme of ['o8', 'o9', 'o10', 'o12', 'o08']) {
    const err = lexError(lexeme)
    assert.ok(err instanceof SyntaxError, `${lexeme} must throw, got ${err && err.constructor.name}`)
    assert.equal(err.diagnostic.code, 'L004', lexeme)
    assert.equal(err.diagnostic.stage, 'lexer', lexeme)
    assert.equal(err.diagnostic.severity, 'error', lexeme)
    assert.deepEqual(err.diagnostic.location, { line: 1, column: 1 }, lexeme)
    assert.deepEqual(err.diagnostic.span, { start: 0, end: lexeme.length }, lexeme)
    assert.match(err.diagnostic.message, /out of range/, lexeme)
    // The report is about the whole ref lexeme, and nothing else was emitted first.
    assert.ok(err.diagnostic.message.includes(`'${lexeme}'`), err.diagnostic.message)
  }
  // Column follows the ref, not line 1 col 1.
  assert.deepEqual(lexError('  o8').diagnostic.location, { line: 1, column: 3 })
  // After a preceding token, and on a later line, location and span still track the ref itself.
  assert.deepEqual(lexError('a o8').diagnostic.location, { line: 1, column: 3 })
  assert.deepEqual(lexError('a o0 o10').diagnostic.location, { line: 1, column: 6 })
  assert.deepEqual(lexError('a o0 o10').diagnostic.span, { start: 5, end: 8 })
  assert.deepEqual(lexError('o0\no8').diagnostic.location, { line: 2, column: 1 })
  assert.deepEqual(lexError('o0\no8').diagnostic.span, { start: 3, end: 5 })
  // Only OUTPUT_REF carries the range check: the same digits on other families still lex.
  for (const [prefix, type] of FAMILIES.slice(1)) {
    for (const d of [8, 9]) {
      assert.deepEqual(body(`${prefix}${d}`), [[type, `${prefix}${d}`]], `${prefix}${d}`)
    }
  }
})

test('a word starting with an out-of-range output prefix is IDENT, not L004', () => {
  for (const lexeme of ['o8_custom', 'o8x', 'o9_tmp', 'o10_a', 'o12b']) {
    assert.deepEqual(body(lexeme), [['IDENT', lexeme]], `${lexeme} must be one IDENT`)
  }
  assert.equal(lexError('o8_custom'), null)
})

test('an output ref used as a member segment after DOT is never range-checked', () => {
  for (const src of ['a.o8', 'a .o8', 'a.o8.o9']) {
    assert.equal(lexError(src), null, src)
    assert.deepEqual(body(src).filter(([type]) => type === 'OUTPUT_REF').map(([, lexeme]) => lexeme),
      src.split('.').filter(part => /^o\d+$/.test(part.trim())).map(part => part.trim()), src)
  }
  // Standalone it still raises: the suppression is positional, not global.
  assert.equal(lexError('o8').diagnostic.code, 'L004')
  // And a DOT with a comment between does not count as adjacent, so L004 still fires.
  assert.equal(lexError('a./*c*/o8').diagnostic.code, 'L004')
  // compile() of a member path with .o8 raises no L004 (the diagnostics it does raise are effect ones).
  const diags = core.compile('search synth\nsolid(0.5).write(o0)\nsolid(disp.source.o8).write(o0)').diagnostics
  assert.equal(diags.filter(d => d.code === 'L004').length, 0, JSON.stringify(diags))
})

test('underscore-leading and uppercase-initial tokens are IDENT; refs and keywords are lowercase-only', () => {
  for (const lexeme of ['_', '_a', '_0', 'O0', 'S0', 'Vol0', 'Geo1', 'Xyz0', 'Vel0', 'Rgba0', 'Mesh0',
    'Let', 'True', 'Render', 'O8', 'TRUE', 'Search']) {
    assert.deepEqual(body(lexeme), [['IDENT', lexeme]], `${lexeme} must be IDENT`)
    assert.equal(lexError(lexeme), null, lexeme)
  }
  // An underscore stays inside the identifier, so it also breaks a ref or keyword prefix.
  for (const lexeme of ['o_0', 's_0', 'vol_0', 'mesh_0', 'rgba_0', 'let_0', 'true_0']) {
    assert.deepEqual(body(lexeme), [['IDENT', lexeme]], `${lexeme} must be IDENT`)
  }
  // Bare prefixes with no digit are plain identifiers, never refs.
  for (const lexeme of ['o', 's', 'vol', 'geo', 'xyz', 'vel', 'rgba', 'mesh']) {
    assert.deepEqual(body(lexeme), [['IDENT', lexeme]], `${lexeme} must be IDENT`)
  }
})

test('unexpected ASCII symbols raise L001 with the offending line, column and span', () => {
  const cases = [
    ['@', 1, 1, 0], ['$', 1, 1, 0], ['~', 1, 1, 0],
    ['a @ b', 1, 3, 2], ['a\n  $ b', 2, 3, 4], ['a ~ b', 1, 3, 2],
    ['o0 @', 1, 4, 3], ['a\t~', 1, 3, 2],
    ['a\r\nb$', 2, 2, 4], ['let x = @', 1, 9, 8],
    ['\n\n@', 3, 1, 2], ['o0\r\n@', 2, 1, 4],
  ]
  for (const [src, line, column, start] of cases) {
    const char = src[start]
    const err = lexError(src)
    assert.ok(err instanceof SyntaxError, `${JSON.stringify(src)} must throw`)
    assert.equal(err.diagnostic.code, 'L001', JSON.stringify(src))
    assert.equal(err.diagnostic.stage, 'lexer', JSON.stringify(src))
    assert.equal(err.diagnostic.severity, 'error', JSON.stringify(src))
    assert.deepEqual(err.diagnostic.location, { line, column }, JSON.stringify(src))
    assert.equal(err.diagnostic.message, `Unexpected character '${char}' at line ${line} col ${column}`,
      JSON.stringify(src))
    // The span covers exactly the single offending character, at its absolute offset.
    assert.deepEqual(err.diagnostic.span, { start, end: start + 1 }, JSON.stringify(src))
  }
})

test('non-ASCII characters outside strings/comments raise L001 at their own column', () => {
  for (const [src, line, column, char] of [
    ['€', 1, 1, '€'], ['é', 1, 1, 'é'], ['a € b', 1, 3, '€'],
    ['a\n  é', 2, 3, 'é'], ['o0·x', 1, 3, '·'], ['o0é', 1, 3, 'é'],
  ]) {
    const err = lexError(src)
    assert.ok(err instanceof SyntaxError, JSON.stringify(src))
    assert.equal(err.diagnostic.code, 'L001', JSON.stringify(src))
    assert.deepEqual(err.diagnostic.location, { line, column }, JSON.stringify(src))
    assert.equal(err.diagnostic.message, `Unexpected character '${char}' at line ${line} col ${column}`)
  }
  // `o0é` lexes the ref first, then trips on the non-ASCII char: refs stop at ASCII word chars,
  // and a non-ASCII char ends the ref without being part of it.
  assert.equal(lexError('o0é').diagnostic.code, 'L001')
  assert.deepEqual(lexError('o0é').diagnostic.location, { line: 1, column: 3 })
})

test('L001 symbols inside strings and comments are literal text, not diagnostics', () => {
  for (const src of [`solid('@ $ ~ €').write(o0)`, 'solid(0.5).write(o0) /* @ $ ~ € */',
    'solid(0.5).write(o0) // @ $ ~ €', `solid("é").write(o0)`]) {
    assert.equal(lexError(src), null, src)
    assert.equal(lex(src).filter(t => t.type === 'STRING' || t.type === 'COMMENT').length, 1, src)
  }
})
