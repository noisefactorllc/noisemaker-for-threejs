// Block-comment lexing and unclosed-`/*` diagnostics for the 2.x DSL frontend.
//
// Ground truth: reference/01-dsl-frontend.md §1.4 rule 3 — a block comment scans to the
// first `*/`, tracks line/col across LF, emits one `COMMENT` token with delimiters, and
// throws `SyntaxError("Unterminated comment at line L col C")` when the source ends first.
// These tests pin: (a) `*` and `/` inside a comment never split or terminate it early,
// (b) the unclosed case reports the line/column of the opening `/*` (not EOF), with a
// span and a formatted caret, and (c) neither the lexer, the formatter, nor compile()
// crashes on any EOF shape.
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

const lex = (src) => core.lex(src)
const lexError = (src) => {
  try { lex(src); return null } catch (err) { return err }
}
const brief = (src) => lex(src).map(t => [t.type, t.line, t.col])
const commentAt = (src) => lex(src).find(t => t.type === 'COMMENT')

test('a block comment containing * and / is one COMMENT token and ends at the first */', () => {
  const src = 'a /*a*b/c**d*/ x'
  const tokens = lex(src)
  assert.deepEqual(brief(src), [['IDENT', 1, 1], ['COMMENT', 1, 3], ['IDENT', 1, 16], ['EOF', 1, 17]])
  assert.equal(tokens[1].lexeme, '/*a*b/c**d*/')
  // column of the token after the comment equals 3 + comment length + 1 space
  assert.equal(tokens[1].lexeme.length, 12)
})

test('run of stars, slashes and near-delimiters inside a comment does not terminate it', () => {
  assert.equal(commentAt('/* **/ x').lexeme, '/* **/')
  assert.equal(commentAt('/*/*/ x').lexeme, '/*/*/')       // closes at the first `*/`
  assert.equal(commentAt('a /* * / * / b */ c').lexeme, 'a /* * / * / b */'.slice(2))
  const t = lex('a /*x*/ * / b').map(tok => tok.type)
  assert.deepEqual(t, ['IDENT', 'COMMENT', 'STAR', 'SLASH', 'IDENT', 'EOF'])
})

test('stray */ outside a comment is plain STAR + SLASH, not a diagnostic', () => {
  assert.deepEqual(brief('a */ b'), [['IDENT', 1, 1], ['STAR', 1, 3], ['SLASH', 1, 4], ['IDENT', 1, 6], ['EOF', 1, 7]])
  assert.equal(lexError('a */ b'), null)
  assert.deepEqual(brief('a\n*/\nb'), [['IDENT', 1, 1], ['STAR', 2, 1], ['SLASH', 2, 2], ['IDENT', 3, 1], ['EOF', 3, 2]])
})

test('comment spanning lines leaves later tokens on the right line and column', () => {
  assert.deepEqual(brief('a\n  /* x\ny */  b'),
    [['IDENT', 1, 1], ['COMMENT', 2, 3], ['IDENT', 3, 7], ['EOF', 3, 8]])
  assert.deepEqual(brief('/*\n*/x'),
    [['COMMENT', 1, 1], ['IDENT', 2, 3], ['EOF', 2, 4]])
  assert.equal(lexError('/*\n*/x'), null)
})

test('an unclosed /* at EOF throws a non-crashing L003 SyntaxError at the opener', () => {
  const err = lexError('search synth\nsolid(0.5).write(o0)\n/* oops\nstill')
  assert.ok(err instanceof SyntaxError, `expected SyntaxError, got ${err && err.constructor.name}`)
  assert.equal(err.diagnostic.code, 'L003')
  assert.equal(err.diagnostic.stage, 'lexer')
  assert.equal(err.diagnostic.severity, 'error')
  assert.deepEqual(err.diagnostic.location, { line: 3, column: 1 })
  assert.equal(err.diagnostic.message, 'Unterminated comment at line 3 col 1')
  // span starts on the `/` of `/*`; end is EOF
  assert.equal(err.diagnostic.span.start, 'search synth\nsolid(0.5).write(o0)\n'.length)
  assert.equal(err.diagnostic.span.end, 'search synth\nsolid(0.5).write(o0)\n/* oops\nstill'.length)
})

test('EOF-comment shapes all report the opener column, including mid-line and tab indent', () => {
  const cases = [
    ['/*', 1, 1],
    ['a /*', 1, 3],
    ['a /* x *', 1, 3],
    ['a /* x * /', 1, 3],
    ['a\n   /* x', 2, 4],
    ['a /* x\nb /* y', 1, 3],      // the first opener swallows the second; that is the report
    ['\t/* x', 1, 2],
    ['a\r\n\r\n/* x', 3, 1],
  ]
  for (const [src, line, column] of cases) {
    const err = lexError(src)
    assert.ok(err, `expected an error for ${JSON.stringify(src)}`)
    assert.equal(err.diagnostic.code, 'L003', JSON.stringify(src))
    assert.deepEqual(err.diagnostic.location, { line, column }, JSON.stringify(src))
    assert.equal(err.diagnostic.message, `Unterminated comment at line ${line} col ${column}`)
  }
})

test('an unclosed comment inside an arrow-function body is diagnosed, not swallowed', () => {
  const top = lexError('f(()=> /* x')
  assert.equal(top.diagnostic.code, 'L003')
  assert.deepEqual(top.diagnostic.location, { line: 1, column: 8 })
  const multi = lexError('f(()=> (a\n /* x')
  assert.equal(multi.diagnostic.code, 'L003')
  assert.deepEqual(multi.diagnostic.location, { line: 2, column: 2 })
  // a *closed* multi-line comment inside the arrow body still lexes cleanly
  assert.equal(lexError('f(()=> (a\n /* x\ny */ b), 2)'), null)
  assert.deepEqual(brief('f(()=> (a\n /* x\ny */ b), 2)').slice(0, 3),
    [['IDENT', 1, 1], ['LPAREN', 1, 2], ['FUNC', 1, 3]])
})

test('formatDslError points its caret at the opening /* of an unclosed comment', () => {
  const src = 'search synth\nsolid(0.5).write(o0)\n  /* oops\nstill'
  const err = lexError(src)
  const out = core.formatDslError(src, err)
  assert.match(out, /Unterminated comment/)
  assert.match(out, /line 3, column 3/)
  const caret = out.split('\n').find(line => line.includes('^--'))
  assert.ok(caret, `no caret row in:\n${out}`)
  assert.equal(caret.indexOf('^'), 2 + 3 + 1 + (3 - 1))    // gutter + `col-1` spaces
})

test('compile() surfaces the unclosed comment as L003 rather than a runtime crash', () => {
  for (const src of ['search synth\nsolid(0.5).write(o0)\n/*', 'search synth\n/* x *']) {
    let caught = null
    try { core.compile(src) } catch (err) { caught = err }
    assert.ok(caught, 'compile() should throw for an unclosed comment')
    assert.ok(caught instanceof SyntaxError)
    assert.equal(caught.diagnostic.code, 'L003')
    const line = src.slice(0, src.indexOf('/*')).split('\n').length
    const column = src.slice(0, src.indexOf('/*')).length - src.slice(0, src.indexOf('/*')).lastIndexOf('\n')
    assert.deepEqual(caught.diagnostic.location, { line, column })
  }
})

test('a /* inside a string literal is not a comment and never raises L003', () => {
  const src = 'search synth\nsolid("/* not closed").write(o0)\nrender(o0)'
  assert.equal(lexError(src), null)
  assert.equal(lex(src).filter(t => t.type === 'COMMENT').length, 0)
  // and the reverse: a closed comment hides a would-be string delimiter
  assert.deepEqual(brief('/*"*/ x').map(t => t[0]), ['COMMENT', 'IDENT', 'EOF'])
})

test('closed comments stay legal in argument lists, chain tails and after statements', () => {
  for (const [body, count] of [
    ['solid(/*c*/0.5).write(o0)', 1],
    ['solid(0.5)/*c*/.write(o0)', 1],
    ['solid([1,/*c*/2]).write(o0)', 1],
    ['solid(0.5).write(o0) /* trailing */', 1],
    ['solid(0.5) /*a*/ /*b*/ .write(o0)', 2],
  ]) {
    const src = `search synth\n${body}\nrender(o0)`
    assert.equal(lexError(src), null, src)
    const comments = lex(src).filter(t => t.type === 'COMMENT')
    assert.equal(comments.length, count, src)
    assert.deepEqual(comments.map(t => t.line), new Array(count).fill(2), src)
  }
})
