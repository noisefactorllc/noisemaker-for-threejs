// Empty-program and semicolon statement-separator parity for the 2.x DSL.
//
// Ground truth: reference/01-dsl-frontend.md §3.1 (parseProgram: leading `SEMICOLON`
// tokens are skipped before comments are collected, trailing semicolons are consumed
// after `search`, after every statement, and after `render`; `render` terminates the
// program) and §1.4 (a `;` is a single-char `SEMICOLON` token, and inside a quoted or
// triple-quoted string it is ordinary string content). Expectations below were read
// from the shipped export-kit engine, not assumed: no mocks.
//
// Pinned contract:
//  - "" / whitespace-only / comment-only sources lex to (comments +) EOF and fail
//    `parse` only with the P004 "missing search" diagnostic at the EOF position.
//  - Top-level `;` separates statements and is idempotent: leading, trailing and
//    consecutive semicolons, with or without newlines, never change the parse tree.
//  - A `;` inside a string literal stays in the STRING lexeme and never splits.
//  - Line/column of tokens and diagnostics stay accurate past blank lines,
//    comment-only lines and semicolon runs.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
if (!existsSync(CORE)) {
  throw new Error(`kit engine missing at ${CORE} — run \`bash vendor/fetch.sh\``)
}

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || {
  define() {},
  get() {},
  whenDefined() { return Promise.resolve() },
}
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } },
  head: { appendChild() {} },
  body: { appendChild() {} },
}

let engine = null
async function boot() {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [['synth', 'solid'], ['synth', 'noise']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

const lex = async (src) => (await boot()).lex(src)
const compile = async (src) => (await boot()).compile(src)
const parse = async (src) => {
  const core = await boot()
  return core.parse(core.lex(src))
}

async function catchErr(fn) {
  try {
    return { ok: true, value: await fn() }
  } catch (error) {
    return { ok: false, error }
  }
}

const types = (src) => lex(src).then((ts) => ts.map((t) => t.type))
const brief = (src) => lex(src).then((ts) => ts.map((t) => [t.type, t.line, t.col]))
const diags = async (src) => (await compile(src)).diagnostics ?? []
const diagCodes = async (src) => (await diags(src)).map((d) => `${d.code}@${d.location.line}:${d.location.column}`)

// A program's structural fingerprint: statement kinds (or chain steps) plus the
// terminal write, with semicolons/number of statements deliberately comparable.
function signature(ast) {
  return {
    plans: ast.plans.map((s) => (s.chain
      ? s.chain.map((n) => (n.type === 'Write' ? `write:${n.surface.name}` : n.name))
      : s.type)),
    render: ast.render ? ast.render.name : null,
    vars: (ast.vars ?? []).map((v) => v.name),
  }
}

test('empty, whitespace-only and comment-only sources lex to comments+EOF and stop at P004', async () => {
  // Pure whitespace: no tokens at all, only EOF, positioned after the last character.
  assert.deepEqual(await brief(''), [['EOF', 1, 1]])
  assert.deepEqual(await brief('   \t\n\r\n  '), [['EOF', 3, 3]])
  assert.deepEqual(await brief('\r\r\n'), [['EOF', 2, 1]])
  assert.deepEqual(await brief('\t\t\t'), [['EOF', 1, 4]])
  assert.deepEqual(await brief(' \n \n '), [['EOF', 3, 2]])
  for (const src of ['', '   ', '\n\n\n', ' \t\r\n\t ']) {
    assert.deepEqual(await types(src), ['EOF'], JSON.stringify(src))
  }

  // Comment-only: comments are emitted verbatim, nothing is invented, and the
  // program is still "empty" as far as the parser is concerned.
  assert.deepEqual(await brief('// hi'), [['COMMENT', 1, 1], ['EOF', 1, 6]])
  assert.deepEqual(await brief('// hi\n'), [['COMMENT', 1, 1], ['EOF', 2, 1]])
  assert.deepEqual(await brief('// a\n// b\n'), [['COMMENT', 1, 1], ['COMMENT', 2, 1], ['EOF', 3, 1]])
  assert.deepEqual(await brief('/* a */'), [['COMMENT', 1, 1], ['EOF', 1, 8]])
  assert.deepEqual(await brief('// c\n;;;'), [['COMMENT', 1, 1], ['SEMICOLON', 2, 1], ['SEMICOLON', 2, 2], ['SEMICOLON', 2, 3], ['EOF', 2, 4]])
  assert.deepEqual(await types('//a\n/*b*/\n//c'), ['COMMENT', 'COMMENT', 'COMMENT', 'EOF'])

  // No spurious tokens: an empty body is never turned into an implicit statement.
  for (const src of ['', '   \t\n\r\n  ', '// hi\n', '/* a */', '\n\n// x\n']) {
    const parsed = await parse(src).then(
      (ast) => ({ ast }),
      (error) => ({ error }),
    )
    assert.ok(parsed.error, `expected a parse error for ${JSON.stringify(src)}`)
    assert.ok(parsed.error instanceof SyntaxError, JSON.stringify(src))
    assert.equal(parsed.error.diagnostic.code, 'P004', JSON.stringify(src))
    assert.equal(parsed.error.diagnostic.stage, 'parser', JSON.stringify(src))
    assert.deepEqual(parsed.error.diagnostic.location, await eofLocation(src), JSON.stringify(src))
    // Same outcome through the public compile() entry point, not a crash.
    const compiled = await catchErr(() => compile(src))
    assert.equal(compiled.ok, false, JSON.stringify(src))
    assert.equal(compiled.error.diagnostic.code, 'P004', JSON.stringify(src))
  }
})

async function eofLocation(src) {
  const tokens = await lex(src)
  const eof = tokens[tokens.length - 1]
  return { line: eof.line, column: eof.col }
}

test('empty input and whitespace-only input are rejected identically', async () => {
  const empty = await catchErr(() => compile(''))
  const blank = await catchErr(() => compile('  \n\t\n  '))
  assert.equal(empty.error.diagnostic.code, blank.error.diagnostic.code)
  assert.equal(empty.error.diagnostic.message, blank.error.diagnostic.message)
  assert.match(empty.error.diagnostic.message, /Missing required 'search' directive/)
})

test('a semicolon is one SEMICOLON token per character, never a separator inside whitespace runs', async () => {
  assert.deepEqual(await brief(';'), [['SEMICOLON', 1, 1], ['EOF', 1, 2]])
  assert.deepEqual(await brief(';;;'), [['SEMICOLON', 1, 1], ['SEMICOLON', 1, 2], ['SEMICOLON', 1, 3], ['EOF', 1, 4]])
  assert.deepEqual(await brief(' ; ; \n ; '), [['SEMICOLON', 1, 2], ['SEMICOLON', 1, 4], ['SEMICOLON', 2, 2], ['EOF', 2, 4]])
  assert.deepEqual(await brief('search synth;;;'),
    [['SEARCH', 1, 1], ['IDENT', 1, 8], ['SEMICOLON', 1, 13], ['SEMICOLON', 1, 14], ['SEMICOLON', 1, 15], ['EOF', 1, 16]])
  // `;` nested in comments is comment text, not a token.
  assert.deepEqual(await types('// ;\n/* ; */'), ['COMMENT', 'COMMENT', 'EOF'])
})

test('leading, trailing and consecutive semicolons are a no-op around search/render', async () => {
  for (const src of ['search synth', 'search synth;', 'search synth;;;', ';;;search synth', 'search synth;;;;render(o0)', 'search synth;\n;\n;\n', 'search synth\n;;;']) {
    const compiled = await compile(src)
    assert.deepEqual(compiled.diagnostics ?? [], [], JSON.stringify(src))
    const ast = await parse(src)
    assert.equal(ast.plans.length, 0, JSON.stringify(src))
    assert.deepEqual(ast.vars ?? [], [], JSON.stringify(src))
    assert.equal(ast.render ? ast.render.name : null, src.includes('render') ? 'o0' : null, JSON.stringify(src))
  }
})

test('semicolons separate top-level statements exactly like newlines', async () => {
  const plain = ['search synth', 'solid(0.5).write(o0)', 'noise(0.3).write(o1)', 'render(o0)'].join('\n')
  const semis = 'search synth;\nsolid(0.5).write(o0);\nnoise(0.3).write(o1);\nrender(o0);'
  const oneLine = 'search synth;solid(0.5).write(o0);noise(0.3).write(o1);render(o0)'
  const noisy = ';;search synth;;\n;\nsolid(0.5).write(o0);;;noise(0.3).write(o1);;\n;;\nrender(o0);;\n;;;'

  const expected = { plans: [['solid', 'write:o0'], ['noise', 'write:o1']], render: 'o0', vars: [] }
  for (const src of [plain, semis, oneLine, noisy]) {
    assert.deepEqual(signature(await parse(src)), expected, JSON.stringify(src))
  }
  // Compile parity: the plan count is 2 for every spelling; the only diagnostic is the
  // pre-existing S002 on solid()'s positional argument, identical in all four.
  // The lone diagnostic is S002 on solid()'s positional argument; its location moves
  // with the spelling, so it is checked against the offset of `0.5` in each source.
  for (const src of [plain, semis, oneLine, noisy]) {
    const list = await diags(src)
    assert.deepEqual(list.map((d) => d.code), ['S002'], JSON.stringify(src))
    const at = src.slice(0, src.indexOf('0.5')).split('\n')
    assert.deepEqual(list[0].location, { line: at.length, column: at[at.length - 1].length + 1 }, JSON.stringify(src))
  }
})

test('semicolons after let, after an if block, and at EOF terminate cleanly', async () => {
  const letProgram = 'search synth;;\nsolid(0.5).write(o0);;\nlet x = 2;;\nnoise(x).write(o1);\nrender(o0);'
  const letAst = await parse(letProgram)
  assert.deepEqual(letAst.vars.map((v) => v.name), ['x'])
  assert.equal(letAst.plans.length, 2)
  assert.equal(letAst.render.name, 'o0')

  // Trailing `;` after the closing brace is top-level and skipped; semicolons inside
  // the block are consumed only *after* a statement, so a trailing one is fine.
  const ifAst = await parse('search synth\nif(1){solid(0.5).write(o0);;}; \nrender(o0)')
  assert.deepEqual(ifAst.plans.map((s) => s.type), ['IfStmt'])
  assert.equal(ifAst.plans[0].then.length, 1)
  assert.equal(ifAst.plans[0].then[0].write.name, 'o0')

  // A program may end on a semicolon with no render directive.
  const noRender = 'search synth\nsolid(0.5).write(o0);;;'
  const ast = await parse(noRender)
  assert.equal(ast.plans.length, 1)
  assert.equal(ast.render, null)
  assert.deepEqual(await diagCodes(noRender), ['S002@2:7'])
})

test('a leading semicolon inside a block body is not skipped (only trailing ones are)', async () => {
  // parseBlock() calls parseStatement() directly, so a `;` where a statement is
  // required is P001 at the semicolon, not a silent skip. This is the documented
  // asymmetry with parseProgram §3.1 step 2a.
  for (const [src, location] of [
    ['search synth\nif(1){;solid(0.5).write(o0)}\nrender(o0)', { line: 2, column: 7 }],
    ['search synth\nif(1){;}\nrender(o0)', { line: 2, column: 7 }],
    ['search synth\nif(1){solid(0.5).write(o0); // c\n;}\nrender(o0)', { line: 3, column: 1 }],
  ]) {
    const compiled = await catchErr(() => compile(src))
    assert.equal(compiled.ok, false, JSON.stringify(src))
    assert.ok(compiled.error instanceof SyntaxError, JSON.stringify(src))
    assert.equal(compiled.error.diagnostic.code, 'P001', JSON.stringify(src))
    assert.deepEqual(compiled.error.diagnostic.location, location, JSON.stringify(src))
  }
})

test('render() terminates the program, so later statements and semicolons fail at their start', async () => {
  for (const [src, line, column] of [
    ['search synth\nrender(o0);render(o1)', 2, 12],
    ['search synth\nsolid(0.5).write(o0);render(o0);noise(0.3).write(o1)', 2, 33],
    ['search synth\nrender(o0)\n// tail\n;;;', 4, 1],
  ]) {
    const compiled = await catchErr(() => compile(src))
    assert.equal(compiled.ok, false, JSON.stringify(src))
    assert.equal(compiled.error.diagnostic.code, 'P001', JSON.stringify(src))
    assert.deepEqual(compiled.error.diagnostic.location, { line, column }, JSON.stringify(src))
    assert.match(compiled.error.diagnostic.message, /Expected end of input/, JSON.stringify(src))
  }

  // Trailing semicolons *before* a trailing comment are consumed by consumeRender(),
  // so the comment lands in trailingComments and the program is valid.
  const ok = await parse('search synth\nrender(o0);;;\n// tail')
  assert.equal(ok.render.name, 'o0')
  assert.deepEqual(ok.trailingComments, ['// tail'])
})

test('a semicolon inside a string literal is literal content and never splits a statement', async () => {
  const cases = [
    ['search synth\nsolid(";").write(o0)\nrender(o0)', ';'],
    ['search synth;\nsolid("a;b").write(o0);\nrender(o0)', 'a;b'],
    ['search synth\nsolid(\';;\').write(o0)\nrender(o0)', ';;'],
    ['search synth\nsolid(""";""").write(o0)\nrender(o0)', ';'],
  ]
  for (const [src, content] of cases) {
    const tokens = await lex(src)
    const strings = tokens.filter((t) => t.type === 'STRING')
    assert.equal(strings.length, 1, JSON.stringify(src))
    assert.equal(strings[0].lexeme, content, JSON.stringify(src))
    // Every SEMICOLON token must sit on a real source `;`, and the token count must
    // equal the source `;` count minus the `;` characters hidden inside literals.
    const lines = src.split('\n')
    for (const semi of tokens.filter((t) => t.type === 'SEMICOLON')) {
      assert.equal(lines[semi.line - 1][semi.col - 1], ';', JSON.stringify(src))
      assert.equal(semi.lexeme, ';', JSON.stringify(src))
    }
    const inSource = src.split(';').length - 1
    const inLiterals = strings.reduce((n, s) => n + s.lexeme.split(';').length - 1, 0)
    assert.equal(tokens.filter((t) => t.type === 'SEMICOLON').length, inSource - inLiterals, JSON.stringify(src))
    const ast = await parse(src)
    assert.equal(ast.plans.length, 1, JSON.stringify(src))
    // Call + Write: the literal did not inject an extra chain step.
    assert.equal(ast.plans[0].chain.length, 2, JSON.stringify(src))
    assert.equal(ast.plans[0].write.name, 'o0', JSON.stringify(src))
  }

  // A `;` between two statements is real; the same character inside the callee's
  // string argument is not: exactly two plans, no phantom third statement.
  const mixed = 'search synth\nsolid("a;b").write(o0);noise(";").write(o1)\nrender(o0)'
  const ast = await parse(mixed)
  assert.equal(ast.plans.length, 2)
  assert.deepEqual(signature(ast).plans, [['solid', 'write:o0'], ['noise', 'write:o1']])
  const semis = (await lex(mixed)).filter((t) => t.type === 'SEMICOLON')
  assert.equal(semis.length, 1)
  assert.deepEqual([semis[0].line, semis[0].col], [2, 23])
})

test('line/column spans stay accurate after blank lines, comment-only lines and semicolons', async () => {
  assert.deepEqual(await brief('\n\n\nsearch synth\nsolid(0.5).write(o0)\nrender(o0)'), [
    ['SEARCH', 4, 1], ['IDENT', 4, 8],
    ['IDENT', 5, 1], ['LPAREN', 5, 6], ['NUMBER', 5, 7], ['RPAREN', 5, 10],
    ['DOT', 5, 11], ['WRITE', 5, 12], ['LPAREN', 5, 17], ['OUTPUT_REF', 5, 18], ['RPAREN', 5, 20],
    ['RENDER', 6, 1], ['LPAREN', 6, 7], ['OUTPUT_REF', 6, 8], ['RPAREN', 6, 10], ['EOF', 6, 11],
  ])

  const mixed = '\n\n// c\n; /* x */\n\nsolid(0.5).write(o0)\nrender(o0)'
  assert.deepEqual(await brief(mixed).then((t) => t.slice(0, 3)), [
    ['COMMENT', 3, 1], ['SEMICOLON', 4, 1], ['COMMENT', 4, 3],
  ])
  // `solid` starts on line 6; the missing-search diagnostic sits at the final EOF.
  assert.deepEqual((await brief(mixed)).find((t) => t[0] === 'IDENT'), ['IDENT', 6, 1])
  const missing = await catchErr(() => compile(mixed))
  assert.deepEqual(missing.error.diagnostic.location, { line: 7, column: 11 })

  // Lexer errors after blank/comment/semicolon runs report the offending character.
  for (const [src, line, column] of [
    ['\n\n\n@\n', 4, 1],
    ['// a\n/* b\nc */\n\n@\n', 5, 1],
    ['search synth;\n;\n;\n@\n', 4, 1],
    ['\n\n// c\n;\n\nsolid(0.5,\n  @).write(o0)\n', 7, 3],
  ]) {
    const lexed = await catchErr(() => lex(src))
    assert.equal(lexed.ok, false, JSON.stringify(src))
    assert.equal(lexed.error.diagnostic.code, 'L001', JSON.stringify(src))
    assert.deepEqual(lexed.error.diagnostic.location, { line, column }, JSON.stringify(src))
  }

  // Parser errors after the same prefixes point at the first bad token, and the
  // formatter's caret row lines up with the reported column.
  const bad = 'search synth;\n\n; // c\n\nsolid(0.5,\n  3,,).write(o0)\n'
  const err = (await catchErr(() => compile(bad))).error
  assert.equal(err.diagnostic.code, 'P001')
  assert.deepEqual(err.diagnostic.location, { line: 6, column: 5 })
  const core = await boot()
  const caret = core.formatDslError(bad, err).split('\n').find((l) => l.includes('^--'))
  assert.ok(caret, 'expected a caret row')
  assert.equal(caret.indexOf('^'), 2 + 3 + 1 + (5 - 1))
})

test('every prefix of a semicolon-heavy program yields a clean SyntaxError, never a crash', async () => {
  // Suffix sweep: no uncaught TypeError on partially-typed programs, diagnostics
  // always carry a code and a location that exists inside the prefix.
  const src = 'search synth;\nsolid(";").write(o0);;\nrender(o0);'
  let ok = 0
  let diagnosed = 0
  for (let end = 0; end <= src.length; end++) {
    const prefix = src.slice(0, end)
    const outcome = await catchErr(() => compile(prefix))
    if (outcome.ok) {
      ok++
      continue
    }
    assert.ok(outcome.error instanceof SyntaxError, `prefix ${end}: ${outcome.error && outcome.error.constructor.name}`)
    assert.ok(outcome.error.diagnostic, `prefix ${end}: missing diagnostic`)
    assert.ok(outcome.error.diagnostic.code, `prefix ${end}: missing code`)
    const { line, column } = outcome.error.diagnostic.location
    const lines = prefix.split('\n')
    assert.ok(line >= 1 && line <= lines.length, `prefix ${end}: line ${line} outside prefix`)
    assert.ok(column >= 1 && column <= lines[line - 1].length + 1, `prefix ${end}: col ${column} outside line`)
    diagnosed++
  }
  assert.equal(ok + diagnosed, src.length + 1)
  assert.ok(ok > 0 && diagnosed > 0, `expected a mix, got ok=${ok} diagnosed=${diagnosed}`)
})

test('empty if/elif/else bodies are legal while a `;` body is still P001 at any depth', async () => {
  // parseBlock() accepts an immediately closing RBRACE: an empty body is [] with no
  // implicit statement, and `else` is an array.
  const opened = await parse('search synth\nif(1){}\nrender(o0)')
  assert.equal(opened.plans.length, 1)
  assert.deepEqual(opened.plans[0].then, [])

  const mixed = await parse('search synth\nif(1){}elif(0){solid(0.5).write(o0)}else{}\nrender(o0)')
  const branch = mixed.plans[0]
  assert.equal(branch.type, 'IfStmt')
  assert.deepEqual(branch.then, [])
  assert.equal(branch.elif.length, 1)
  assert.equal(branch.elif[0].then.length, 1)
  assert.equal(branch.elif[0].then[0].write.name, 'o0')
  assert.deepEqual(branch.else, [])

  // Semicolons are skipped only *after* a statement, so a run where a statement is
  // required fails at the first one — the same rule as the top level, at any depth.
  for (const [src, location] of [
    ['search synth\nif(1){;}\nrender(o0)', { line: 2, column: 7 }],
    ['search synth\nif(1){;;;}\nrender(o0)', { line: 2, column: 7 }],
    ['search synth\nif(1){if(0){;}}\nrender(o0)', { line: 2, column: 13 }],
  ]) {
    const compiled = await catchErr(() => compile(src))
    assert.equal(compiled.ok, false, JSON.stringify(src))
    assert.equal(compiled.error.diagnostic.code, 'P001', JSON.stringify(src))
    assert.deepEqual(compiled.error.diagnostic.location, location, JSON.stringify(src))
  }

  // Mirror image inside a closed block: a trailing run is consumed, nesting survives.
  const nested = await parse('search synth\nif(1){if(0){solid(0.5).write(o0);;}}\nrender(o0)')
  assert.equal(nested.plans[0].then.length, 1)
  assert.equal(nested.plans[0].then[0].then.length, 1)
  assert.equal(nested.plans[0].then[0].then[0].write.name, 'o0')
})

test('a long semicolon run is token-equivalent to one `;` and keeps the EOF location exact', async () => {
  const run = ';'.repeat(256)
  const longForm = `search synth\n${run}\nrender(o0)`
  const shortForm = 'search synth;\nrender(o0)'
  assert.deepEqual(signature(await parse(longForm)), signature(await parse(shortForm)))
  assert.deepEqual(await diagCodes(longForm), await diagCodes(shortForm))
  assert.equal((await parse(longForm)).render.name, 'o0')

  // Still one token per character: EOF sits exactly past the last `;`.
  const tokens = await lex(`search synth\n${run}`)
  assert.equal(tokens.filter((t) => t.type === 'SEMICOLON').length, 256)
  assert.deepEqual({ line: tokens.at(-1).line, col: tokens.at(-1).col }, { line: 2, col: 257 })

  // consumeRender() eats the run directly after `render`, so both spellings are fine.
  for (const src of [`search synth\nrender(o0)\n${run}`, `search synth\nrender(o0);${run}`]) {
    assert.deepEqual(await diagCodes(src), [], JSON.stringify(src.slice(0, 24)))
    assert.equal((await parse(src)).render.name, 'o0', JSON.stringify(src.slice(0, 24)))
  }

  // But the run stops being consumed once a comment intervenes: the program has
  // already been terminated, so the semicolons after the trailing comment are
  // stray tokens and the first one is P001 "Expected end of input".
  const afterComment = await catchErr(() => compile(`search synth\nrender(o0);\n// t\n${run}`))
  assert.equal(afterComment.ok, false)
  assert.equal(afterComment.error.diagnostic.code, 'P001')
  assert.deepEqual(afterComment.error.diagnostic.location, { line: 4, column: 1 })
  assert.match(afterComment.error.diagnostic.message, /Expected end of input/)
  // The same program without the run still parses, with the comment retained.
  const kept = await parse('search synth\nrender(o0);\n// t')
  assert.deepEqual(kept.trailingComments, ['// t'])
})

test('CRLF line endings with semicolons match LF parse trees and diagnostic locations', async () => {
  const lf = 'search synth;\nsolid(0.5).write(o0);\n// c\n\n;;\nrender(o0);;'
  const crlf = lf.replaceAll('\n', '\r\n')
  assert.deepEqual(signature(await parse(crlf)), signature(await parse(lf)))
  assert.deepEqual(await diagCodes(crlf), await diagCodes(lf))
  assert.equal((await parse(crlf)).render.name, 'o0')
  assert.equal(crlf.includes('\r'), true)
})

test('parsing the same token array twice is stable and trailingComments stay per-parse', async () => {
  const core = await boot()
  const tokens = core.lex('search synth;;\nsolid(";").write(o0);\nrender(o0);')
  const fingerprint = tokens.map((t) => `${t.type}|${t.lexeme}`).join(',')
  const first = core.parse(tokens)
  const second = core.parse(tokens)
  assert.equal(tokens.map((t) => `${t.type}|${t.lexeme}`).join(','), fingerprint,
    'parse() must not consume or rewrite the token array')
  assert.deepEqual(signature(second), signature(first))
  assert.equal(second.render.name, 'o0')

  // Each parse owns its metadata arrays: mutating one must not leak into the next.
  const one = await parse('search synth\n// t')
  const two = await parse('search synth\n// t')
  assert.notEqual(one.trailingComments, two.trailingComments)
  one.trailingComments.push('// injected')
  assert.deepEqual(two.trailingComments, ['// t'])
})
