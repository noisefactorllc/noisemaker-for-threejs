// Header directives (seed / gamut / shaders) and their P011 / P012 / P014 diagnostics.
// Oracle: canonical noisemaker 2.x shaders/src/lang/parser.js (569f3f93dc), live-verified.
// The parser under test is the published 2.x core ESM (shaders/src/lang/parser.js image)
// vendored into export-kit/engine; diagnostics are asserted by exact message, code and location.
import test from 'node:test'
import assert from 'node:assert/strict'

globalThis.HTMLElement = class {}
globalThis.customElements = { define() {}, get() {}, whenDefined() { return Promise.resolve() } }
globalThis.window = globalThis
globalThis.document = {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}
const { bootCore, finalizeEnums } = await import('../src/effects/register-effect.js')
const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
await bootCore(core)
await finalizeEnums(core, {})

const program = (...body) => ['search synth', ...body, 'render(o0)'].join('\n')
const parse = (source) => core.parse(core.lex(source))

function diagnostic(source) {
  try {
    parse(source)
  } catch (err) {
    assert.equal(err.name, 'SyntaxError', 'parser failures are SyntaxError')
    return err.diagnostic
  }
  assert.fail(`expected a diagnostic for: ${JSON.stringify(source)}`)
}

// Exact canonical message plus the formatter's ` at line <L> col <C>` suffix.
function rejects(source, code, message, line, column) {
  const d = diagnostic(source)
  assert.equal(d.code, code)
  assert.equal(d.stage, 'parser')
  assert.equal(d.severity, 'error')
  assert.deepEqual(d.location, { line, column })
  assert.equal(d.message, `${message} at line ${line} col ${column}`)
  return d
}

const SEED_RANGE = 'The seed must be a whole number from 0 to 4294967295'
// Canonical P014 text carries the accepted-version hint after the 1.x clause.
const SHADERS_1X = "The shaders version '2' must be a 1.x version (1, 1.0, or 1.0.353)"

// --- seed: valid -------------------------------------------------------------

test('seed directive accepts the canonical range boundaries', () => {
  assert.equal(parse(program('seed 0')).seed.value, 0)
  assert.equal(parse(program('seed 42')).seed.value, 42)
  assert.equal(parse(program('seed 4294967295')).seed.value, 4294967295)
})

test('program without a seed directive carries no seed node', () => {
  assert.equal(parse(program('noise().write(o0)')).seed, undefined)
})

// --- seed: P011 --------------------------------------------------------------

test('seed -1 is rejected as P011 (range)', () => {
  rejects(program('seed -1'), 'P011', SEED_RANGE, 2, 6)
})

test('seed 4294967296 is rejected as P011 (range)', () => {
  rejects(program('seed 4294967296'), 'P011', SEED_RANGE, 2, 6)
})

test('seed 1.5 is rejected as P011 (not a whole number)', () => {
  rejects(program('seed 1.5'), 'P011', SEED_RANGE, 2, 6)
})

test('a second seed directive is rejected as P011', () => {
  rejects(program('seed 1', 'seed 2'), 'P011', 'Only one seed directive is allowed per program', 3, 1)
})

test('seed after a chain statement is rejected as P011', () => {
  rejects(program('noise().write(o0)', 'seed 1'), 'P011', "'seed' directive must appear before other statements", 3, 1)
})

// --- gamut: valid ------------------------------------------------------------

test('gamut directive accepts p3', () => {
  assert.equal(parse(program('gamut p3')).gamut.value, 'p3')
})

// --- gamut: P012 -------------------------------------------------------------

test('gamut srgb is rejected as P012', () => {
  rejects(program('gamut srgb'), 'P012', 'The gamut must be p3', 2, 7)
})

test('gamut bad is rejected as P012', () => {
  rejects(program('gamut bad'), 'P012', 'The gamut must be p3', 2, 7)
})

test('a second gamut directive is rejected as P012', () => {
  rejects(program('gamut p3', 'gamut p3'), 'P012', 'Only one gamut directive is allowed per program', 3, 1)
})

// --- shaders: valid ----------------------------------------------------------

test('shaders directive preserves the version text verbatim', () => {
  assert.equal(parse(program('shaders 1')).shaders.value, '1')
  assert.equal(parse(program('shaders 1.0')).shaders.value, '1.0')
  assert.equal(parse(program('shaders 1.0.353')).shaders.value, '1.0.353')
})

// --- shaders: P014 -----------------------------------------------------------

test("shaders 2 is rejected as P014 (not a 1.x version)", () => {
  rejects(program('shaders 2'), 'P014', SHADERS_1X, 2, 9)
})

test('a second shaders directive is rejected as P014', () => {
  rejects(program('shaders 1', 'shaders 1.0'), 'P014', 'Only one shaders directive is allowed per program', 3, 1)
})

// --- combined headers --------------------------------------------------------

test('all three header directives coexist ahead of the program body', () => {
  const ast = parse(program('seed 9', 'gamut p3', 'shaders 1', 'noise().write(o0)'))
  assert.equal(ast.seed.value, 9)
  assert.equal(ast.gamut.value, 'p3')
  assert.equal(ast.shaders.value, '1')
})
