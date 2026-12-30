// Arrow-function body lexing for the shipped 2.x DSL frontend.
//
// Ground truth: the canonical lexer inside the shipped engine
// (export-kit/engine/noisemaker-shaders-core.esm.min.js). The reference source
// shaders/src/lang/lexer.js (scanArrowSource) is submodule content and absent
// from this checkout, so every expectation below was read off the real engine.
//
// Arrow rule precedence (before the single-char punctuation rules, so `()` is
// not LPAREN+RPAREN): `(` + `)` + spaces/tabs + `=>` starts a FUNC token. The
// body is a raw source span scanned with three depth counters (paren, bracket,
// brace); at depth 0 an unmatched `)`/`]`/`}` or a `,` `;` `\n` ends the span.
// Inside the span, strings (single, double, template) and comments are consumed
// as whole units, so their contents never affect depth. The FUNC lexeme is the
// trimmed span, delimiters of the body included.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
if (!existsSync(CORE)) throw new Error(`kit engine missing at ${CORE} — run \`bash vendor/fetch.sh\``)

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || { define() {}, get() {}, whenDefined() { return Promise.resolve() } }
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}

const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')

const tokens = (src) => core.lex(src).map((t) => [t.type, t.lexeme, t.line, t.col])
const only = (src) => {
  const t = tokens(src)
  assert.equal(t.length, 2, src)
  assert.deepEqual(t[0], ['FUNC', src.slice(5).trim(), 1, 1], src)
  assert.equal(t[1][0], 'EOF', src)
  assert.equal(t[1][1], '', src)
  // A single-token span consumes the whole source, so EOF sits one past the end.
  if (!src.includes('\n')) assert.equal(t[1][3], src.length + 1, src)
  return t[0][1]
}
const throws = (src, message) => {
  try {
    core.lex(src)
  } catch (err) {
    assert.equal(err.name, 'SyntaxError', src)
    assert.equal(err.message, message, src)
    return
  }
  assert.fail(`expected SyntaxError for ${JSON.stringify(src)}`)
}
const diagnostic = (src) => {
  try {
    core.lex(src)
  } catch (err) {
    return err.diagnostic
  }
  assert.fail(`expected SyntaxError for ${JSON.stringify(src)}`)
}

test('balanced nested delimiters stay inside one FUNC span', () => {
  assert.deepEqual(tokens('() => (time * 2 + Math.sin(time))'), [
    ['FUNC', '(time * 2 + Math.sin(time))', 1, 1],
    ['EOF', '', 1, 34],
  ])
  assert.deepEqual(tokens('() => [1, 2][0]'), [
    ['FUNC', '[1, 2][0]', 1, 1],
    ['EOF', '', 1, 16],
  ])
  assert.equal(only('() => f(a, (b))'), 'f(a, (b))')
  assert.equal(only('() => (() => a)'), '(() => a)')
  assert.equal(only('() => ((a), [b, {c: d}])'), '((a), [b, {c: d}])')
})

test('top-level comma, semicolon, closing paren and newline end the span', () => {
  assert.deepEqual(tokens('() => a, b'), [
    ['FUNC', 'a', 1, 1],
    ['COMMA', ',', 1, 8],
    ['IDENT', 'b', 1, 10],
    ['EOF', '', 1, 11],
  ])
  assert.deepEqual(tokens('() => a; b'), [
    ['FUNC', 'a', 1, 1],
    ['SEMICOLON', ';', 1, 8],
    ['IDENT', 'b', 1, 10],
    ['EOF', '', 1, 11],
  ])
  assert.deepEqual(tokens('() => a\nb'), [
    ['FUNC', 'a', 1, 1],
    ['IDENT', 'b', 2, 1],
    ['EOF', '', 2, 2],
  ])
  assert.deepEqual(tokens('() => 1)'), [
    ['FUNC', '1', 1, 1],
    ['RPAREN', ')', 1, 8],
    ['EOF', '', 1, 9],
  ])
  // The body span is trimmed: surrounding whitespace/tabs are not part of the lexeme.
  assert.deepEqual(tokens('() => a\t,\t'), [
    ['FUNC', 'a', 1, 1],
    ['COMMA', ',', 1, 9],
    ['EOF', '', 1, 11],
  ])
})

test('quoted strings shield commas, parens, braces and // from depth tracking', () => {
  assert.deepEqual(tokens('() => "a,b(c){d}//e" , 1'), [
    ['FUNC', '"a,b(c){d}//e"', 1, 1],
    ['COMMA', ',', 1, 22],
    ['NUMBER', '1', 1, 24],
    ['EOF', '', 1, 25],
  ])
  // Escaped single quote consumes two characters, so the quote does not close early.
  assert.equal(only("() => 'it\\'s , ok' + 1"), "'it\\'s , ok' + 1")
  assert.equal(only('() => "a\\"b ) ," + 1'), '"a\\"b ) ," + 1')
  // A template string may span a newline; the newline is part of the span, not a terminator.
  assert.deepEqual(tokens('() => `a\nb,c` + 1'), [
    ['FUNC', '`a\nb,c` + 1', 1, 1],
    ['EOF', '', 2, 9],
  ])
})

test('comments inside the body are skipped for depth; line comments stop at the newline', () => {
  assert.equal(only('() => a /* c, ) ] } */ + b'), 'a /* c, ) ] } */ + b')
  assert.equal(only('() => a /* // */ + b'), 'a /* // */ + b')
  assert.equal(only('() => a / b'), 'a / b')
  assert.deepEqual(tokens('() => a // c, ) ] }\nb'), [
    ['FUNC', 'a // c, ) ] }', 1, 1],
    ['IDENT', 'b', 2, 1],
    ['EOF', '', 2, 2],
  ])
  assert.deepEqual(tokens('() => "" // x\n,'), [
    ['FUNC', '"" // x', 1, 1],
    ['COMMA', ',', 2, 1],
    ['EOF', '', 2, 2],
  ])
})

test('malformed bodies match reference termination and error handling', () => {
  // Unbalanced openers run to end of source: the span simply ends there.
  assert.deepEqual(tokens('() => (a'), [
    ['FUNC', '(a', 1, 1],
    ['EOF', '', 1, 9],
  ])
  assert.deepEqual(tokens('() => [a'), [
    ['FUNC', '[a', 1, 1],
    ['EOF', '', 1, 9],
  ])
  // A brace block is not an expression, but the lexer keeps it whole: `;` is
  // only a terminator at depth 0.
  assert.equal(only('() => {a; b}'), '{a; b}')
  assert.equal(only('() => (a,] a)'), '(a,] a)')
  // Empty body, and a newline immediately after `=>`.
  assert.deepEqual(tokens('() => '), [
    ['FUNC', '', 1, 1],
    ['EOF', '', 1, 7],
  ])
  assert.deepEqual(tokens('() => \n a'), [
    ['FUNC', '', 1, 1],
    ['IDENT', 'a', 2, 2],
    ['EOF', '', 2, 3],
  ])
  // String and block-comment errors surface from inside the span with the
  // location of the offending opener.
  throws('() => "a\nb"', 'Unterminated string literal at line 1 col 7')
  throws('() => a /* open', 'Unterminated comment at line 1 col 9')
  // `( )` is not an arrow head; `()` short-circuits instead of LPAREN+RPAREN.
  throws('( ) => a', "Unexpected character '>' at line 1 col 6")
  assert.deepEqual(tokens('f()'), [
    ['IDENT', 'f', 1, 1],
    ['LPAREN', '(', 1, 2],
    ['RPAREN', ')', 1, 3],
    ['EOF', '', 1, 4],
  ])
})

test('the arrow head tolerates spaces and tabs only, and a lone `()` stays two tokens', () => {
  // No separator required between `)`, `=>` and the body.
  assert.deepEqual(tokens('()=>a'), [
    ['FUNC', 'a', 1, 1],
    ['EOF', '', 1, 6],
  ])
  assert.deepEqual(tokens('()\t=>\ta'), [
    ['FUNC', 'a', 1, 1],
    ['EOF', '', 1, 8],
  ])
  // `=>` with nothing after it is still a FUNC with an empty body.
  assert.deepEqual(tokens('()  =>'), [
    ['FUNC', '', 1, 1],
    ['EOF', '', 1, 7],
  ])
  // A `(` `)` that is never followed by `=>` degrades to LPAREN + RPAREN.
  assert.deepEqual(tokens('()\t'), [
    ['LPAREN', '(', 1, 1],
    ['RPAREN', ')', 1, 2],
    ['EOF', '', 1, 4],
  ])
  assert.deepEqual(tokens('()  '), [
    ['LPAREN', '(', 1, 1],
    ['RPAREN', ')', 1, 2],
    ['EOF', '', 1, 5],
  ])
  assert.deepEqual(tokens('() ='), [
    ['LPAREN', '(', 1, 1],
    ['RPAREN', ')', 1, 2],
    ['EQUAL', '=', 1, 4],
    ['EOF', '', 1, 5],
  ])
  // A line break in the head is not skipped: `()` is two tokens and `>` is unknown.
  assert.deepEqual(tokens('()\na'), [
    ['LPAREN', '(', 1, 1],
    ['RPAREN', ')', 1, 2],
    ['IDENT', 'a', 2, 1],
    ['EOF', '', 2, 2],
  ])
  throws('()\n=> a', "Unexpected character '>' at line 2 col 2")
  // A bare CR is not a line break, so it also breaks the head.
  throws('()\r=> a', "Unexpected character '>' at line 1 col 5")
  // Declared parameters are not an arrow head.
  throws('(a) => a', "Unexpected character '>' at line 1 col 6")
})

test('an empty body is emitted before the terminator that ends it', () => {
  assert.deepEqual(tokens('() =>'), [
    ['FUNC', '', 1, 1],
    ['EOF', '', 1, 6],
  ])
  assert.deepEqual(tokens('() =>\t\t'), [
    ['FUNC', '', 1, 1],
    ['EOF', '', 1, 8],
  ])
  assert.deepEqual(tokens('() =>,'), [
    ['FUNC', '', 1, 1],
    ['COMMA', ',', 1, 6],
    ['EOF', '', 1, 7],
  ])
  assert.deepEqual(tokens('() =>)'), [
    ['FUNC', '', 1, 1],
    ['RPAREN', ')', 1, 6],
    ['EOF', '', 1, 7],
  ])
  assert.deepEqual(tokens('() => ;'), [
    ['FUNC', '', 1, 1],
    ['SEMICOLON', ';', 1, 7],
    ['EOF', '', 1, 8],
  ])
  // CRLF after `=>` still ends the empty body at the line break.
  assert.deepEqual(tokens('() =>\r\nb'), [
    ['FUNC', '', 1, 1],
    ['IDENT', 'b', 2, 1],
    ['EOF', '', 2, 2],
  ])
})

test('inside a body a bare CR is an ordinary column, never a terminator', () => {
  assert.deepEqual(tokens('() => a\rb'), [
    ['FUNC', 'a\rb', 1, 1],
    ['EOF', '', 1, 10],
  ])
  assert.deepEqual(tokens('() => a\r'), [
    ['FUNC', 'a', 1, 1],
    ['EOF', '', 1, 9],
  ])
  // CRLF terminates at the LF and the next token starts on the following line.
  assert.deepEqual(tokens('() => a\r\nb'), [
    ['FUNC', 'a', 1, 1],
    ['IDENT', 'b', 2, 1],
    ['EOF', '', 2, 2],
  ])
  assert.deepEqual(tokens('() => a\r\n, b'), [
    ['FUNC', 'a', 1, 1],
    ['COMMA', ',', 2, 1],
    ['IDENT', 'b', 2, 3],
    ['EOF', '', 2, 4],
  ])
  // A trailing line comment runs to end of source, so the span keeps it.
  assert.deepEqual(tokens('() => a // c'), [
    ['FUNC', 'a // c', 1, 1],
    ['EOF', '', 1, 13],
  ])
  // Only the LF ends both the comment and the span; the CR stays behind.
  assert.deepEqual(tokens('() => a // c\r\nb'), [
    ['FUNC', 'a // c', 1, 1],
    ['IDENT', 'b', 2, 1],
    ['EOF', '', 2, 2],
  ])
})

test('comment and string openers only matter outside a quoted span', () => {
  assert.equal(only('() => /* "q" , ] */ + 1'), '/* "q" , ] */ + 1')
  assert.equal(only('() => /*c*/'), '/*c*/')
  // A comment opener inside a string does not shield the comma from the string scan;
  // the string simply never closes.
  throws('() => "a /*', 'Unterminated string literal at line 1 col 7')
  // Template substitutions keep their commas and parens inside the span.
  assert.equal(only('() => `a${f(b, c)}d` + 1'), '`a${f(b, c)}d` + 1')
  // An escaped newline is part of the string, so the comma after it does not terminate.
  assert.deepEqual(tokens('() => "a\\\n, b"'), [
    ['FUNC', '"a\\\n, b"', 1, 1],
    ['EOF', '', 2, 5],
  ])
})

test('body-scan errors carry the opener location and the span from the arrow to the end', () => {
  assert.deepEqual(diagnostic('() => `a'), {
    code: 'L002',
    stage: 'lexer',
    severity: 'error',
    message: 'Unterminated string literal at line 1 col 7',
    location: { line: 1, column: 7 },
    span: { start: 6, end: 8 },
  })
  // Offsets and the reported line/column follow the arrow's real position in the source.
  const str = diagnostic('x\n() => "a')
  assert.equal(str.code, 'L002')
  assert.deepEqual(str.location, { line: 2, column: 7 })
  assert.deepEqual(str.span, { start: 8, end: 10 })
  const cmt = diagnostic('x\ny\n() => /* open')
  assert.equal(cmt.code, 'L003')
  assert.equal(cmt.message, 'Unterminated comment at line 3 col 7')
  assert.deepEqual(cmt.location, { line: 3, column: 7 })
  assert.deepEqual(cmt.span, { start: 10, end: 17 })
})

test('arrows are recognised mid-stream, including inside call arguments', () => {
  assert.deepEqual(tokens('a\n()\t=> b'), [
    ['IDENT', 'a', 1, 1],
    ['FUNC', 'b', 2, 1],
    ['EOF', '', 2, 8],
  ])
  assert.deepEqual(tokens('f(() => a, b)'), [
    ['IDENT', 'f', 1, 1],
    ['LPAREN', '(', 1, 2],
    ['FUNC', 'a', 1, 3],
    ['COMMA', ',', 1, 10],
    ['IDENT', 'b', 1, 12],
    ['RPAREN', ')', 1, 13],
    ['EOF', '', 1, 14],
  ])
  // The first top-level comma ends the outer body, so the nested head stays inside it.
  assert.deepEqual(tokens('() => () => a, b'), [
    ['FUNC', '() => a', 1, 1],
    ['COMMA', ',', 1, 14],
    ['IDENT', 'b', 1, 16],
    ['EOF', '', 1, 17],
  ])
  assert.deepEqual(tokens('() => a, () => b'), [
    ['FUNC', 'a', 1, 1],
    ['COMMA', ',', 1, 8],
    ['FUNC', 'b', 1, 10],
    ['EOF', '', 1, 17],
  ])
})

test('the FUNC span covers head and body while the lexeme is the trimmed body', () => {
  const lead = core.lex('x () => a')
  assert.equal(lead[0].type, 'IDENT')
  const func = lead[1]
  assert.equal(func.type, 'FUNC')
  assert.equal(func.lexeme, 'a')
  assert.equal(func.line, 1)
  assert.equal(func.col, 3)
  assert.deepEqual(func.position, { line: 1, column: 3, start: 2, end: 9 })
  const [spaced] = core.lex('()  =>  (a , b)  ,c')
  assert.equal(spaced.lexeme, '(a , b)')
  assert.deepEqual(spaced.position, { line: 1, column: 1, start: 0, end: 17 })
})

test('each closer ends the span only when its own depth is zero', () => {
  // Depth is tracked per delimiter kind, so a closer of the wrong kind neither
  // ends the span nor cancels an opener: the counters never cross-check.
  assert.deepEqual(tokens('() => ]x'), [
    ['FUNC', '', 1, 1],
    ['RBRACKET', ']', 1, 7],
    ['IDENT', 'x', 1, 8],
    ['EOF', '', 1, 9],
  ])
  assert.deepEqual(tokens('() => }x'), [
    ['FUNC', '', 1, 1],
    ['RBRACE', '}', 1, 7],
    ['IDENT', 'x', 1, 8],
    ['EOF', '', 1, 9],
  ])
  // `(` is still open when `]` arrives, so the span runs to end of source and
  // the top-level comma after it is swallowed into the body.
  assert.deepEqual(tokens('() => (a] , b'), [
    ['FUNC', '(a] , b', 1, 1],
    ['EOF', '', 1, 14],
  ])
  // The mirror case: `]` closes its bracket, so the comma terminates normally.
  assert.deepEqual(tokens('() => [a)] , b'), [
    ['FUNC', '[a)]', 1, 1],
    ['COMMA', ',', 1, 12],
    ['IDENT', 'b', 1, 14],
    ['EOF', '', 1, 15],
  ])
  assert.deepEqual(tokens('() => {a)} , b'), [
    ['FUNC', '{a)}', 1, 1],
    ['COMMA', ',', 1, 12],
    ['IDENT', 'b', 1, 14],
    ['EOF', '', 1, 15],
  ])
  assert.deepEqual(tokens('() => ([}]'), [
    ['FUNC', '([}]', 1, 1],
    ['EOF', '', 1, 11],
  ])
})

test('the arrow head accepts no separator other than space and tab', () => {
  throws('()\f=> a', "Unexpected character '\f' at line 1 col 3")
  throws('()\u000b=> a', "Unexpected character '\u000b' at line 1 col 3")
  // A no-break space is not ` ` and is not whitespace to the head scan either.
  throws('()\u00a0=> a', "Unexpected character '\u00a0' at line 1 col 3")
  // CRLF advances the line first, so the `>` is reported on line 2.
  throws('()\r\n=> a', "Unexpected character '>' at line 2 col 2")
  assert.deepEqual(diagnostic('()\f=> a'), {
    code: 'L001',
    stage: 'lexer',
    severity: 'error',
    message: "Unexpected character '\f' at line 1 col 3",
    location: { line: 1, column: 3 },
    span: { start: 2, end: 3 },
  })
})

test('multi-line comments in the body keep line and column accounting', () => {
  assert.deepEqual(tokens('() => /*a\nb*/ x'), [
    ['FUNC', '/*a\nb*/ x', 1, 1],
    ['EOF', '', 2, 6],
  ])
  assert.deepEqual(tokens('() => 1 /*a\nb*/ , c'), [
    ['FUNC', '1 /*a\nb*/', 1, 1],
    ['COMMA', ',', 2, 5],
    ['IDENT', 'c', 2, 7],
    ['EOF', '', 2, 8],
  ])
  // An error after a multi-line comment is located from the body scan's own
  // counter, not from the token's start line.
  assert.deepEqual(diagnostic('() => /*a\nb*/ "x'), {
    code: 'L002',
    stage: 'lexer',
    severity: 'error',
    message: 'Unterminated string literal at line 2 col 5',
    location: { line: 2, column: 5 },
    span: { start: 14, end: 16 },
  })
  assert.deepEqual(diagnostic('() => /*a\r\nb*/ "x'), {
    code: 'L002',
    stage: 'lexer',
    severity: 'error',
    message: 'Unterminated string literal at line 2 col 5',
    location: { line: 2, column: 5 },
    span: { start: 15, end: 17 },
  })
  // The same accounting holds before the head: the FUNC starts after the comment.
  assert.deepEqual(tokens('x /*a\nb*/ () => a'), [
    ['IDENT', 'x', 1, 1],
    ['COMMENT', '/*a\nb*/', 1, 3],
    ['FUNC', 'a', 2, 5],
    ['EOF', '', 2, 12],
  ])
})

test('deep nesting and nested heads stay one span; non-string input is a TypeError', () => {
  const deep = `${'('.repeat(64)}a${')'.repeat(64)}`
  assert.equal(only(`() => ${deep}`), deep)
  assert.equal(only('() => () => () => a'), '() => () => a')
  const rejects = (value, message) => {
    try {
      core.lex(value)
    } catch (err) {
      assert.equal(err.name, 'TypeError', String(value))
      assert.equal(err.message, message, String(value))
      return
    }
    assert.fail(`expected TypeError for ${String(value)}`)
  }
  rejects(null, 'lex() expects a string source, got null')
  rejects(undefined, 'lex() expects a string source, got undefined')
  rejects(42, 'lex() expects a string source, got number')
})

test('source with no arrow at all still yields a single EOF token', () => {
  assert.deepEqual(tokens(''), [['EOF', '', 1, 1]])
  assert.deepEqual(tokens('  \n\t '), [['EOF', '', 2, 3]])
})
