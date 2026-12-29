import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Conditional statements in the 2.x DSL frontend, per
// reference/01-dsl-frontend.md:137 (`IfStmt ::= 'if' '(' Additive ')' Block
// ('elif' '(' Additive ')' Block)* ('else' Block)?`) and :366 (`{type:'IfStmt',
// condition, then, elif:[{condition,then}], else:Statement[]|null,
// leadingComments?}`).
//
// Comments are statement trivia: the lexer emits a COMMENT token, and the
// statement-level parser collects it as leading trivia before a statement and
// inside a block. Every assertion below was read off the real export-kit engine
// in this checkout, no mocks and no fixture substitutes.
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
  for (const [ns, eff] of [
    ['synth', 'solid'],
    ['render', 'renderCubemap3d'],
  ]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

// `search synth, render` on line 1 and `render(o0)` on the last line, so the
// statement under test sits at line 2 of the program.
function program(...statements) {
  return ['search synth, render', ...statements, 'render(o0)'].join('\n')
}

async function parseProgram(...statements) {
  const core = await boot()
  return core.parse(core.lex(program(...statements)))
}

function expectRefusal(error) {
  assert.equal(error.name, 'SyntaxError', 'a refusal is a SyntaxError from the parser')
  assert.equal(error.diagnostic?.code, 'P001', 'P001 is the parser rejection code')
  assert.equal(error.diagnostic?.stage, 'parser')
  assert.equal(error.diagnostic?.severity, 'error')
  return error.diagnostic
}

// The whole conditional shape in one comparable value: the branch bodies by
// statement type, plus the elif condition values.
function branchStatements(ifStmt) {
  return {
    then: ifStmt.then.map((s) => s.type),
    elif: ifStmt.elif.map((e) => ({ condition: e.condition.value, then: e.then.map((s) => s.type) })),
    else: ifStmt.else && ifStmt.else.map((s) => s.type),
  }
}

const FULL_BRANCHES = {
  then: ['Break'],
  elif: [{ condition: false, then: ['Continue'] }],
  else: ['Return'],
}

test('a bare if / elif / else compiles to one IfStmt with one elif and an else', async () => {
  const ast = await parseProgram('if (true) { break } elif (false) { continue } else { return }')
  const ifStmt = ast.plans.at(-1)
  assert.equal(ifStmt.type, 'IfStmt')
  assert.equal(ifStmt.condition.type, 'Boolean')
  assert.equal(ifStmt.condition.value, true)
  assert.equal(ifStmt.elif.length, 1)
  assert.equal(ifStmt.elif[0].condition.type, 'Boolean')
  assert.equal(ifStmt.elif[0].condition.value, false)
  // Each branch keeps exactly its own statement.
  assert.deepEqual(branchStatements(ifStmt), FULL_BRANCHES)
})

test('a comment on the statement line before `if` is leading trivia and keeps the structure', async () => {
  const core = await boot()
  const src = program('// lead', 'if (true) { break } elif (false) { continue } else { return }')
  const withComments = core.parse(core.lex(src), { keepComments: true })
  const ifStmt = withComments.plans.at(-1)
  assert.equal(ifStmt.type, 'IfStmt')
  assert.equal(ifStmt.elif.length, 1)
  assert.equal(ifStmt.else.length, 1)
  assert.deepEqual(branchStatements(ifStmt), FULL_BRANCHES)
  // The comment is trivia on the statement, not a branch of it.
  assert.deepEqual(ifStmt.leadingComments, ['// lead'])
  assert.equal(ifStmt.condition.value, true)
})

test('comments inside each block do not disturb that branch body', async () => {
  const ast = await parseProgram(
    'if (true) { /* a */ break } elif (false) { /* b */ continue } else { /* c */ return }',
  )
  const ifStmt = ast.plans.at(-1)
  assert.equal(ifStmt.type, 'IfStmt')
  assert.equal(ifStmt.elif.length, 1)
  assert.equal(ifStmt.elif[0].condition.value, false)
  assert.deepEqual(branchStatements(ifStmt), FULL_BRANCHES)
})

test('line comments inside each block keep every branch body intact', async () => {
  const ast = await parseProgram('if (true) {', '  // t', '  break', '} elif (false) {', '  // e', '  continue', '} else {', '  // f', '  return', '}')
  const ifStmt = ast.plans.at(-1)
  assert.equal(ifStmt.type, 'IfStmt')
  assert.equal(ifStmt.elif.length, 1)
  assert.deepEqual(branchStatements(ifStmt), FULL_BRANCHES)
})

test('standalone `elif` is P001 at 2:1 and `if` without parens is P001 at 2:4', async () => {
  for (const [src, message, column] of [
    ['elif (true) { break }', 'Expected identifier at line 2 col 1', 1],
    ['if true { break }', "Expect '(' at line 2 col 4", 4],
  ]) {
    try {
      await parseProgram(src)
      assert.fail(`expected the shipped engine to reject ${src}`)
    } catch (error) {
      const diagnostic = expectRefusal(error)
      assert.equal(diagnostic.message, message)
      assert.deepEqual(diagnostic.location, { line: 2, column })
    }
  }
})
