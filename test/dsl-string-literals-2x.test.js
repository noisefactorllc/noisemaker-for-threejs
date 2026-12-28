// Escaped quotes, escaped backslashes and unterminated-literal diagnostics for the
// stable 2.x DSL lexer, with the triple-quoted form included.
//
// Ground truth: reference/01-dsl-frontend.md §1.4 rules 15 and 16 —
//   * rule 16: a `"…"` or `'…'` literal runs to the matching quote and a backslash
//     consumes TWO characters (`\\` + next), so `\"`, `\'`, `\\` and `\<LF>` all stay
//     inside the literal and are NOT decoded (the raw bytes reach the STRING lexeme).
//     An unescaped LF, or EOF, before the closer raises L002 "Unterminated string
//     literal" at the OPENING quote, spanning to that newline/EOF.
//   * rule 15: `"""…"""` is scanned before single quotes, tracks newlines, processes no
//     escapes, emits the delimiters-stripped content and fixes the column up with
//     `col = lastLine.length + 4`. EOF before the closer raises L002 with the
//     "Unterminated triple-quoted string" message, again at the opening `"""`.
// Because `\r` is an ordinary column character (§1.4 rule 1), only the LF of a CRLF stops a
// literal, and a preceding backslash changes where the scan resumes: `\` + `\r` consumes the
// CR as the escaped character, so the following bare LF ends the literal and the reported
// span is one byte longer than for a bare `\r\n`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

const BS = '\\'
const Q = '"'
const SQ = "'"

globalThis.HTMLElement = class {}
globalThis.customElements = { define() {}, get() {}, whenDefined() { return Promise.resolve() } }
globalThis.window = globalThis
globalThis.document = {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}
const core = await import(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
await bootCore(core)
const choices = {}
for (const [ns, name] of [['synth', 'noise'], ['filter', 'text']]) {
  const { default: inst } = await import(`../export-kit/engine/effects/${ns}/${name}.js`)
  await registerEffectInstance(core, ns, name, inst, choices)
}
await finalizeEnums(core, choices)

const tokens = (src) => core.lex(src).map(t => [t.type, t.lexeme, t.line, t.col])
const lexError = (src) => {
  try { core.lex(src); return null } catch (err) { return err }
}
const report = (src) => {
  const err = lexError(src)
  assert.ok(err, `expected a diagnostic for ${JSON.stringify(src)}`)
  assert.ok(err instanceof SyntaxError, `expected SyntaxError, got ${err && err.constructor.name}`)
  const { diagnostic } = err
  assert.equal(diagnostic.code, 'L002')
  assert.equal(diagnostic.stage, 'lexer')
  assert.equal(diagnostic.severity, 'error')
  return diagnostic
}

test('an escaped quote stays inside the literal, raw and undecoded, in both quote styles', () => {
  assert.deepEqual(tokens('x ' + Q + 'a' + BS + Q + 'b' + Q + ' y'), [
    ['IDENT', 'x', 1, 1],
    ['STRING', 'a' + BS + Q + 'b', 1, 3],
    ['IDENT', 'y', 1, 10],
    ['EOF', '', 1, 11],
  ])
  // `\'` inside a double-quoted literal and `\"` inside a single-quoted one are ordinary
  // two-character escapes: neither closes the literal, and both keep their backslash.
  assert.deepEqual(tokens(Q + 'a' + BS + SQ + 'b' + Q), [['STRING', 'a' + BS + SQ + 'b', 1, 1], ['EOF', '', 1, 7]])
  assert.deepEqual(tokens(SQ + 'a' + BS + Q + 'b' + SQ), [['STRING', 'a' + BS + Q + 'b', 1, 1], ['EOF', '', 1, 7]])
  assert.deepEqual(tokens(SQ + 'a' + BS + SQ + 'b' + SQ), [['STRING', 'a' + BS + SQ + 'b', 1, 1], ['EOF', '', 1, 7]])
  // `\\` consumes exactly two characters, so the closing quote is not swallowed.
  assert.deepEqual(tokens(Q + 'a' + BS + BS + Q + ' y'),
    [['STRING', 'a' + BS + BS, 1, 1], ['IDENT', 'y', 1, 7], ['EOF', '', 1, 8]])
  // An escape is never decoded: `\n` stays backslash + 'n', not a line feed.
  assert.equal(tokens(Q + 'a' + BS + 'n' + Q)[0][1], 'a' + BS + 'n')
  // Empty literals emit an empty STRING and no diagnostic.
  assert.deepEqual(tokens(Q + Q), [['STRING', '', 1, 1], ['EOF', '', 1, 3]])
  assert.deepEqual(tokens(SQ + SQ), [['STRING', '', 1, 1], ['EOF', '', 1, 3]])
  assert.equal(lexError(Q + Q), null)
})

test('an escaped LF continues the literal and advances the line counter', () => {
  assert.deepEqual(tokens('y ' + Q + BS + '\n' + Q),
    [['IDENT', 'y', 1, 1], ['STRING', BS + '\n', 1, 3], ['EOF', '', 2, 2]])
  assert.deepEqual(tokens(Q + 'a' + BS + '\n' + 'b' + Q + ' y'),
    [['STRING', 'a' + BS + '\n' + 'b', 1, 1], ['IDENT', 'y', 2, 4], ['EOF', '', 2, 5]])
  assert.deepEqual(tokens(Q + 'a' + BS + '\n' + 'b' + Q + ' y\nz'),
    [['STRING', 'a' + BS + '\n' + 'b', 1, 1], ['IDENT', 'y', 2, 4], ['IDENT', 'z', 3, 1], ['EOF', '', 3, 2]])
  // A continuation does not license the next newline: the first bare LF still ends it.
  const reLF = 'x ' + Q + 'a' + BS + '\n' + 'b\r' + 'c\ndef' + Q
  const diag = report(reLF)
  assert.deepEqual(diag.location, { line: 1, column: 3 })
  assert.deepEqual(diag.span, { start: 2, end: reLF.indexOf('\n', 6) })
})

test('a lone CR is ordinary content, and `\\`+CR is a two-character escape with no line bump', () => {
  assert.deepEqual(tokens(Q + 'abc\rdef' + Q + ' y'),
    [['STRING', 'abc\rdef', 1, 1], ['IDENT', 'y', 1, 11], ['EOF', '', 1, 12]])
  // The escape binds the CR only, so the literal simply continues past it on line 1.
  assert.deepEqual(tokens(Q + 'abc' + BS + '\r' + 'def' + Q),
    [['STRING', 'abc' + BS + '\r' + 'def', 1, 1], ['EOF', '', 1, 11]])
})

test('CRLF ends a literal at its LF; a backslash before it makes the CR the escaped character', () => {
  // Bare `\r\n`: only `\n` stops the scan, so the CR is content and the span ends at the LF.
  const bare = Q + 'abc\r\ndef' + Q
  const bareDiag = report(bare)
  assert.deepEqual(bareDiag.location, { line: 1, column: 1 })
  assert.deepEqual(bareDiag.span, { start: 0, end: 5 })
  assert.equal(bare.indexOf('\r'), 4)
  assert.equal(bareDiag.span.end, bare.indexOf('\n'))
  assert.equal(bareDiag.message, 'Unterminated string literal at line 1 col 1')
  // `\` + `\r\n`: the escape consumes BS and the CR, so scanning resumes on the LF and the
  // span ends there — one byte later than the CR, with no line bump for either byte.
  const escaped = Q + 'abc' + BS + '\r\ndef' + Q
  const escDiag = report(escaped)
  assert.deepEqual(escDiag.location, { line: 1, column: 1 })
  assert.deepEqual(escDiag.span, { start: 0, end: 6 })
  assert.equal(escaped.indexOf('\r'), 5)
  assert.equal(escaped.indexOf('\n'), 6)
  assert.equal(escDiag.span.end, escaped.indexOf('\n'))
  assert.equal(escDiag.span.end, bareDiag.span.end + 1)
  assert.equal(escDiag.message, 'Unterminated string literal at line 1 col 1')
  // After the CRLF the rest of the line is ordinary content again, so a later closer is
  // never reached: still one L002 at the opening quote.
  const later = Q + 'a' + BS + '\n' + 'b\r' + '\n' + 'c' + Q
  assert.deepEqual(report(later).span, { start: 0, end: later.indexOf('\n', 6) })
})

test('an unescaped LF raises L002 at the opening quote with a span to that newline', () => {
  const lf = 'x\n  ' + Q + 'abc\ndef' + Q
  const diag = report(lf)
  assert.deepEqual(diag.location, { line: 2, column: 3 })
  assert.deepEqual(diag.span, { start: 4, end: 8 })
  assert.equal(diag.span.end, lf.indexOf('\n', 4))
  assert.equal(diag.message, 'Unterminated string literal at line 2 col 3')
  // The same rule holds for a single-quoted literal deeper in the source.
  assert.deepEqual(report('\n\n ' + SQ + 'x').location, { line: 3, column: 2 })
  assert.deepEqual(report('\n\n ' + SQ + 'x').span, { start: 3, end: 5 })
})

test('EOF inside a quoted literal reports the opening quote, including after a dangling escape', () => {
  const eof = 'noise(text: ' + Q + 'abc'
  const diag = report(eof)
  assert.deepEqual(diag.location, { line: 1, column: 13 })
  assert.deepEqual(diag.span, { start: 12, end: eof.length })
  assert.equal(diag.message, 'Unterminated string literal at line 1 col 13')
  // A trailing `\` swallows nothing: still an unterminated literal, never a token or crash.
  assert.deepEqual(report('x(text: ' + Q + 'end' + BS).location, { line: 1, column: 9 })
  // An escaped closing quote is an escape, so the literal is simply unterminated.
  const escaped = Q + 'a' + BS + Q
  const escDiag = report(escaped)
  assert.deepEqual(escDiag.location, { line: 1, column: 1 })
  assert.deepEqual(escDiag.span, { start: 0, end: escaped.length })
})

test('a triple-quoted literal keeps multiline content verbatim and fixes the column', () => {
  assert.deepEqual(tokens('x """a\nb""" y'),
    [['IDENT', 'x', 1, 1], ['STRING', 'a\nb', 1, 3], ['IDENT', 'y', 2, 6], ['EOF', '', 2, 7]])
  assert.deepEqual(tokens('"""ab""" z'),
    [['STRING', 'ab', 1, 1], ['IDENT', 'z', 1, 10], ['EOF', '', 1, 11]])
  // `col = lastLine.length + 4` on the final content line ('d' -> col 5, then the space).
  assert.deepEqual(tokens('"""a\nbc\nd""" z'),
    [['STRING', 'a\nbc\nd', 1, 1], ['IDENT', 'z', 3, 6], ['EOF', '', 3, 7]])
  assert.deepEqual(tokens('"""\n\n""" z'),
    [['STRING', '\n\n', 1, 1], ['IDENT', 'z', 3, 5], ['EOF', '', 3, 6]])
  assert.deepEqual(tokens('""""""'), [['STRING', '', 1, 1], ['EOF', '', 1, 7]])
  // Escapes are not processed at all: a backslash is literal content, so the `"""` that
  // follows it closes the literal normally.
  assert.deepEqual(tokens('"""a' + BS + '"""'), [['STRING', 'a' + BS, 1, 1], ['EOF', '', 1, 9]])
  assert.deepEqual(tokens('"""a' + BS + Q + 'b"""'), [['STRING', 'a' + BS + Q + 'b', 1, 1], ['EOF', '', 1, 11]])
})

test('an unterminated triple-quoted literal is L002 at the opener with the triple message', () => {
  const diag = report('x """abc\ndef')
  assert.equal(diag.message, 'Unterminated triple-quoted string at line 1 col 3')
  assert.deepEqual(diag.location, { line: 1, column: 3 })
  assert.deepEqual(diag.span, { start: 2, end: 12 })
  // Two of the three closing quotes are not a closer.
  const two = report('x """abc""')
  assert.deepEqual(two.location, { line: 1, column: 3 })
  assert.deepEqual(two.span, { start: 2, end: 10 })
  // An odd quote run: the first `"""` opens, and the remaining `""` cannot close it.
  assert.deepEqual(report('"""""').span, { start: 0, end: 5 })
  // Indented opener on a later line, and an opener inside an argument list.
  assert.deepEqual(report('a\n  """x').location, { line: 2, column: 3 })
  assert.deepEqual(report('a\n  """x').span, { start: 4, end: 8 })
  assert.deepEqual(report('noise(text: """x').location, { line: 1, column: 13 })
})

test('formatDslError puts one caret under the opening quotes for both literal shapes', () => {
  for (const [src, line, column] of [['x """abc\ndef', 1, 3], ['a\n  ' + Q + 'ab\nc' + Q, 2, 3],
    [Q + 'abc' + BS + '\r\ndef' + Q, 1, 1]]) {
    const err = lexError(src)
    assert.ok(err, JSON.stringify(src))
    const out = core.formatDslError(src, err)
    assert.ok(out.includes(`  --> line ${line}, column ${column}`), out)
    const carets = out.split('\n').filter(l => l.includes('^--'))
    assert.equal(carets.length, 1, out)
    assert.equal(carets[0].indexOf('^'), `  ${line} | `.length + column - 1, out)
  }
})
