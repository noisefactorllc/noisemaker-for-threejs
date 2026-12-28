// Number-literal edge cases for the stable 2.x DSL lexer.
//
// Ground truth: the 2.x reference DSL lexer (`shaders/src/lang/lexer.js`). Its NUMBER scan
// is `D+ ( '.' D+ )?` plus a leading-dot form `.  D+`; a `.` not followed by a digit is a
// separate DOT token, there is no exponent, and there is no octal/hex reading of a
// leading-zero digit run. The vendored core under export-kit/engine is the same lexer, so
// these tests pin token boundaries and resulting values, not each other's implementation.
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

// [type, lexeme] for every token, EOF included.
const kinds = src => core.lex(src).map(t => [t.type, t.lexeme])
const tokens = src => core.lex(src)
const program = body => ['search synth, filter', body, 'render(o0)'].join('\n')
function colorOf (body) {
  const plan = core.compile(program(body))
  const step = plan.plans.flatMap(p => p.chain).find(s => s.op === 'synth.solid')
  assert.ok(step, `synth.solid missing from plan for ${body}`)
  assert.deepEqual(plan.diagnostics, [], `unexpected diagnostics for ${body}`)
  return step.args.color
}

// --- leading dot is part of the literal -------------------------------------------

test('a leading-dot literal is one NUMBER token', () => {
  assert.deepEqual(kinds('.5'), [['NUMBER', '.5'], ['EOF', '']])
  assert.deepEqual(kinds('.25'), [['NUMBER', '.25'], ['EOF', '']])
  // Column bookkeeping: the token starts at the dot, not after it.
  assert.deepEqual(tokens('a .25').map(t => [t.type, t.lexeme, t.line, t.col]),
    [['IDENT', 'a', 1, 1], ['NUMBER', '.25', 1, 3], ['EOF', '', 1, 6]])
})

test('leading-dot literals carry exact finite values into the plan', () => {
  assert.deepEqual(colorOf('solid(color: [.5, .25, 1]).write(o0)'), [0.5, 0.25, 1])
  assert.deepEqual(colorOf('solid(color: [0.5, .25, 0]).write(o0)'), [0.5, 0.25, 0])
})

// --- a dot with no digit after it is DOT, never a float ---------------------------

test('a trailing dot is NUMBER then DOT', () => {
  assert.deepEqual(kinds('1.'), [['NUMBER', '1'], ['DOT', '.'], ['EOF', '']])
  // `1.)`: the dot is still separate, the `)` closes the surrounding call/array.
  assert.deepEqual(kinds('1.)'), [['NUMBER', '1'], ['DOT', '.'], ['RPAREN', ')'], ['EOF', '']])
  assert.deepEqual(tokens('1.').map(t => [t.type, t.lexeme, t.col]),
    [['NUMBER', '1', 1], ['DOT', '.', 2], ['EOF', '', 3]])
})

// --- multi-dot sequences split at the reference boundaries ------------------------

test('1.2.3 is NUMBER 1.2 followed by NUMBER .3', () => {
  // The lexer takes `1.2`, then the leading-dot rule takes `.3`; nothing fuses to 1.23
  // and the trailing `3` is not left as a bare NUMBER.
  assert.deepEqual(kinds('1.2.3'), [['NUMBER', '1.2'], ['NUMBER', '.3'], ['EOF', '']])
  assert.deepEqual(tokens('1.2.3').map(t => [t.type, t.lexeme, t.col]),
    [['NUMBER', '1.2', 1], ['NUMBER', '.3', 4], ['EOF', '', 6]])
  // Two dots in a row: the first is DOT because no digit follows it.
  assert.deepEqual(kinds('1..2'), [['NUMBER', '1'], ['DOT', '.'], ['NUMBER', '.2'], ['EOF', '']])
})

test('0.5.foo is NUMBER, DOT, IDENT', () => {
  assert.deepEqual(kinds('0.5.foo'), [['NUMBER', '0.5'], ['DOT', '.'], ['IDENT', 'foo'], ['EOF', '']])
  assert.deepEqual(tokens('0.5.foo').map(t => [t.type, t.lexeme, t.col]),
    [['NUMBER', '0.5', 1], ['DOT', '.', 4], ['IDENT', 'foo', 5], ['EOF', '', 8]])
})

// --- leading zeros are decimal, not octal ----------------------------------------

test('leading-zero digit runs lex as plain decimal NUMBER tokens', () => {
  assert.deepEqual(kinds('007'), [['NUMBER', '007'], ['EOF', '']])
  assert.deepEqual(kinds('00.5'), [['NUMBER', '00.5'], ['EOF', '']])
  assert.deepEqual(kinds('0'), [['NUMBER', '0'], ['EOF', '']])
  assert.deepEqual(kinds('00.5 007'), [['NUMBER', '00.5'], ['NUMBER', '007'], ['EOF', '']])
})

test('leading-zero literals hold their decimal values, with no octal diagnostic', () => {
  // Octal reading would give 7 and NaN; decimal gives 7 and 0.5.
  assert.deepEqual(colorOf('solid(color: [007, 00.5, 0]).write(o0)'), [7, 0.5, 0])
})

// --- exponent letters are not part of a NUMBER ------------------------------------

test('an exponent letter terminates the NUMBER token', () => {
  assert.deepEqual(kinds('1e5'), [['NUMBER', '1'], ['IDENT', 'e5'], ['EOF', '']])
  assert.deepEqual(kinds('1E5'), [['NUMBER', '1'], ['IDENT', 'E5'], ['EOF', '']])
  assert.deepEqual(kinds('.5e3'), [['NUMBER', '.5'], ['IDENT', 'e3'], ['EOF', '']])
  assert.deepEqual(tokens('1e5').map(t => [t.type, t.lexeme, t.col]),
    [['NUMBER', '1', 1], ['IDENT', 'e5', 2], ['EOF', '', 4]])
})
