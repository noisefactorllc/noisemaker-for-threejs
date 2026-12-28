// Comment placement inside argument lists, and comments at EOF without a trailing
// newline, for the shipped 2.x DSL frontend.
//
// Ground truth: the canonical lexer/parser in the shipped engine
// (export-kit/engine/noisemaker-shaders-core.esm.min.js). `shaders/src/lang/lexer.js`
// and `parser.js` are submodule content and are absent from this checkout, so every
// assertion below was read off the real engine, not assumed. The lexer emits one
// `COMMENT` token per `//...` (up to but excluding LF) or `/*...*/` run, skip
// comments between tokens, tracks line/col across LF, and the parser skips COMMENT
// tokens while walking argument lists, keeping them as `trailingComments` at EOF.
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
  for (const [ns, eff] of [['synth', 'solid'], ['filter', 'invert']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

// `search synth, filter` / `seed 7` / chain / `render(o0)`. The chain lands on line 3.
// `tail` is appended after the render directive so it sits at end of file.
function program(chain, tail = '') {
  return ['search synth, filter', 'seed 7', `${chain}.write(o0)`, 'render(o0)'].join('\n') + tail
}

const brief = (tokens) => tokens.map((t) => [t.type, t.lexeme, t.line, t.col])

// Blanks every COMMENT token's characters with spaces, preserving length and newlines,
// so line/column and therefore all diagnostics stay identical.
function blankComments(core, src) {
  const chars = [...src]
  for (const token of core.lex(src)) {
    if (token.type !== 'COMMENT') continue
    const { start, end } = token.position
    for (let i = start; i < end; i++) if (chars[i] !== '\n') chars[i] = ' '
  }
  return chars.join('')
}

function lexThrows(core, src) {
  try { core.lex(src); return null } catch (err) { return err }
}

test('// between positional arguments keeps both args and both tokens’ line/col', async () => {
  const core = await boot()
  const tokens = core.lex('solid(0.5, // c\n  0.7)')
  assert.deepEqual(brief(tokens), [
    ['IDENT', 'solid', 1, 1],
    ['LPAREN', '(', 1, 6],
    ['NUMBER', '0.5', 1, 7],
    ['COMMA', ',', 1, 10],
    ['COMMENT', '// c', 1, 12],
    ['NUMBER', '0.7', 2, 3],
    ['RPAREN', ')', 2, 6],
    ['EOF', '', 2, 7],
  ])
})

test('// after the last positional arg and before ) does not break the call', async () => {
  const core = await boot()
  assert.deepEqual(brief(core.lex('solid(0.5 // c\n)')), [
    ['IDENT', 'solid', 1, 1], ['LPAREN', '(', 1, 6], ['NUMBER', '0.5', 1, 7],
    ['COMMENT', '// c', 1, 11], ['RPAREN', ')', 2, 1], ['EOF', '', 2, 2],
  ])
})

test('// between named arguments keeps both keyword args and later line/col', async () => {
  const core = await boot()
  assert.deepEqual(brief(core.lex('solid(color: [1, 0, 0], // red\n  alpha: 0.5 // half\n)')), [
    ['IDENT', 'solid', 1, 1], ['LPAREN', '(', 1, 6], ['IDENT', 'color', 1, 7], ['COLON', ':', 1, 12],
    ['LBRACKET', '[', 1, 14], ['NUMBER', '1', 1, 15], ['COMMA', ',', 1, 16], ['NUMBER', '0', 1, 18],
    ['COMMA', ',', 1, 19], ['NUMBER', '0', 1, 21], ['RBRACKET', ']', 1, 22], ['COMMA', ',', 1, 23],
    ['COMMENT', '// red', 1, 25], ['IDENT', 'alpha', 2, 3], ['COLON', ':', 2, 8], ['NUMBER', '0.5', 2, 10],
    ['COMMENT', '// half', 2, 14], ['RPAREN', ')', 3, 1], ['EOF', '', 3, 2],
  ])
})

test('parser keeps positional arguments around comments in the list', async () => {
  const core = await boot()
  const ast = core.parse(core.lex(program('solid(0.5, // c\n  0.7)')))
  const call = ast.plans[0].chain[0]
  assert.equal(call.type, 'Call')
  assert.equal(call.name, 'solid')
  assert.deepEqual(call.args.map((a) => [a.type, a.value]), [['Number', 0.5], ['Number', 0.7]])
})

test('parser keeps keyword arguments around comments in the list', async () => {
  const core = await boot()
  const ast = core.parse(core.lex(program('solid(color: [1, 0, 0], // red\n  alpha: 0.5 // half\n)')))
  const call = ast.plans[0].chain[0]
  assert.deepEqual(Object.keys(call.kwargs), ['color', 'alpha'])
  assert.equal(call.kwargs.alpha.value, 0.5)
})

test('compiled plans + diagnostics match the comment-blanked source exactly', async () => {
  const core = await boot()
  for (const chain of [
    'solid(0.5, // c\n  0.7)',
    'solid(0.5 // c\n)',
    'solid(color: [1, 0, 0], // red\n  alpha: 0.5 // half\n)',
    'solid(color: [1, 0, 0], /* red */ alpha: 0.5)',
  ]) {
    const src = program(chain)
    const blanked = blankComments(core, src)
    assert.notEqual(blanked, src, `expected comments to be blanked in ${JSON.stringify(chain)}`)
    assert.deepEqual(core.compile(src), core.compile(blanked), `plan/diagnostic parity for ${JSON.stringify(chain)}`)
  }
})

test('diagnostic after an interleaved // comment reports the token’s own line/col', async () => {
  const core = await boot()
  // Unknown keyword `bogus` sits two lines below `color:` because of the comment line,
  // and its argument value `1` is what the parser reports at line 5 col 8.
  const result = core.compile(program('solid(color: [1, 0, 0],\n// c\nbogus: 1)'))
  const hit = result.diagnostics.find((d) => d.code === 'S001')
  assert.ok(hit, 'expected S001 Unknown argument')
  assert.match(hit.message, /Unknown argument 'bogus'/)
  assert.deepEqual(hit.location, { line: 5, column: 8 })
})

test('trailing // at EOF with no newline keeps the preceding token and ends at EOF', async () => {
  const core = await boot()
  assert.deepEqual(brief(core.lex('a // tail')), [
    ['IDENT', 'a', 1, 1], ['COMMENT', '// tail', 1, 3], ['EOF', '', 1, 10],
  ])
  assert.deepEqual(brief(core.lex('a\nb // t')), [
    ['IDENT', 'a', 1, 1], ['IDENT', 'b', 2, 1], ['COMMENT', '// t', 2, 3], ['EOF', '', 2, 7],
  ])
  assert.equal(lexThrows(core, 'a // tail'), null)
})

test('trailing // at EOF is recorded as trailingComments and compiles like a newline-ending file', async () => {
  const core = await boot()
  const src = program('solid(0.5)') + ' // tail'
  assert.equal(src.endsWith('\n'), false)
  const ast = core.parse(core.lex(src))
  // The parser stores the raw comment lexemes, not tokens; the token's own line/col
  // are asserted on the lexer output above.
  assert.deepEqual(ast.trailingComments, ['// tail'])
  assert.deepEqual(core.compile(src), core.compile(src + '\n'))
  assert.equal(core.compile(src).plans[0].chain.length, 2)
})

test('trailing /* block */ at EOF with no newline lexes cleanly and preserves the plan', async () => {
  const core = await boot()
  assert.deepEqual(brief(core.lex('a /* t */')), [
    ['IDENT', 'a', 1, 1], ['COMMENT', '/* t */', 1, 3], ['EOF', '', 1, 10],
  ])
  const src = program('solid(0.5)') + ' /* t */'
  assert.equal(src.endsWith('\n'), false)
  assert.deepEqual(core.parse(core.lex(src)).trailingComments, ['/* t */'])
  assert.deepEqual(core.compile(src), core.compile(src + '\n'))
})

test('unterminated /* at EOF raises L003 at the opening delimiter, not at EOF', async () => {
  const core = await boot()
  const src = 'a\n  /* oops'
  const err = lexThrows(core, src)
  assert.ok(err, 'expected the lexer to throw')
  assert.equal(err.name, 'SyntaxError')
  assert.equal(err.diagnostic.code, 'L003')
  assert.equal(err.diagnostic.stage, 'lexer')
  assert.equal(err.diagnostic.severity, 'error')
  assert.equal(err.diagnostic.message, 'Unterminated comment at line 2 col 3')
  assert.deepEqual(err.diagnostic.location, { line: 2, column: 3 })
  assert.deepEqual(err.diagnostic.span, { start: 4, end: src.length })
})

test('unterminated /* in a full program reports accurate line/col after earlier lines', async () => {
  const core = await boot()
  const src = program('solid(0.5)') + '\n  /* oops'
  const err = lexThrows(core, src)
  assert.ok(err, 'expected the lexer to throw')
  assert.equal(err.diagnostic.code, 'L003')
  assert.deepEqual(err.diagnostic.location, { line: 5, column: 3 })
  assert.equal(src.split('\n')[4], '  /* oops')
})

test('// and /* inside quoted strings stay literal text', async () => {
  const core = await boot()
  const tokens = core.lex('subchain(name: "a // b /* c")')
  assert.deepEqual(brief(tokens), [
    ['SUBCHAIN', 'subchain', 1, 1], ['LPAREN', '(', 1, 9], ['IDENT', 'name', 1, 10],
    ['COLON', ':', 1, 14], ['STRING', 'a // b /* c', 1, 16], ['RPAREN', ')', 1, 29],
    ['EOF', '', 1, 30],
  ])
  assert.equal(tokens.filter((t) => t.type === 'COMMENT').length, 0)
  // No COMMENT is emitted and no L003 is raised, so the quote is what ends the string.
  assert.equal(lexThrows(core, 'x "a /* b"'), null)
})

test('string text with comment markers survives into the compiled subchain name', async () => {
  const core = await boot()
  const result = core.compile(program('read(o0).subchain(name: "a // b /* c") { .invert() }'))
  assert.deepEqual(result.diagnostics, [])
  const begin = result.plans[0].chain.find((n) => n.op === '_subchain_begin')
  const end = result.plans[0].chain.find((n) => n.op === '_subchain_end')
  assert.equal(begin.args.name, 'a // b /* c')
  assert.equal(end.args.name, 'a // b /* c')
})

test('a real // comment after a string containing markers still ends at EOF', async () => {
  const core = await boot()
  const tokens = core.lex('x "a // b" // tail')
  assert.deepEqual(brief(tokens), [
    ['IDENT', 'x', 1, 1], ['STRING', 'a // b', 1, 3], ['COMMENT', '// tail', 1, 12], ['EOF', '', 1, 19],
  ])
})

test('// and /* inside single- and triple-quoted literals stay string text', async () => {
  const core = await boot()
  assert.deepEqual(brief(core.lex("solid('a // b', \"c /* d\")")), [
    ['IDENT', 'solid', 1, 1], ['LPAREN', '(', 1, 6], ['STRING', 'a // b', 1, 7],
    ['COMMA', ',', 1, 15], ['STRING', 'c /* d', 1, 17], ['RPAREN', ')', 1, 25], ['EOF', '', 1, 26],
  ])
  // Triple quotes: the markers are still content and no COMMENT is emitted.
  const triple = core.lex('x """c /* d"""')
  assert.deepEqual(brief(triple), [
    ['IDENT', 'x', 1, 1], ['STRING', 'c /* d', 1, 3], ['EOF', '', 1, 15],
  ])
  assert.equal(core.lex('subchain(name: "a /* b */ c")').filter((t) => t.type === 'COMMENT').length, 0)
})

test('block comments inside the argument list keep args and line/col across lines', async () => {
  const core = await boot()
  // Comment immediately after `(` spanning a newline: the following NUMBER and the
  // closing `)` carry the post-comment line/col.
  assert.deepEqual(brief(core.lex('solid(/* a\nb */ 0.5)')), [
    ['IDENT', 'solid', 1, 1], ['LPAREN', '(', 1, 6], ['COMMENT', '/* a\nb */', 1, 7],
    ['NUMBER', '0.5', 2, 6], ['RPAREN', ')', 2, 9], ['EOF', '', 2, 10],
  ])
  // Between two positional args, and directly before `)`.
  assert.deepEqual(brief(core.lex('solid(0.5, /* c */ 0.7)')), [
    ['IDENT', 'solid', 1, 1], ['LPAREN', '(', 1, 6], ['NUMBER', '0.5', 1, 7], ['COMMA', ',', 1, 10],
    ['COMMENT', '/* c */', 1, 12], ['NUMBER', '0.7', 1, 20], ['RPAREN', ')', 1, 23], ['EOF', '', 1, 24],
  ])
  // Parser side: neither spelling invents or drops an argument.
  for (const [chain, values] of [
    ['solid(/* a\nb */ 0.5)', [0.5]],
    ['solid(0.5 /* c */)', [0.5]],
    ['solid(0.5, /* c */ 0.7)', [0.5, 0.7]],
  ]) {
    const ast = core.parse(core.lex(program(chain)))
    assert.deepEqual(ast.plans[0].chain[0].args.map((a) => a.value), values, JSON.stringify(chain))
    assert.equal(ast.plans[0].chain[0].type, 'Call', JSON.stringify(chain))
  }
})

test('an unclosed call ending in a // comment reports P002 at EOF, not a lexer error', async () => {
  const core = await boot()
  // The comment runs to EOF without a newline, so `)` is genuinely missing: the
  // lexer still succeeds and the parser reports at the EOF token (after the comment).
  const src = 'search synth\nsolid(0.5 // c'
  assert.equal(src.endsWith('\n'), false)
  assert.equal(lexThrows(core, src), null)
  let thrown = null
  try { core.compile(src) } catch (e) { thrown = e }
  assert.ok(thrown, 'expected compile() to reject')
  assert.equal(thrown.name, 'SyntaxError')
  assert.equal(thrown.diagnostic.code, 'P002')
  assert.deepEqual(thrown.diagnostic.location, { line: 2, column: 15 })
  assert.deepEqual(thrown.diagnostic.span, { start: src.length, end: src.length })
})

test('an unterminated /* inside an argument list points at its own opening delimiter', async () => {
  const core = await boot()
  const src = 'search synth\nsolid(0.5 /* c'
  const err = lexThrows(core, src)
  assert.ok(err, 'expected the lexer to throw')
  assert.equal(err.diagnostic.code, 'L003')
  assert.equal(err.diagnostic.stage, 'lexer')
  assert.equal(err.diagnostic.message, 'Unterminated comment at line 2 col 11')
  assert.deepEqual(err.diagnostic.location, { line: 2, column: 11 })
  assert.deepEqual(err.diagnostic.span, { start: src.indexOf('/*'), end: src.length })
})

test('// stops only at LF, so a CRLF-terminated comment keeps the CR and still advances', async () => {
  const core = await boot()
  assert.deepEqual(brief(core.lex('a // t\r\n')), [
    ['IDENT', 'a', 1, 1], ['COMMENT', '// t\r', 1, 3], ['EOF', '', 2, 1],
  ])
  // A bare CR is whitespace, not a line break: line stays 1.
  assert.deepEqual(brief(core.lex('a // t\rb')), [
    ['IDENT', 'a', 1, 1], ['COMMENT', '// t\rb', 1, 3], ['EOF', '', 1, 9],
  ])
  assert.deepEqual(brief(core.lex('a\r\nb // t')), [
    ['IDENT', 'a', 1, 1], ['IDENT', 'b', 2, 1], ['COMMENT', '// t', 2, 3], ['EOF', '', 2, 7],
  ])
})
