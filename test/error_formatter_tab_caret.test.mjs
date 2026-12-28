// diagnostic error-formatter caret alignment on tabbed LF/CRLF lines.
//
// Ground truth: reference/01-dsl-frontend.md §1.2/§9 — the lexer counts one column per
// UTF-16 code unit (a tab advances `col` by 1), and `formatDslError` points at
// `col-1` spaces after the `  <line> | ` gutter. These tests pin the lexer's 1-based
// line/column reporting and the formatter's caret offset for tab-indented and
// inline-tab lines under both LF and CRLF, plus EOF/out-of-bounds edges.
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

const lexError = (src) => {
  try { core.lex(src); return null } catch (err) { return err }
}
const format = (src, err) => core.formatDslError(src, err)
const caretRow = (out) => out.split('\n').find(line => line.includes('^--'))
const caretIndex = (out) => caretRow(out).indexOf('^')
// A rendered source row is `  <num> | <text>`; the gutter ends just before <text>.
const rowText = (out, lineNumber) => {
  const row = out.split('\n').find(line => new RegExp(`^ {2}\\s*${lineNumber} \\| `).test(line))
  assert.ok(row, `row for line ${lineNumber} missing:\n${out}`)
  return row.slice(row.indexOf(' | ') + 3)
}

test('lexer counts a tab as one column on tab-indented lines, LF and CRLF alike', () => {
  assert.deepEqual(lexError('a\n\t\t@').diagnostic.location, { line: 2, column: 3 })
  assert.deepEqual(lexError('a\r\n\t\t@').diagnostic.location, { line: 2, column: 3 })
  assert.deepEqual(lexError('\t@').diagnostic.location, { line: 1, column: 2 })
  assert.deepEqual(lexError('\t@\r\n').diagnostic.location, { line: 1, column: 2 })
})

test('lexer counts an inline tab as one column before the offending character', () => {
  assert.deepEqual(lexError('a\nnoise()\t@').diagnostic.location, { line: 2, column: 9 })
  assert.deepEqual(lexError('a\r\nnoise()\t@').diagnostic.location, { line: 2, column: 9 })
  assert.deepEqual(lexError('a\r\nnoise()\t@').diagnostic.span, { start: 11, end: 12 })
})

test('the header repeats the lexer line/column for tabbed LF and CRLF source', () => {
  for (const eol of ['\n', '\r\n']) {
    const src = ['let a', '\t\t@'].join(eol)
    const out = format(src, lexError(src))
    assert.ok(out.includes('  --> line 2, column 3'), out)
    assert.ok(out.startsWith("SyntaxError: Unexpected character '@'"), out)
  }
})

test('the caret sits col-1 spaces after the gutter, over the offending character', () => {
  const cases = [
    { src: '\t@', line: 1, column: 2 },
    { src: 'a\n\t\t@', line: 2, column: 3 },
    { src: 'a\nnoise()\t@', line: 2, column: 9 },
    // Each tab is one code unit, so the '@' after `noise()` + 3 tabs is column 11.
    { src: 'a\nnoise()\t\t\t@', line: 2, column: 11 },
  ]
  for (const { src, line, column } of cases) {
    const out = format(src, lexError(src))
    const out2 = out.split('\n')
    const rowIdx = out2.findIndex(r => new RegExp(`^ {2}\\s*${line} \\| `).test(r))
    const gutter = out2[rowIdx].slice(0, out2[rowIdx].indexOf(' | ') + 3).length
    assert.equal(caretIndex(out), gutter + column - 1, out)
    assert.equal(rowText(out, line).indexOf('@'), column - 1, out)
    assert.equal(caretIndex(out) - gutter, rowText(out, line).indexOf('@'), out)
  }
})

test('tabbed LF and CRLF source produce identical gutters and caret offsets', () => {
  for (const body of [['\t\t@'], ['noise()\t@'], ['\tnoise()\t@', '\t\t@']]) {
    const lf = ['let a', ...body].join('\n')
    const crlf = ['let a', ...body].join('\r\n')
    const outLf = format(lf, lexError(lf))
    const outCrlf = format(crlf, lexError(crlf))
    assert.equal(caretIndex(outCrlf), caretIndex(outLf), outCrlf)
    const rowsLf = outLf.split('\n').filter(r => /^ {2}\s*\d+ \| /.test(r))
    const rowsCrlf = outCrlf.split('\n').filter(r => /^ {2}\s*\d+ \| /.test(r))
    assert.equal(rowsCrlf.length, rowsLf.length)
    for (let i = 0; i < rowsLf.length; i++) {
      // CRLF rows keep the source's trailing CR; everything before it is identical.
      assert.equal(rowsCrlf[i].replace(/\r$/, ''), rowsLf[i])
    }
    assert.equal(caretRow(outCrlf).includes('\r'), false, outCrlf)
  }
})

test('a location past the last line points at end of program', () => {
  const src = ['\tlet a', '\t\tb'].join('\n')
  const out = format(src, new SyntaxError('boom at line 7 col 3'))
  const caret = caretRow(out)
  assert.ok(caret.endsWith('^-- end of program'), out)
  assert.ok(caret !== undefined && !caret.includes('error here'), out)
  // Both tab-indented rows are printed with their 1-based numbers.
  assert.equal(rowText(out, 1), '\tlet a')
  assert.equal(rowText(out, 2), '\t\tb')
  // The caret clears the widest gutter, then the same col-1 offset as a normal row.
  assert.equal(caret.indexOf('^'), '  2 | '.length + 3 - 1)
  const crlfOut = format(src.replace(/\n/g, '\r\n'), new SyntaxError('boom at line 7 col 3'))
  assert.equal(caretIndex(crlfOut), caretIndex(out))
})

test('a column past the text end keeps its offset and stays inside the source', () => {
  const out = format('a\tb', new SyntaxError('boom at line 1 col 40'))
  assert.ok(out.includes('  --> line 1, column 40'), out)
  assert.equal(caretIndex(out) - '  1 | '.length, 3) // clamped to source length (3 code units)
  assert.ok(caretRow(out).endsWith('^-- error here'))
})

test('a location on line 0 and an empty source degrade to the header only', () => {
  const zero = format('\t@', new SyntaxError('boom at line 0 col 2'))
  assert.equal(zero, 'SyntaxError: boom\n  --> line 0, column 2')
  assert.equal(caretRow(zero), undefined)
  assert.equal(format('', new SyntaxError('boom at line 1 col 1')), 'SyntaxError: boom')
})

test('the diagnostic location wins over the message when it is in range', () => {
  const err = new SyntaxError('boom at line 9 col 9')
  err.diagnostic = { location: { line: 2, column: 3 } }
  const out = format('\tx\n\t\ty', err)
  assert.ok(out.includes('  --> line 2, column 3'), out)
  assert.equal(caretIndex(out) - '  2 | '.length, 2)
})
