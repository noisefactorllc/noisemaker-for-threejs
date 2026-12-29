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
// inside a block. Every assertion below was read off the real export-kit engine,
// no mocks and no fixture substitutes.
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

// ---------------------------------------------------------------------------
// Added coverage: the shapes above in wider combinations — a third branch, a
// nested conditional, a later else, and a branch-free chain. Every expectation
// was read off the same shipped core with `core.parse`.
// ---------------------------------------------------------------------------

test('a second elif and a trailing else keep source order in one IfStmt', async () => {
  const ast = await parseProgram(
    'if (true) { break } elif (false) { continue } elif (1 - 1) { return } else { break }',
  )
  const ifStmt = ast.plans.at(-1)
  assert.equal(ifStmt.type, 'IfStmt')
  // `render(o0)` is stored on the program, not appended as a plan node.
  assert.equal(ast.plans.length, 1)
  assert.deepEqual(branchStatements(ifStmt), {
    then: ['Break'],
    elif: [
      { condition: false, then: ['Continue'] },
      // `1 - 1` folds to the Number 0 before the branch is recorded.
      { condition: 0, then: ['Return'] },
    ],
    else: ['Break'],
  })
})

test('a numeric elif chain keeps each condition value, not just its type', async () => {
  const ast = await parseProgram('if (false) { break } elif (2) { continue } elif (3) { return } else { break }')
  const ifStmt = ast.plans.at(-1)
  assert.deepEqual(ifStmt.elif.map((e) => e.condition.value), [2, 3])
  assert.deepEqual(ifStmt.elif.map((e) => e.condition.type), ['Number', 'Number'])
  assert.deepEqual(ifStmt.elif[1].then.map((s) => s.type), ['Return'])
  assert.deepEqual(ifStmt.else.map((s) => s.type), ['Break'])
})

test('an if with no elif and no else records empty elif and a null else', async () => {
  const ast = await parseProgram('if (true) { break }')
  const ifStmt = ast.plans.at(-1)
  assert.equal(ifStmt.type, 'IfStmt')
  assert.deepEqual(ifStmt.elif, [])
  assert.equal(ifStmt.else, null)
  assert.deepEqual(ifStmt.then.map((s) => s.type), ['Break'])
})

test('an if with an empty then block still parses with an empty body', async () => {
  const ast = await parseProgram('if (true) {}')
  const ifStmt = ast.plans.at(-1)
  assert.equal(ifStmt.type, 'IfStmt')
  assert.deepEqual(ifStmt.then, [])
  assert.equal(ifStmt.else, null)
})

test('a conditional nested in a branch stays an IfStmt plan node of that branch', async () => {
  const ast = await parseProgram('if (true) { if (false) { break } else { continue } }')
  const outer = ast.plans.at(-1)
  assert.deepEqual(outer.then.map((s) => s.type), ['IfStmt'])
  const inner = outer.then[0]
  assert.equal(inner.condition.value, false)
  assert.deepEqual(inner.then.map((s) => s.type), ['Break'])
  assert.deepEqual(inner.else.map((s) => s.type), ['Continue'])
})

test('a nested `else`-less if keeps elif [] and else null at both levels', async () => {
  const ast = await parseProgram('if (true) { if (false) { if (true) { continue } } }')
  const outer = ast.plans.at(-1)
  const middle = outer.then[0]
  const inner = middle.then[0]
  for (const node of [outer, middle]) {
    assert.deepEqual(node.elif, [])
    assert.equal(node.else, null)
  }
  assert.equal(inner.condition.value, true)
  assert.deepEqual(inner.then.map((s) => s.type), ['Continue'])
})

test('`else if` is not a chain: the nested `if` needs its own braces', async () => {
  // `else { if (...) {...} }` parses; the bare `else if` form is a refusal.
  const nested = await parseProgram('if (true) { break } else { if (false) { continue } }')
  const ifStmt = nested.plans.at(-1)
  assert.deepEqual(ifStmt.else.map((s) => s.type), ['IfStmt'])
  assert.equal(ifStmt.else[0].condition.value, false)

  try {
    await parseProgram('if (true) {} else if (false) { break }')
    assert.fail('expected the shipped engine to reject a bare `else if`')
  } catch (error) {
    const diagnostic = expectRefusal(error)
    assert.equal(diagnostic.message, "Expect '{' at line 2 col 19")
    assert.deepEqual(diagnostic.location, { line: 2, column: 19 })
  }
})

test('a branch body holding only a call statement keeps its chain shape', async () => {
  const ast = await parseProgram('if (true) { solid(alpha: 1) } elif (false) { break } elif (true) { return }')
  const ifStmt = ast.plans.at(-1)
  assert.equal(ifStmt.then.length, 1)
  // A statement-level effect call is a chain record, not a typed statement node.
  assert.equal(ifStmt.then[0].type, undefined)
  assert.equal(ifStmt.then[0].chain.length, 1)
  assert.equal(ifStmt.then[0].chain[0].type, 'Call')
  assert.equal(ifStmt.then[0].chain[0].name, 'solid')
  assert.equal(ifStmt.then[0].chain[0].kwargs.alpha.value, 1)
  assert.equal(ifStmt.then[0].write, null)
  assert.deepEqual(ifStmt.elif.map((e) => e.condition.value), [false, true])
})

test('a branch holding only a comment statement list is empty', async () => {
  const ast = await parseProgram('if (true) { break } elif (false) { /* only */ } else { /* only */ }')
  const ifStmt = ast.plans.at(-1)
  assert.deepEqual(ifStmt.elif[0].then, [])
  assert.deepEqual(ifStmt.else, [])
  assert.deepEqual(ifStmt.then.map((s) => s.type), ['Break'])
})

// ---------------------------------------------------------------------------
// A malformed branch head is a P001 with the parser's own message: a missing
// brace after `elif`, and an `elif` / `else` that follows the closing `else`.
// ---------------------------------------------------------------------------

test('an elif without braces or an extra branch after else is P001', async () => {
  const cases = [
    ['if (true) { break } elif (false) continue', 2, 34, "Expect '{' at line 2 col 34"],
    ['if (true) { break } else { return } else { break }', 2, 37, 'Expected identifier at line 2 col 37'],
    ['if (true) { break } else { return } elif (false) { continue }', 2, 37, 'Expected identifier at line 2 col 37'],
  ]
  for (const [src, line, column, message] of cases) {
    try {
      await parseProgram(src)
      assert.fail(`expected the shipped engine to reject ${src}`)
    } catch (error) {
      const diagnostic = expectRefusal(error)
      assert.equal(diagnostic.message, message, src)
      assert.deepEqual(diagnostic.location, { line, column }, src)
    }
  }
})

// ---------------------------------------------------------------------------
// `let` shape coverage the first section leaves open: a folded arithmetic
// initialiser, three vector constructors, and a self-reference initialiser.
// ---------------------------------------------------------------------------

test('let folds an arithmetic initialiser and keeps vector constructors as calls', async () => {
  const ast = await parseProgram('let x = 1 + 2 * 3', 'let v = vec2(0.25, 0.5)', 'let w = vec3(0, 1, 0)', 'let u = vec4(0, 0, 0, 1)')
  assert.deepEqual(ast.vars.map((v) => [v.name, v.expr.type]), [
    ['x', 'Number'],
    ['v', 'Call'],
    ['w', 'Call'],
    ['u', 'Call'],
  ])
  // Precedence is applied before the binding is stored.
  assert.equal(ast.vars[0].expr.value, 7)
  assert.deepEqual(ast.vars[1].expr.args.map((a) => a.value), [0.25, 0.5])
  assert.deepEqual(ast.vars[2].expr.args.map((a) => a.value), [0, 1, 0])
  assert.deepEqual(ast.vars[3].expr.args.map((a) => a.value), [0, 0, 0, 1])
  assert.deepEqual(ast.vars.map((v) => v.expr.name).slice(1), ['vec2', 'vec3', 'vec4'])
})

test('let accepts a self-reference and a second binding of the same name', async () => {
  const selfRef = await parseProgram('let a = a')
  assert.equal(selfRef.vars.length, 1)
  assert.equal(selfRef.vars[0].expr.type, 'Ident')
  assert.equal(selfRef.vars[0].expr.name, 'a')

  const rebound = await parseProgram('let a = 1', 'let a = 2')
  assert.deepEqual(rebound.vars.map((v) => [v.name, v.expr.value]), [['a', 1], ['a', 2]])
})

// ---------------------------------------------------------------------------
// `return` with a chain value, and `break` / `continue` reaching through two
// nested conditionals.
// ---------------------------------------------------------------------------

test('return keeps a chained effect value intact', async () => {
  const ast = await parseProgram('return solid(alpha: 1).tint(amount: 2)')
  const node = ast.plans.at(-1)
  assert.equal(node.type, 'Return')
  assert.equal(node.value.type, 'Chain')
  assert.deepEqual(node.value.chain.map((c) => c.name), ['solid', 'tint'])
  assert.equal(node.value.chain[1].kwargs.amount.value, 2)
})

test('break and continue survive two levels of nesting', async () => {
  const ast = await parseProgram('if (true) { if (false) { if (true) { break continue } } }')
  const inner = ast.plans.at(-1).then[0].then[0]
  assert.equal(inner.type, 'IfStmt')
  assert.deepEqual(inner.then.map((s) => s.type), ['Break', 'Continue'])
})

test('a top-level search after any statement kind is P004 at line 3 col 1', async () => {
  for (const first of ['if (true) { break }', 'break', 'return 1', 'let a = 1']) {
    try {
      await parseProgram(first, 'search render')
      assert.fail(`expected the shipped engine to reject ${first} / search render`)
    } catch (error) {
      assert.equal(error.name, 'SyntaxError', first)
      const diagnostic = error.diagnostic
      assert.equal(diagnostic.code, 'P004', first)
      assert.equal(
        diagnostic.message,
        "'search' directive must appear before other statements at line 3 col 1",
        first,
      )
      assert.deepEqual(diagnostic.location, { line: 3, column: 1 }, first)
    }
  }
})

test('a search on the first line of each branch is P004 "start of the program"', async () => {
  const cases = [
    ['if (true) { search render }', 13],
    ['if (true) { break } elif (false) { search render }', 36],
    ['if (true) { break } else { search render }', 28],
  ]
  for (const [src, column] of cases) {
    try {
      await parseProgram(src)
      assert.fail(`expected the shipped engine to reject ${src}`)
    } catch (error) {
      const diagnostic = error.diagnostic
      assert.equal(diagnostic.code, 'P004', src)
      assert.equal(
        diagnostic.message,
        `'search' directive is only allowed at the start of the program at line 2 col ${column}`,
        src,
      )
      assert.deepEqual(diagnostic.location, { line: 2, column }, src)
    }
  }
})
