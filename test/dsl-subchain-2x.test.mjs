// subchain() in the stable 2.x DSL: argument forms, body dot-prefix requirement,
// and the P006 hard errors plus P008/P009/P010 argument diagnostics.
//
// The subchain grammar is part of the stable 2.x DSL. Locations are 1-based and
// count from the start of the source line; an argument diagnostic points at the
// key token it concerns (P010 points at the key whose comma is missing).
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
const { default: blur } = await import('../export-kit/engine/effects/filter/blur.js')
await registerEffectInstance(core, 'filter', 'blur', blur, choices)
const { default: invert } = await import('../export-kit/engine/effects/filter/invert.js')
await registerEffectInstance(core, 'filter', 'invert', invert, choices)
await finalizeEnums(core, choices)

// Header lines 1-2 keep the programs under test starting on line 3.
const HEAD = 'search synth, filter\nseed 7\n'
const subchainNode = src => {
  const ast = core.parse(core.lex(HEAD + src))
  return ast.plans[0].chain.find(node => node.type === 'Subchain')
}
const subchainFails = (src, code, message) =>
  assert.throws(() => core.parse(core.lex(HEAD + src)), err => {
    assert.equal(err.diagnostic?.code, code)
    assert.equal(err.message, message)
    return true
  })

test('positional name, keyword args with trailing comma, comments in the body, and chaining', () => {
  const positional = subchainNode('noise().subchain("a") { .blur() }.write(o0)\n')
  assert.deepEqual([positional.name, positional.id], ['a', null])
  assert.deepEqual(positional.body.map(step => step.name), ['blur'])

  const keyword = subchainNode('noise().subchain(name: "n", id: "i",) { .blur() .invert() }.write(o0)\n')
  assert.deepEqual([keyword.name, keyword.id], ['n', 'i'])
  assert.deepEqual(keyword.body.map(step => step.name), ['blur', 'invert'])

  const commented = subchainNode('noise().subchain("a") { /*c*/ .blur() /*c*/ .invert() }.write(o0)\n')
  assert.deepEqual(commented.body.map(step => step.name), ['blur', 'invert'])

  const chained = core.parse(core.lex(HEAD + 'noise().subchain("a") { .blur() }.blur().write(o0)\n'))
  assert.deepEqual(chained.plans[0].chain.map(node => node.type), ['Call', 'Subchain', 'Call', 'Write'])
  assert.equal(core.compile(HEAD + 'noise().subchain("a") { .blur() }.blur().write(o0)\n').diagnostics.length, 0)
})

test('comments around the chain dot, an argumentless call, and repeated subchains', () => {
  const commented = subchainNode('noise() /*c*/ . /*c*/ subchain("n") { .blur() }.write(o0)\n')
  assert.deepEqual([commented.name, commented.id], ['n', null])

  const bare = subchainNode('noise().subchain() { .blur() }.write(o0)\n')
  assert.deepEqual([bare.name, bare.id], [null, null])

  const multiline = subchainNode('noise().subchain(\n  name: "n",\n  id: "i",\n) { .blur() }.write(o0)\n')
  assert.deepEqual([multiline.name, multiline.id], ['n', 'i'])

  const twice = core.parse(core.lex(HEAD + 'noise().subchain("n") { .blur().blur() }.subchain("m") { .invert() }.write(o0)\n'))
  assert.deepEqual(twice.plans[0].chain.map(node => node.type), ['Call', 'Subchain', 'Subchain', 'Write'])
  assert.equal(core.compile(HEAD + 'noise().subchain("n") { .blur().blur() }.subchain("m") { .invert() }.write(o0)\n').diagnostics.length, 0)
})

test('P006 rejects non-string subchain argument values', () => {
  subchainFails('noise().subchain(name: 123) { .blur() }.write(o0)\n', 'P006',
    'Expected string value for subchain name at line 3 col 24')
  subchainFails('noise().subchain(id: 5) { .blur() }.write(o0)\n', 'P006',
    'Expected string value for subchain id at line 3 col 22')
})

test('P006 rejects an empty subchain body and a body call without a leading dot', () => {
  // The empty-body error is located at the subchain keyword, not at the braces.
  subchainFails('noise().subchain("n") {}\n', 'P006', 'Subchain body cannot be empty at line 3 col 9')
  subchainFails('noise().subchain("n") { /*x*/ }\n', 'P006', 'Subchain body cannot be empty at line 3 col 9')
  subchainFails('noise().subchain("n") { blur() }\n', 'P006',
    "Expected '.' before chain element in subchain body at line 3 col 25")
  // Commas between body elements are not part of the body grammar.
  subchainFails('noise().subchain("a") { .blur() , .invert() }\n', 'P006',
    "Expected '.' before chain element in subchain body at line 3 col 33")
})

test('P008 discards an unknown argument key and keeps the valid ones', () => {
  const src = 'noise().subchain(nam: "n", id: "i") { .blur() }.write(o0)\n'
  const [[code, severity, location, message]] = core.compile(HEAD + src).diagnostics.map(d => [d.code, d.severity, d.location, d.message])
  assert.deepEqual([code, severity], ['P008', 'warning'])
  assert.deepEqual(location, { line: 3, column: 18 })
  assert.equal(message, "Unknown subchain argument 'nam' at line 3 col 18. Valid keys: name, id. The value is discarded.")
  const node = subchainNode(src)
  assert.deepEqual([node.name, node.id], [null, 'i'])
})

test('P009 reports a duplicate key at the later key, and the last value wins', () => {
  const src = 'noise().subchain(name: "a", name: "b") { .blur() }.write(o0)\n'
  const [[code, location, message]] = core.compile(HEAD + src).diagnostics.map(d => [d.code, d.location, d.message])
  assert.equal(code, 'P009')
  assert.deepEqual(location, { line: 3, column: 29 })
  assert.equal(message, "Duplicate subchain argument 'name' at line 3 col 29. The last value wins.")
  assert.equal(subchainNode(src).name, 'b')
})

test('P010 reports a missing comma but still reads the following argument', () => {
  const src = 'noise().subchain(name: "a" id: "b") { .blur() }.write(o0)\n'
  const [[code, location, message]] = core.compile(HEAD + src).diagnostics.map(d => [d.code, d.location, d.message])
  assert.equal(code, 'P010')
  assert.deepEqual(location, { line: 3, column: 28 })
  assert.equal(message, "Missing ',' between subchain arguments at line 3 col 28")
  const node = subchainNode(src)
  assert.deepEqual([node.name, node.id], ['a', 'b'])
})

test('a duplicate id keeps the last value and reports P009 at the later key', () => {
  const src = 'noise().subchain(id: "a", id: "b") { .blur() }.write(o0)\n'
  const [[code, location, message]] = core.compile(HEAD + src).diagnostics.map(d => [d.code, d.location, d.message])
  assert.equal(code, 'P009')
  assert.deepEqual(location, { line: 3, column: 27 })
  assert.equal(message, "Duplicate subchain argument 'id' at line 3 col 27. The last value wins.")
  assert.equal(subchainNode(src).id, 'b')
})

test('a missing comma before a duplicate key reports P010 then P009 in source order', () => {
  const src = 'noise().subchain(name: "a" name: "b") { .blur() }.write(o0)\n'
  const diagnostics = core.compile(HEAD + src).diagnostics.map(d => [d.code, d.location])
  assert.deepEqual(diagnostics, [['P010', { line: 3, column: 28 }], ['P009', { line: 3, column: 28 }]])
  assert.equal(subchainNode(src).name, 'b')
})

test('P008/P009/P010 are hard errors under subchainArguments: "strict"', () => {
  for (const [src, code] of [
    ['noise().subchain(nam: "n") { .blur() }.write(o0)\n', 'P008'],
    ['noise().subchain(name: "a", name: "b") { .blur() }.write(o0)\n', 'P009'],
    ['noise().subchain(name: "a" id: "b") { .blur() }.write(o0)\n', 'P010'],
  ]) {
    assert.throws(() => core.compile(HEAD + src, { subchainArguments: 'strict' }), err => {
      assert.ok(err instanceof SyntaxError)
      assert.equal(err.diagnostic?.code, code)
      return true
    })
  }
})

test('unclosed argument list and body report P002 and a positioned P006', () => {
  subchainFails('noise().subchain("a" { .blur() }\n', 'P002', "Expect ')' after subchain arguments at line 3 col 22")
  // A missing body brace is P001 at the token that follows the argument list.
  subchainFails('noise().subchain("a") .write(o0)\n', 'P001', "Expect '{' to start subchain body at line 3 col 23")
  // An unterminated body runs into EOF, which is not a body dot.
  subchainFails('noise().subchain("a") { .blur()\n', 'P006',
    "Expected '.' before chain element in subchain body at line 4 col 1")
  subchainFails('noise().subchain { .blur() }.write(o0)\n', 'P001', "Expect '(' after subchain at line 3 col 18")
})

test('a trailing comma after a positional subchain name is P002 at the comma', () => {
  // Only the keyword path consumes a separating comma; the positional string path
  // does not, so the trailing comma the keyword form tolerates is rejected here.
  const src = 'noise().subchain("a",) { .blur() }.write(o0)\n'
  const full = HEAD + src
  const i = full.indexOf(',)') // the comma token itself
  const before = full.slice(0, i)
  const [line, column] = [before.split('\n').length, i - before.lastIndexOf('\n')]
  assert.throws(() => core.parse(core.lex(full)), err => {
    assert.equal(err.diagnostic?.code, 'P002')
    assert.deepEqual(err.diagnostic?.location, { line, column })
    assert.equal(err.message, `Expect ')' after subchain arguments at line ${line} col ${column}`)
    return true
  })
  // Positive controls: the same call without the comma, and the keyword form with it.
  assert.equal(subchainNode('noise().subchain("a") { .blur() }.write(o0)\n').name, 'a')
  assert.equal(subchainNode('noise().subchain(name: "a",) { .blur() }.write(o0)\n').name, 'a')
})

test('a positional argument list rejects a second token as P002, not a P006 value error', () => {
  // The positional path reads at most one string and then demands ')', so nothing
  // after that value can be reinterpreted: a numeric positional, a positional
  // followed by a keyword, and a positional string where a key belongs each blame
  // the token that stopped the list. Only the keyword path validates values.
  for (const [args, column] of [
    ['1', 18], // the digit itself, never checked as a name value
    ['"a", id: "b"', 21], // the comma, which only the keyword path consumes
    ['name: "a", "b"', 29], // the bare string where a key is required
  ]) {
    subchainFails(`noise().subchain(${args}) { .blur() }.write(o0)\n`, 'P002',
      `Expect ')' after subchain arguments at line 3 col ${column}`)
  }
  // Discrimination against the named path: `name: 1` is the P006 control in its
  // own test, at col 24. Reading the same value positionally must not reuse that
  // diagnostic, so the two codes have to differ; a parser that re-ran the value
  // check on the positional path fails here and on the exact P002 messages above.
  const diagnostic = src => {
    try { core.parse(core.lex(HEAD + src)) } catch (err) { return err.diagnostic }
    return null
  }
  const positional = diagnostic('noise().subchain(1) { .blur() }.write(o0)\n')
  const named = diagnostic('noise().subchain(name: 1) { .blur() }.write(o0)\n')
  assert.notEqual(positional.code, named.code) // P002 (missing close) vs P006 (bad value)
  // Each points at its own value token; the columns differ only by the key prefix.
  assert.deepEqual([positional.location.column, named.location.column], [18, 24])
  // Positives for both forms are asserted above (`subchain("a")`, `subchain(name: "a",)`).
})

test('a keyword-list EOF after a trailing comment reports P002 at the comment token', () => {
  // The keyword path stops after the last value and then wants ')'. Whatever
  // terminates the list is blamed: bare EOF points one past the last character,
  // while an appended comment moves the column to its own first character.
  const base = 'noise().subchain(name: "a", id: "b"'
  const locationOf = (src, marker) => {
    const full = HEAD + src
    const i = marker === null ? full.length : full.indexOf(marker) // EOF sits at the end
    const before = full.slice(0, i)
    return [before.split('\n').length, i - before.lastIndexOf('\n')]
  }
  for (const [src, marker] of [
    [base, null],
    [base + ' // tail) { .blur() }.write(o1)', '// tail'],
    [base + ' /*x*/ // tail', '/*x*/'],
    [base + ' /*x*/', '/*x*/'],
  ]) {
    const full = HEAD + src
    const [line, column] = locationOf(src, marker)
    assert.throws(() => core.parse(core.lex(full)), err => {
      assert.equal(err.diagnostic?.code, 'P002')
      assert.deepEqual(err.diagnostic?.location, { line, column })
      assert.equal(err.message, `Expect ')' after subchain arguments at line ${line} col ${column}`)
      return true
    })
  }
  // The discriminator: EOF and the comment do not share a column, so the comment
  // token is blamed rather than the end of input.
  assert.notEqual(locationOf(base, null)[1], locationOf(base + ' /*x*/', '/*x*/')[1])
  // Positive control: closing the list with no comment in between stays valid.
  const ok = subchainNode('noise().subchain(name: "a", id: "b") { .blur() }.write(o1)')
  assert.deepEqual([ok.name, ok.id], ['a', 'b'])
})
