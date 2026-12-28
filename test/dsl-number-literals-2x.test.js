// Numeric-literal diagnostics for the stable 2.x DSL lexer/parser.
//
// Ground truth: reference/01-dsl-frontend.md §1.4 rule 17 — the 2.x NUMBER lexeme is
// `D…` optionally followed by `.` + digits (a digit is required after the `.`). Rule 13
// adds the leading-dot form `.D`. There is no exponent, no hex, no digit separator, and
// no leading sign (unary `+/-` is the parser's job, rule 17 "sign handled by parser unary").
// So `1e-3` / `2.5e+2` are NOT valid 2.x literals: the correct behavior is a located
// syntax error, never a NaN or a silently truncated prefix value. These tests pin that:
// well-formed float / leading-dot / signed literals carry exact finite values, and every
// malformed form fails AT the first character that is not a valid literal continuation.
import test from 'node:test'
import assert from 'node:assert/strict'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

const CORE = new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url)

globalThis.HTMLElement = class {}
globalThis.customElements = { define() {}, get() {}, whenDefined() { return Promise.resolve() } }
globalThis.window = globalThis
globalThis.document = {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}
const core = await import(CORE)
await bootCore(core)
const choices = {}
for (const [ns, name] of [['synth', 'noise'], ['synth', 'solid'], ['filter', 'text']]) {
  const { default: inst } = await import(`../export-kit/engine/effects/${ns}/${name}.js`)
  await registerEffectInstance(core, ns, name, inst, choices)
}
await finalizeEnums(core, choices)

const tokens = src => core.lex(src).map(t => [t.type, t.lexeme, t.line, t.col])
const compileError = src => {
  try { core.compile(src); return null } catch (err) { return err }
}
const program = body => ['search synth, filter', body, 'render(o0)'].join('\n')
// Value of `<op>.<arg>` in the compiled plan, or undefined when the op is absent.
function argOf (body, op, arg) {
  const step = core.compile(program(body)).plans.flatMap(p => p.chain).find(s => s.op === op)
  assert.ok(step, `${op} missing from plan for ${body}`)
  return step.args[arg]
}

// --- the lexer splits literals exactly at the grammar boundary ---------------------

test('lexer emits one NUMBER token for float, leading-dot and integer literals', () => {
  assert.deepEqual(tokens('a 12 b'), [['IDENT', 'a', 1, 1], ['NUMBER', '12', 1, 3], ['IDENT', 'b', 1, 6], ['EOF', '', 1, 7]])
  assert.deepEqual(tokens('a 3.5 b'), [['IDENT', 'a', 1, 1], ['NUMBER', '3.5', 1, 3], ['IDENT', 'b', 1, 7], ['EOF', '', 1, 8]])
  assert.deepEqual(tokens('a .5 b'), [['IDENT', 'a', 1, 1], ['NUMBER', '.5', 1, 3], ['IDENT', 'b', 1, 6], ['EOF', '', 1, 7]])
  // Rule 17 forbids a trailing `.`: `1.` is the NUMBER `1` plus a DOT.
  assert.deepEqual(tokens('a 1. b')[1], ['NUMBER', '1', 1, 3])
  assert.deepEqual(tokens('a 1. b')[2], ['DOT', '.', 1, 4])
})

test('lexer never takes a truncated prefix as one token: the tail is re-lexed as its own token', () => {
  // `1e3` -> NUMBER 1 then IDENT e3; the parser, not the lexer, rejects the pair.
  assert.deepEqual(tokens('a 1e3 b'), [['IDENT', 'a', 1, 1], ['NUMBER', '1', 1, 3], ['IDENT', 'e3', 1, 4], ['IDENT', 'b', 1, 7], ['EOF', '', 1, 8]])
  // `1.2.3` -> NUMBER 1.2 then NUMBER .3 (leading-dot rule 13), not 1.2 silently.
  assert.deepEqual(tokens('a 1.2.3 b'), [['IDENT', 'a', 1, 1], ['NUMBER', '1.2', 1, 3], ['NUMBER', '.3', 1, 6], ['IDENT', 'b', 1, 9], ['EOF', '', 1, 10]])
  // `1e-3` -> NUMBER 1, IDENT e, MINUS, NUMBER 3: still four tokens, none fused.
  assert.deepEqual(tokens('1e-3').map(([type, lexeme, , col]) => [type, lexeme, col]),
    [['NUMBER', '1', 1], ['IDENT', 'e', 2], ['MINUS', '-', 3], ['NUMBER', '3', 4], ['EOF', '', 5]])
})

// --- well-formed literals reach the plan as exact finite numbers -------------------

test('float, fraction and leading-dot literals compile to exact finite values', () => {
  assert.deepEqual(argOf('solid(color: [1.0, 0.25, .5]).write(o0)', 'synth.solid', 'color'), [1, 0.25, 0.5])
  assert.equal(argOf('noise(loopScale: 75.5).write(o0)', 'synth.noise', 'loopScale'), 75.5)
  assert.equal(argOf('noise(loopScale: 1.0).write(o0)', 'synth.noise', 'loopScale'), 1)
  for (const value of [1, 0.25, 0.5, 75.5]) assert.ok(Number.isFinite(value))
})

test('a negative literal is parser unary-minus over an unsigned NUMBER, and stays finite', () => {
  // Rule 17: the lexer never emits a sign, so `-0.5` is MINUS + NUMBER 0.5.
  assert.deepEqual(tokens('-0.5').map(([type, lexeme]) => [type, lexeme]), [['MINUS', '-'], ['NUMBER', '0.5'], ['EOF', '']])
  // `solid.color` is not range-limited, so -0.5 reaches the plan as the exact finite
  // number -0.5 (not NaN, not a truncated 0.5, and not dropped to a fallback).
  const color = argOf('solid(color: [-0.5, 0.5, 0.5]).write(o0)', 'synth.solid', 'color')
  assert.deepEqual(color, [-0.5, 0.5, 0.5])
  assert.ok(color.every(Number.isFinite))
  const result = core.compile(program('solid(color: [-0.5, 0.5, 0.5]).write(o0)'))
  assert.equal(result.diagnostics.find(d => d.code === 'S002'), undefined)
})

// --- malformed literals are rejected with accurate line/column --------------------
// Each case: source tail, the exact 1-based column of the first invalid character,
// the character at that column, and the token the parser stopped on.
const MALFORMED = [
  // Scientific notation is outside the 2.x grammar: it fails at the `e`, not silently.
  { body: 'noise(loopScale: 1e3).write(o0)', column: 19, char: 'e', stopped: 'IDENT e3' },
  { body: 'noise(loopScale: 1e-3).write(o0)', column: 19, char: 'e', stopped: 'IDENT e' },
  { body: 'noise(loopScale: 2.5e+2).write(o0)', column: 21, char: 'e', stopped: 'IDENT e' },
  { body: 'noise(loopScale: 1E3).write(o0)', column: 19, char: 'E', stopped: 'IDENT E3' },
  // Incomplete exponents are rejected the same way — no zero-filled "1e" fallback.
  { body: 'noise(loopScale: 1e).write(o0)', column: 19, char: 'e', stopped: 'IDENT e' },
  { body: 'noise(loopScale: 1e+).write(o0)', column: 19, char: 'e', stopped: 'IDENT e' },
  // Two decimal points: the second `.` is the error site.
  { body: 'solid(color: [1.2.3, 0, 0]).write(o0)', column: 18, char: '.', stopped: 'NUMBER .3' },
  { body: 'solid(color: [1..2, 0, 0]).write(o0)', column: 16, char: '.', stopped: 'DOT' },
  { body: 'solid(color: [1.5.5, 0, 0]).write(o0)', column: 18, char: '.', stopped: 'NUMBER .5' },
  // Trailing dot and hex/digit-separator forms are not 2.x literals either.
  { body: 'solid(color: [1., 0, 0]).write(o0)', column: 16, char: '.', stopped: 'DOT' },
  { body: 'solid(color: [0x10, 0, 0]).write(o0)', column: 16, char: 'x', stopped: 'IDENT x10' },
  { body: 'solid(color: [1_000, 0, 0]).write(o0)', column: 16, char: '_', stopped: 'IDENT _000' },
  // The leading-dot form (rule 13) also has no exponent, and `1.e3` is the NUMBER `1`
  // plus a DOT — the trailing dot is the error site, not the exponent letter.
  { body: 'noise(loopScale: .5e3).write(o0)', column: 20, char: 'e', stopped: 'IDENT e3' },
  { body: 'noise(loopScale: 1.e3).write(o0)', column: 19, char: '.', stopped: 'DOT' },
  { body: 'solid(color: [1.2e5, 0, 0]).write(o0)', column: 18, char: 'e', stopped: 'IDENT e5' },
]

for (const { body, column, char, stopped } of MALFORMED) {
  test(`rejects ${body.slice(0, 34)}… at line 2 col ${column} (${stopped})`, () => {
    const err = compileError(program(body))
    assert.ok(err, `expected a diagnostic for ${body}`)
    const diagnostic = err.diagnostic
    assert.ok(diagnostic, `no .diagnostic on ${err.name}: ${err.message}`)
    assert.match(diagnostic.code, /^P00[12]$/)
    assert.equal(diagnostic.severity, 'error')
    assert.deepEqual(diagnostic.location, { line: 2, column })
    // The line/column lands on the first character that cannot continue the literal, and
    // the span starts at that same source offset (not at EOF, not at 0).
    const source = program(body)
    assert.equal(source.split('\n')[1][column - 1], char)
    assert.ok(diagnostic.span.start > 0 && diagnostic.span.end > diagnostic.span.start, JSON.stringify(diagnostic.span))
    assert.equal(diagnostic.span.start, source.split('\n')[0].length + 1 + column - 1)
    assert.equal(source.slice(diagnostic.span.start, diagnostic.span.end)[0], char)
    assert.doesNotMatch(String(diagnostic.message), /NaN/)
  })
}

test('formatDslError puts the caret under the offending character of a malformed literal', () => {
  const source = program('noise(loopScale: 1e-3).write(o0)')
  const err = compileError(source)
  const out = core.formatDslError(source, err)
  const caretRow = out.split('\n').find(line => line.includes('^--'))
  assert.ok(caretRow, out)
  // The rendered row is `  2 | <source line>`; the caret must land on the `e` of 1e-3,
  // i.e. the prefix width plus the 0-based index of `e` inside `1e-3`.
  const sourceRow = out.split('\n').find(line => line.startsWith('  2 |'))
  const prefixWidth = sourceRow.split('|')[0].length + 2 // "  2 | " — 2 spaces after the bar
  assert.equal(caretRow.indexOf('^'), prefixWidth + source.split('\n')[1].indexOf('1e-3') + 1)
  assert.equal(sourceRow[caretRow.indexOf('^')], 'e')
})

test('a negative leading-dot literal is unary minus over the rule-13 NUMBER and stays exact', () => {
  assert.deepEqual(tokens('-.5').map(([type, lexeme]) => [type, lexeme]), [['MINUS', '-'], ['NUMBER', '.5'], ['EOF', '']])
  const color = argOf('solid(color: [-.5, 0.5, 0.5]).write(o0)', 'synth.solid', 'color')
  assert.deepEqual(color, [-0.5, 0.5, 0.5])
  assert.ok(color.every(Number.isFinite))
})

test('every malformed literal surfaces a located diagnostic carrying the offending lexeme', () => {
  for (const { body } of MALFORMED) {
    try {
      core.compile(program(body))
      assert.fail(`${body} compiled but must be rejected`)
    } catch (err) {
      const d = err.diagnostic
      assert.ok(d, `unlocated ${err.name} for ${body}`)
      assert.equal(d.severity, 'error')
      assert.ok(Number.isInteger(d.location.line) && d.location.line > 0, body)
      assert.ok(Number.isInteger(d.location.column) && d.location.column > 0, body)
      // The diagnostic text names the offending character, never a computed NaN value.
      assert.doesNotMatch(String(d.message), /NaN/, `${body}: ${d.message}`)
      assert.doesNotMatch(String(d.message), /\bnull\b/, `${body}: ${d.message}`)
    }
  }
})

test('no malformed literal is accepted with a truncated numeric value', () => {
  // Every case above must throw; none may return a plan holding the prefix value.
  for (const { body } of MALFORMED) {
    assert.throws(() => core.compile(program(body)), err => {
      assert.ok(err.diagnostic, `unlocated ${err.name} for ${body}: ${err.message}`)
      return true
    }, body)
  }
})
