// Object literals, trailing commas and duplicate keys in the shipped 2.x DSL parser.
//
// Observed contract of the stable engine in export-kit/engine (probed, then transcribed):
//   * The lexer emits LBRACE/RBRACE for `{`/`}` unconditionally, but the stable parser has no
//     object-literal expression form: an `{` in value position is a P001 "Unexpected token
//     LBRACE" pointed at the brace, whether the braces are empty, populated or nested, and
//     whether the object sits in a keyword value, a positional argument, a `let` binding or an
//     array element. A trailing comma after the object does not change that.
//   * Brace pairs only open statement/`subchain` bodies, so `read(o0) { … }` without `subchain`
//     fails on the `{` with P001 "Expected identifier".
//   * The key/value container of a call accepts an optional trailing comma and repeated keys;
//     duplicates overwrite last-value-wins with no P001 and no warning, and the AST keeps the
//     property as an own data property, so `__proto__`, `constructor` and `toString` stay safe
//     own keys on an object whose prototype is still Object.prototype (no prototype pollution).
//   * Non-IDENT property names and a missing `:` are not reported at the key: the keyword loop
//     ends and the argument list reports P002 "Expect ')'" at the leftover token.
//
// Divergence, recorded rather than papered over: this engine image has no object-literal
// expression form at all, so the rejection cases below pin rejection, not the accepting
// behaviour other 2.x pins may have. test/dsl-nested-dicts-2x.test.mjs already pins the same
// rejection, and the parser here is the committed minified bundle, not re-derived source.
import test from 'node:test'
import assert from 'node:assert/strict'

globalThis.HTMLElement = class {}
globalThis.customElements = { define() {}, get() {}, whenDefined() { return Promise.resolve() } }
globalThis.window = globalThis
globalThis.document = {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}
const { bootCore, registerEffectInstance, finalizeEnums } = await import('../src/effects/register-effect.js')
const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
await bootCore(core)
const choices = {}
for (const [namespace, name] of [['synth', 'solid'], ['filter', 'invert']]) {
  const { default: instance } = await import(`../export-kit/engine/effects/${namespace}/${name}.js`)
  await registerEffectInstance(core, namespace, name, instance, choices)
}
await finalizeEnums(core, choices)

// `chain` lands on line 3, so every column below is measured in the statement shown.
const program = chain => ['search synth, filter', 'seed 7', `${chain}.write(o0)`, 'render(o0)'].join('\n')
const parse = chain => core.parse(core.lex(program(chain)))
const call = chain => parse(chain).plans[0].chain[0]
const compile = chain => core.compile(program(chain))
const codes = result => (result.diagnostics ?? []).map(d => d.code)

const syntaxError = (chain, code, line, column, message) => {
  assert.throws(() => parse(chain), error => {
    assert.equal(error.name, 'SyntaxError', chain)
    assert.equal(error.diagnostic?.code, code, chain)
    assert.equal(error.diagnostic?.stage, 'parser', chain)
    assert.deepEqual(error.diagnostic?.location, { line, column }, chain)
    assert.equal(error.message, `${message} at line ${line} col ${column}`, chain)
    return true
  }, chain)
}

test('a brace pair is tokenized, so object-literal rejection is a parser decision', () => {
  assert.deepEqual(
    core.lex('solid(color: {})').map(t => [t.type, t.lexeme]),
    [['IDENT', 'solid'], ['LPAREN', '('], ['IDENT', 'color'], ['COLON', ':'],
      ['LBRACE', '{'], ['RBRACE', '}'], ['RPAREN', ')'], ['EOF', '']],
  )
})

test('an object literal in value position is P001 at the brace, empty or populated', () => {
  syntaxError('solid(color: {})', 'P001', 3, 14, 'Unexpected token LBRACE')
  syntaxError('solid(color: {a: 1})', 'P001', 3, 14, 'Unexpected token LBRACE')
  syntaxError('solid(color: {a: 1, b: [1, 2]})', 'P001', 3, 14, 'Unexpected token LBRACE')
})

test('nested object literals fail on the outer brace, not the inner one', () => {
  syntaxError('solid(color: {a: {b: 1}})', 'P001', 3, 14, 'Unexpected token LBRACE')
  syntaxError('solid(color: {a: {b: {c: 1}}})', 'P001', 3, 14, 'Unexpected token LBRACE')
})

test('object literals are rejected in every other expression slot too', () => {
  syntaxError('solid({a: 1})', 'P001', 3, 7, 'Unexpected token LBRACE')
  syntaxError('let cfg = {a: 1}', 'P001', 3, 11, 'Unexpected token LBRACE')
  syntaxError('solid(color: [0.1, {a: 1}])', 'P001', 3, 20, 'Unexpected token LBRACE')
  syntaxError('solid(color: {a: 1}, alpha: 0.5)', 'P001', 3, 14, 'Unexpected token LBRACE')
  syntaxError('solid(color: {a: 1,},)', 'P001', 3, 14, 'Unexpected token LBRACE')
})

test('a brace body needs the subchain keyword, so a bare block is P001', () => {
  syntaxError('read(o0) { .invert() }', 'P001', 3, 10, 'Expected identifier')
  assert.throws(() => core.parse(core.lex('search synth, filter\n{\nrender(o0)')), error => {
    assert.equal(error.diagnostic?.code, 'P001')
    assert.deepEqual(error.diagnostic?.location, { line: 2, column: 1 })
    assert.equal(error.message, 'Expected identifier at line 2 col 1')
    return true
  })
})

test('an unclosed brace body reports P001 at the token that cannot start a statement', () => {
  assert.throws(
    () => core.parse(core.lex('search synth, filter\nif (1) {\nsolid().write(o0)\n')),
    error => {
      assert.equal(error.diagnostic?.code, 'P001')
      assert.deepEqual(error.diagnostic?.location, { line: 4, column: 1 })
      assert.equal(error.message, 'Expected identifier at line 4 col 1')
      return true
    },
  )
})

test('a trailing comma before the closing paren is accepted, with or without spaces', () => {
  const trailing = compile('solid(color: [0.2, 0.4, 0.6],)')
  assert.deepEqual(codes(trailing), [])
  assert.deepEqual(trailing.plans[0].chain[0].args.color, [0.2, 0.4, 0.6])

  const spaced = compile('solid( color: [0.2, 0.4, 0.6] , )')
  assert.deepEqual(codes(spaced), [])
  assert.deepEqual(spaced.plans[0].chain[0].args.color, [0.2, 0.4, 0.6])

  const multiline = core.compile('search synth\nsolid(color: [0.2, 0.4, 0.6],\n alpha: 0.5,)\n.write(o0)\nrender(o0)')
  assert.deepEqual(codes(multiline), [])
  assert.deepEqual(multiline.plans[0].chain[0].args, { color: [0.2, 0.4, 0.6], alpha: 0.5 })
})

test('duplicate keys overwrite last-value-wins without a parse error', () => {
  const node = call('solid(color: [0.1, 0.2, 0.3], alpha: 1, alpha: 0.25)')
  assert.deepEqual(Object.getOwnPropertyNames(node.kwargs), ['color', 'alpha'])
  assert.equal(node.kwargs.alpha.type, 'Number')
  assert.equal(node.kwargs.alpha.value, 0.25)

  const last = compile('solid(color: [0.1, 0.2, 0.3], alpha: 1, alpha: 0.25)')
  assert.deepEqual(codes(last), [])
  assert.deepEqual(last.plans[0].chain[0].args, { color: [0.1, 0.2, 0.3], alpha: 0.25 })

  const first = compile('solid(color: [0.1, 0.2, 0.3], alpha: 0.25, alpha: 1)')
  assert.deepEqual(codes(first), [])
  assert.deepEqual(first.plans[0].chain[0].args, { color: [0.1, 0.2, 0.3], alpha: 1 })
})

test('prototype and dunder keys stay own data properties', () => {
  for (const key of ['__proto__', 'constructor', 'toString']) {
    const chain = `solid(color: [0.1, 0.2, 0.3], ${key}: 0.5)`
    const node = call(chain)
    assert.deepEqual(Object.getOwnPropertyNames(node.kwargs), ['color', key], chain)
    assert.equal(Object.hasOwn(node.kwargs, key), true, chain)
    assert.equal(Object.getPrototypeOf(node.kwargs), Object.prototype, chain)
    assert.equal(node.kwargs[key].type, 'Number', chain)
    assert.equal(node.kwargs[key].value, 0.5, chain)
    // The unknown key is a validator finding, not a parser one, and the known key survives.
    const compiled = compile(chain)
    assert.deepEqual(codes(compiled), ['S001'], chain)
    assert.deepEqual(compiled.plans[0].chain[0].args, { color: [0.1, 0.2, 0.3], alpha: 1 }, chain)
  }
  const repeated = call('solid(color: [0.1, 0.2, 0.3], __proto__: 0.5, __proto__: 0.75)')
  assert.deepEqual(Object.getOwnPropertyNames(repeated.kwargs), ['color', '__proto__'])
  assert.equal(Object.getPrototypeOf(repeated.kwargs), Object.prototype)
  assert.equal(repeated.kwargs.__proto__.value, 0.75)
})

test('a non-IDENT property name or a missing colon is reported at the leftover token', () => {
  syntaxError('solid(1: 2)', 'P002', 3, 8, "Expect ')'")
  syntaxError('solid(color 1)', 'P002', 3, 13, "Expect ')'")
  syntaxError('solid(color: 1 2)', 'P002', 3, 16, "Expect ')'")
})
