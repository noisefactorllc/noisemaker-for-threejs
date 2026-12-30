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
//     ends and the argument list reports P002 "Expect ')'" at the leftover token. The lexer's
//     reserved words (`if`, `let`, `subchain`) and value tokens (`true`, `o0`) stop the loop in
//     different places, and a comment between key and colon changes where the failure lands;
//     those three paths are pinned separately below.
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

test('lexer keywords and value tokens are not usable as keyword-argument keys', () => {
  // `if`/`let`/`subchain` never reach the keyword loop as IDENT, so the failure is at the key.
  for (const [key, type] of [['if', 'IF'], ['let', 'LET'], ['subchain', 'SUBCHAIN']]) {
    assert.deepEqual(
      core.lex(`solid(${key}: 1)`).slice(2, 3).map(t => [t.type, t.lexeme]),
      [[type, key]],
      key,
    )
    syntaxError(`solid(${key}: 1)`, 'P001', 3, 7, `Unexpected token ${type}`)
  }
  // Keyword tokens are case-sensitive, so an upper-case spelling is an ordinary IDENT key.
  assert.deepEqual(core.lex('solid(IF: 1)').slice(2, 3).map(t => [t.type, t.lexeme]), [['IDENT', 'IF']])

  // `true` and `o0` are accepted by the loop's lookahead far enough to reach the colon,
  // so the reported token is the `:` rather than the key.
  for (const [chain, column] of [['solid(true: 1)', 11], ['solid(o0: 1)', 9]]) {
    syntaxError(chain, 'P002', 3, column, "Expect ')'")
    const src = program(chain)
    assert.throws(() => core.parse(core.lex(src)), error => {
      const { start, end } = error.diagnostic.span
      assert.equal(src.slice(start, end), ':', chain)
      return true
    }, chain)
  }
  // `none` is a plain IDENT, so the parser accepts the key and only the validator objects.
  const none = compile('solid(none: 1)')
  assert.deepEqual(codes(none), ['S001'])
})

test('numeric, dotted and boolean-looking keys become positional arguments and are P007', () => {
  // `2:` lexes as NUMBER + COLON, so the key is never an IDENT and the token itself is reported.
  assert.deepEqual(core.lex('solid(2x: 1)').slice(2, 5).map(t => [t.type, t.lexeme]), [
    ['NUMBER', '2'], ['IDENT', 'x'], ['COLON', ':'],
  ])
  for (const key of ['2', '2x', 'false', 'true', 'a.b']) {
    const chain = `solid(color: [1], ${key}: 0.5)`
    syntaxError(chain, 'P007', 3, 19, 'Cannot mix positional and keyword arguments')
  }
  const src = program('solid(color: [1], 2x: 0.5)')
  assert.throws(() => core.parse(core.lex(src)), error => {
    const { start, end } = error.diagnostic.span
    assert.equal(src.slice(start, end), '2')
    return true
  })
  // Characters the lexer has no rule for fail before the parser ever runs.
  for (const [chain, char, column] of [["solid(color: [1], $: 0.5)", '$', 19], ['solid(color: [1], !x: 1)', '!', 19]]) {
    const source = program(chain)
    assert.throws(() => core.lex(source), error => {
      assert.equal(error.diagnostic?.code, 'L001')
      assert.equal(error.diagnostic?.stage, 'lexer')
      assert.deepEqual(error.diagnostic?.location, { line: 3, column }, chain)
      assert.equal(error.message, `Unexpected character '${char}' at line 3 col ${column}`, chain)
      return true
    }, chain)
  }
})

test('comments may surround a keyword argument but not sit between the key and its colon', () => {
  // Comments are skipped by the lexer everywhere except inside the `IDENT COLON` lookahead.
  const leading = compile('solid(/*c*/ color: [1])')
  assert.deepEqual(codes(leading), [])
  assert.deepEqual(leading.plans[0].chain[0].args, { color: [1], alpha: 1 })

  const value = compile('solid(color: /*c*/ [1])')
  assert.deepEqual(codes(value), [])
  assert.deepEqual(value.plans[0].chain[0].args, { color: [1], alpha: 1 })

  const beforeComma = call('solid(color: [1] /*c*/, alpha: 0.5)')
  assert.deepEqual(Object.getOwnPropertyNames(beforeComma.kwargs), ['color', 'alpha'])

  // With a comment in between, the loop sees IDENT COMMENT and stops; the argument list
  // then reports P002 at the colon, whose span is the colon itself.
  for (const chain of ['solid(color/*c*/: [1])', 'solid(color/**/: [1])']) {
    const column = chain.indexOf(':') + 1
    syntaxError(chain, 'P002', 3, column, "Expect ')'")
    const src = program(chain)
    assert.throws(() => core.parse(core.lex(src)), error => {
      const { start, end } = error.diagnostic.span
      assert.equal(src.slice(start, end), ':', chain)
      return true
    }, chain)
  }
})

test('an empty argument list has no kwargs container, whatever separator fills it', () => {
  // `key: []` leaves an empty array value and no positional argument; the call still has kwargs.
  const emptyArray = call('solid(color: [])')
  assert.equal('kwargs' in emptyArray, true)
  assert.deepEqual(emptyArray.kwargs.color.elements, [])

  for (const chain of ['solid()', 'solid( )', 'solid(/*c*/)', 'solid(\n)']) {
    const node = call(chain)
    assert.equal('kwargs' in node, false, JSON.stringify(chain))
    assert.deepEqual(node.args, [], JSON.stringify(chain))
  }
  // A lone comma is not an empty list: the first positional slot rejects it.
  syntaxError('solid(,)', 'P001', 3, 7, 'Unexpected token COMMA')
})

test('keyword keys are case-sensitive, so duplicate folding keeps each spelling apart', () => {
  const casePair = call('solid(color: [1], Color: 0.5)')
  assert.deepEqual(Object.getOwnPropertyNames(casePair.kwargs), ['color', 'Color'])

  const compiled = compile('solid(color: [1], alpha: 0.5, Alpha: 0.9)')
  assert.deepEqual(codes(compiled), ['S001'])
  assert.equal(compiled.diagnostics.length, 1)
  assert.deepEqual(compiled.plans[0].chain[0].args, { color: [1], alpha: 0.5 })

  const upper = compile('solid(color: [1], COLOR: 0.5)')
  assert.deepEqual(codes(upper), ['S001'])
  assert.deepEqual(Object.getOwnPropertyNames(call('solid(color: [1], COLOR: 0.5)').kwargs), ['color', 'COLOR'])
})

test('a keyword list spanning lines reports its findings on the line holding the value', () => {
  const multiline = core.compile(
    'search synth, filter\nseed 7\nsolid(color: [1],\n  alpha: 2)\n.write(o0)\nrender(o0)',
  )
  assert.deepEqual(codes(multiline), ['S002'])
  assert.deepEqual(multiline.diagnostics[0].location, { line: 4, column: 10 })
  assert.deepEqual(multiline.plans[0].chain[0].args, { color: [1], alpha: 1 })

  const crlf = core.compile(
    'search synth, filter\r\nseed 7\r\nsolid(color: [1],\r\n  alpha: 2)\r\n.write(o0)\r\nrender(o0)',
  )
  assert.deepEqual(codes(crlf), ['S002'])
  assert.deepEqual(crlf.diagnostics[0].location, { line: 4, column: 10 })

  const brace = 'search synth\nseed 7\nsolid(color: [1],\n  alpha:\n  {})'
  assert.throws(() => core.parse(core.lex(brace)), error => {
    assert.equal(error.diagnostic?.code, 'P001')
    assert.equal(error.message, 'Unexpected token LBRACE at line 5 col 3')
    assert.equal(brace.slice(error.diagnostic.span.start, error.diagnostic.span.end), '{')
    return true
  })
})

test('braces nested in arrays and parens fail at the brace, not at the outer delimiter', () => {
  syntaxError('solid(color: [[{}]])', 'P001', 3, 16, 'Unexpected token LBRACE')
  syntaxError('solid(color: ({a: 1}))', 'P001', 3, 15, 'Unexpected token LBRACE')
  syntaxError('solid([1], {})', 'P001', 3, 12, 'Unexpected token LBRACE')
  // A brace after a complete value is not a value; the argument list reports P002 at it.
  syntaxError('solid(color: 1 {})', 'P002', 3, 16, "Expect ')'")
  syntaxError('solid(color: []})', 'P002', 3, 16, "Expect ')'")
})

test('a statement inside a subchain body is P006 before an object literal is ever considered', () => {
  assert.throws(() => core.parse(core.lex('search synth\nread(o0).subchain() { solid(color: [1]) }')), error => {
    assert.equal(error.diagnostic?.code, 'P006')
    assert.equal(error.message, "Expected '.' before chain element in subchain body at line 2 col 23")
    return true
  })
  // The same reason rejects a stray `;` after a chain element.
  assert.throws(() => core.parse(core.lex('search synth\nread(o0).subchain() { .invert(); }')), error => {
    assert.equal(error.diagnostic?.code, 'P006')
    assert.deepEqual(error.diagnostic?.location, { line: 2, column: 32 })
    return true
  })
  // Comments inside the body are skipped: neither `{` nor `}` in them changes the body extent.
  for (const comment of ['/* { */', '/* } */']) {
    const src = `search synth\nread(o0).subchain() { ${comment} .invert() }`
    const subchain = core.parse(core.lex(src)).plans[0].chain[1]
    assert.equal(subchain.type, 'Subchain', comment)
    assert.equal(subchain.body.length, 1, comment)
    assert.equal(subchain.body[0].type, 'Call', comment)
  }
})

test('both arms of an if/else are parsed, so a brace in either arm is reported', () => {
  const thenArm = 'search synth\nseed 7\nif (1) {\n  solid(color: {})\n} else {\n  solid(color: [1])\n}\nrender(o0)'
  assert.throws(() => core.parse(core.lex(thenArm)), error => {
    assert.equal(error.diagnostic?.code, 'P001')
    assert.deepEqual(error.diagnostic?.location, { line: 4, column: 16 })
    return true
  })
  const elseArm = 'search synth\nseed 7\nif (1) { solid(color: [1]) } else { solid(color: {}) }\nrender(o0)'
  assert.throws(() => core.parse(core.lex(elseArm)), error => {
    assert.equal(error.diagnostic?.code, 'P001')
    assert.deepEqual(error.diagnostic?.location, { line: 3, column: 50 })
    assert.equal(elseArm.slice(error.diagnostic.span.start, error.diagnostic.span.end), '{')
    return true
  })
})

test('a statement-level `=` or `;` is rejected before any object literal is parsed', () => {
  syntaxError('c = {}', 'P001', 3, 3, "Expect '('")
  syntaxError('solid(color: {});', 'P001', 3, 14, 'Unexpected token LBRACE')
  syntaxError('solid() {}', 'P001', 3, 9, 'Expected identifier')
  // Truncating right after the brace keeps the span on the real token.
  const truncated = 'search synth\nsolid(color: {'
  assert.throws(() => core.parse(core.lex(truncated)), error => {
    assert.equal(error.diagnostic?.code, 'P001')
    assert.deepEqual(error.diagnostic?.location, { line: 2, column: 14 })
    assert.equal(truncated.slice(error.diagnostic.span.start, error.diagnostic.span.end), '{')
    return true
  })
})
