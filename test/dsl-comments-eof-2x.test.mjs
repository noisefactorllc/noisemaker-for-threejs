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
  for (const [ns, eff] of [['synth', 'solid'], ['synth', 'noise'], ['filter', 'invert']]) {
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
// `position.start`/`position.end` are UTF-16 code-unit offsets, so the buffer must be
// split on code units too. Spreading `[...src]` walks code points and shifts the
// blanking window by one slot per surrogate pair, leaving comment text behind.
function blankComments(core, src) {
  const chars = src.split('')
  for (const token of core.lex(src)) {
    if (token.type !== 'COMMENT') continue
    const { start, end } = token.position
    for (let i = start; i < end; i++) if (chars[i] !== '\n') chars[i] = ' '
  }
  return chars.join('')
}

// Drops the parser-side comment annotations from a compiled result so two sources that
// differ only in comment text can be compared structurally. These keys hold comment
// lexemes the parser attached to nodes (`leadingComments`, `commentsBefore`, …); they
// are not part of the executed plan and legitimately differ from the blanked spelling,
// because a blanked source no longer has a COMMENT token to attach.
const COMMENT_KEYS = new Set(['leadingComments', 'trailingComments', 'commentsBefore', 'commentsAtEnd'])
function withoutComments(value) {
  if (Array.isArray(value)) return value.map(withoutComments)
  if (!value || typeof value !== 'object') return value
  const out = {}
  for (const [key, inner] of Object.entries(value)) {
    if (COMMENT_KEYS.has(key)) continue
    out[key] = withoutComments(inner)
  }
  return out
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

// Named-argument values stay bound to their own keys when a comment sits after the
// colon, after the value, after the separating comma, or before `)`. Only the value's
// own location moves; no value leaks into positional `args` and no key is renamed.
const NAMED_KW = (call) => Object.entries(call.kwargs).map(([k, v]) => [k, v.type, v.value, v.loc.line, v.loc.col])

test('a comment on either side of a named value keeps both named keys and their values', async () => {
  const core = await boot()
  const control = core.parse(core.lex(program('noise(seed: 1, octaves: 2)'))).plans[0].chain[0]
  assert.deepEqual(Object.keys(control.kwargs), ['seed', 'octaves'])
  assert.equal(control.args.length, 0)
  // `seed: 1, octaves: 2` — the value nodes are the only thing a comment may shift.
  for (const [chain, seedCol, octavesCol] of [
    ['noise(seed: /*b*/ 1, octaves: 2)', 19, 31],
    ['noise(seed: 1 /*c*/, octaves: 2)', 13, 31],
    ['noise(seed: 1, /*d*/ octaves: 2)', 13, 31],
    ['noise(seed: 1, octaves: /*f*/ 2)', 13, 31],
    ['noise(seed: /*b*/ 1 /*c*/, /*d*/ octaves: /*f*/ 2 /*e*/)', 19, 49],
  ]) {
    const call = core.parse(core.lex(program(chain))).plans[0].chain[0]
    assert.equal(call.type, 'Call', chain)
    assert.equal(call.name, 'noise', chain)
    assert.deepEqual(NAMED_KW(call), [
      ['seed', 'Number', 1, 3, seedCol],
      ['octaves', 'Number', 2, 3, octavesCol],
    ], chain)
    assert.equal(call.args.length, 0, `${chain} must not gain a positional argument`)
  }
})

test('a multiline block comment between a named value and the next key keeps key binding and locations', async () => {
  const core = await boot()
  // Line 3 splits inside the comment, so the whole tail of the call lands on line 4.
  assert.deepEqual(
    brief(core.lex(program('noise(seed: /* a\nb */ 1, octaves: 2)'))).filter((t) => t[2] >= 3),
    [
      ['IDENT', 'noise', 3, 1], ['LPAREN', '(', 3, 6], ['IDENT', 'seed', 3, 7], ['COLON', ':', 3, 11],
      ['COMMENT', '/* a\nb */', 3, 13], ['NUMBER', '1', 4, 6], ['COMMA', ',', 4, 7],
      ['IDENT', 'octaves', 4, 9], ['COLON', ':', 4, 16], ['NUMBER', '2', 4, 18], ['RPAREN', ')', 4, 19],
      ['DOT', '.', 4, 20], ['WRITE', 'write', 4, 21], ['LPAREN', '(', 4, 26],
      ['OUTPUT_REF', 'o0', 4, 27], ['RPAREN', ')', 4, 29],
      ['RENDER', 'render', 5, 1], ['LPAREN', '(', 5, 7], ['OUTPUT_REF', 'o0', 5, 8],
      ['RPAREN', ')', 5, 10], ['EOF', '', 5, 11],
    ],
  )
  const call = core.parse(core.lex(program('noise(seed: /* a\nb */ 1, octaves: 2)'))).plans[0].chain[0]
  assert.deepEqual(NAMED_KW(call), [['seed', 'Number', 1, 4, 6], ['octaves', 'Number', 2, 4, 18]])
  assert.equal(call.args.length, 0)
  // The split comment changes only locations, never the compiled plan.
  const src = program('noise(seed: /* a\nb */ 1, octaves: 2)')
  assert.deepEqual(core.compile(src), core.compile(blankComments(core, src)))
  assert.deepEqual(core.compile(src).diagnostics, [])
  // Same call with the comment moved to the gap before the second key.
  const shifted = core.parse(core.lex(program('noise(seed: 1, /* a\nb */ octaves: 2)'))).plans[0].chain[0]
  assert.deepEqual(NAMED_KW(shifted), [['seed', 'Number', 1, 3, 13], ['octaves', 'Number', 2, 4, 15]])
})

test('line-splitting comments at every post-key boundary keep both keys, both values and their original locations', async () => {
  const core = await boot()
  // Each block comment below ends its own line, so the call drifts from line 3 to
  // line 7. All of them sit after a `:`, so only the token locations in the list
  // below can move; key binding must not.
  const chain = 'noise(seed: /*a\n*/ 1 /*c\n*/, /*d\n*/ octaves: 2 /*e\n*/)'
  const src = program(chain)
  const control = core.parse(core.lex(program('noise(seed : 1, octaves: 2)'))).plans[0].chain[0]
  assert.deepEqual(control.kwargs.seed.value, 1)
  assert.deepEqual(control.kwargs.octaves.value, 2)
  // Original token positions, read off the real lexer: the value tokens sit after the
  // comment that hides them, not at the column they would occupy with the comment removed.
  assert.deepEqual(
    brief(core.lex(src)).filter((t) => t[2] >= 3),
    [
      ['IDENT', 'noise', 3, 1], ['LPAREN', '(', 3, 6], ['IDENT', 'seed', 3, 7], ['COLON', ':', 3, 11],
      ['COMMENT', '/*a\n*/', 3, 13], ['NUMBER', '1', 4, 4],
      ['COMMENT', '/*c\n*/', 4, 6], ['COMMA', ',', 5, 3],
      ['COMMENT', '/*d\n*/', 5, 5], ['IDENT', 'octaves', 6, 4], ['COLON', ':', 6, 11], ['NUMBER', '2', 6, 13],
      ['COMMENT', '/*e\n*/', 6, 15], ['RPAREN', ')', 7, 3], ['DOT', '.', 7, 4], ['WRITE', 'write', 7, 5],
      ['LPAREN', '(', 7, 10], ['OUTPUT_REF', 'o0', 7, 11], ['RPAREN', ')', 7, 13],
      ['RENDER', 'render', 8, 1], ['LPAREN', '(', 8, 7], ['OUTPUT_REF', 'o0', 8, 8],
      ['RPAREN', ')', 8, 10], ['EOF', '', 8, 11],
    ],
  )
  const call = core.parse(core.lex(src)).plans[0].chain[0]
  assert.equal(call.type, 'Call')
  assert.equal(call.name, 'noise')
  // Same keys, same values as the comment-free control; only the value locations move.
  assert.deepEqual(NAMED_KW(call).map(([k, t, v]) => [k, t, v]), [['seed', 'Number', 1], ['octaves', 'Number', 2]])
  assert.deepEqual(NAMED_KW(call), [['seed', 'Number', 1, 4, 4], ['octaves', 'Number', 2, 6, 13]])
  assert.equal(call.args.length, 0, 'no named value may be reinterpreted as positional')
  // Blanking the comments leaves key binding and diagnostics untouched.
  const blanked = blankComments(core, src)
  assert.notEqual(blanked, src)
  assert.deepEqual(NAMED_KW(core.parse(core.lex(blanked)).plans[0].chain[0]), NAMED_KW(call))
  assert.deepEqual(core.compile(src), core.compile(blanked))
  assert.deepEqual(core.compile(src).diagnostics, [])
})

test('a missing ) after a commented named list is still reported at render, after the comments', async () => {
  const core = await boot()
  for (const [src, line, start, end] of [
    // Inline comment before the newline: render still lands on line 3.
    ['search synth\nnoise(seed: 1 /*c*/\nrender(o0)', 3, 33, 39],
    // A line-splitting comment pushes render to line 4; the span still covers `render`.
    ['search synth\nnoise(seed: 1 /*c\n*/, octaves: 2\nrender(o0)', 4, 46, 52],
  ]) {
    assert.equal(lexThrows(core, src), null, `${JSON.stringify(src)} must lex cleanly`)
    let thrown = null
    try { core.parse(core.lex(src)) } catch (e) { thrown = e }
    assert.ok(thrown, `expected a parser error for ${JSON.stringify(src)}`)
    assert.equal(thrown.diagnostic.code, 'P002')
    assert.equal(thrown.diagnostic.stage, 'parser')
    assert.deepEqual(thrown.diagnostic.location, { line, column: 1 })
    assert.equal(thrown.diagnostic.message, `Expect ')' at line ${line} col 1`)
    assert.deepEqual(thrown.diagnostic.span, { start, end })
    assert.equal(src.slice(start, end), 'render')
  }
})

test('a missing ) after noise(seed: 1 is reported at render on the next line as P002', async () => {
  const core = await boot()
  const src = 'search synth\nnoise(seed: 1\nrender(o0)'
  assert.equal(lexThrows(core, src), null, 'the missing ) is a parser error, not a lexer error')
  let thrown = null
  try { core.parse(core.lex(src)) } catch (e) { thrown = e }
  assert.ok(thrown, 'expected the parser to reject')
  assert.equal(thrown.name, 'SyntaxError')
  assert.equal(thrown.diagnostic.code, 'P002')
  assert.equal(thrown.diagnostic.stage, 'parser')
  assert.equal(thrown.diagnostic.message, "Expect ')' at line 3 col 1")
  assert.deepEqual(thrown.diagnostic.location, { line: 3, column: 1 })
  // The span covers the token the parser gave up on, not the unclosed `(`.
  assert.deepEqual(thrown.diagnostic.span, { start: 27, end: 33 })
  assert.equal(src.slice(27, 33), 'render')
})

// A comment placed between a key and its `:` is not covered here. This test only
// checks that the comment-free spelling with the same spacing binds both keys.
test('the comment-free spaced spelling of noise(seed : 1, octaves: 2) binds both keys', async () => {
  const core = await boot()
  const spaced = core.parse(core.lex(program('noise(seed : 1, octaves: 2)'))).plans[0].chain[0]
  assert.deepEqual(NAMED_KW(spaced), [['seed', 'Number', 1, 3, 14], ['octaves', 'Number', 2, 3, 26]])
  assert.equal(spaced.args.length, 0)
})

// --- Comment-flanking boundaries -------------------------------------------------
// Each block below pins behavior read off the shipped engine, including the places
// where a comment is NOT interchangeable with plain whitespace.

test('blankComments preserves UTF-16 length and strips every comment delimiter', async () => {
  const core = await boot()
  // The lexer reports `position.start`/`position.end` as UTF-16 code-unit offsets.
  // A helper that indexes a spread `[...src]` walks code points instead, so any
  // astral character earlier in the line shifts the blanking window one slot per
  // surrogate pair and leaves comment text behind.
  for (const src of [
    'x /* 😀 */ y',
    'solid("😀", /*c*/ 0.5)',
    '/*𝕏*/ q',
    'search synth\nsolid("🇺🇸", /*c*/ 0.5).write(o0)\nrender(o0)',
  ]) {
    const blanked = blankComments(core, src)
    assert.equal(blanked.length, src.length, `length must be preserved for ${JSON.stringify(src)}`)
    assert.ok(!blanked.includes('/*'), `no /* may survive in ${JSON.stringify(blanked)}`)
    assert.ok(!blanked.includes('//'), `no // may survive in ${JSON.stringify(blanked)}`)
    // Every non-comment token keeps its exact lexeme at its exact span.
    const before = core.lex(src).filter((t) => t.type !== 'COMMENT' && t.type !== 'EOF')
    const after = core.lex(blanked).filter((t) => t.type !== 'COMMENT' && t.type !== 'EOF')
    assert.deepEqual(brief(after), brief(before), JSON.stringify(src))
  }
})

test('an astral literal keeps plan and diagnostic parity once its comment is blanked', async () => {
  const core = await boot()
  const src = 'search synth\nsolid("😀", /*c*/ 0.5).write(o0)\nrender(o0)'
  const blanked = blankComments(core, src)
  assert.notEqual(blanked, src)
  assert.deepEqual(core.compile(blanked), core.compile(src))
  // `solid` resolves, but the second positional argument is not part of its
  // signature, so the single diagnostic is S001 at the offending string's column.
  assert.deepEqual(core.compile(src).diagnostics.map((d) => d.code), ['S001'])
  // That column sits after the astral pair, so code-unit/code-point span math is
  // exercised; blanking must not shift it.
  assert.deepEqual(core.compile(src).diagnostics.map((d) => d.location), [{ line: 2, column: 7 }])
})

test('a comment between a keyword value and its colon is not skipped, unlike a space', async () => {
  const core = await boot()
  // Space spelling parses; the comment spelling leaves `seed` followed by COMMENT,
  // so parseKwarg/parseCall never reach the colon.
  const spaced = core.parse(core.lex(program('noise(seed : 1, octaves: 2)'))).plans[0].chain[0]
  assert.deepEqual(NAMED_KW(spaced).map(([k, , v]) => [k, v]), [['seed', 1], ['octaves', 2]])
  for (const chain of ['noise(seed /*c*/ : 1, octaves: 2)', 'noise(seed /*c*/: 1)']) {
    let thrown = null
    try { core.parse(core.lex(program(chain))) } catch (e) { thrown = e }
    assert.ok(thrown, `expected a parser error for ${chain}`)
    assert.equal(thrown.diagnostic.code, 'P002', chain)
    assert.equal(thrown.diagnostic.stage, 'parser', chain)
    // The span is the colon the parser gave up on, not the comment.
    const loc = thrown.diagnostic.location
    assert.match(thrown.diagnostic.message, new RegExp(`^Expect '\\)' at line ${loc.line} col ${loc.column}$`), chain)
  }
})

test('a comment between a callee name and its ( is a hard error whose span is the comment', async () => {
  const core = await boot()
  // Whitespace is allowed there; a comment is not. Pin the code, stage and span so a
  // future change that starts tolerating it shows up as a deliberate edit.
  for (const [src, code] of [
    ['search synth\nsolid(0.5).write(o0)\nrender /*c*/ (o0)', 'P001'],
    ['search synth\nsolid /*c*/ (0.5).write(o0)\nrender(o0)', 'P001'],
    ['search synth\nsolid(0.5).write /*c*/ (o0)\nrender(o0)', 'P001'],
  ]) {
    let thrown = null
    try { core.compile(src) } catch (e) { thrown = e }
    assert.ok(thrown, `expected compile() to reject ${JSON.stringify(src)}`)
    assert.equal(thrown.diagnostic.code, code, src)
    assert.equal(thrown.diagnostic.stage, 'parser', src)
    const { start, end } = thrown.diagnostic.span
    assert.equal(src.slice(start, end), '/*c*/', `${JSON.stringify(src)} span must cover the comment`)
    const loc = thrown.diagnostic.location
    assert.equal(thrown.diagnostic.message, `Expect '(' at line ${loc.line} col ${loc.column}`, src)
  }
})

test('the seed directive rejects a comment before its value and reports the comment span', async () => {
  const core = await boot()
  assert.deepEqual(core.compile('search synth\nseed 7\nrender(o0)').diagnostics, [])
  assert.deepEqual(core.compile('search synth\nseed     7\nrender(o0)').diagnostics, [])
  for (const src of ['search synth\nseed /*c*/ 7\nrender(o0)', 'search synth\nseed/*c*/ 7\nrender(o0)']) {
    let thrown = null
    try { core.compile(src) } catch (e) { thrown = e }
    assert.ok(thrown, `expected a seed error for ${JSON.stringify(src)}`)
    assert.equal(thrown.diagnostic.code, 'P011')
    assert.equal(thrown.diagnostic.stage, 'parser')
    const { start, end } = thrown.diagnostic.span
    assert.equal(src.slice(start, end), '/*c*/')
    const loc = thrown.diagnostic.location
    assert.equal(
      thrown.diagnostic.message,
      `The seed must be a whole number from 0 to 4294967295 at line ${loc.line} col ${loc.column}`,
    )
  }
  // After the value the comment is harmless.
  assert.deepEqual(core.compile('search synth\nseed 7 /*c*/\nrender(o0)').diagnostics, [])
})

test('search tolerates a trailing comment but not one before the namespace', async () => {
  const core = await boot()
  const okTail = core.parse(core.lex('search synth /*c*/\nsolid(0.5).write(o0)\nrender(o0)'))
  assert.deepEqual(okTail.namespace.searchOrder ?? okTail.namespace.order, ['synth'])
  let thrown = null
  try { core.compile('search /*c*/ synth\nsolid(0.5).write(o0)\nrender(o0)') } catch (e) { thrown = e }
  assert.ok(thrown, 'expected a P004 for a comment between search and its namespace')
  assert.equal(thrown.diagnostic.code, 'P004')
  assert.equal(thrown.diagnostic.stage, 'parser')
  assert.equal('search /*c*/ synth'.slice(thrown.diagnostic.span.start, thrown.diagnostic.span.end), '/*c*/')
})

test('/*/ and /*** are unterminated, and bare delimiters never emit a COMMENT', async () => {
  const core = await boot()
  // `/*/` has no `*/`, so the whole run is unterminated and reports at its opener.
  for (const [src, start, end] of [['/*/', 0, 3], ['a /*/', 2, 5], ['/***', 0, 4], ['/* *', 0, 4]]) {
    const err = lexThrows(core, src)
    assert.ok(err, `expected L003 for ${JSON.stringify(src)}`)
    assert.equal(err.diagnostic.code, 'L003', src)
    assert.deepEqual(err.diagnostic.location, { line: 1, column: start + 1 }, src)
    assert.deepEqual(err.diagnostic.span, { start, end }, src)
    assert.equal(err.diagnostic.message, `Unterminated comment at line 1 col ${start + 1}`, src)
  }
  // A lone `/` or `*`, or the two separated, are plain operator tokens at EOF.
  assert.deepEqual(brief(core.lex('a /')), [['IDENT', 'a', 1, 1], ['SLASH', '/', 1, 3], ['EOF', '', 1, 4]])
  assert.deepEqual(brief(core.lex('a / *')), [
    ['IDENT', 'a', 1, 1], ['SLASH', '/', 1, 3], ['STAR', '*', 1, 5], ['EOF', '', 1, 6],
  ])
  // An empty `//` is still one COMMENT token that spans exactly its two characters.
  assert.deepEqual(brief(core.lex('a //')), [['IDENT', 'a', 1, 1], ['COMMENT', '//', 1, 3], ['EOF', '', 1, 5]])
})

test('trailingComments keeps order, keeps duplicates, and is absent (not empty) when unused', async () => {
  const core = await boot()
  const base = 'search synth\nsolid(0.5).write(o0)\nrender(o0)'
  const tail = (t) => core.parse(core.lex(base + t))
  // No trailing comment: the key is absent entirely, so callers can rely on the shape.
  assert.equal('trailingComments' in tail(''), false)
  assert.deepEqual(tail(' /* a */').trailingComments, ['/* a */'])
  assert.deepEqual(tail(' /* a */ /* b */').trailingComments, ['/* a */', '/* b */'])
  assert.deepEqual(tail('\n/*c*/\n').trailingComments, ['/*c*/'])
  // Identical lexemes are not de-duplicated and order is source order, not sorted.
  assert.deepEqual(tail(' /* a */ /* a */').trailingComments, ['/* a */', '/* a */'])
  assert.deepEqual(tail(' /* b */ // a').trailingComments, ['/* b */', '// a'])
  // A comment before `render` belongs to render, not to the trailing list.
  const before = core.parse(core.lex('search synth\nsolid(0.5).write(o0)\n/*c*/ render(o0)'))
  assert.equal('trailingComments' in before, false)
  assert.deepEqual(before.render.leadingComments, ['/*c*/'])
})

test('a comment never opens a nested comment, and a stray closer stays an operator', async () => {
  const core = await boot()
  // A `/*` inside a `//` run is plain text: the line comment still ends at LF.
  assert.deepEqual(brief(core.lex('a // /* b')), [
    ['IDENT', 'a', 1, 1], ['COMMENT', '// /* b', 1, 3], ['EOF', '', 1, 10],
  ])
  assert.deepEqual(brief(core.lex('a // /*\nb')), [
    ['IDENT', 'a', 1, 1], ['COMMENT', '// /*', 1, 3], ['IDENT', 'b', 2, 1], ['EOF', '', 2, 2],
  ])
  // `*/` inside a `//` run is plain text too, not a closer and not an error.
  assert.deepEqual(brief(core.lex('a // */ b')), [
    ['IDENT', 'a', 1, 1], ['COMMENT', '// */ b', 1, 3], ['EOF', '', 1, 10],
  ])
  // Block comments do not nest: the run ends at the FIRST `*/`, so an inner opener
  // is just characters and the tail is source again.
  assert.deepEqual(brief(core.lex('a /* /* */ b')), [
    ['IDENT', 'a', 1, 1], ['COMMENT', '/* /* */', 1, 3], ['IDENT', 'b', 1, 12], ['EOF', '', 1, 13],
  ])
  // A `*/` after a closed block comment is not consumed as a closer; it lexes as
  // STAR then SLASH, which the parser rejects later rather than the lexer.
  assert.deepEqual(brief(core.lex('a /* */ */ b')), [
    ['IDENT', 'a', 1, 1], ['COMMENT', '/* */', 1, 3],
    ['STAR', '*', 1, 9], ['SLASH', '/', 1, 10], ['IDENT', 'b', 1, 12], ['EOF', '', 1, 13],
  ])
  // Two adjacent comments are two tokens, not one merged run.
  assert.deepEqual(brief(core.lex('a /* */ /* */ b')).filter((t) => t[0] === 'COMMENT'), [
    ['COMMENT', '/* */', 1, 3], ['COMMENT', '/* */', 1, 9],
  ])
})

test('a CR inside a comment is text; only LF advances the line counter', async () => {
  const core = await boot()
  // `//` runs end at LF only, so a CRLF line comment keeps the CR in its lexeme but
  // still ends the token before the LF, and the next line starts at col 1.
  assert.deepEqual(brief(core.lex('a // x\r\nb')), [
    ['IDENT', 'a', 1, 1], ['COMMENT', '// x\r', 1, 3], ['IDENT', 'b', 2, 1], ['EOF', '', 2, 2],
  ])
  // A bare CR is not a line break for a `//` run: the comment swallows the rest.
  assert.deepEqual(brief(core.lex('a // x\rb')), [
    ['IDENT', 'a', 1, 1], ['COMMENT', '// x\rb', 1, 3], ['EOF', '', 1, 9],
  ])
  // Inside a block comment a CRLF advances the line but a lone CR does not.
  assert.deepEqual(brief(core.lex('a /* x\r\n y */ b')), [
    ['IDENT', 'a', 1, 1], ['COMMENT', '/* x\r\n y */', 1, 3], ['IDENT', 'b', 2, 7], ['EOF', '', 2, 8],
  ])
  assert.deepEqual(brief(core.lex('a /* x\r y */ b')), [
    ['IDENT', 'a', 1, 1], ['COMMENT', '/* x\r y */', 1, 3], ['IDENT', 'b', 1, 14], ['EOF', '', 1, 15],
  ])
  // The parser keeps the CR as part of the trailing comment lexeme.
  const trailing = core.parse(core.lex(program('solid(0.5)', '\n// x\r\n')))
  assert.deepEqual(trailing.trailingComments, ['// x\r'])
})

test('a comment-only source still lexes to EOF and fails on the missing search', async () => {
  const core = await boot()
  // A comment-only source lexes to comments plus exactly one EOF — never a bare
  // empty token list, and never a phantom trailing token.
  for (const src of ['', '   ', '\n\n', '/* only */', '// only', '/*a*/ /*b*/', '\n/*a*/ // b\n']) {
    const tokens = core.lex(src)
    assert.deepEqual(
      brief(tokens).filter((t) => t[0] !== 'COMMENT' && t[0] !== 'EOF'), [],
      JSON.stringify(src),
    )
    assert.equal(tokens.length, tokens.filter((t) => t.type === 'COMMENT').length + 1, JSON.stringify(src))
    assert.equal(tokens[tokens.length - 1].type, 'EOF', JSON.stringify(src))
    assert.equal(tokens.filter((t) => t.type === 'EOF').length, 1, JSON.stringify(src))
  }
  // compile() rejects them all with P004, and the span is the zero-width EOF point
  // at the very end of the source — not at the comment.
  for (const [src, line, column] of [
    ['', 1, 1], ['   ', 1, 4], ['\n\n', 3, 1],
    ['/* only */', 1, 11], ['// only', 1, 8], ['/*a*/ /*b*/', 1, 12],
  ]) {
    let thrown = null
    try { core.compile(src) } catch (e) { thrown = e }
    assert.ok(thrown, `expected P004 for ${JSON.stringify(src)}`)
    assert.equal(thrown.diagnostic.code, 'P004', src)
    assert.equal(thrown.diagnostic.stage, 'parser', src)
    assert.deepEqual(thrown.diagnostic.location, { line, column }, src)
    assert.deepEqual(thrown.diagnostic.span, { start: src.length, end: src.length }, src)
  }
  // A program with a valid search and no chains is accepted with no diagnostics.
  for (const src of ['search synth\nrender(o0)', 'search synth\n/*c*/\nrender(o0)', 'search synth']) {
    assert.deepEqual(core.compile(src).diagnostics, [], JSON.stringify(src))
  }
})

test('a comment quoting a delimiter does not leak into the token stream', async () => {
  const core = await boot()
  // A block comment containing `"` must not start a string; a line comment
  // containing `*/` must not close anything.
  assert.deepEqual(brief(core.lex('solid(/*"*/ 0.5) // */')), [
    ['IDENT', 'solid', 1, 1], ['LPAREN', '(', 1, 6], ['COMMENT', '/*"*/', 1, 7],
    ['NUMBER', '0.5', 1, 13], ['RPAREN', ')', 1, 16], ['COMMENT', '// */', 1, 18],
    ['EOF', '', 1, 23],
  ])
  // Blanking both comments leaves the same program shape with the same spans.
  const src = 'solid(/*"*/ 0.5) // */'
  const blanked = blankComments(core, src)
  assert.equal(blanked, 'solid(      0.5)      ')
  assert.deepEqual(
    brief(core.lex(blanked)).filter((t) => t[0] !== 'COMMENT' && t[0] !== 'EOF'),
    brief(core.lex(src)).filter((t) => t[0] !== 'COMMENT' && t[0] !== 'EOF'),
  )
})

test('an unterminated comment reports its opener line/col across CRLF and bare CR', async () => {
  const core = await boot()
  // LF and CRLF both advance the line; a bare CR does not. The span is always the
  // two-character opener, never the end of the source.
  for (const [src, line, column, start, end] of [
    ['a\nb /*', 2, 3, 4, 6],
    ['a\r\nb /*', 2, 3, 5, 7],
    ['a\rb /*', 1, 5, 4, 6],
  ]) {
    const err = lexThrows(core, src)
    assert.ok(err, `expected L003 for ${JSON.stringify(src)}`)
    assert.equal(err.diagnostic.code, 'L003', src)
    assert.deepEqual(err.diagnostic.location, { line, column }, src)
    assert.deepEqual(err.diagnostic.span, { start, end }, src)
    assert.equal(src.slice(start, end), '/*', src)
    assert.equal(err.diagnostic.message, `Unterminated comment at line ${line} col ${column}`, src)
  }
})

test('lex rejects non-string sources with a TypeError instead of coercing', async () => {
  const core = await boot()
  for (const [value, label] of [[null, 'null'], [undefined, 'undefined'], [5, 'number'], [{}, 'object'], [[], 'object']]) {
    let thrown = null
    try { core.lex(value) } catch (e) { thrown = e }
    assert.ok(thrown, `expected lex() to reject ${label}`)
    assert.equal(thrown.constructor, TypeError, label)
    assert.equal(thrown.message, `lex() expects a string source, got ${label}`, label)
    assert.equal(thrown.diagnostic, undefined, `${label} must not carry a diagnostic`)
  }
})

test('a comment after a completed argument is skipped, but not after the write/render output', async () => {
  const core = await boot()
  // Contract pinned from the shipped engine: inside an argument list a COMMENT that
  // follows a finished argument or precedes the first one is simply skipped, so the
  // call still parses. This holds for positional args, named args, and the subchain body.
  for (const chain of [
    'solid(0.5 /*c*/)',
    'solid(/*c*/0.5)',
    'noise(seed: 1 /*c*/)',
    'noise(/*c*/seed: 1)',
    'read(o0).subchain(name: "s") { /*c*/ .invert() }',
    'read(o0). /*c*/ invert()',
  ]) {
    let thrown = null
    let plan = null
    try { plan = core.compile(program(chain)) } catch (e) { thrown = e }
    assert.equal(thrown, null, `expected ${JSON.stringify(chain)} to compile`)
    // The comment is inert for *execution*: the same program with it blanked produces a
    // plan that differs at most in the recorded comment text. `leadingComments` is a
    // parser-side annotation, so a strict deepEqual against the blanked source would fail
    // for any chain where the comment lands before a call (see the subchain/dot cases).
    assert.deepEqual(withoutComments(plan), withoutComments(core.compile(blankComments(core, program(chain)))))
    // A comment that sits inside an argument list is dropped rather than recorded, so
    // no chain node may carry a comment field for those two spellings.
    if (!chain.includes('.')) {
      for (const node of plan.plans[0].chain) {
        assert.equal(node.leadingComments, undefined, chain)
        assert.equal(node.trailingComments, undefined, chain)
      }
    }
  }
  // The output argument of write/render is the documented exception: a comment
  // directly after `o0` is NOT skipped, so the parser stops on it. The diagnostic must
  // point at the comment's own lexed line/col, not at `)` and not at EOF.
  for (const [src, code] of [
    ['search synth, filter\nsolid(0.5).write(o0 /*c*/)\nrender(o0)', 'P002'],
    ['search synth, filter\nread(o0).invert().write(o0)\nrender(o0 /*c*/)', 'P002'],
    ['search synth, filter\nread(o0).invert().write(o0)\nrender(/*c*/ o0)', 'P005'],
  ]) {
    let thrown = null
    try { core.compile(src) } catch (e) { thrown = e }
    assert.ok(thrown, `expected compile() to reject ${JSON.stringify(src)}`)
    assert.equal(thrown.diagnostic.code, code, src)
    assert.equal(thrown.diagnostic.stage, 'parser', src)
    const { start, end } = thrown.diagnostic.span
    assert.equal(src.slice(start, end), '/*c*/', `${src} span must cover the comment`)
    const comment = core.lex(src).find((t) => t.type === 'COMMENT')
    assert.deepEqual(thrown.diagnostic.location, { line: comment.line, column: comment.col }, src)
  }
})

test('an empty block comment is one COMMENT token and never merges with a neighbour', async () => {
  const core = await boot()
  // `/**/` has an empty body; `/***/` and `/****/` put asterisks against the closer, so
  // the closer must be the final `*/` of the run, not the first `*` followed by `/`.
  for (const [src, lexeme, end] of [['/**/', '/**/', 4], ['/***/', '/***/', 5], ['/****/', '/****/', 6]]) {
    assert.deepEqual(brief(core.lex(src)), [
      ['COMMENT', lexeme, 1, 1],
      ['EOF', '', 1, end + 1],
    ], src)
  }
  // Adjacent to real tokens and to another comment, each run stays its own token and the
  // following token's column is unchanged by the star count.
  assert.deepEqual(brief(core.lex('a/***/b')), [
    ['IDENT', 'a', 1, 1], ['COMMENT', '/***/', 1, 2], ['IDENT', 'b', 1, 7], ['EOF', '', 1, 8],
  ])
  assert.deepEqual(brief(core.lex('/**//**/')).filter((t) => t[0] === 'COMMENT'), [
    ['COMMENT', '/**/', 1, 1], ['COMMENT', '/**/', 1, 5],
  ])
})

test('a comment containing an astral character keeps UTF-16 code-unit spans and columns', async () => {
  const core = await boot()
  // `position` offsets and `col` are UTF-16 code units, so a two-code-unit character
  // inside a comment advances both by two; a code-point walk would shift every later
  // token by one per surrogate pair.
  const tokens = core.lex('solid(/*\u{1F600}*/ 0.5)')
  assert.deepEqual(brief(tokens), [
    ['IDENT', 'solid', 1, 1], ['LPAREN', '(', 1, 6], ['COMMENT', '/*\u{1F600}*/', 1, 7],
    ['NUMBER', '0.5', 1, 14], ['RPAREN', ')', 1, 17], ['EOF', '', 1, 18],
  ])
  assert.deepEqual(tokens[2].position, { line: 1, column: 7, start: 6, end: 12 })
  assert.equal(tokens[2].lexeme.length, 6)
  // Blanking it with the shared helper keeps the source length in the same units and
  // touches only the comment windows, which is only true when the window is measured in
  // the same code-unit space as `position`.
  const src = 'solid(/*\u{1F600}*/ 0.5) // \u{1F600}'
  const blanked = blankComments(core, src)
  assert.equal(blanked.length, src.length)
  const comments = core.lex(src).filter((t) => t.type === 'COMMENT')
  assert.deepEqual(comments.map((t) => [t.position.start, t.position.end]), [[6, 12], [18, 23]])
  // Every index outside a comment window is byte-for-byte preserved.
  const inside = new Set()
  for (const t of comments) for (let i = t.position.start; i < t.position.end; i++) inside.add(i)
  for (let i = 0; i < src.length; i++) {
    if (inside.has(i)) assert.equal(blanked[i], ' ', `index ${i}`)
    else assert.equal(blanked[i], src[i], `index ${i}`)
  }
  assert.equal(blanked, 'solid(       0.5)      ')
})

test('lex and compile are deterministic and do not mutate a caller-held token array', async () => {
  const core = await boot()
  const src = program('solid(0.5 /*c*/)')
  assert.deepEqual(core.compile(src), core.compile(src))
  const tokens = core.lex(src)
  const snapshot = brief(tokens)
  const first = core.parse(tokens)
  assert.deepEqual(brief(tokens), snapshot, 'parse() must not rewrite the token array')
  assert.deepEqual(core.parse(tokens), first, 're-parsing the same tokens must give the same AST')
})
