// Unary sign and nested-argument handling for the stable 2.x DSL parser.
//
// Ground truth: reference/01-dsl-frontend.md §4.3-4.5 and §1.4 rule 17.
// `-`/`+` are lexed as standalone MINUS/PLUS tokens (never merged into the
// number literal), and `parseUnary` applies them right-to-left while
// `parseAdditive`/`parseMultiplicative` constant-fold numeric expressions at
// parse time. Any `+`/`-`/`*`/`/` whose operand is not a numeric literal
// (or `Math.PI`, or a parenthesized numeric expression) is P001 "Expected
// number". Exponent literals (`1e-3`) are not part of the grammar: `1` lexes
// as NUMBER and the trailing `e` ends the number, so the argument list fails
// with P002 "Expect ')'".
//
// Every accepted form must fold to the same double as JS, keep its source
// location, and stay stable across repeated parses; every rejected form must
// raise a SyntaxError with a parser diagnostic (never TypeError/RangeError)
// and must never hang.
import test from 'node:test'
import assert from 'node:assert/strict'

globalThis.HTMLElement = class {}
globalThis.customElements = { define() {}, get() {}, whenDefined() { return Promise.resolve() } }
globalThis.window = globalThis
globalThis.document = {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}
const { bootCore, finalizeEnums, registerEffectInstance } = await import('../src/effects/register-effect.js')
const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
await bootCore(core)
const choices = {}
const { default: noise } = await import('../export-kit/engine/effects/synth/noise.js')
await registerEffectInstance(core, 'synth', 'noise', noise, choices)
await finalizeEnums(core, choices)

const program = (body) => ['search synth', 'seed 7', body, 'render(o0)'].join('\n')
const parseProgram = (src) => core.parse(core.lex(src))
const parsed = (body) => parseProgram(program(body)).plans[0].chain[0]
const thrown = (src) => {
  try { parseProgram(src); return null } catch (err) { return err }
}
const num = (value, col) => ({ type: 'Number', value, loc: { line: 3, col } })

test('negative and positive numeric arguments fold like JS', () => {
  const cases = [
    ['noise(-0.5)', -0.5, 8],
    ['noise(+2.0)', 2, 8],
    ['noise(-.5)', -0.5, 8],
    ['noise(- 1)', -1, 9],
    ['noise(-0)', -0, 8],
    ['noise(-0.25 + 1)', 0.75, 8],
    ['noise(-Math.PI)', -Math.PI, 8],
    ['noise(-Math.PI * 2)', -Math.PI * 2, 8],
  ]
  for (const [body, value, col] of cases) {
    assert.deepEqual(parsed(body).args, [num(value, col)], body)
  }
})

test('repeated unary signs apply right-to-left', () => {
  const cases = [
    ['noise(--1)', 1, 9],
    ['noise(---1)', -1, 10],
    ['noise(+-1)', -1, 9],
    ['noise(-+1)', -1, 9],
    ['noise(-+-1)', 1, 10],
    ['noise(--0)', 0, 9],
    ['noise(--0.5)', 0.5, 9],
    ['noise(--(1))', 1, 10],
    ['noise(-(+(-1)))', 1, 12],
  ]
  for (const [body, value, col] of cases) {
    assert.deepEqual(parsed(body).args, [num(value, col)], body)
  }
  // The location always points at the surviving numeric literal, and the sign
  // of a folded zero is preserved exactly as JS double arithmetic gives it.
  assert.equal(parsed('noise(---1)').args[0].loc.col, 10)
  assert.ok(Object.is(parsed('noise(-0)').args[0].value, -0))
  assert.ok(Object.is(parsed('noise(--0)').args[0].value, 0))
})

test('signed operands keep precedence and left-to-right folding', () => {
  const cases = [
    ['noise(2*-3)', -6, 7],
    ['noise(2/-2)', -1, 7],
    ['noise(1 - -2)', 3, 7],
    ['noise(1 - -2 * -3)', -5, 7],
    ['noise(-1 * -1)', 1, 8],
    ['noise(-0.5 * -0.5)', 0.25, 8],
    ['noise(1 - 2 - 3)', -4, 7],
    ['noise(8/4/2)', 1, 7],
    ['noise(2 * -3 / 4)', -1.5, 7],
  ]
  for (const [body, value, col] of cases) {
    assert.deepEqual(parsed(body).args, [num(value, col)], body)
  }
})

test('negative vector components and nested calls keep their signs', () => {
  const call = parsed('noise(vec2(-1, -0.5))').args[0]
  assert.equal(call.type, 'Call')
  assert.equal(call.name, 'vec2')
  assert.deepEqual(call.args, [num(-1, 13), num(-0.5, 17)])

  const signed = parsed('noise(vec2(+1, +2.0))').args[0]
  assert.deepEqual(signed.args, [num(1, 13), num(2, 17)])

  const three = parsed('noise(vec2(-1,-0.5,-2.5))').args[0]
  assert.deepEqual(three.args, [num(-1, 13), num(-0.5, 16), num(-2.5, 21)])

  // Nested arithmetic inside a nested call argument folds too.
  const nested = parsed('noise(vec2(-1, -(2*3)))').args[0]
  assert.deepEqual(nested.args, [num(-1, 13), num(-6, 18)])

  // Comments between components change nothing.
  const commented = parsed('noise(vec2(-1, /* c */ -0.5))').args[0]
  assert.deepEqual(commented.args.map(a => a.value), [-1, -0.5])

  // Two nesting levels: an inner call with a folded argument inside an outer
  // argument list keeps both nodes intact.
  const deep = parsed('noise(vec2(vec2(-1, -(1/3))))').args[0]
  assert.equal(deep.name, 'vec2')
  assert.equal(deep.args[0].name, 'vec2')
  assert.deepEqual(deep.args[0].args, [num(-1, 18), num(-1 / 3, 23)])
})

test('the lexer emits signs as separate tokens and never merges them into numbers', () => {
  const tokens = (body) => core.lex(program(body)).filter(t => t.line === 3)
    .map(t => `${t.type}:${t.lexeme}@${t.col}`)
  assert.deepEqual(tokens('noise(-0.5)'),
    ['IDENT:noise@1', 'LPAREN:(@6', 'MINUS:-@7', 'NUMBER:0.5@8', 'RPAREN:)@11'])
  assert.deepEqual(tokens('noise(+2.0)'),
    ['IDENT:noise@1', 'LPAREN:(@6', 'PLUS:+@7', 'NUMBER:2.0@8', 'RPAREN:)@11'])
  assert.deepEqual(tokens('noise(--1)'),
    ['IDENT:noise@1', 'LPAREN:(@6', 'MINUS:-@7', 'MINUS:-@8', 'NUMBER:1@9', 'RPAREN:)@10'])
  // `1e-3` is not a NUMBER: the exponent splits into NUMBER `1`, IDENT `e`,
  // MINUS, NUMBER `3` — the parser, not the lexer, rejects it.
  assert.deepEqual(tokens('noise(-1e-3)'),
    ['IDENT:noise@1', 'LPAREN:(@6', 'MINUS:-@7', 'NUMBER:1@8', 'IDENT:e@9',
      'MINUS:-@10', 'NUMBER:3@11', 'RPAREN:)@12'])
  assert.deepEqual(tokens('noise(vec2(-1, -.5))'),
    ['IDENT:noise@1', 'LPAREN:(@6', 'IDENT:vec2@7', 'LPAREN:(@11', 'MINUS:-@12',
      'NUMBER:1@13', 'COMMA:,@14', 'MINUS:-@16', 'NUMBER:.5@17', 'RPAREN:)@19',
      'RPAREN:)@20'])
})

test('signed array-literal components keep their signs', () => {
  const arr = parsed('noise([-1, -0.5])').args[0]
  assert.equal(arr.type, 'ArrayLiteral')
  assert.deepEqual(arr.elements, [num(-1, 9), num(-0.5, 13)])
  assert.deepEqual(parsed('noise([+1, --0.5])').args[0].elements, [num(1, 9), num(0.5, 14)])

  // A signed element expression nested in an array nested in a call.
  const deep = parsed('noise([-(1/4), ((-2))])').args[0]
  assert.deepEqual(deep.elements, [num(-1 / 4, 10), num(-2, 19)])
})

test('parenthesized numeric expressions nest without mis-tokenizing', () => {
  const cases = [
    ['noise(((1)))', 1, 9],
    ['noise(((((-1)))))', -1, 12],
    ['noise(-(1/3))', -1 / 3, 9],
    ['noise(-(0))', -0, 9],
    ['noise(((1+2)*-1))', -3, 9],
  ]
  for (const [body, value, col] of cases) {
    assert.deepEqual(parsed(body).args, [num(value, col)], body)
  }
  // Nested groups inside a nested call fold to the leftmost operand's loc.
  const vec = parsed('noise(vec2(((1+2)*-1), -(2*3)))').args[0]
  assert.deepEqual(vec.args, [num(-3, 14), num(-6, 26)])

  // Deep but finite nesting stays a plain literal.
  const deep = parsed(`noise(${'('.repeat(200)}-1${')'.repeat(200)})`)
  assert.equal(deep.args[0].type, 'Number')
  assert.equal(deep.args[0].value, -1)
})

test('signed keyword values fold like signed positional arguments', () => {
  assert.deepEqual(parsed('noise(scale:-0.5)').kwargs.scale, num(-0.5, 14))
  assert.deepEqual(parsed('noise(scale: -0.5)').kwargs.scale, num(-0.5, 15))
  assert.deepEqual(parsed('noise(scale: -2*3)').kwargs.scale, num(-6, 15))
  assert.deepEqual(parsed('noise(scale: --0.5)').kwargs.scale, num(0.5, 16))
  const both = parsed('noise(scale: -(1/3), octaves: 2)').kwargs
  assert.deepEqual(both.scale, num(-1 / 3, 16))
  assert.deepEqual(both.octaves, num(2, 31))

  // A signed argument on its own line is still one expression.
  assert.deepEqual(parsed('noise(\n-0.5\n)').args,
    [{ type: 'Number', value: -0.5, loc: { line: 4, col: 2 } }])
})

test('negative and positive literals survive compile unchanged', () => {
  assert.deepEqual(
    core.compile(program('noise(speed: -25).write(o0)')).diagnostics ?? [],
    [],
  )
  const out = core.compile(program('noise(octaves: -1).write(o0)')).diagnostics ?? []
  assert.deepEqual(out.map(d => d.code), ['S002'])
  assert.equal(out[0].identifier, '-1')
  assert.deepEqual(
    (core.compile(program('noise(octaves: -0.5).write(o0)')).diagnostics ?? []).map(d => d.code),
    ['S002'],
  )
  assert.deepEqual(
    (core.compile(program('noise(octaves: -2).write(o0)')).diagnostics ?? []).map(d => d.code),
    ['S002'],
  )
})

test('operators without a numeric operand are P001 Expected number', () => {
  const cases = [
    ['noise(-speed)', 8],
    ['noise(-(speed))', 9],
    ['noise(-vec2(1,2))', 8],
    ['noise(-true)', 8],
    ['noise(-"a")', 8],
    ['noise(-[1])', 8],
    ['noise(-speed*2)', 8],
    ['noise(2*-speed)', 10],
    ['noise(-(speed*2))', 9],
  ]
  for (const [body, column] of cases) {
    const err = thrown(program(body))
    assert.ok(err, `${body} must be rejected`)
    assert.ok(err instanceof SyntaxError, `${body} must throw a SyntaxError`)
    assert.equal(err.diagnostic?.code, 'P001', `${body} -> ${err.message}`)
    assert.deepEqual(err.diagnostic.location, { line: 3, column })
    assert.match(err.message, /Expected number/)
  }
  // Same rule in a keyword value and inside a nested call argument.
  const kw = thrown(program('noise(scale: -)'))
  assert.equal(kw.diagnostic.code, 'P001')
  assert.deepEqual(kw.diagnostic.location, { line: 3, column: 15 })
})

test('dangling signs are rejected at the token that follows', () => {
  const cases = [
    ['noise(-)', 8, 'RPAREN'],
    ['noise(+)', 8, 'RPAREN'],
    ['noise(--)', 9, 'RPAREN'],
    ['noise(- )', 9, 'RPAREN'],
    ['noise(-*)', 8, 'STAR'],
    ['noise(-,)', 8, 'COMMA'],
    ['noise([-])', 9, 'RBRACKET'],
  ]
  for (const [body, column, token] of cases) {
    const err = thrown(program(body))
    assert.ok(err instanceof SyntaxError, body)
    assert.equal(err.diagnostic.code, 'P001', body)
    assert.deepEqual(err.diagnostic.location, { line: 3, column }, body)
    assert.match(err.message, new RegExp(`Unexpected token ${token}`), body)
  }
})

test('exponent literals are not in the grammar and fail as P002', () => {
  for (const body of ['noise(1e3)', 'noise(-1e-3)', 'noise(1E-3)', 'noise(+1e-3)', 'noise(vec2(-(1/3), -1e-3))']) {
    const err = thrown(program(body))
    assert.ok(err instanceof SyntaxError, `${body} must throw a SyntaxError`)
    assert.equal(err.diagnostic?.code, 'P002', `${body} -> ${err.message}`)
    assert.match(err.message, /Expect '\)'/)
  }
})

test('unbalanced parentheses around a signed argument stay parser errors', () => {
  const open = thrown(program('noise(-(1)'))
  assert.ok(open instanceof SyntaxError)
  assert.equal(open.diagnostic.code, 'P002')
  assert.deepEqual(open.diagnostic.location, { line: 4, column: 1 })

  const extra = thrown(program('noise(-1))'))
  assert.ok(extra instanceof SyntaxError)
  assert.equal(extra.diagnostic.code, 'P001')
  assert.deepEqual(extra.diagnostic.location, { line: 3, column: 10 })
})

test('signed arguments parse deterministically and quickly', () => {
  const bodies = ['noise(-0.5)', 'noise(--1)', 'noise(vec2(-1, -0.5))', 'noise(-(1/3))', 'noise(-1e-3)']
  const started = Date.now()
  for (const body of bodies) {
    const first = thrown(program(body))
    const second = thrown(program(body))
    if (first) {
      assert.deepEqual(second.diagnostic, first.diagnostic, body)
    } else {
      assert.deepEqual(parsed(body), parsed(body), body)
    }
  }
  assert.ok(Date.now() - started < 1000, 'signed argument parsing must not hang')
})
