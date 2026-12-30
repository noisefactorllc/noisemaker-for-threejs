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
  // The span is the identifier itself (start..end), four characters wide, so slicing with `end`
  // pins both edges instead of only the start offset.
  assert.equal(end - start, 4, 'the span covers the whole positional token, not just its first char')
  assert.equal(src.slice(start, end), 'mesh', 'span covers exactly the offending positional')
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

test('P007 is symmetric: keyword-first then positional points at the positional token', { skip }, async () => {
  // The companion of the test above: the rule fires on either ordering, so the diagnostic must
  // track whichever token arrives second rather than always blaming the keyword.
  const { src, err } = await parseError('gradient().scatter(radius: 3, 2).write(o1)')
  assert.equal(err?.diagnostic?.code, 'P007')
  assert.deepEqual(err.diagnostic.location, { line: 3, column: 31 }, 'column 31 is the bare 2')
  assert.equal(src.slice(err.diagnostic.span.start, err.diagnostic.span.end), '2')
})

test('the mixed-argument diagnostic tracks its own line inside a multi-line call', { skip }, async () => {
  // Location must be computed from the offending token, not from the call's opening paren.
  const { src, err } = await parseError('scene(scatter(\n  layout: "cloud",\n  mesh("box"))).write(o0)')
  assert.equal(err?.diagnostic?.code, 'P007')
  assert.equal(err.diagnostic.location.line, 5, 'the offending positional sits on program line 5')
  assert.equal(err.diagnostic.location.column, 3)
  assert.equal(src.slice(err.diagnostic.span.start, err.diagnostic.span.end), 'mesh')

  // A purely keyword multi-line call is still accepted.
  const ok = await parseError('scene(scatter(layout: "cloud",\n  count: 3,\n  mesh: mesh("box"))).write(o0)')
  assert.equal(ok.err, null, 'newlines between kwargs do not count as positionals')
})

test('trailing commas inside scatter() are accepted in both the filter chain and the nested call', { skip }, async () => {
  const core = await boot()
  const filter = core.compile(program('gradient().scatter(radius: 2,).write(o1)'))
  assert.deepEqual(filter.diagnostics, [], 'a trailing comma after the last keyword is not an error')
  assert.equal(filter.plans[0].chain[1].args.radius, 2)

  const nested = await parseError('scene(scatter(layout: "cloud", count: 3, mesh: mesh("box"),)).write(o0)')
  assert.equal(nested.err, null, 'the nested three-deep call tolerates a trailing comma')
})

test('filter .scatter() radius range guards fire at the 1-25 boundaries and clamp', { skip }, async () => {
  const core = await boot()
  const at = (radius) => core.compile(program(`gradient().scatter(radius: ${radius}).write(o1)`))
  // In-range endpoints, including a fractional value, are diagnostic-free.
  for (const radius of [1, 25, 12.5]) {
    const result = at(radius)
    assert.deepEqual(result.diagnostics, [], `radius ${radius} is in range`)
    assert.equal(result.plans[0].chain[1].args.radius, radius)
  }
  // One step outside each endpoint warns with S002 and clamps to the nearest bound.
  for (const [bad, clamped] of [[0, 1], [26, 25], [-2, 1], [250, 25]]) {
    const result = at(bad)
    assert.deepEqual(result.diagnostics.map((d) => d.code), ['S002'], `radius ${bad} warns`)
    assert.equal(result.diagnostics[0].severity, 'warning', 'out-of-range args warn, they do not fail the compile')
    assert.equal(result.plans[0].chain[1].args.radius, clamped, `radius ${bad} clamps to ${clamped}`)
  }
})

test('scatter() radius defaults, duplicate keywords and non-numeric values behave per contract', { skip }, async () => {
  const core = await boot()
  const radiusOf = (line) => core.compile(program(line)).plans[0].chain[1].args.radius

  // Omitted and empty argument lists both fall back to the declared default of 12.
  assert.equal(radiusOf('gradient().scatter().write(o1)'), 12)
  assert.equal(radiusOf('gradient().scatter(  ).write(o1)'), 12)

  // Duplicate keywords fold silently, last wins (same rule the 2D kwarg tests pin).
  const dup = core.compile(program('gradient().scatter(radius: 3, radius: 5).write(o1)'))
  assert.deepEqual(dup.diagnostics, [], 'duplicate keywords are folded, not diagnosed')
  assert.equal(dup.plans[0].chain[1].args.radius, 5)

  // A quoted value is an S001 error and the parameter keeps its default.
  const quoted = core.compile(program('gradient().scatter(radius: "2").write(o1)'))
  assert.deepEqual(quoted.diagnostics.map((d) => d.code), ['S001'])
  assert.equal(quoted.plans[0].chain[1].args.radius, 12, 'the invalid value does not leak through')
})

test('a bare scatter(…) chain is reported as S005 and never reaches a plan', { skip }, async () => {
  // scatter is a filter, so it cannot start a chain; this pins the failure shape so a future
  // scatter-as-generator change cannot silently make the oracle spelling "work".
  const core = await boot()
  const result = core.compile(program('scatter(layout: "cloud", count: 3, mesh: mesh("box")).write(o0)'))
  assert.deepEqual(result.diagnostics.map((d) => d.code), ['S005', 'S005'])
  assert.match(result.diagnostics[0].message, /Illegal chain structure/)
  assert.deepEqual(result.plans[0].chain, [], 'no step is emitted for the rejected chain')
})

test('scatter() range guards fire per parameter, once per offending value, on the surviving duplicate', { skip }, async () => {
  const core = await boot()
  const run = (line) => {
    const src = program(line)
    const result = core.compile(src)
    // compile()-stage (Sxxx) diagnostics carry a location but no span; the parser-stage ones
    // (Pxxx) carry both. Resolve a column to source text via the statement's own line.
    const lineStart = src.indexOf(line)
    return { result, src, line, lineStart, args: result.plans[0].chain[1].args }
  }

  // Each declared range is enforced independently (scatter.js: radius 1-25, smoothness 0-100,
  // seed 1-100). Three out-of-range kwargs in one call produce three warnings, each pointing at
  // its own value rather than one shared call-site diagnostic.
  const multi = run('gradient().scatter(radius: 0, smoothness: 200, seed: 0).write(o1)')
  assert.deepEqual(multi.result.diagnostics.map((d) => d.code), ['S002', 'S002', 'S002'])
  assert.ok(multi.result.diagnostics.every((d) => d.severity === 'warning'), 'every clamped arg warns only')
  assert.deepEqual(multi.result.diagnostics.map((d) => d.location.column), [28, 43, 54], 'one location per parameter')
  // Column N of the statement resolves to the Nth character of that line (1-based).
  const at = (r, d) => r.line[d.location.column - 1]
  assert.deepEqual(
    multi.result.diagnostics.map((d) => at(multi, d)),
    ['0', '2', '0'],
    'each location sits on the offending literal (200 is two digits past its 2)',
  )
  assert.equal(multi.line.slice(42, 45), '200', 'column 43 points at the start of the smoothness literal')
  assert.deepEqual(
    [multi.args.radius, multi.args.smoothness, multi.args.seed],
    [1, 100, 1],
    'all three clamp to their own lower/upper bound',
  )

  // A duplicate keyword folds last-wins *before* the range check, so only the surviving value is
  // validated: an in-range first copy followed by an out-of-range second copy still warns and
  // clamps; the reverse order silently keeps the in-range value that won.
  const warned = run('gradient().scatter(radius: 1, radius: 26).write(o1)')
  assert.deepEqual(warned.result.diagnostics.map((d) => d.code), ['S002'], 'the surviving value is checked')
  assert.equal(warned.result.diagnostics[0].location.column, 39, 'the diagnostic points at the second radius literal')
  assert.equal(at(warned, warned.result.diagnostics[0]), '2', 'column 39 opens the surviving 26 literal')
  assert.equal(warned.line.slice(38, 40), '26', 'the surviving literal is the one blamed')
  assert.equal(warned.args.radius, 25, 'the surviving value clamps')

  const folded = run('gradient().scatter(radius: 26, radius: 1).write(o1)')
  assert.deepEqual(folded.result.diagnostics, [], 'a folded-away out-of-range value is not diagnosed')
  assert.equal(folded.args.radius, 1, 'the last copy wins unchanged')

  // The clamp is inclusive: a value a hair outside the endpoint still warns, and a fractional
  // in-range value passes through untouched.
  for (const [value, arg, clamped] of [[0.9999, 'radius', 1], [25.0001, 'radius', 25]]) {
    const edge = run(`gradient().scatter(${arg}: ${value}).write(o1)`)
    assert.deepEqual(edge.result.diagnostics.map((d) => d.code), ['S002'], `${value} is outside the range`)
    assert.equal(edge.args[arg], clamped, `${value} clamps to ${clamped}`)
  }
  assert.equal(run('gradient().scatter(radius: 12.0001).write(o1)').args.radius, 12.0001, 'in-range fractions survive verbatim')
})
