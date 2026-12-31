// `migration <revision>` header directive: recognition guard, revision bounds, and the
// P013 diagnostic order, for the shipped 2.x DSL front end.
//
// Ground truth: the shipped parser in export-kit/engine/noisemaker-shaders-core.esm.min.js
// (image of shaders/src/lang/parser.js). `shaders/src/lang/` is submodule content and is
// absent from this checkout, so every expected message, code, line and column below was read
// off the real engine with a throwaway probe, not assumed.
//
// Observed contract:
//   * recognition: `migration` is a header directive unless the next token is `(` or `.`
//     (`migration(4)` and `migration.foo` parse as a chain instead).
//   * value: one NUMBER token whose lexeme matches /^[0-9]+$/ with 1 <= value <= 4294967295;
//     optional trailing semicolons; a leading zero ("0007") is still accepted.
//   * comments are lexed as COMMENT tokens, so they are NOT skipped between the keyword and
//     the revision: `migration /*c*/ 4` and `migration // c\n4` both report P013 at the
//     COMMENT token. `seed`/`gamut`/`search` behave the same way.
//   * guards run in one fixed order, all P013, all located on the `migration` keyword:
//     duplicate -> after body statements -> before search -> invalid revision (located on the
//     revision token instead).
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
  for (const [ns, eff] of [['synth', 'solid'], ['render', 'renderCubemap3d']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

const HEAD = 'search synth\n'

async function parse(source) {
  const core = await boot()
  return core.parse(core.lex(source))
}

// Returns the P013 failure as the engine reports it, or null when the program parses.
async function failure(source) {
  try {
    await parse(source)
    return null
  } catch (err) {
    assert.equal(err.name, 'SyntaxError', 'parser failures are SyntaxError')
    return {
      code: err.diagnostic?.code,
      message: err.diagnostic?.message,
      line: err.diagnostic?.location?.line,
      column: err.diagnostic?.location?.column,
    }
  }
}

const DUPLICATE = 'Only one migration directive is allowed per program'
const AFTER_BODY = "'migration' directive must appear before other statements"
const BEFORE_SEARCH = "'migration' directive must follow the search directive"
const BAD_REVISION = 'The migration revision must be a whole number from 1 to 4294967295'

async function assertP013(source, message, line, column) {
  const err = await failure(source)
  assert.ok(err, `expected ${JSON.stringify(source)} to fail`)
  assert.equal(err.code, 'P013')
  assert.equal(err.message, `${message} at line ${line} col ${column}`)
  assert.deepEqual([err.line, err.column], [line, column])
}

test('accepted revisions land in program.migration as {value, loc} at the keyword', async () => {
  const cases = [
    ['migration 1', 1],
    ['migration 42', 42],
    ['migration 4294967295', 4294967295],
    ['migration 0007', 7],
  ]
  for (const [directive, value] of cases) {
    const ast = await parse(`${HEAD}${directive}\nrender(o0)`)
    assert.deepEqual(ast.migration, { value, loc: { line: 2, col: 1 } }, directive)
  }
})

test('migration is optional and a program without one carries no migration key', async () => {
  const ast = await parse(`${HEAD}solid(1).write(o0)`)
  assert.equal(ast.migration, undefined)
  assert.deepEqual(ast.namespace.searchOrder, ['synth'])
})

test('migration is accepted without a render directive (only search is required)', async () => {
  const ast = await parse(`${HEAD}migration 4\nsolid(1).write(o0)`)
  assert.deepEqual(ast.migration, { value: 4, loc: { line: 2, col: 1 } })
  assert.equal(ast.render, null)
})

test('trailing semicolons are consumed, including runs and a trailing comment', async () => {
  for (const directive of ['migration 4;;;', 'migration 4; // c', 'migration 4 /*c*/ ;']) {
    const ast = await parse(`${HEAD}${directive}\nrender(o0)`)
    assert.deepEqual(ast.migration, { value: 4, loc: { line: 2, col: 1 } }, directive)
  }
})

test('a leading semicolon statement before migration does not move the keyword location', async () => {
  const ast = await parse(`${HEAD};migration 4\nrender(o0)`)
  assert.deepEqual(ast.migration, { value: 4, loc: { line: 2, col: 2 } })
})

test('migration() and migration.foo are chains, not header directives', async () => {
  // `migration(4)` is an unknown chain; it parses (S006-class downstream), so the AST has
  // no `migration` key at all rather than a revision.
  assert.equal((await parse(`${HEAD}migration(4)\nrender(o0)`)).migration, undefined)
  assert.equal((await parse(`${HEAD}migration()\nrender(o0)`)).migration, undefined)
  // With a real effect behind the name the call is a normal chain; `migration.foo` reaches
  // parseChain and fails on the missing '(' rather than being read as a directive.
  const err = await failure(`${HEAD}migration.foo\nrender(o0)`)
  assert.equal(err.code, 'P001')
  assert.equal(err.message, "Expect '(' at line 2 col 10")
})

test('revision bounds: 0, -1, 4294967296, 1.5, hex, string, identifier are rejected', async () => {
  for (const revision of ['0', '-1', '4294967296', '1.5', '0x10', '"4"', 'rev']) {
    await assertP013(`${HEAD}migration ${revision}\nrender(o0)`, BAD_REVISION, 2, 11)
  }
})

test('a missing revision points at the token that follows the keyword', async () => {
  // `render` sits at line 3 col 1; at end of input the EOF token sits at line 2 col 10.
  await assertP013(`${HEAD}migration\nrender(o0)`, BAD_REVISION, 3, 1)
  await assertP013(`${HEAD}migration`, BAD_REVISION, 2, 10)
  // A semicolon is not a revision either.
  await assertP013(`${HEAD}migration ;\nrender(o0)`, BAD_REVISION, 2, 11)
})

test('a comment between the keyword and the revision is not skipped', async () => {
  // The value check sees the COMMENT token itself, so this is P013 at the comment's column
  // rather than an accepted revision. seed/gamut/search share this behaviour.
  await assertP013(`${HEAD}migration /*c*/ 4\nrender(o0)`, BAD_REVISION, 2, 11)
  await assertP013(`${HEAD}migration // c\n4\nrender(o0)`, BAD_REVISION, 2, 11)
  await assertP013(`${HEAD}migration /*c*/\n4\nrender(o0)`, BAD_REVISION, 2, 11)
  const core = await boot()
  assert.throws(() => core.parse(core.lex(`${HEAD}seed /*c*/ 4\nsolid(1).write(o0)`)), /The seed must be a whole number/)
  assert.throws(() => core.parse(core.lex(`${HEAD}gamut /*c*/ p3\nsolid(1).write(o0)`)), /The gamut must be p3/)
})

test('comments before the keyword are ordinary leading comments', async () => {
  const ast = await parse(`search synth\n/*c*/\nmigration 4\nrender(o0)`)
  assert.deepEqual(ast.migration, { value: 4, loc: { line: 3, col: 1 } })
})

test('guard 1: a second migration directive wins over every later guard', async () => {
  await assertP013(`${HEAD}migration 4\nmigration 5\nrender(o0)`, DUPLICATE, 3, 1)
  // Second occurrence has an invalid revision: duplicate still wins.
  await assertP013(`${HEAD}migration 4\nmigration 0\nrender(o0)`, DUPLICATE, 3, 1)
  // ... and it wins over the "before other statements" guard too.
  await assertP013(`${HEAD}migration 4\nsolid(1).write(o0)\nmigration 5\nrender(o0)`, DUPLICATE, 4, 1)
})

test('guard 2: migration after a body statement is rejected', async () => {
  await assertP013(`${HEAD}solid(1).write(o0)\nmigration 4\nrender(o0)`, AFTER_BODY, 3, 1)
  await assertP013(`${HEAD}let x = 1\nmigration 4\nrender(o0)`, AFTER_BODY, 3, 1)
  // The duplicate guard is checked first even when both apply, so a single directive
  // after a body statement reports the ordering message.
  await assertP013(`${HEAD}let x = 1\nmigration 0\nrender(o0)`, AFTER_BODY, 3, 1)
})

test('guard 3: migration before (or without) the search directive is rejected', async () => {
  await assertP013('migration 4\nsearch synth\nrender(o0)', BEFORE_SEARCH, 1, 1)
  await assertP013('migration 4', BEFORE_SEARCH, 1, 1)
  // The search guard is raised before the revision is looked at.
  await assertP013('migration 0\nsearch synth\nrender(o0)', BEFORE_SEARCH, 1, 1)
})

test('guard order is duplicate, then after-body, then before-search, then revision', async () => {
  // Each program satisfies several guards at once; the reported message is the first in
  // that order: no search + duplicate cannot occur (the first directive already fails
  // guard 3), so the observable chain is guard 1 > 2 > 3 > 4.
  await assertP013('migration 4\nmigration 5\nsearch synth', BEFORE_SEARCH, 1, 1)
  await assertP013(`${HEAD}migration 4\nmigration 0\nrender(o0)`, DUPLICATE, 3, 1)
  await assertP013(`${HEAD}solid(1).write(o0)\nmigration 0\nrender(o0)`, AFTER_BODY, 3, 1)
})

test('the directive must precede the render statement, which ends the program', async () => {
  const err = await failure(`${HEAD}render(o0)\nmigration 4`)
  assert.equal(err.code, 'P001')
  assert.equal(err.message, 'Expected end of input at line 3 col 1')
})

test('a same-line token after the revision is not rejected (no same-line guard)', async () => {
  const ast = await parse(`${HEAD}migration 4 solid(1)\nrender(o0)`)
  assert.deepEqual(ast.migration, { value: 4, loc: { line: 2, col: 1 } })
  assert.equal(ast.plans.length, 1)
})

test('CRLF sources report the same migration line and column as LF sources', async () => {
  const ast = await parse('search synth\r\nmigration 4\r\nrender(o0)')
  assert.deepEqual(ast.migration, { value: 4, loc: { line: 2, col: 1 } })
  await assertP013('search synth\r\nmigration 0\r\nrender(o0)', BAD_REVISION, 2, 11)
})

test('the revision may sit on a later physical line; loc stays on the keyword', async () => {
  // Whitespace (including newlines, blank lines and tabs) is trivia between the tokens, so the
  // revision token is whatever NUMBER follows the keyword regardless of its line.
  for (const gap of ['\n', '\n\n\t', '\t']) {
    const ast = await parse(`${HEAD}migration${gap}4\nrender(o0)`)
    assert.deepEqual(ast.migration, { value: 4, loc: { line: 2, col: 1 } }, JSON.stringify(gap))
  }
  // The same gap still fails with the revision check, located on the revision token.
  await assertP013(`${HEAD}migration\n0\nrender(o0)`, BAD_REVISION, 3, 1)
  await assertP013(`${HEAD}migration\n4294967296\nrender(o0)`, BAD_REVISION, 3, 1)
})

test('an empty revision reports the token after the keyword, whose column tracks that token', async () => {
  // EOF columns: the keyword is 9 characters long, so the EOF token sits at col 10 when the
  // keyword is last, col 11 after one space or one tab, col 13 after three spaces, and at
  // line 3 col 1 after a newline. Trivia before EOF is skipped, so the column is the end of
  // the trivia, not the end of the keyword.
  await assertP013(`${HEAD}migration`, BAD_REVISION, 2, 10)
  await assertP013(`${HEAD}migration `, BAD_REVISION, 2, 11)
  await assertP013(`${HEAD}migration\t`, BAD_REVISION, 2, 11)
  await assertP013(`${HEAD}migration   `, BAD_REVISION, 2, 13)
  await assertP013(`${HEAD}migration\n`, BAD_REVISION, 3, 1)
})

test('a semicolon run before the revision always points at the first semicolon', async () => {
  for (const revision of [';', ';;;', ';;4', ';4']) {
    await assertP013(`${HEAD}migration ${revision}\nrender(o0)`, BAD_REVISION, 2, 11)
  }
})

test('leading zeros are permitted at both ends of the accepted range', async () => {
  const cases = [
    ['01', 1],
    ['001', 1],
    ['010', 10],
    ['0004294967295', 4294967295],
    [`${'0'.repeat(40)}4294967295`, 4294967295],
  ]
  for (const [revision, value] of cases) {
    const ast = await parse(`${HEAD}migration ${revision}\nrender(o0)`)
    assert.deepEqual(ast.migration, { value, loc: { line: 2, col: 1 } }, revision)
  }
  // Padding does not push a value over the ceiling.
  await assertP013(`${HEAD}migration 00004294967296\nrender(o0)`, BAD_REVISION, 2, 11)
  await assertP013(`${HEAD}migration ${'0'.repeat(40)}4294967296\nrender(o0)`, BAD_REVISION, 2, 11)
})

test('a trailing fractional or exponent tail is not a revision', async () => {
  // `4.` lexes as NUMBER 4 plus DOT, so the header check passes on 4 and the leftover DOT
  // fails later as a parse error, not as P013. `4e3` lexes as NUMBER 4 plus IDENT e3 for the
  // same reason. Accepting 4 there is the documented consequence: the directive is satisfied
  // and the residue is judged by the ordinary statement grammar.
  const dot = await failure(`${HEAD}migration 4.\nrender(o0)`)
  assert.equal(dot.code, 'P001')
  assert.equal(dot.message, 'Expected identifier at line 2 col 12')
  const exponent = await failure(`${HEAD}migration 4e3\nrender(o0)`)
  assert.equal(exponent.code, 'P001')
  assert.equal(exponent.message, "Expect '(' at line 3 col 1")
  // With the tail shaped as a call, the residual statement parses and the revision stands.
  const ast = await parse(`${HEAD}migration 4 e3()\nrender(o0)`)
  assert.deepEqual(ast.migration, { value: 4, loc: { line: 2, col: 1 } })
})

test('a migration chain is a body statement, so it both precedes and follows the directive', async () => {
  // After the directive: a call with the same name is an ordinary chain, not a duplicate.
  const after = await parse(`${HEAD}migration 4\nmigration(4)\nrender(o0)`)
  assert.deepEqual(after.migration, { value: 4, loc: { line: 2, col: 1 } })
  assert.equal(after.plans.length, 1)
  // Before it, the chain counts as a statement, so the directive trips the ordering guard.
  await assertP013(`${HEAD}migration(4)\nmigration 4\nrender(o0)`, AFTER_BODY, 3, 1)
})

test('the duplicate guard reports the second keyword wherever trivia places it', async () => {
  const cases = [
    [`${HEAD}migration 4\n\n\n\nmigration 5\nrender(o0)`, 6, 1],
    [`${HEAD}migration 4\n;;; migration 5\nrender(o0)`, 3, 5],
    [`${HEAD}migration 4\n/* c */ migration 5\nrender(o0)`, 3, 9],
    ['search synth\n  migration 4\n\tmigration 5\nrender(o0)', 3, 2],
    ['search synth\r\nmigration 4\r\nmigration 5\r\nrender(o0)', 3, 1],
  ]
  for (const [source, line, column] of cases) {
    await assertP013(source, DUPLICATE, line, column)
  }
})

test('header directives are accepted in any order relative to each other', async () => {
  // seed and gamut are header directives too; only their order among themselves is free.
  const seedFirst = await parse(`${HEAD}seed 7\nmigration 4\nrender(o0)`)
  assert.deepEqual(seedFirst.migration, { value: 4, loc: { line: 3, col: 1 } })
  assert.deepEqual(seedFirst.seed, { value: 7, loc: { line: 2, col: 1 } })
  const migrationFirst = await parse(`${HEAD}migration 4\nseed 7\nrender(o0)`)
  assert.deepEqual(migrationFirst.migration, { value: 4, loc: { line: 2, col: 1 } })
  assert.deepEqual(migrationFirst.seed, { value: 7, loc: { line: 3, col: 1 } })
  // A second directive is still a duplicate even with another header between them.
  await assertP013(`${HEAD}migration 4\nseed 7\nmigration 5\nrender(o0)`, DUPLICATE, 4, 1)
})

test('parsing the same token array twice yields an isolated migration object', async () => {
  const core = await boot()
  const tokens = core.lex(`${HEAD}migration 4\nrender(o0)`)
  const snapshot = JSON.stringify(tokens)
  const first = core.parse(tokens)
  const second = core.parse(tokens)
  assert.notEqual(first.migration, second.migration)
  assert.notEqual(first.migration.loc, second.migration.loc)
  first.migration.value = 99
  assert.equal(second.migration.value, 4)
  assert.equal(core.parse(tokens).migration.value, 4)
  // A failing parse must not damage the token array either.
  const badTokens = core.lex(`${HEAD}migration 0\nrender(o0)`)
  const badSnapshot = JSON.stringify(badTokens)
  assert.throws(() => core.parse(badTokens))
  assert.throws(() => core.parse(badTokens))
  assert.equal(JSON.stringify(badTokens), badSnapshot)
  assert.equal(JSON.stringify(tokens), snapshot)
})
