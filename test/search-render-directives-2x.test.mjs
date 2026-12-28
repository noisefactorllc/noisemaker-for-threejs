// Search-directive ordering, duplicate-search (P004) and render(oN) argument handling in the
// stable 2.x DSL front end. Expectation source: reference/01-dsl-frontend.md §3.1 (program loop),
// §3.2 (parseSearchDirective steps 1-8) and §3.1 render rules (OUTPUT_REF required, then RPAREN).
// The parser under test is the published 2.x core ESM (shaders/src/lang/parser.js image) vendored
// into export-kit/engine; positions are the only permitted difference and are asserted per case.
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
for (const [ns, name] of [['synth', 'noise'], ['synth', 'solid'], ['filter', 'invert'], ['filter', 'blur'], ['mixer', 'blendMode']]) {
  const { default: inst } = await import(`../export-kit/engine/effects/${ns}/${name}.js`)
  await registerEffectInstance(core, ns, name, inst, choices)
}
await finalizeEnums(core, choices)

const parse = (source) => core.parse(core.lex(source))
const failure = (source) => {
  try { parse(source); return null } catch (err) {
    assert.equal(err.name, 'SyntaxError', 'parser failures are SyntaxError')
    return { code: err.diagnostic?.code, message: err.message, line: err.diagnostic?.location?.line, column: err.diagnostic?.location?.column }
  }
}

test('multi-namespace search keeps every namespace in declaration order', () => {
  const ast = parse('search synth, filter, mixer\nnoise().write(o0)\nrender(o0)')
  assert.equal(ast.type, 'Program')
  assert.deepEqual(ast.namespace.searchOrder, ['synth', 'filter', 'mixer'])
  assert.deepEqual(ast.namespace.imports, [
    { name: 'synth', source: 'search', explicit: true },
    { name: 'filter', source: 'search', explicit: true },
    { name: 'mixer', source: 'search', explicit: true },
  ])
  assert.deepEqual(ast.namespace.default, { name: 'synth', source: 'search', explicit: true })
  const graph = core.compileGraph('search synth, filter, mixer\nnoise().write(o0)\nrender(o0)')
  assert.equal(graph.renderSurface, 'o0')
  assert.ok(graph.passes.length >= 2, 'both mkPix and mkImg passes are planned')
})

test('namespace order follows the directive text, not a canonical order', () => {
  const ast = parse('search mixer, synth, filter\nnoise().write(o0)')
  assert.deepEqual(ast.namespace.searchOrder, ['mixer', 'synth', 'filter'])
  assert.deepEqual(ast.namespace.default, { name: 'mixer', source: 'search', explicit: true })
})

test('second search directive raises P004 "Only one search directive"', () => {
  const err = failure('search synth\nsearch filter')
  assert.equal(err.code, 'P004')
  assert.match(err.message, /^Only one search directive is allowed per program/)
  assert.deepEqual([err.line, err.column], [2, 1])
})

test('duplicate search on one line raises the same P004', () => {
  const err = failure('search synth search filter')
  assert.equal(err.code, 'P004')
  assert.match(err.message, /^Only one search directive is allowed per program/)
  assert.deepEqual([err.line, err.column], [1, 14])
})

test('search directive after a chain statement raises P004 ordering diagnostic', () => {
  const err = failure('search synth\nnoise().write(o0)\nsearch filter')
  assert.equal(err.code, 'P004')
  assert.match(err.message, /^'search' directive must appear before other statements/)
  assert.deepEqual([err.line, err.column], [3, 1])
})

test('search directive after a let statement raises the same ordering diagnostic', () => {
  const err = failure('search synth\nlet x = 1\nsearch filter')
  assert.equal(err.code, 'P004')
  assert.match(err.message, /^'search' directive must appear before other statements/)
})

test('trailing comma raises P004 invalid-namespace diagnostic', () => {
  const err = failure('search synth,')
  assert.equal(err.code, 'P004')
  assert.match(err.message, /^Expected namespace identifier after comma/)
  assert.deepEqual([err.line, err.column], [1, 14])
  const mid = failure('search synth, filter,')
  assert.equal(mid.code, 'P004')
  assert.match(mid.message, /^Expected namespace identifier after comma/)
  assert.deepEqual([mid.line, mid.column], [1, 22])
})

test('empty search raises P004 invalid-namespace diagnostic', () => {
  const err = failure('search\n')
  assert.equal(err.code, 'P004')
  assert.match(err.message, /^Expected namespace identifier after search/)
  assert.deepEqual([err.line, err.column], [2, 1])
})

test('unknown namespace name raises P004 "Invalid namespace"', () => {
  const err = failure('search synth, bogus')
  assert.equal(err.code, 'P004')
  assert.match(err.message, /^Invalid namespace 'bogus' at line 1 col 15/)
  assert.match(err.message, /Valid namespaces: /)
})

test('render(o7) yields an OutputRef node named o7', () => {
  const ast = parse('search synth\nnoise().write(o0)\nrender(o7)')
  assert.deepEqual(ast.render, { type: 'OutputRef', name: 'o7' })
  assert.equal(core.compile('search synth\nsolid().write(o0)\nrender(o7)').render, 'o7')
})

test('render(foo) and render() raise P005 expected-output-reference', () => {
  for (const source of ['search synth\nnoise().write(o0)\nrender(foo)', 'search synth\nnoise().write(o0)\nrender()']) {
    const err = failure(source)
    assert.equal(err.code, 'P005')
    assert.match(err.message, /^Expected output reference in render\(\)/)
    assert.deepEqual([err.line, err.column], [3, 8])
  }
})

test('render(o0, o1) raises P002 expected-closing-paren', () => {
  const err = failure('search synth\nnoise().write(o0)\nrender(o0, o1)')
  assert.equal(err.code, 'P002')
  assert.match(err.message, /^Expect '\)' at line 3 col 10/)
  assert.deepEqual([err.line, err.column], [3, 10])
})
