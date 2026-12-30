import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Expression shape in the 2.x DSL: `*`/`/` bind tighter than `+`/`-`, unary
// sign runs (`--x`, `-+x`) apply right to left, and parentheses regroup both
// inside call arguments and inside `if`/`maybe`/`let` expressions.
//
// Grammar (reference/01-dsl-frontend.md §3 and §4.4), confirmed against the
// shipped engine:
//   Additive       ::= Multiplicative (('+'|'-') Multiplicative)*
//   Multiplicative ::= Unary (('*'|'/') Unary)*
//   Unary          ::= '+' Unary | '-' Unary | Primary
//   Primary        ::= ... | '(' Additive ')'
// Two Number operands are constant-folded at parse time into one Number node
// that keeps the location of its leftmost literal. When either operand of an
// operator is a rand-family call no fold is possible: a Binary/Unary node is
// built and the other operand is carried as-is, whatever its type — that is the
// only shape in which the precedence tree is directly observable. With no rand
// call present, a side that is not a Number is a P001 "Expected number"
// diagnostic. There is no comparison, equality or boolean operator layer, and
// `!` is not a lexer token at all. No mocks: every assertion reads the real
// engine.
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
globalThis.window = globalThis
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

// Body sits on line 3 of every program; `render(o0)` closes the parse so a
// trailing statement is never swallowed by the chain.
const program = (body) => ['search synth', 'seed 7', body, 'render(o0)'].join('\n')
const parse = (body) => core.parse(core.lex(program(body)))
const first = (body) => parse(body).plans[0].chain[0].args[0]
const num = (value, col) => ({ type: 'Number', value, loc: { line: 3, col } })
const rand = (col) => ({ type: 'Random', fn: 'rand', args: [], loc: { line: 3, col } })

// Structured diagnostic the engine attaches to thrown SyntaxErrors.
const diagnostic = (body) => {
  try {
    parse(body)
  } catch (error) {
    assert.ok(error instanceof SyntaxError, `${body} should throw a SyntaxError`)
    assert.ok(error.diagnostic, `${body} should carry a diagnostic`)
    return { code: error.diagnostic.code, column: error.diagnostic.location.column }
  }
  assert.fail(`${body} should not parse`)
}

test('multiplicative binds tighter than additive and folds left to right', () => {
  const cases = [
    ['noise(1 + 2 * 3)', 7, 7],
    ['noise(2 * 3 + 4)', 10, 7],
    ['noise(2 * 3 + 4 * 5)', 26, 7],
    ['noise(1 * 2 + 3 * 4 - 6 / 3)', 12, 7],
    ['noise(1 + 2 * 3 - 4 / 2)', 5, 7],
    ['noise(10 - 2 - 3)', 5, 7],
    ['noise(1 - 1 - 1)', -1, 7],
    ['noise(2 * 3 / 4)', 1.5, 7],
    ['noise(8 / 4 / 2)', 1, 7],
    ['noise(2 - -3 * 4)', 14, 7]
  ]
  for (const [body, value, col] of cases) {
    assert.deepEqual(first(body), num(value, col), body)
  }
})

test('parentheses override precedence, including redundant nesting', () => {
  const cases = [
    ['noise((1 + 2) * 3)', 9, 8],
    ['noise((1 + 2) * (3 + 4))', 21, 8],
    ['noise(((1 + 2)) * 3)', 9, 9],
    ['noise(2 * (3 + 4) / 7)', 2, 7],
    ['noise(1 * (2 + 3) / (4 - 2))', 2.5, 7],
    ['noise(((1)))', 1, 9]
  ]
  for (const [body, value, col] of cases) {
    assert.deepEqual(first(body), num(value, col), body)
  }
  // A group is transparent: nested call arguments just recurse into it.
  const nested = first('noise(vec2((0.5 + 0.5) * 2, ((1 * 2) + 3)))')
  assert.equal(nested.type, 'Call')
  assert.equal(nested.name, 'vec2')
  assert.deepEqual(nested.args, [num(2, 13), num(5, 31)])
})

test('chained unary signs fold, applying right to left', () => {
  const cases = [
    ['noise(--1)', 1, 9],
    ['noise(-+1)', -1, 9],
    ['noise(+-1)', -1, 9],
    ['noise(---1)', -1, 10],
    ['noise(--0.5)', 0.5, 9],
    ['noise(-(-1))', 1, 10],
    ['noise(--(1 + 2))', 3, 10],
    ['noise(- - -1 + 1)', 0, 12]
  ]
  for (const [body, value, col] of cases) {
    assert.deepEqual(first(body), num(value, col), body)
  }
  // A folded zero keeps the sign JS double arithmetic gives it.
  assert.ok(Object.is(first('noise(-0)').value, -0))
  assert.ok(Object.is(first('noise(--0)').value, 0))
})

test('signed operands keep precedence under `*` and `-`', () => {
  assert.deepEqual(first('noise(-2 * 3)'), num(-6, 8))
  assert.deepEqual(first('noise(2 - -3)'), num(5, 7))
  assert.deepEqual(first('noise(1 - -2 * -3)'), num(-5, 7))
})

test('signs and groups stay distinct tokens in the lexer', () => {
  const tokens = (body) => core.lex(program(body)).filter((t) => t.line === 3)
    .map((t) => `${t.type}:${t.lexeme}@${t.col}`)
  assert.deepEqual(tokens('noise((1 + 2) * 3)'), [
    'IDENT:noise@1', 'LPAREN:(@6', 'LPAREN:(@7', 'NUMBER:1@8', 'PLUS:+@10',
    'NUMBER:2@12', 'RPAREN:)@13', 'STAR:*@15', 'NUMBER:3@17', 'RPAREN:)@18'
  ])
  assert.deepEqual(tokens('noise(--1)'), [
    'IDENT:noise@1', 'LPAREN:(@6', 'MINUS:-@7', 'MINUS:-@8', 'NUMBER:1@9', 'RPAREN:)@10'
  ])
})

test('a rand operand leaves the precedence tree intact', () => {
  // `*` sits inside `+`, not the other way round.
  assert.deepEqual(first('noise(1 + rand() * 2)'), {
    type: 'Binary',
    op: '+',
    left: num(1, 7),
    right: { type: 'Binary', op: '*', left: rand(11), right: num(2, 20), loc: { line: 3, col: 11 } },
    loc: { line: 3, col: 7 }
  })
  // Left-associative chains accumulate to the left.
  const chain = first('noise(rand() * 2 / 4)')
  assert.equal(chain.op, '/')
  assert.equal(chain.left.op, '*')
  assert.deepEqual(chain.right, num(4, 20))
  // Parentheses still win when the group cannot be folded away entirely.
  const grouped = first('noise((rand() + 1) * (2 + 3))')
  assert.equal(grouped.op, '*')
  assert.equal(grouped.left.op, '+')
  assert.deepEqual(grouped.right, num(5, 23))
  const trailing = first('noise(2 * (3 + rand()))')
  assert.equal(trailing.op, '*')
  assert.equal(trailing.right.op, '+')
  // Non-numeric primaries are carried verbatim, never coerced to 1/0.
  assert.deepEqual(first('noise(speed * rand())').left, { type: 'Ident', name: 'speed' })
  assert.deepEqual(first('noise(true + rand())').left, { type: 'Boolean', value: true, loc: { line: 3, col: 7 } })
  assert.deepEqual(first('noise("a" + rand())').left, { type: 'String', value: 'a', loc: { line: 3, col: 7 } })
})

test('chained unary signs build nested Unary nodes over a rand call', () => {
  const twice = first('noise(--rand())')
  assert.deepEqual(twice, {
    type: 'Unary',
    op: '-',
    arg: { type: 'Unary', op: '-', arg: rand(9), loc: { line: 3, col: 9 } },
    loc: { line: 3, col: 9 }
  })
  // Unary `+` leaves the AST of its operand alone, so `-+x` and `+-x` reduce to
  // one negation and `+x` to `x` itself.
  const shape = (node) => node.type === 'Unary'
    ? { type: 'Unary', op: node.op, arg: shape(node.arg) }
    : node.type === 'Random' ? { type: 'Random', fn: node.fn } : node
  assert.deepEqual(shape(first('noise(-+rand())')), shape(first('noise(-rand())')))
  assert.deepEqual(shape(first('noise(+-rand())')), shape(first('noise(-rand())')))
  assert.deepEqual(first('noise(+rand())'), rand(8))
  assert.deepEqual(shape(first('noise(+ --rand())')), shape(twice))
  // Unary binds tighter than `*`.
  const product = first('noise(--rand() * 2)')
  assert.equal(product.op, '*')
  assert.equal(product.left.type, 'Unary')
  assert.deepEqual(product.right, num(2, 18))
})

test('grouped expressions feed if, maybe, and let positions', () => {
  assert.deepEqual(parse('maybe((0.25 + 0.25) * 2) { noise() }').plans[0].probability, num(1, 8))
  assert.deepEqual(parse('if (((0.5 + 0.5) * 2)) { noise() }').plans[0].condition, num(2, 7))
  const assigned = parse('let a = --(1 + 2) * 4\nnoise(a)')
  assert.deepEqual(assigned.vars[0], { type: 'VarAssign', name: 'a', expr: num(12, 12) })
  assert.deepEqual(assigned.plans[0].chain[0].args, [{ type: 'Ident', name: 'a' }])
})

test('a non-numeric operand of + - * / is P001 Expected number', () => {
  const cases = [
    ['noise(speed + 1)', 7],
    ['noise((speed + 1))', 8],
    ['noise(1 + speed)', 11],
    ['noise(speed * 2)', 7],
    ['noise(2 * speed)', 11],
    ['noise(-speed)', 8],
    ['noise(--speed)', 9],
    ['noise(-(speed))', 9],
    ['noise(-true)', 8],
    ['noise(true * 2)', 7],
    ['noise(1 + true)', 11],
    ['noise((true) + 1)', 8],
    ['noise(speed + speed)', 7],
    ['noise(-vec2(1, 2))', 8],
    ['noise(-[1])', 8]
  ]
  for (const [body, column] of cases) {
    assert.deepEqual(diagnostic(body), { code: 'P001', column }, body)
  }
  // Unary `+` is the exception: it is transparent on any operand.
  assert.deepEqual(first('noise(+true)'), { type: 'Boolean', value: true, loc: { line: 3, col: 8 } })
  assert.deepEqual(first('noise(+speed)'), { type: 'Ident', name: 'speed' })
})

test('there is no comparison, equality, or boolean operator layer', () => {
  // `!`, `&&`, `||`, `<`, `>` are not lexer tokens: L001 at the first one.
  const lexerRejects = [
    ['noise(!true)', 7],
    ['noise(!(1 > 2))', 7],
    ['if (!true) { noise() }', 5],
    ['noise(true && false)', 12],
    ['noise(true || false)', 12],
    ['if (1 < 2) { noise() }', 7]
  ]
  for (const [body, column] of lexerRejects) {
    assert.deepEqual(diagnostic(body), { code: 'L001', column }, body)
  }
  // `==` lexes as two EQUAL tokens; the argument list stops at the first one,
  // so the parser reports P002 "Expect ')'" there.
  assert.deepEqual(
    core.lex(program('noise(1 == 1)')).filter((t) => t.line === 3)
      .map((t) => `${t.type}@${t.col}`).filter((s) => s.startsWith('EQUAL')),
    ['EQUAL@9', 'EQUAL@10']
  )
  assert.deepEqual(diagnostic('noise(1 == 1)'), { code: 'P002', column: 9 })
  // Same shape in the control-flow positions: the condition parser stops at the
  // first `=` and the group reports the missing `)` at that column.
  assert.deepEqual(diagnostic('if (1 == 1) { noise() }'), { code: 'P002', column: 7 })
  assert.deepEqual(diagnostic('maybe(1 == 1) { noise() }'), { code: 'P002', column: 9 })
})

test('numeric literals follow the lexer grammar: no exponent, digit after the dot', () => {
  // Plain decimals and a leading dot are numbers.
  assert.deepEqual(first('noise(00012)'), num(12, 7))
  assert.deepEqual(first('noise(.5)'), num(0.5, 7))
  assert.deepEqual(first('noise(1.25 * 2)'), num(2.5, 7))
  // `1e3` is NUMBER `1` then IDENT `e3`, so the argument list ends early and the
  // group reports the missing `)` at the first character it cannot consume.
  assert.deepEqual(
    core.lex(program('noise(1e3)')).filter((t) => t.line === 3)
      .map((t) => `${t.type}:${t.lexeme}@${t.col}`),
    ['IDENT:noise@1', 'LPAREN:(@6', 'NUMBER:1@7', 'IDENT:e3@8', 'RPAREN:)@10']
  )
  for (const body of ['noise(1e3)', 'noise(1.)', 'noise(1..2)']) {
    assert.deepEqual(diagnostic(body), { code: 'P002', column: 8 }, body)
  }
})

test('folding keeps JS double results, including non-finite and signed zero', () => {
  assert.equal(first('noise(0.1 + 0.2)').value, 0.1 + 0.2)
  assert.equal(first('noise(100 / 3)').value, 100 / 3)
  assert.equal(first('noise(1 / 0)').value, Infinity)
  assert.equal(first('noise(-1 / 0)').value, -Infinity)
  assert.equal(first('noise(2 * 3 / 0)').value, Infinity)
  // `0 / 0` is NaN, and NaN survives further literal-only folding.
  assert.ok(Number.isNaN(first('noise(0 / 0)').value))
  assert.ok(Number.isNaN(first('noise((0 / 0) + 1)').value))
  // Signed zero comes from the arithmetic, not from the sign of the literal.
  assert.ok(Object.is(first('noise(0 / -2)').value, -0))
  assert.ok(Object.is(first('noise(-0 - 0)').value, -0))
  assert.ok(Object.is(first('noise(-0 * -1)').value, 0))
  // A rand operand blocks folding but never normalises the other side.
  const inf = first('noise(rand() * (1 / 0))')
  assert.equal(inf.op, '*')
  assert.deepEqual(inf.right, num(Infinity, 17))
  assert.equal(inf.left.type, 'Random')
})

test('Math.PI folds only under its exact capitalisation', () => {
  assert.equal(first('noise(Math.PI)').value, Math.PI)
  assert.equal(first('noise(Math.PI * 2)').value, Math.PI * 2)
  assert.equal(first('noise(-Math.PI)').value, -Math.PI)
  assert.deepEqual(first('noise(-Math.PI)').loc, { line: 3, col: 8 })
  // `math` is just an identifier, so `math.PI * 2` has no numeric left operand.
  assert.deepEqual(first('noise(math.PI)'), { type: 'Member', path: ['math', 'PI'] })
  assert.deepEqual(diagnostic('noise(math.PI * 2)'), { code: 'P001', column: 7 })
})

test('unbalanced groups report the offending token, not the opening paren', () => {
  // EOF: the reported position is the end of input on the following line.
  try {
    parse('noise(1 + 2 * 3')
    assert.fail('an unclosed group must not parse')
  } catch (error) {
    assert.equal(error.diagnostic.code, 'P002')
    assert.deepEqual(error.diagnostic.location, { line: 4, column: 1 })
  }
  assert.deepEqual(diagnostic('noise(((1))'), { code: 'P002', column: 1 })
  assert.deepEqual(diagnostic('noise(())'), { code: 'P001', column: 8 })
  assert.deepEqual(diagnostic('noise(2 *)'), { code: 'P001', column: 10 })
  // One `)` too many closes the chain early: the extra one starts a new
  // statement position, which needs an identifier.
  assert.deepEqual(diagnostic('noise((1 + 2) * 3))'), { code: 'P001', column: 19 })
})

test('the folded location is the leftmost literal, across lines and nesting', () => {
  assert.deepEqual(first('noise(1 +\n     2 * 3)'), num(7, 7))
  const randFirst = first('noise(rand() +\n 2 * 3)')
  assert.equal(randFirst.op, '+')
  assert.equal(randFirst.right.value, 6)
  assert.deepEqual(randFirst.right.loc, { line: 4, col: 2 })
  const deep = `noise(${'('.repeat(64)}1 + 2 * 3${')'.repeat(64)})`
  assert.deepEqual(first(deep), num(7, 71))
  const signs = `noise(${'-'.repeat(101)}1)`
  assert.deepEqual(first(signs), num(-1, 108))
})

test('array literals fold their elements and are not numbers', () => {
  const pair = first('noise([(1 + 2) * 3, 4 - 1])')
  assert.equal(pair.type, 'ArrayLiteral')
  assert.deepEqual(pair.elements, [num(9, 9), num(3, 21)])
  assert.deepEqual(first('noise([[1 + 2]])').elements[0].elements, [num(3, 9)])
  // Arrays and calls are carried verbatim next to a rand operand, but are a
  // P001 when the arithmetic needs a number.
  assert.equal(first('noise([1 + 2] + rand())').left.type, 'ArrayLiteral')
  assert.deepEqual(diagnostic('noise([1] * 2)'), { code: 'P001', column: 7 })
  assert.deepEqual(diagnostic('noise(1 + [2])'), { code: 'P001', column: 11 })
  assert.deepEqual(diagnostic('noise(vec2(1, 2) * 3)'), { code: 'P001', column: 7 })
})
