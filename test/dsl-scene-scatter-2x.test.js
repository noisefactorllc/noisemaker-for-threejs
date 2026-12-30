import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// W26 W13/W14 — Three.js 2.x DSL parsing of `scene()` scatter coexistence with the 2D
// `filter.scatter()` effect (canonical noisemaker 2.x oracle 5464496c scatter-filter.dsl).
//
// Card oracle, verbatim:
//   gradient().scatter(radius: 2).write(o1)
//   scene(scatter(layout: "cloud", count: 3, mesh("box").material(surface(o1)))).write(o0)
//   iterate(scatter: 3, …)
//
// What the shipped 2.x (stable) compiler actually does with that spelling — observed, not
// assumed:
//   * `gradient().scatter(radius: 2).write(o1)` parses and compiles to filter.scatter(radius: 2).
//   * `scene(...)` is not in the 2.x effect vocabulary of this tree, so it parses as an ordinary
//     Call and the validator reports S001/S005. It never crashes the parser.
//   * `scatter(...)` with the positional `mesh("box")` followed by keyword `layout:`/`count:`
//     is rejected with P007 "Cannot mix positional and keyword arguments". That rule is the
//     deliberate stable-core contract for ordinary effect calls: vendor/stable-core.patch
//     line 22 restricts `const allowMixed` to `use`, `midi` and `audio` (see also
//     test/mixed-positional-keyword-args.test.mjs and test/dsl-kwarg-diagnostics-2x.test.mjs,
//     which pin P007 for `noise(1, scaleX: 2)` and `noise(scaleX: 2, 4)`).
//     So the card's pronunciation of the oracle is NOT accepted by this engine; the last test
//     below asserts that failure exactly, at its exact location, instead of hiding it.
//   * The same scene with the mesh value spelled as a keyword (`mesh: mesh("box")`) parses three
//     calls deep and compiles both plans — the 2D filter step is pristine in plan 0.
//
// This file therefore verifies parsing behaviour (parse throws / parse succeeds, node shapes,
// validated plan contents), not that the 2.x tree implements `scene`.
const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
const skip = existsSync(CORE) ? false : 'kit engine missing'

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || {
  define() {},
  get() {},
  whenDefined() { return Promise.resolve() },
}
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } },
  head: { appendChild() {} },
  body: { appendChild() {} },
}

let engine = null
async function boot() {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [['synth', 'gradient'], ['filter', 'scatter']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return core
}

// The probed statement sits on line 3 of every program, so its columns are unambiguous.
const program = (...lines) => ['search synth, filter', 'seed 7', ...lines, 'render(o0)'].join('\n')
const parseError = async (line) => {
  const core = await boot()
  const src = program(line)
  try {
    core.parse(core.lex(src))
    return { src, err: null }
  } catch (err) {
    return { src, err }
  }
}

// Exact oracle text from the card (does not parse: see the last test).
const ORACLE_MIXED = 'scene(scatter(layout: "cloud", count: 3, mesh("box").material(surface(o1)))).write(o0)'
// Same program with the mesh value as a keyword, which the stable compiler accepts.
const ORACLE_KEYWORD = 'scene(scatter(layout: "cloud", count: 3, mesh: mesh("box").material(surface(o1)))).write(o0)'
const FILTER_2D = 'gradient().scatter(radius: 2).write(o1)'

test('the 2D filter .scatter(radius: 2) parses and compiles to a single filter.scatter step', { skip }, async () => {
  const core = await boot()
  const result = core.compile(program(FILTER_2D))
  assert.deepEqual(result.diagnostics, [], 'the 2D filter chain validates cleanly')
  assert.equal(result.plans.length, 1)

  const chain = result.plans[0].chain
  assert.deepEqual(chain.map((s) => s.op), ['synth.gradient', 'filter.scatter', '_write'])
  const step = chain[1]
  assert.equal(step.args.radius, 2, 'radius keyword survives as a number')
  assert.equal(chain[2].args.tex.name, 'o1', 'the chain still writes o1')

  // Non-vacuity: the same call with a different radius binds differently.
  const other = core.compile(program('gradient().scatter(radius: 5).write(o1)'))
  assert.equal(other.plans[0].chain[1].args.radius, 5)
})

test('scene(scatter(…)) with keyword args parses three calls deep without throwing', { skip }, async () => {
  const { src, err } = await parseError(ORACLE_KEYWORD)
  assert.equal(err, null, `expected a clean parse of:\n${ORACLE_KEYWORD}\ngot ${err?.message}`)

  const core = await boot()
  const stmt = core.parse(core.lex(src)).plans[0]
  assert.deepEqual(stmt.chain.map((n) => n.name ?? n.type), ['scene', 'Write'], 'one statement, scene then write')

  const scene = stmt.chain[0]
  assert.equal(scene.type, 'Call')
  assert.equal(scene.args.length, 1, 'scene carries exactly one nested argument')
  assert.equal(scene.kwargs, undefined, 'scene itself has no keyword args here')

  const scatter = scene.args[0]
  assert.equal(scatter.type, 'Call', 'scatter(...) is a nested call, not a chain')
  assert.equal(scatter.name, 'scatter')
  assert.deepEqual(Object.keys(scatter.kwargs), ['layout', 'count', 'mesh'], 'all-keyword call keeps its three kwargs')
  assert.equal(scatter.kwargs.layout.type, 'String')
  assert.equal(scatter.kwargs.layout.value, 'cloud')
  assert.equal(scatter.kwargs.count.value, 3)

  // Third call deep: mesh("box").material(surface(o1)) stays a chain inside the mesh kwarg.
  const mesh = scatter.kwargs.mesh
  assert.equal(mesh.type, 'Chain', 'the mesh value is a two-call chain')
  assert.deepEqual(mesh.chain.map((c) => c.name), ['mesh', 'material'])
  assert.deepEqual(mesh.chain[1].args.map((a) => a.type), ['Call'], 'material() receives the surface() call')
  assert.equal(mesh.chain[1].args[0].name, 'surface')
})

test('scene() is unknown to this tree and is reported, never a parser crash', { skip }, async () => {
  const core = await boot()
  const result = core.compile(program(ORACLE_KEYWORD))
  const codes = result.diagnostics.map((d) => d.code)
  assert.deepEqual(codes, ['S001', 'S005'], 'unknown effect plus an input-less write, both semantic')
  assert.ok(result.diagnostics.every((d) => !/^[PL]/.test(d.code)), 'no lexer- or parser-stage diagnostic')
  assert.match(result.diagnostics[0].message, /Unknown effect: 'scene'/)
  assert.equal(result.plans[0].chain.length, 0, 'the unknown call is dropped with its write, leaving an empty plan')
})

test('the canonical oracle spelling is rejected with P007, at the positional mesh token', { skip }, async () => {
  const { src, err } = await parseError(ORACLE_MIXED)
  assert.ok(err instanceof SyntaxError, `the card oracle must throw SyntaxError, got ${err?.name}`)
  assert.equal(err.diagnostic?.code, 'P007')
  assert.equal(err.diagnostic.stage, 'parser')
  assert.equal(err.diagnostic.severity, 'error')
  assert.match(err.message, /^Cannot mix positional and keyword arguments/)
  // Line 3; column 42 is the `m` of `mesh(`, the first positional after `layout:`/`count:`.
  assert.deepEqual(err.diagnostic.location, { line: 3, column: 42 })
  const { start, end } = err.diagnostic.span
  assert.equal(src.slice(start, start + 4), 'mesh', 'span starts on the offending positional')
  // Deterministic: identical diagnostic on a repeat parse.
  assert.deepEqual((await parseError(ORACLE_MIXED)).err.diagnostic, err.diagnostic)
})

test('the same call with the mesh value first and keywords after is also P007', { skip }, async () => {
  // Either ordering is forbidden for an ordinary effect call, so the rejection is the rule at
  // work, not one spelling of scatter.
  const { src, err } = await parseError('scene(scatter(mesh("box"), layout: "cloud", count: 3)).write(o0)')
  assert.equal(err?.diagnostic?.code, 'P007')
  // Column 28 is the `l` of `layout:`, the first keyword after the positional mesh("box").
  assert.deepEqual(err.diagnostic.location, { line: 3, column: 28 })
  assert.equal(src.slice(err.diagnostic.span.start, err.diagnostic.span.end), 'layout')
})

test('scatter() takes all-positional arguments without tripping the mixed rule', { skip }, async () => {
  const { err } = await parseError('scene(scatter(mesh("box"), "cloud", 3)).write(o0)')
  assert.equal(err, null, 'a purely positional scatter() parses')
})

test('iterate(scatter: 3, …) keeps `scatter` as an iteration keyword, not the 2D filter', { skip }, async () => {
  const core = await boot()
  const call = 'scene(iterate(scatter: 3, layout: "cloud", count: 3, mesh: mesh("box"))).write(o0)'
  const { err } = await parseError(call)
  assert.equal(err, null, 'iterate with a scatter: key and other kwargs parses')

  const iterate = core.parse(core.lex(program(call))).plans[0].chain[0].args[0]
  assert.equal(iterate.name, 'iterate')
  assert.deepEqual(Object.keys(iterate.kwargs), ['scatter', 'layout', 'count', 'mesh'])
  assert.equal(iterate.kwargs.scatter.type, 'Number', 'the scatter: value is the iteration count')
  assert.equal(iterate.kwargs.scatter.value, 3)

  // iterate() rejects a positional next to its keywords, like any other ordinary call.
  const mixed = await parseError('iterate(scatter: 3, gradient().scatter(radius: 1))')
  assert.equal(mixed.err?.diagnostic?.code, 'P007')
})

test('the 2D .scatter() and scene-scatter kwarg coexist in one program', { skip }, async () => {
  const core = await boot()
  const result = core.compile(program(FILTER_2D, 'scene(scatter(layout: "cloud", count: 3, mesh: mesh("box"))).write(o0)'))
  assert.equal(result.plans.length, 2, 'two statements, two plans')
  // Plan 0 is the 2D filter and is untouched by the scene statement.
  assert.deepEqual(result.plans[0].chain.map((s) => s.op), ['synth.gradient', 'filter.scatter', '_write'])
  assert.equal(result.plans[0].chain[1].args.radius, 2)
  assert.equal(result.plans[0].chain[2].args.tex.name, 'o1')
  // Plan 1 contains only the proved-unknown scene call's fallout.
  assert.deepEqual(result.diagnostics.map((d) => d.code), ['S001', 'S005'])
  assert.ok(result.diagnostics.every((d) => d.planIndex === undefined || d.planIndex === 1), 'diagnostics belong to the scene plan')
})

test('filter .scatter() keeps the mixed-argument rule in place regardless of chain position', { skip }, async () => {
  // Sanity check that the P007 rule is per-call, not introduced by scene/scatter nesting.
  const { src, err } = await parseError('gradient().scatter(1, radius: 2).write(o1)')
  assert.equal(err?.diagnostic?.code, 'P007')
  assert.deepEqual(err.diagnostic.location, { line: 3, column: 23 })
  assert.equal(src.slice(err.diagnostic.span.start, err.diagnostic.span.end), 'radius')
})
