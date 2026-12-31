import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Nesting/recursion depth coverage for the stable 2.x DSL parser, measured through
// the parser this kit actually ships.
//
// The canonical 2.x parser caps recursive nesting at maxNesting = 512: anything
// deeper ends in a located DSL syntax error on line 2, never in a RangeError out of
// the JavaScript stack.
//
// The shipped pin is 2.0.0-pre.27 built from 0bd35aa1, which predates the upstream
// depth-check commit 7ffa923a. Measured here, not assumed: the bundle contains no
// maxNesting symbol and it ACCEPTS all twelve over-budget shapes below. That is a
// real divergence from the contract, so this file records it explicitly instead of
// asserting the acceptance as correct:
//
//   * `guardStatus` must be 'absent' for this pin. Nothing here claims the
//     acceptance is compliant — the assertion is that the artefact diverges, and
//     the message says what to re-measure when a guarded core is pinned.
//   * A guarded core turns that assertion red on purpose: the recorded status must
//     then be flipped to 'enforced' and the twelve cases moved into a rejection
//     test, so this characterisation can never absorb a new behaviour silently.
//   * Whatever the status, over-budget input must never exhaust the stack, and a
//     located diagnostic always has to be on line 2 of the program.
//
// No mocks, no bundle edits, no vendor/pin/dependency changes: every number came
// out of the shipped core through the entry point the browser build uses.
const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
if (!existsSync(CORE)) {
  throw new Error(`kit engine missing at ${CORE} — run \`bash vendor/fetch.sh\``)
}

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || {
  define() {},
  get() {},
  whenDefined() { return Promise.resolve() }
}
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } },
  head: { appendChild() {} },
  body: { appendChild() {} }
}

const core = await import(CORE)
await bootCore(core)
const choices = {}
const { default: noise } = await import('../export-kit/engine/effects/synth/noise.js')
await registerEffectInstance(core, 'synth', 'noise', noise, choices)
await finalizeEnums(core, choices)

// The DSL body starts on line 2, so a located parser diagnostic must say line 2.
const program = (body) => ['search synth', body].join('\n')
const parse = (body) => core.parse(core.lex(program(body)))
const head = (body) => parse(body).plans[0].chain[0]

const parens = (n) => '('.repeat(n) + '1' + ')'.repeat(n)
const brackets = (n) => '['.repeat(n) + '1' + ']'.repeat(n)
const unary = (n) => '-'.repeat(n) + '1'
// `let a = noise(EXPR)` puts EXPR inside an enclosing call inside a binding, and the
// second statement consumes the binding, so a rejected initializer cannot be
// mistaken for a rejected following statement.
const inLet = (expression) => `let a = noise(${expression})\nnoise(a)`

const arrayDepth = (node) => {
  let depth = 0
  for (let cursor = node; cursor && cursor.type === 'ArrayLiteral'; cursor = cursor.elements?.[0]) depth += 1
  return depth
}

// The canonical budget, and the two over-budget rungs. The let-bound shapes sit one
// level deeper, so their first over-budget rung is 512 where the call shapes' is
// 513 — matching the canonical "511 passes / 512 fails" inside a binding.
const BUDGET = 512
const CALL_RUNGS = [513, 1329]
const LET_RUNGS = [512, 1329]
const CASES = [
  ['parenthesized in enclosing call', (n) => `noise(${parens(n)})`, CALL_RUNGS],
  ['bracketed in enclosing call', (n) => `noise(${brackets(n)})`, CALL_RUNGS],
  ['unary sign chain in enclosing call', (n) => `noise(${unary(n)})`, CALL_RUNGS],
  ['parenthesized in let + enclosing call', (n) => inLet(parens(n)), LET_RUNGS],
  ['bracketed in let + enclosing call', (n) => inLet(brackets(n)), LET_RUNGS],
  ['unary sign chain in let + enclosing call', (n) => inLet(unary(n)), LET_RUNGS]
]
const overBudget = () => CASES.flatMap(([label, make, rungs]) => rungs.map((n) => [`${label} n=${n}`, make(n)]))

const ACCEPTED = 'accepted'
const LOCATED = 'located'
const STACK = 'stack'

// Reduce one parse to a comparable shape without letting anything throw, so stack
// exhaustion becomes data the caller asserts on instead of an escaping exception.
const classify = (body) => {
  try {
    parse(body)
    return { kind: ACCEPTED }
  } catch (error) {
    const diagnostic = error?.diagnostic
    if (diagnostic && typeof diagnostic.code === 'string') {
      return {
        kind: LOCATED,
        code: diagnostic.code,
        line: diagnostic.location ? diagnostic.location.line : null,
        column: diagnostic.location ? diagnostic.location.column : null
      }
    }
    return { kind: STACK, error: error?.constructor?.name ?? String(error) }
  }
}

const describe = (outcome) => outcome.kind === LOCATED
  ? `${outcome.kind} ${outcome.code} line ${outcome.line} col ${outcome.column}`
  : outcome.kind === STACK ? `${outcome.kind} ${outcome.error}` : outcome.kind

// Measured status of the shipped pin. Flip to 'enforced' only after re-measuring a
// newly pinned core and rewriting the over-budget expectations as rejections.
const EXPECTED_GUARD_STATUS = 'absent'
const REMEASURE = 'shipped core changed: re-measure the nesting contract, then update this file'

test('the shipped engine is the pinned 2.0.0-pre.27 core, built before the depth check', () => {
  const meta = JSON.parse(readFileSync(new URL('../export-kit/engine/deployment-meta.json', import.meta.url), 'utf8'))
  assert.equal(meta.version, '2.0.0-pre.27')
  assert.equal(meta.git_hash, '0bd35aa1adf866a17d22f4cbff1a3d0597625f7c')
  assert.equal(meta.stable_source_sha256, '3cdec4cbe1dd33c6c13e02df87f1b58f91833c310779fcc0b55b00e8963d1c86')

  const source = readFileSync(CORE, 'utf8')
  // Every measurement below describes this one artefact, so pinning its digest makes
  // a re-vendored core a red run that forces the depth numbers to be redone.
  assert.equal(
    createHash('sha256').update(source).digest('hex'),
    '5863a29db6f78b6c679d778919ad474abd87dc5928cc86c969c3f717cf58f80f',
    REMEASURE
  )

  // How the cap is spelled upstream. Minification could rename a guard, so the
  // behavioural rungs are the primary evidence; this only records that the symbol
  // the canonical parser defines is absent from this bundle.
  assert.equal((source.match(/maxNesting/g) || []).length, 0, REMEASURE)
})

test('located line-2 diagnostics are reachable through this harness', () => {
  // Control: a depth rejection must not be mistakable for a harness that cannot
  // report diagnostics at all.
  assert.throws(() => parse('noise(1 2)'), (error) => {
    assert.ok(error instanceof SyntaxError)
    assert.equal(error.diagnostic.code, 'P002')
    assert.deepEqual(error.diagnostic.location, { line: 2, column: 9 })
    return true
  })

  // Depth alone does not degrade the diagnostic machinery: 513 unclosed parens
  // inside a call still give a located syntax error on line 2, not a crash.
  const unclosed = classify(`noise(${parens(513).slice(0, -1)})`)
  assert.equal(unclosed.kind, LOCATED, `unclosed 513 parens: ${describe(unclosed)}`)
  assert.equal(unclosed.code, 'P002', `unclosed 513 parens: ${describe(unclosed)}`)
  assert.equal(unclosed.line, 2, `unclosed 513 parens: ${describe(unclosed)}`)
})

test('nesting within the canonical 512 budget parses cleanly', () => {
  const grouped = head(`noise(${parens(64)})`)
  assert.equal(grouped.type, 'Call')
  assert.equal(grouped.name, 'noise')
  assert.equal(grouped.args[0].type, 'Number')
  assert.equal(grouped.args[0].value, 1)
  assert.deepEqual(grouped.args[0].loc, { line: 2, col: 71 })

  const nested = head(`noise(${brackets(64)})`).args[0]
  assert.equal(nested.type, 'ArrayLiteral')
  assert.equal(arrayDepth(nested), 64)
  assert.equal(nested.loc.col, 7)
  assert.equal(nested.elements[0].loc.col, 8)

  const signed = head(`noise(${unary(64)})`).args[0]
  assert.equal(signed.type, 'Number')
  assert.equal(signed.value, 1)
  assert.deepEqual(signed.loc, { line: 2, col: 71 })

  // Exactly the canonical budget still parses in each nesting shape.
  const budgetParens = head(`noise(${parens(BUDGET)})`).args[0]
  assert.equal(budgetParens.type, 'Number')
  assert.equal(budgetParens.value, 1)
  assert.deepEqual(budgetParens.loc, { line: 2, col: 519 })

  const budgetBrackets = head(`noise(${brackets(BUDGET)})`).args[0]
  assert.equal(budgetBrackets.type, 'ArrayLiteral')
  assert.equal(arrayDepth(budgetBrackets), BUDGET)

  const budgetUnary = head(`noise(${unary(BUDGET)})`).args[0]
  assert.equal(budgetUnary.value, 1)
  assert.deepEqual(budgetUnary.loc, { line: 2, col: 519 })

  // One under the budget, inside an enclosing call inside a binding: the whole
  // initializer stays one statement on line 2 and the next statement still parses.
  for (const [label, make] of [
    ['parens', (n) => inLet(parens(n))],
    ['brackets', (n) => inLet(brackets(n))],
    ['unary chain', (n) => inLet(unary(n))]
  ]) {
    const plan = parse(make(BUDGET - 1)).plans[0]
    assert.equal(plan.chain.length, 1, `${label} at 511 in let`)
    assert.equal(plan.chain[0].type, 'Call', `${label} at 511 in let`)
    assert.equal(plan.chain[0].name, 'noise', `${label} at 511 in let`)
    assert.deepEqual(plan.chain[0].args[0], { type: 'Ident', name: 'a' }, `${label} at 511 in let`)
    assert.deepEqual(plan.chain[0].loc, { line: 3, col: 1 }, `${label} at 511 in let`)
  }

  // A postfix chain is flat, not nested: 513 calls stay one 514-node chain, which is
  // why a nesting budget never applies to its length.
  const chain = parse(`noise()${'.blur()'.repeat(513)}`).plans[0].chain
  assert.equal(chain.length, 514)
  assert.equal(chain[0].name, 'noise')
  assert.ok(chain.slice(1).every((node) => node.type === 'Call' && node.name === 'blur'))
  assert.deepEqual(chain[chain.length - 1].loc, { line: 2, col: 3593 })
})

test('over-budget nesting never exhausts the JavaScript stack', () => {
  // Holds whether or not the core is guarded, and is what the contract really
  // forbids. Rungs stay well inside the Node stack on this build (1329 always
  // parses; the RangeError boundary for parens sits in the low thousands and moves
  // between runs), so a crash here names the parser, not `--stack-size`.
  const crashes = []
  for (const [label, body] of overBudget()) {
    const outcome = classify(body)
    if (outcome.kind === STACK) crashes.push(`${label}: ${describe(outcome)}`)
  }
  assert.deepEqual(crashes, [], `${crashes.length} over-budget case(s) exhausted the JS stack`)
})

test(`shipped pin records no depth guard: over-budget nesting is ${EXPECTED_GUARD_STATUS === 'absent' ? 'accepted' : 'rejected'}`, (t) => {
  // DIVERGENCE RECORD, NOT CONTRACT COMPLIANCE. The canonical parser rejects each
  // shape below with a located line-2 error; this pin accepts all twelve. The
  // assertion is that the pin diverges in exactly this way and no other, so the
  // acceptance is never filed as a passing rejection.
  const located = []
  const accepted = []
  const wrongLine = []
  for (const [label, body] of overBudget()) {
    const outcome = classify(body)
    t.diagnostic(`${label}: ${describe(outcome)}`)
    if (outcome.kind === ACCEPTED) accepted.push(label)
    else if (outcome.kind === LOCATED && outcome.line === 2) located.push(label)
    else wrongLine.push(`${label}: ${describe(outcome)}`)
  }

  // A located error anywhere but line 2 would mean the shape is not what this file
  // claims to exercise, so it fails rather than counting toward either status.
  assert.deepEqual(wrongLine, [], `${wrongLine.length} over-budget case(s) reported a non-line-2 outcome`)

  const guardStatus = accepted.length === 0 ? 'enforced' : 'absent'
  assert.equal(
    guardStatus,
    EXPECTED_GUARD_STATUS,
    `depth guard is now '${guardStatus}' (${accepted.length} accepted, ${located.length} rejected with a located line-2 error): `
      + 're-measure the pin and rewrite these expectations as an over-budget rejection test'
  )
  if (guardStatus === 'absent') {
    // Twelve shapes are covered; a shape silently dropping out of coverage would
    // otherwise look like progress.
    assert.equal(accepted.length, 12, `expected all 12 over-budget shapes to be accepted, saw ${accepted.length}`)
  }

  // Shape detail for the traced acceptance, so a partial change cannot hide behind
  // the direction of the outcome alone. Both rungs are odd, so a sign chain folds
  // to -1 and parentheses collapse to the literal.
  for (const n of CALL_RUNGS) {
    const nested = head(`noise(${brackets(n)})`).args[0]
    assert.equal(nested.type, 'ArrayLiteral', `brackets n=${n}`)
    assert.equal(arrayDepth(nested), n, `brackets n=${n}`)
    assert.deepEqual(nested.loc, { line: 2, col: 7 }, `brackets n=${n}`)

    const signed = head(`noise(${unary(n)})`).args[0]
    assert.equal(signed.type, 'Number', `unary n=${n}`)
    assert.equal(signed.value, -1, `unary n=${n}`)
    assert.deepEqual(signed.loc, { line: 2, col: n + 7 }, `unary n=${n}`)

    const grouped = head(`noise(${parens(n)})`).args[0]
    assert.equal(grouped.type, 'Number', `parens n=${n}`)
    assert.equal(grouped.value, 1, `parens n=${n}`)
    assert.deepEqual(grouped.loc, { line: 2, col: n + 7 }, `parens n=${n}`)

    // Inside a binding the initializer ends at line 2 and the next statement still
    // parses, which is what makes the rung a nesting measurement and not a truncation.
    const plan = parse(inLet(parens(n))).plans[0]
    assert.equal(plan.chain.length, 1, `parens in let n=${n}`)
    assert.equal(plan.chain[0].name, 'noise', `parens in let n=${n}`)
    assert.deepEqual(plan.chain[0].args[0], { type: 'Ident', name: 'a' }, `parens in let n=${n}`)
    assert.deepEqual(plan.chain[0].loc, { line: 3, col: 1 }, `parens in let n=${n}`)
  }
})

test('deep nesting attempts leave the parser usable', () => {
  for (const [, body] of overBudget()) classify(body)

  const plain = head('noise(0.25).blur()')
  assert.equal(plain.name, 'noise')
  assert.equal(plain.args[0].value, 0.25)
  assert.deepEqual(plain.loc, { line: 2, col: 1 })

  const rejected = classify('noise(1 2)')
  assert.equal(rejected.kind, LOCATED, `post-attempt diagnostic: ${describe(rejected)}`)
  assert.equal(rejected.line, 2, `post-attempt diagnostic: ${describe(rejected)}`)
})
