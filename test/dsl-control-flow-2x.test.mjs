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

// ---------------------------------------------------------------------------
// Boundary cases the sections above leave open: an empty branch body vs a
// missing branch, non-boolean conditions, `let` scoped to a branch, refusal
// codes for an unbalanced condition, and parser state across a failed parse.
// ---------------------------------------------------------------------------

test('an empty then / elif body is [] while a missing else stays null', async () => {
  const ast = await parseProgram('if (true) {} elif (false) {} else {}')
  const ifStmt = ast.plans.at(-1)
  assert.deepEqual(ifStmt.then, [])
  assert.deepEqual(ifStmt.elif.map((e) => e.then), [[]])
  // `else {}` is an empty body, NOT the absent-else marker.
  assert.deepEqual(ifStmt.else, [])
  assert.notEqual(ifStmt.else, null)

  const absent = (await parseProgram('if (true) {} elif (false) {}')).plans.at(-1)
  assert.equal(absent.else, null)
  assert.deepEqual(absent.elif.map((e) => e.then), [[]])
})

test('a branch condition keeps any Additive node and its folded IEEE-754 value', async () => {
  const ast = await parseProgram(
    'if (solid(alpha: 1).tint(amount: 2)) { break }',
    'elif (solid.alpha) { continue }',
    'elif ("x") { return }',
    'elif (((1 + 2) * 3)) { break }',
    'elif (Math.PI) { continue }',
  )
  const ifStmt = ast.plans.at(-1)
  // A chain condition stays a Chain wrapper, not a Call.
  assert.equal(ifStmt.condition.type, 'Chain')
  assert.deepEqual(ifStmt.condition.chain.map((c) => c.name), ['solid', 'tint'])
  // A dotted member condition is a Member node with no loc of its own.
  assert.deepEqual(ifStmt.elif[0].condition, { type: 'Member', path: ['solid', 'alpha'] })
  assert.equal(ifStmt.elif[1].condition.type, 'String')
  assert.equal(ifStmt.elif[1].condition.value, 'x')
  // Grouping and precedence fold before the branch records the condition.
  assert.equal(ifStmt.elif[2].condition.type, 'Number')
  assert.equal(ifStmt.elif[2].condition.value, 9)
  assert.equal(ifStmt.elif[3].condition.value, Math.PI)
})

test('division by zero and -0 survive folding as Infinity, NaN and -0', async () => {
  const ast = await parseProgram('if (1 / 0) { break }', 'if (0 / 0) { continue }', 'if (-0) { return }')
  const [inf, nan, negZero] = ast.plans
  assert.equal(inf.condition.type, 'Number')
  assert.equal(inf.condition.value, Infinity)
  assert.equal(nan.condition.value, Number.NaN)
  // The sign of zero is preserved even though JSON would erase it, so the
  // folded -0 is distinguishable from +0 by Object.is, not by ==.
  assert.equal(Object.is(negZero.condition.value, -0), true)
  assert.equal(Object.is(negZero.condition.value, 0), false)
  // A non-finite condition does not refuse the program or reorder the branches.
  assert.deepEqual(ast.plans.map((p) => p.then.map((s) => s.type)), [['Break'], ['Continue'], ['Return']])
})

test('let inside a branch stays in that branch body and never reaches program vars', async () => {
  const scoped = await parseProgram('if (true) { let a = 1 }')
  assert.equal('vars' in scoped, false, 'no top-level let means no vars key at all')
  assert.equal(scoped.vars, undefined)
  const ifStmt = scoped.plans.at(-1)
  assert.deepEqual(ifStmt.then.map((s) => s.type), ['VarAssign'])
  assert.equal(ifStmt.then[0].name, 'a')
  assert.equal(ifStmt.then[0].expr.value, 1)

  // A branch-scoped binding and a top-level binding of the same name coexist.
  const mixed = await parseProgram('if (true) { let a = 1 }', 'let a = 2')
  assert.deepEqual(mixed.vars.map((v) => [v.name, v.expr.value]), [['a', 2]])
  assert.deepEqual(mixed.plans.at(-1).then.map((s) => [s.name, s.expr.value]), [['a', 1]])
})

test('render() inside a branch block is P001 at the block head', async () => {
  for (const [src, column] of [
    ['if (true) { render(o0) }', 13],
    ['if (true) { break } else { render(o0) }', 28],
  ]) {
    try {
      await parseProgram(src)
      assert.fail(`expected the shipped engine to reject ${src}`)
    } catch (error) {
      const diagnostic = expectRefusal(error)
      assert.equal(diagnostic.message, `Expected identifier at line 2 col ${column}`, src)
      assert.deepEqual(diagnostic.location, { line: 2, column }, src)
    }
  }
})

test('any statement after render() is P001 "Expected end of input" at line 4 col 1', async () => {
  const core = await boot()
  for (const trailing of ['break', 'if (true) { break }', 'let a = 1']) {
    const src = ['search synth, render', 'if (true) { break }', 'render(o0)', trailing].join('\n')
    try {
      core.parse(core.lex(src))
      assert.fail(`expected the shipped engine to reject a trailing ${trailing}`)
    } catch (error) {
      const diagnostic = expectRefusal(error)
      assert.equal(diagnostic.message, 'Expected end of input at line 4 col 1', trailing)
      assert.deepEqual(diagnostic.location, { line: 4, column: 1 }, trailing)
    }
  }
})

test('an unbalanced condition parenthesis is a P002 parser diagnostic', async () => {
  // The condition's `expect(')')` reports P002, not the P001 used elsewhere.
  try {
    await parseProgram('if (true { break }')
    assert.fail("expected the shipped engine to reject if (true { break }")
  } catch (error) {
    assert.equal(error.name, 'SyntaxError')
    assert.equal(error.diagnostic?.code, 'P002')
    assert.equal(error.diagnostic?.stage, 'parser')
    assert.equal(error.diagnostic?.severity, 'error')
    assert.equal(error.diagnostic?.message, "Expect ')' at line 2 col 10")
    assert.deepEqual(error.diagnostic?.location, { line: 2, column: 10 })
  }
})

test('a failed parse leaves no state behind and repeated parses are independent', async () => {
  const core = await boot()
  const clean = 'search synth, render\nif (true) { break } elif (false) { continue }\nrender(o0)'
  for (const bad of ['search synth, render\nif (true) {\nrender(o0)', 'search synth, render\nif () { break }\nrender(o0)']) {
    assert.throws(() => core.parse(core.lex(bad)), (error) => error.diagnostic?.code === 'P001')
  }
  // The parser still produces the same AST it did before the failures.
  const after = core.parse(core.lex(clean))
  assert.deepEqual(after.plans[0].elif.map((e) => e.condition.value), [false])
  // render() is a bare OutputRef node with no `loc` field of its own.
  assert.deepEqual(after.render, { type: 'OutputRef', name: 'o0' })
  assert.deepEqual(after.namespace.searchOrder, ['synth', 'render'])

  // Two parses of the same source never share branch arrays.
  const first = core.parse(core.lex(clean))
  const second = core.parse(core.lex(clean))
  assert.notEqual(first.plans[0], second.plans[0])
  assert.notEqual(first.plans[0].then, second.plans[0].then)
  assert.notEqual(first.plans[0].elif, second.plans[0].elif)
  second.plans[0].then.push({ type: 'Break' })
  second.plans[0].elif[0].then.length = 0
  assert.deepEqual(first.plans[0].then.map((s) => s.type), ['Break'])
  assert.deepEqual(first.plans[0].elif[0].then.map((s) => s.type), ['Continue'])
})

// ---------------------------------------------------------------------------
// Conditions that are well-formed `Additive` nodes but not legal there, plus
// the wide/ordered shapes: a 40-deep elif chain, a statement following the
// chain, and re-parsing one token array. Expectations read off the shipped core.
// ---------------------------------------------------------------------------

test('a write call inside a condition is P005 at the write token, in if and elif alike', async () => {
  // `.write()` is a statement-only verb, so it is refused with its own code even
  // though the surrounding conditional is syntactically well formed.
  for (const [src, column] of [
    ['if (solid(alpha: 1).write(o0)) { break }', 21],
    ['if (true) { break } elif (solid(alpha: 1).write(o0)) { continue }', 43],
  ]) {
    try {
      await parseProgram(src)
      assert.fail(`expected the shipped engine to reject ${src}`)
    } catch (error) {
      assert.equal(error.name, 'SyntaxError', src)
      assert.equal(error.diagnostic?.code, 'P005', src)
      assert.equal(error.diagnostic?.stage, 'parser', src)
      assert.equal(error.diagnostic?.message, `'.write()' is only allowed in statement context at line 2 col ${column}`, src)
      assert.deepEqual(error.diagnostic?.location, { line: 2, column }, src)
    }
  }
})

test('a condition holding a render directive or a trailing comma is refused at the token', async () => {
  // `render` is not an Additive primary at all: the generic P001 unexpected-token
  // path fires first, at the keyword itself.
  try {
    await parseProgram('if (render(o0)) { break }')
    assert.fail('expected the shipped engine to reject a render() condition')
  } catch (error) {
    const diagnostic = expectRefusal(error)
    assert.equal(diagnostic.message, 'Unexpected token RENDER at line 2 col 5')
    assert.deepEqual(diagnostic.location, { line: 2, column: 5 })
  }

  // A trailing comma is accepted in call arg lists/`search` but never in a
  // condition: the closing paren is required immediately, and that is P002.
  for (const [src, column] of [
    ['if (1,) { break }', 6],
    ['if (true) { break } elif (1,) { continue }', 28],
  ]) {
    try {
      await parseProgram(src)
      assert.fail(`expected the shipped engine to reject ${src}`)
    } catch (error) {
      assert.equal(error.name, 'SyntaxError', src)
      assert.equal(error.diagnostic?.code, 'P002', src)
      assert.equal(error.diagnostic?.message, `Expect ')' at line 2 col ${column}`, src)
      assert.deepEqual(error.diagnostic?.location, { line: 2, column }, src)
    }
  }
})

test('a 40-branch elif chain keeps every condition and source order', async () => {
  const chain = Array.from({ length: 40 }, (_, i) => `elif (${i + 1}) { break }`).join(' ')
  const ast = await parseProgram(`if (0) { break } ${chain}`)
  const ifStmt = ast.plans.at(-1)
  assert.equal(ifStmt.type, 'IfStmt')
  assert.equal(ifStmt.elif.length, 40)
  // Values ascend 1..40 with no drift, no dedupe and no reordering.
  assert.deepEqual(ifStmt.elif.map((e) => e.condition.value), Array.from({ length: 40 }, (_, i) => i + 1))
  assert.ok(ifStmt.elif.every((e) => e.condition.type === 'Number'))
  assert.equal(ifStmt.else, null)
  assert.deepEqual(ifStmt.then.map((s) => s.type), ['Break'])
})

test('a conditional nested in a maybe body is a plain statement of that body', async () => {
  const ast = await parseProgram('maybe (0.5) { if (true) { break } elif (false) { continue } else { return } }')
  const stmt = ast.plans.at(-1)
  assert.equal(stmt.type, 'MaybeStmt')
  assert.equal(stmt.probability.value, 0.5)
  // The conditional is not flattened into the maybe node, and its branches survive.
  assert.equal(stmt.body.length, 1)
  assert.equal(stmt.body[0].type, 'IfStmt')
  assert.deepEqual(stmt.body[0].elif.map((e) => e.condition.value), [false])
  assert.deepEqual(stmt.body[0].else.map((s) => s.type), ['Return'])
})

test('statements after a closed branch chain keep source order, and one token array parses twice', async () => {
  const core = await boot()
  const ordered = core.parse(core.lex(program('if (true) { break } elif (false) { continue }', 'break')))
  // The chain ends at its last brace; the following `break` is a sibling plan.
  assert.deepEqual(ordered.plans.map((s) => s.type), ['IfStmt', 'Break'])
  assert.deepEqual(ordered.plans[0].elif.map((e) => e.condition.value), [false])

  // Re-parsing the same lexed token array is non-destructive: the array keeps its
  // length, the resulting AST deep-equals, and the branch arrays are new objects.
  const src = program('if (true) { break } elif (false) { continue } else { return }')
  const tokens = core.lex(src)
  const tokenCount = tokens.length
  const first = core.parse(tokens)
  const second = core.parse(tokens)
  assert.equal(tokens.length, tokenCount)
  assert.deepEqual(second, first)
  assert.notEqual(second.plans[0].then, first.plans[0].then)
  assert.notEqual(second.plans[0].elif[0].then, first.plans[0].elif[0].then)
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

// ---------------------------------------------------------------------------
// Boundary shapes read off the shipped core: semicolon-terminated chains, stray
// semicolons inside a block, case-sensitive keywords, literal forms that are not
// Additive primaries, and location fidelity after multi-line comments.
// ---------------------------------------------------------------------------

test('a semicolon after the then-block ends the chain, so a following elif is P001', async () => {
  // parseStatement's if-branch consumes the block and then only looks for ELIF/ELSE
  // tokens directly; the trailing-semicolon skip happens in the caller, after the
  // whole chain is built. A `;` between the block and `elif` is therefore not trivia
  // and the chain cannot resume.
  try {
    await parseProgram('if (true) { break }; elif (false) { continue }')
    assert.fail('expected the shipped engine to reject a semicolon before elif')
  } catch (error) {
    const diagnostic = expectRefusal(error)
    assert.equal(diagnostic.message, 'Expected identifier at line 2 col 22')
    assert.deepEqual(diagnostic.location, { line: 2, column: 22 })
  }
  // The same `;` after a closed chain (with no elif after it) is ordinary trivia.
  const ast = await parseProgram('if (true) { break } else { return };')
  assert.deepEqual(ast.plans.map((s) => s.type), ['IfStmt'])
  assert.deepEqual(ast.plans[0].else.map((s) => s.type), ['Return'])
})

test('a leading semicolon inside a branch block is P001, unlike a top-level one', async () => {
  // parseProgram skips stray SEMICOLON tokens between plans; parseBlock only skips
  // them *after* a statement, so one at the head of a block reaches parseStatement
  // and fails as a missing identifier.
  for (const [src, column] of [
    ['if (true) { ; }', 13],
    ['if (true) { break } elif (false) { ; }', 36],
    ['if (true) { break } else { ; }', 28],
  ]) {
    try {
      await parseProgram(src)
      assert.fail(`expected the shipped engine to reject ${src}`)
    } catch (error) {
      const diagnostic = expectRefusal(error)
      assert.equal(diagnostic.message, `Expected identifier at line 2 col ${column}`, src)
      assert.deepEqual(diagnostic.location, { line: 2, column }, src)
    }
  }
  // A semicolon *between* statements is fine; it is not a statement of its own.
  const ast = await parseProgram('if (true) { break; continue; }')
  assert.deepEqual(ast.plans.at(-1).then.map((s) => s.type), ['Break', 'Continue'])
})

test('keywords and literals are case- and form-sensitive in a condition', async () => {
  // `TRUE` is not the BOOLEAN token: it becomes a plain Ident named TRUE, which the
  // runtime resolves as an unknown identifier rather than the literal true.
  const upper = await parseProgram('if (TRUE) { break }')
  assert.deepEqual(upper.plans.at(-1).condition, { type: 'Ident', name: 'TRUE' })

  // An `0x` hex-integer spelling is not a primary (only `#rrggbb` colors are HEX), and a
  // Number rule stops before `e400`, so both fail in the condition's `expect(')')` — P002 at
  // the token right after the value.
  for (const src of ['if (0x10) { break }', 'if (1e400) { break }']) {
    try {
      await parseProgram(src)
      assert.fail(`expected the shipped engine to reject ${src}`)
    } catch (error) {
      assert.equal(error.name, 'SyntaxError', src)
      assert.equal(error.diagnostic?.code, 'P002', src)
      assert.equal(error.diagnostic?.message, "Expect ')' at line 2 col 6", src)
      assert.deepEqual(error.diagnostic?.location, { line: 2, column: 6 }, src)
    }
  }
})

test('unary and parenthesised conditions fold to one Number without losing sign', async () => {
  const value = async (src) => (await parseProgram(src)).plans.at(-1).condition
  // `--1` is two unary minuses on 1 (there is no decrement operator), so it is 1, not 0.
  assert.deepEqual(await value('if (--1) { break }'), { type: 'Number', value: 1, loc: { line: 2, col: 7 } })
  // A parenthesised sum under unary minus folds to a single Number at parse time.
  assert.equal((await value('if (-(1 + 2)) { break }')).value, -3)
  // Binary floating point is not repaired: the folded value is the raw IEEE-754 sum.
  assert.equal((await value('if (0.1 + 0.2) { break }')).value, 0.30000000000000004)
  // Integers beyond 2**53 round on the way into a double, silently and once.
  assert.equal((await value('if (9007199254740993) { break }')).value, 9007199254740992)
  // Left associativity, so 1-2-3 is -4 and 8/2/2 is 2.
  assert.equal((await value('if (1 - 2 - 3) { break }')).value, -4)
  assert.equal((await value('if (8 / 2 / 2) { break }')).value, 2)
})

test('duplicate elif conditions are kept separate, never deduped or aliased', async () => {
  const ast = await parseProgram('if (1) { break } elif (1) { continue } elif (1) { return }')
  const ifStmt = ast.plans.at(-1)
  assert.equal(ifStmt.elif.length, 2)
  assert.deepEqual(ifStmt.elif.map((e) => e.condition.value), [1, 1])
  // Three equal-by-value conditions are still three distinct nodes: a later mutation
  // of one condition must not reach the others or the `if` condition.
  const nodes = [ifStmt.condition, ...ifStmt.elif.map((e) => e.condition)]
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) assert.notEqual(nodes[i], nodes[j])
  }
  nodes[0].value = 99
  assert.deepEqual(ifStmt.elif.map((e) => e.condition.value), [1, 1])
})

test('a 50-deep nested conditional stays nested and keeps its innermost statement', async () => {
  let src = 'continue'
  for (let i = 0; i < 50; i += 1) src = `if (true) { ${src} }`
  const ast = await parseProgram(src)
  let node = ast.plans.at(-1)
  let depth = 0
  while (node && node.type === 'IfStmt') {
    assert.equal(node.elif.length, 0)
    assert.equal(node.else, null)
    assert.equal(node.then.length, 1)
    depth += 1
    node = node.then[0]
  }
  assert.equal(depth, 50)
  assert.equal(node.type, 'Continue')
})

test('a conditional as the only statement of an elif body is not flattened into the chain', async () => {
  const ast = await parseProgram('if (true) { break } elif (false) { if (true) { continue } }')
  const outer = ast.plans.at(-1)
  assert.equal(outer.elif.length, 1)
  assert.equal(outer.elif[0].then.length, 1)
  // The inner conditional is a statement of the elif body with its own branches.
  assert.equal(outer.elif[0].then[0].type, 'IfStmt')
  assert.deepEqual(outer.elif[0].then[0].then.map((s) => s.type), ['Continue'])
  assert.equal(outer.elif[0].then[0].else, null)
})

test('a multi-line comment inside a branch keeps later line/column numbers honest', async () => {
  // The block comment spans lines 2-3; the elif condition therefore sits on line 3.
  // Locations are computed from the token stream, so they must not shift with trivia.
  const ast = await parseProgram('if (true) { /* a', ' b */ break } elif (2) { continue }')
  const ifStmt = ast.plans.at(-1)
  assert.deepEqual(ifStmt.elif[0].condition.loc, { line: 3, col: 21 })
  assert.equal(ifStmt.elif[0].condition.value, 2)
  assert.deepEqual(ifStmt.then.map((s) => s.type), ['Break'])

  // A diagnostic raised after the same comment reports the true source line too.
  const core = await boot()
  try {
    core.parse(core.lex('search synth, render\nif (true) { /* a\n b */ break }\nrender(o0)\nbreak'))
    assert.fail('a statement after render() is refused')
  } catch (error) {
    assert.equal(error.diagnostic?.code, 'P001')
    assert.equal(error.diagnostic?.message, 'Expected end of input at line 5 col 1')
    assert.deepEqual(error.diagnostic?.location, { line: 5, column: 1 })
  }
})
