// DSL line-break and diagnostic-position semantics for the stable 2.x lexer.
//
// Ground truth is the Noisemaker 2.x front end (reference/01-dsl-frontend.md §1.2/§1.4,
// noisemaker shaders `lang/lexer.js`): `\n` advances `line` and resets `col=1`, while `\r`
// is skipped as a single column character. CR-only is NOT a line break, so `a\rb` puts `b`
// at line 1 column 3 and a `//` comment runs to the next `\n`, not to the next `\r`.
import test from 'node:test'
import assert from 'node:assert/strict'

const CORE = new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url)
globalThis.HTMLElement = class {}
globalThis.customElements = { define() {}, get() {}, whenDefined() { return Promise.resolve() } }
globalThis.window = globalThis
globalThis.document = {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}
const { bootCore, finalizeEnums, registerEffectInstance } = await import('../src/effects/register-effect.js')
const core = await import(CORE)
await bootCore(core)
const choices = {}
for (const [ns, name] of [['synth', 'noise'], ['mixer', 'blendMode']]) {
  const { default: inst } = await import(`../export-kit/engine/effects/${ns}/${name}.js`)
  await registerEffectInstance(core, ns, name, inst, choices)
}
await finalizeEnums(core, choices)

const tokens = (src) => core.lex(src).map(t => ({ type: t.type, lexeme: t.lexeme, line: t.line, col: t.col }))
const at = (src, i) => `${tokens(src)[i].line}:${tokens(src)[i].col}`
const lexError = (src) => {
  try { core.lex(src); return null } catch (err) { return { code: err.diagnostic?.code, location: err.diagnostic?.location } }
}
const program = (body, eol = '\n') => ['search synth', 'seed 7', ...body, 'render(o0)'].join(eol)
const diags = (body, eol) => (core.compile(program(body, eol)).diagnostics ?? [])
  .map(d => `${d.code}@${d.location.line}:${d.location.column}`)

test('LF advances the line; token positions are 1-based', () => {
  assert.deepEqual(tokens('a\nb').map(t => [t.type, t.line, t.col]),
    [['IDENT', 1, 1], ['IDENT', 2, 1], ['EOF', 2, 2]])
  // Two LFs skip a line: line 3, column 1.
  assert.equal(at('a\n\nb', 1), '3:1')
})

test('CRLF consumes to the same line/column as LF and compiles cleanly', () => {
  assert.equal(at('a\r\nb', 1), '2:1')
  assert.deepEqual(
    tokens('a\r\nb').map(t => [t.type, t.line, t.col]),
    tokens('a\nb').map(t => [t.type, t.line, t.col]))
  assert.equal(at('\r\r\na', 0), '2:1')

  const body = ['noise()', '.write(o0)']
  assert.deepEqual(diags(body, '\n'), [])
  assert.deepEqual(diags(body, '\r\n'), [])
})

test('CRLF error positions match LF error positions', () => {
  // '@' is the 5th line of the program (search, seed, noise(), write, @) in both encodings.
  const bad = ['noise()', '.write(o0)', '@']
  assert.equal(lexError(program(bad, '\n')).code, 'L001')
  assert.deepEqual(lexError(program(bad, '\n')).location, { line: 5, column: 1 })
  assert.deepEqual(lexError(program(bad, '\r\n')), lexError(program(bad, '\n')))

  // A validator diagnostic on line 4 stays on line 4 with CRLF.
  const unknown = ['noise()', '.bogus()', '.write(o0)']
  assert.deepEqual(diags(unknown, '\n'), ['S001@4:2'])
  assert.deepEqual(diags(unknown, '\r\n'), ['S001@4:2'])
})

test('CR is a single column character, not a line break', () => {
  // 'a\rb': b is at line 1 column 3 (not line 2 column 1).
  assert.deepEqual(tokens('a\rb').map(t => [t.type, t.line, t.col]),
    [['IDENT', 1, 1], ['IDENT', 1, 3], ['EOF', 1, 4]])
  // Mixed space/tab/CR each advance one column.
  assert.equal(at('a \t\r b', 1), '1:6')
})

test('// comments consume up to LF, so a lone CR is part of the comment', () => {
  const cr = tokens('//x\ra\nb')
  assert.equal(cr[0].type, 'COMMENT')
  assert.equal(cr[0].lexeme, '//x\ra')
  assert.deepEqual([cr[1].type, cr[1].line, cr[1].col], ['IDENT', 2, 1])

  const crlf = tokens('//x\r\na')
  assert.equal(crlf[0].lexeme, '//x\r')
  assert.deepEqual([crlf[1].type, crlf[1].line, crlf[1].col], ['IDENT', 2, 1])

  const multi = tokens('// c\r\n// d\r\na')
  assert.deepEqual(multi.map(t => [t.type, t.line, t.col]),
    [['COMMENT', 1, 1], ['COMMENT', 2, 1], ['IDENT', 3, 1], ['EOF', 3, 2]])
})

test('block comments track LF only; a lone CR inside stays on the line', () => {
  assert.equal(at('/* x\r\n */ a', 1), '2:5')
  assert.equal(at('/* x\r */ a\nb', 1), '1:10')
  assert.equal(at('/* x\r */ a\nb', 2), '2:1')
})

test('CRLF inside an arrow function body does not corrupt later positions', () => {
  const lf = 'let f = ()=> (a\n + b)\no1'
  const crlf = 'let f = ()=> (a\r\n + b)\no1'
  assert.equal(tokens(lf).find(t => t.type === 'FUNC').col, 9)
  assert.equal(tokens(crlf).find(t => t.type === 'FUNC').col, 9)
  assert.equal(tokens(lf).find(t => t.type === 'OUTPUT_REF').line, 3)
  assert.equal(tokens(crlf).find(t => t.type === 'OUTPUT_REF').line, 3)
  // Same token kind/line/column sequence in both encodings; only the FUNC lexeme,
  // which is raw source, differs by its newline sequence.
  assert.deepEqual(
    tokens(crlf).map(t => [t.type, t.line, t.col]),
    tokens(lf).map(t => [t.type, t.line, t.col]))
  assert.notEqual(tokens(crlf)[3].lexeme, tokens(lf)[3].lexeme)
  assert.equal(tokens(crlf)[3].lexeme.replace(/\r\n/g, '\n'), tokens(lf)[3].lexeme)
})

test('an escaped CRLF is not a legal single-quoted string escape', () => {
  // `"a\<CR><LF>b"` stops at the LF: the lexer reports Unterminated string literal at the
  // opening quote (line 1, column 9) instead of silently advancing past it. No stray tokens
  // are produced and later positions are never reached, so nothing downstream is corrupted.
  const escCrlf = lexError('let v = "a' + '\\' + '\r\n' + 'b"')
  assert.equal(escCrlf.code, 'L002')
  assert.deepEqual(escCrlf.location, { line: 1, column: 9 })

  // The same source closed on one line lexes as a STRING whose lexeme keeps the raw escape.
  const ok = tokens('let v = "' + '\\r\\n' + '"')
  assert.deepEqual(ok.find(t => t.type === 'STRING').lexeme, '\\r\\n')
})
