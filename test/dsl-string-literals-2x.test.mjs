// String literal lexing for the shipped 2.x DSL frontend: triple-quoted
// multi-line strings, single/double-quoted escapes, and L002.
//
// Ground truth: the canonical lexer compiled into the shipped engine
// (export-kit/engine/noisemaker-shaders-core.esm.min.js). `shaders/src/lang/lexer.js`
// and `parser.js` are submodule content and absent from this checkout, so every
// expectation below was read off the real engine, not assumed. Two guesses are
// explicitly NOT asserted because the engine contradicts them: a backslash before
// CRLF does not continue a string (the CR is the escaped character, the LF then ends
// the literal), and a bare CR is ordinary content - only LF and EOF end a string.
//
// The STRING token keeps the raw text between the delimiters; escapes are never
// decoded, and the parser copies that raw text into the String node's `value`.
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

const { bootCore, finalizeEnums, registerEffectInstance } = await import('../src/effects/register-effect.js')

let engine = null
async function boot() {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [['synth', 'solid'], ['filter', 'text']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

const lexOk = async (src) => (await boot()).lex(src)
const lexErr = async (src) => {
  const core = await boot()
  try {
    core.lex(src)
  } catch (error) {
    return { error, diag: error.diagnostic }
  }
  assert.fail(`expected the lexer to reject ${JSON.stringify(src)}`)
}

const shape = (tokens) => tokens.map((t) => [t.type, t.lexeme, t.line, t.col])

test('a triple-quoted string keeps its raw multi-line content and does not eat the next token', async () => {
  assert.deepEqual(shape(await lexOk('"""a\nb""" y')), [
    ['STRING', 'a\nb', 1, 1],
    ['IDENT', 'y', 2, 6],
    ['EOF', '', 2, 7],
  ])
  assert.deepEqual(shape(await lexOk('"""a\nbc\nd""" z')), [
    ['STRING', 'a\nbc\nd', 1, 1],
    ['IDENT', 'z', 3, 6],
    ['EOF', '', 3, 7],
  ])
})

test('triple-quoted line/col tracking survives a closing delimiter that shares a line with content', async () => {
  assert.deepEqual(shape(await lexOk('"""a\n""" z')), [
    ['STRING', 'a\n', 1, 1],
    ['IDENT', 'z', 2, 5],
    ['EOF', '', 2, 6],
  ])
  assert.deepEqual(shape(await lexOk('"""\n\n""" z')), [
    ['STRING', '\n\n', 1, 1],
    ['IDENT', 'z', 3, 5],
    ['EOF', '', 3, 6],
  ])
})

test('a triple-quoted string starting mid-line leaves later columns intact', async () => {
  assert.deepEqual(shape(await lexOk('a(1) """x""" b')), [
    ['IDENT', 'a', 1, 1],
    ['LPAREN', '(', 1, 2],
    ['NUMBER', '1', 1, 3],
    ['RPAREN', ')', 1, 4],
    ['STRING', 'x', 1, 6],
    ['IDENT', 'b', 1, 14],
    ['EOF', '', 1, 15],
  ])
  assert.deepEqual(shape(await lexOk('x """a\nbb"""zz')), [
    ['IDENT', 'x', 1, 1],
    ['STRING', 'a\nbb', 1, 3],
    ['IDENT', 'zz', 2, 6],
    ['EOF', '', 2, 8],
  ])
})

test('CRLF inside a triple-quoted string is raw content and counts one line', async () => {
  assert.deepEqual(shape(await lexOk('"""a\r\nb""" z')), [
    ['STRING', 'a\r\nb', 1, 1],
    ['IDENT', 'z', 2, 6],
    ['EOF', '', 2, 7],
  ])
})

test('the triple-quote rule is tested before the single and double quote rules', async () => {
  // Six quotes is one empty triple-quoted string, not two empty literals.
  assert.deepEqual(shape(await lexOk('""""""')), [['STRING', '', 1, 1], ['EOF', '', 1, 7]])
  // Two quotes is still an empty double-quoted literal.
  assert.deepEqual(shape(await lexOk('"" y')), [
    ['STRING', '', 1, 1],
    ['IDENT', 'y', 1, 4],
    ['EOF', '', 1, 5],
  ])
  // Four and five quotes are a triple opener with no closing delimiter.
  for (const src of ['""""', '"""""']) {
    const { diag } = await lexErr(src)
    assert.equal(diag.code, 'L002')
    assert.equal(diag.message, `Unterminated triple-quoted string at line 1 col 1`)
    assert.deepEqual(diag.span, { start: 0, end: src.length })
  }
})

test('an unclosed triple-quoted string reports L002 at the opening delimiter', async () => {
  const eof = await lexErr('"""abc\ndef')
  assert.equal(eof.diag.code, 'L002')
  assert.equal(eof.diag.stage, 'lexer')
  assert.equal(eof.diag.message, 'Unterminated triple-quoted string at line 1 col 1')
  assert.deepEqual(eof.diag.location, { line: 1, column: 1 })
  assert.deepEqual(eof.diag.span, { start: 0, end: 10 })

  const midline = await lexErr('x """abc""')
  assert.equal(midline.diag.message, 'Unterminated triple-quoted string at line 1 col 3')
  assert.deepEqual(midline.diag.span, { start: 2, end: 10 })

  const afterToken = await lexErr('"""a\nb""" x\n  """q')
  assert.equal(afterToken.diag.code, 'L002')
  assert.equal(afterToken.diag.message, 'Unterminated triple-quoted string at line 3 col 3')
  assert.deepEqual(afterToken.diag.span, { start: 14, end: 18 })
})

test('L002 for a triple-quoted string spans to EOF even when the last line is CRLF-ended', async () => {
  const { diag } = await lexErr('"""a\r\nb')
  assert.equal(diag.message, 'Unterminated triple-quoted string at line 1 col 1')
  assert.deepEqual(diag.span, { start: 0, end: 7 })
})

test('escapes stay inside a quoted string and are kept verbatim in the lexeme', async () => {
  assert.deepEqual(shape(await lexOk('"a\\"b" y')), [
    ['STRING', 'a\\"b', 1, 1],
    ['IDENT', 'y', 1, 8],
    ['EOF', '', 1, 9],
  ])
  assert.deepEqual(shape(await lexOk("'a\\'b' y")), [
    ['STRING', "a\\'b", 1, 1],
    ['IDENT', 'y', 1, 8],
    ['EOF', '', 1, 9],
  ])
  assert.deepEqual(shape(await lexOk('"a\\\\" y')), [
    ['STRING', 'a\\\\', 1, 1],
    ['IDENT', 'y', 1, 7],
    ['EOF', '', 1, 8],
  ])
  assert.deepEqual(shape(await lexOk("'it\\'s \\\\ here'")), [
    ['STRING', "it\\'s \\\\ here", 1, 1],
    ['EOF', '', 1, 16],
  ])
  // An escaped quote is not a delimiter: three escaped quotes still close late.
  assert.deepEqual(shape(await lexOk('"\\"\\"\\"" z')), [
    ['STRING', '\\"\\"\\"', 1, 1],
    ['IDENT', 'z', 1, 10],
    ['EOF', '', 1, 11],
  ])
})

test('an escaped LF continues a quoted string onto the next line', async () => {
  assert.deepEqual(shape(await lexOk('"ab\\\ncd" z')), [
    ['STRING', 'ab\\\ncd', 1, 1],
    ['IDENT', 'z', 2, 5],
    ['EOF', '', 2, 6],
  ])
  assert.deepEqual(shape(await lexOk('"\\\n"')), [
    ['STRING', '\\\n', 1, 1],
    ['EOF', '', 2, 2],
  ])
})

test('a backslash before CRLF escapes only the CR, so the LF still ends the string', async () => {
  const { diag } = await lexErr('"ab\\\r\ncd" z')
  assert.equal(diag.code, 'L002')
  assert.equal(diag.message, 'Unterminated string literal at line 1 col 1')
  assert.deepEqual(diag.span, { start: 0, end: 5 })
})

test('a bare CR is ordinary string content, while a bare LF is rejected', async () => {
  assert.deepEqual(shape(await lexOk('"ab\rcd" z')), [
    ['STRING', 'ab\rcd', 1, 1],
    ['IDENT', 'z', 1, 9],
    ['EOF', '', 1, 10],
  ])
  const { diag } = await lexErr('"ab\ncd" z')
  assert.equal(diag.code, 'L002')
  assert.equal(diag.message, 'Unterminated string literal at line 1 col 1')
  assert.deepEqual(diag.span, { start: 0, end: 3 })
})

test('EOF before the closing quote reports L002 at the opening quote', async () => {
  for (const [src, end] of [['"abc', 4], ['"a\\', 3], ['"', 1], ["'", 1], ["'a\\", 3]]) {
    const { diag } = await lexErr(src)
    assert.equal(diag.code, 'L002', `code for ${JSON.stringify(src)}`)
    assert.equal(diag.message, 'Unterminated string literal at line 1 col 1')
    assert.deepEqual(diag.location, { line: 1, column: 1 })
    assert.deepEqual(diag.span, { start: 0, end }, `span for ${JSON.stringify(src)}`)
  }
})

test('the reported column follows leading whitespace and tabs for both quote styles', async () => {
  const tabbed = await lexErr('\t"abc')
  assert.equal(tabbed.diag.message, 'Unterminated string literal at line 1 col 2')
  assert.deepEqual(tabbed.diag.span, { start: 1, end: 5 })

  const offset = await lexErr('x\t"abc')
  assert.equal(offset.diag.message, 'Unterminated string literal at line 1 col 3')
  assert.deepEqual(offset.diag.span, { start: 2, end: 6 })
})

test('line/col of a later L002 stays correct after multi-line tokens', async () => {
  const afterTriple = await lexErr('"""a\nb""" \'abc')
  assert.equal(afterTriple.diag.message, 'Unterminated string literal at line 2 col 6')
  assert.deepEqual(afterTriple.diag.span, { start: 10, end: 14 })

  const afterEscapedLf = await lexErr('"a\\\nb" \'abc')
  assert.equal(afterEscapedLf.diag.message, 'Unterminated string literal at line 2 col 4')
  assert.deepEqual(afterEscapedLf.diag.span, { start: 7, end: 11 })

  const afterBlockComment = await lexErr('/* a\nb */ "abc')
  assert.equal(afterBlockComment.diag.message, 'Unterminated string literal at line 2 col 6')
  assert.deepEqual(afterBlockComment.diag.span, { start: 10, end: 14 })

  const afterArrowBody = await lexErr('f(a: ()=> 1 +\n2) "abc')
  assert.equal(afterArrowBody.diag.message, 'Unterminated string literal at line 2 col 4')
  assert.deepEqual(afterArrowBody.diag.span, { start: 17, end: 21 })
})

test('a string immediately followed by an identifier still ends at the closing quote', async () => {
  assert.deepEqual(shape(await lexOk('"""a"""z')), [
    ['STRING', 'a', 1, 1],
    ['IDENT', 'z', 1, 8],
    ['EOF', '', 1, 9],
  ])
  assert.deepEqual(shape(await lexOk('"a"z')), [
    ['STRING', 'a', 1, 1],
    ['IDENT', 'z', 1, 4],
    ['EOF', '', 1, 5],
  ])
  assert.deepEqual(shape(await lexOk("'a'z")), [
    ['STRING', 'a', 1, 1],
    ['IDENT', 'z', 1, 4],
    ['EOF', '', 1, 5],
  ])
})

test('the parser stores the raw lexeme as the String node value for both quote styles', async () => {
  const core = await boot()
  const program = (literal) => [
    'search synth, filter',
    'seed 7',
    `solid(color: [0.1, 0.2, 0.3]).text(text: ${literal}, justify: "left").write(o0)`,
    'render(o0)',
  ].join('\n')

  const triple = core.parse(core.lex(program('"""l1\nl2"""')))
  assert.deepEqual(triple.plans[0].chain[1].kwargs.text, {
    type: 'String', value: 'l1\nl2', loc: { line: 3, col: 42 },
  })

  const single = core.parse(core.lex(program("'it\\'s'")))
  assert.deepEqual(single.plans[0].chain[1].kwargs.text, {
    type: 'String', value: "it\\'s", loc: { line: 3, col: 42 },
  })
})

test('an unterminated literal inside a chain surfaces L002 with the caret on the opener', async () => {
  const core = await boot()
  const program = (literal) => [
    'search synth, filter',
    'seed 7',
    `solid(color: [0.1, 0.2, 0.3]).text(text: ${literal}, justify: "left").write(o0)`,
    'render(o0)',
  ].join('\n')

  for (const [src, message, end] of [
    [program('"""a\nb'), 'Unterminated triple-quoted string at line 3 col 42', 114],
    [program('"abc\nb"'), 'Unterminated string literal at line 3 col 42', 73],
  ]) {
    let caught
    try {
      core.compile(src)
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof SyntaxError, `expected a SyntaxError for ${message}`)
    assert.equal(caught.diagnostic.code, 'L002')
    assert.equal(caught.message, message)
    assert.deepEqual(caught.diagnostic.location, { line: 3, column: 42 })
    assert.deepEqual(caught.diagnostic.span, { start: 69, end })

    const rendered = core.formatDslError(src, caught).split('\n')
    assert.equal(rendered[0], `SyntaxError: ${message.slice(0, message.indexOf(' at line'))}`)
    assert.equal(rendered[1], '  --> line 3, column 42')
    const line = rendered.find((row) => row.startsWith('  3 | '))
    const caret = rendered[rendered.indexOf(line) + 1]
    assert.match(line, /text: "{1,3}/)
    assert.match(caret, /^\s+\^-- error here$/)
    // the caret sits under the opening quote, not under the argument name
    assert.equal(caret.indexOf('^'), line.indexOf('text: "') + 6)
  }
})
