// String-escape and unterminated-string diagnostics for the stable 2.x DSL lexer.
//
// Ground truth: reference/01-dsl-frontend.md §1.4 rule 16 — a single/double quoted
// string consumes to the matching quote, a backslash consumes two characters, and an
// LF or EOF before the close raises L002 "Unterminated string literal" reported at the
// OPENING quote. Escapes are not decoded: the STRING lexeme keeps the raw bytes, and
// triple-quoted strings (rule 15) do not process escapes at all.
import test from 'node:test'
import assert from 'node:assert/strict'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

const BS = '\\'
const Q = '"'
const CORE = new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url)

globalThis.HTMLElement = class {}
globalThis.customElements = { define() {}, get() {}, whenDefined() { return Promise.resolve() } }
globalThis.window = globalThis
globalThis.document = {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}
const core = await import(CORE)
await bootCore(core)
const choices = {}
for (const [ns, name] of [['synth', 'noise'], ['filter', 'text']]) {
  const { default: inst } = await import(`../export-kit/engine/effects/${ns}/${name}.js`)
  await registerEffectInstance(core, ns, name, inst, choices)
}
await finalizeEnums(core, choices)

const tokens = (src) => core.lex(src).map(t => ({ type: t.type, lexeme: t.lexeme, line: t.line, col: t.col }))
const lexError = (src) => {
  try { core.lex(src); return null } catch (err) { return err }
}
const report = (src) => {
  const err = lexError(src)
  assert.ok(err, `expected a diagnostic for ${JSON.stringify(src)}`)
  assert.ok(err instanceof SyntaxError, 'lexer must throw a SyntaxError')
  assert.equal(typeof err.message, 'string')
  return { err, diag: err.diagnostic }
}
// Rendered source rows look like `  2 | text`; the caret row holds the first '^'.
const caretIndex = (out) => out.split('\n').find(l => l.includes('^--')).indexOf('^')

test('escaped quotes and backslashes stay inside the string and keep their raw lexeme', () => {
  const quoted = tokens('x ' + Q + 'a' + BS + Q + 'b' + Q)
  assert.deepEqual(quoted.map(t => t.type), ['IDENT', 'STRING', 'EOF'])
  assert.equal(quoted[1].lexeme, 'a' + BS + Q + 'b')
  assert.deepEqual([quoted[1].line, quoted[1].col], [1, 3])

  // A trailing escaped backslash must not swallow the closing quote.
  const trailing = tokens('x ' + Q + 'a' + BS + BS + Q)
  assert.equal(trailing[1].type, 'STRING')
  assert.equal(trailing[1].lexeme, 'a' + BS + BS)
  assert.deepEqual([trailing[2].line, trailing[2].col], [1, 8])

  // Escapes are not decoded, and a single-quoted string escapes the same way.
  assert.equal(tokens(Q + 'a' + BS + 'n' + Q)[0].lexeme, 'a' + BS + 'n')
  assert.equal(tokens("'" + 'a' + BS + "'" + 'b' + "'")[0].lexeme, 'a' + BS + "'" + 'b')
  // Triple-quoted strings do not process escapes: the backslash is literal content.
  assert.equal(tokens('"""a' + BS + '"""')[0].lexeme, 'a' + BS)
})

test('an escaped newline is a legal two-character escape, tracked as line 2', () => {
  const src = Q + 'a' + BS + '\n' + 'b' + Q + ' y'
  const t = tokens(src)
  assert.equal(t[0].type, 'STRING')
  assert.equal(t[0].lexeme, 'a' + BS + '\n' + 'b')
  assert.deepEqual([t[1].type, t[1].line, t[1].col], ['IDENT', 2, 4])
})

test('an escaped closing quote produces L002 at the opening quote, not a stray token', () => {
  const src = Q + 'a' + BS + Q
  const { diag } = report(src)
  assert.equal(diag.code, 'L002')
  assert.equal(diag.stage, 'lexer')
  assert.equal(diag.severity, 'error')
  assert.deepEqual(diag.location, { line: 1, column: 1 })
  assert.deepEqual(diag.span, { start: 0, end: src.length })
  assert.match(diag.message, /Unterminated string literal/)
})

test('unterminated at EOF reports the opening quote column and the full span', () => {
  const src = 'noise(text: ' + Q + 'abc'
  const { diag } = report(src)
  assert.equal(diag.code, 'L002')
  assert.deepEqual(diag.location, { line: 1, column: 13 })
  assert.deepEqual(diag.span, { start: 12, end: src.length })
  assert.equal(diag.message, 'Unterminated string literal at line 1 col 13')

  // A trailing backslash at EOF is still an unterminated string, not a crash.
  const trailing = 'x(text: ' + Q + 'end' + BS
  assert.deepEqual(report(trailing).diag.location, { line: 1, column: 9 })
})

test('an unescaped newline stops the string at the opening quote of that line', () => {
  const src = 'x\n  ' + Q + 'abc\ndef' + Q
  const { diag } = report(src)
  assert.equal(diag.code, 'L002')
  assert.deepEqual(diag.location, { line: 2, column: 3 })
  assert.deepEqual(diag.span, { start: 4, end: 8 })
  assert.equal(diag.message, 'Unterminated string literal at line 2 col 3')

  // Later lines are never reached, so no downstream position can be corrupted.
  const inner = 'let f = ()=> (a +\n  ' + Q + 'abc) o1'
  assert.deepEqual(report(inner).diag.location, { line: 2, column: 3 })
})

test('formatDslError puts the caret under the opening quote for both failure modes', () => {
  const eof = 'noise(text: ' + Q + 'abc'
  const eofOut = core.formatDslError(eof, report(eof).err)
  assert.ok(eofOut.includes('  --> line 1, column 13'), eofOut)
  assert.ok(eofOut.includes('Unterminated string literal'), eofOut)
  assert.equal(caretIndex(eofOut), '  1 | '.length + 12)
  assert.equal(eofOut.split('\n').filter(l => l.includes('^--')).length, 1, eofOut)

  const nl = 'x\n  ' + Q + 'abc\ndef' + Q
  const nlOut = core.formatDslError(nl, report(nl).err)
  assert.ok(nlOut.includes('  --> line 2, column 3'), nlOut)
  assert.equal(caretIndex(nlOut), '  2 | '.length + 2)
})

test('compile keeps an escaped-quote argument verbatim and reports the same L002', () => {
  const program = (body) => ['search synth, filter', 'seed 7', ...body, 'render(o0)'].join('\n')
  const ok = core.compile(program(['noise().text(text: ' + Q + 'a' + BS + Q + 'b' + BS + BS + 'c' + Q + ').write(o0)']))
  assert.deepEqual((ok.diagnostics ?? []).map(d => d.code), [])
  const step = ok.plans.flatMap(p => p.chain).find(s => s.args && 'text' in s.args)
  assert.equal(step.args.text, 'a' + BS + Q + 'b' + BS + BS + 'c')

  const bad = program(['noise().text(text: ' + Q + 'abc).write(o0)'])
  let thrown = null
  try { core.compile(bad) } catch (err) { thrown = err }
  assert.ok(thrown, 'compile must surface the lexer diagnostic')
  assert.equal(thrown.diagnostic.code, 'L002')
  assert.deepEqual(thrown.diagnostic.location, { line: 3, column: 20 })
})
