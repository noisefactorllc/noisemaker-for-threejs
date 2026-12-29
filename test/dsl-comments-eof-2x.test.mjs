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
