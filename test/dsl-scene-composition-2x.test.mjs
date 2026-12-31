// W26 Phase 1 scene-composition grammar + W26 D25.4 `%` modulo, measured against the front end
// this tree actually ships. `src/` carries no lexer and no parser (proved below), so every DSL
// program is lexed/parsed by the committed kit bundle
// `export-kit/engine/noisemaker-shaders-core.esm.min.js`. A grammar change therefore cannot live
// in `src/`: it would be a vendored-engine pin change. These tests pin, once each, exactly which
// card forms that front end accepts and where it refuses, by diagnostic code and source span. No
// browser, no GPU, no NM_REFERENCE_ROOT, no submodule.
//
// Result of this verification, so a reader sees the outcome without running the suite:
//   * `1 / 4 == 0.25` holds: `/` is real float division, folded at parse time. SUPPORTED.
//   * `1 / 4 == 0.25` is a front-end evaluation fact, not a rewrite of `%`: see the D25.4 test.
//   * `%` has no infix grammar in DSL source: at a value or condition site the lexer rejects the
//     character with L001 and `mod` is only an identifier (P002). `%` *does* survive lexing where
//     the scanner does not tokenise the text as DSL — inside an arrow body, a comment, or a
//     string — so "absent at every site" would be the wrong claim; the arrow body is pinned
//     separately below as the one site where `%` parses and still evaluates.
//   * D25.4's four values are nevertheless reachable: an arrow-function body is not parsed as
//     DSL at all. The lexer hands `()=>...` to the front end as one opaque FUNC token, and the
//     backend evaluates a Func param with `new Function('state', 'with(state){ return <src>; }')`.
//     Not part of `src/` — but it is the one surface in this port where `%` really computes
//     truncating remainder, so D25.4 is verified there by evaluation, not by parsing.
//   * the canonical Phase 1 chain cannot be written positionally, and that has two different
//     owners — attributing both to "upstream" was wrong:
//       - P007 (positional after keyword, e.g. `replicate(copies: 4, …, mesh("box"))` and
//         `snoise(1, 2, 3, seed: 7)`) is a DELIBERATE PORT DECISION, not an upstream limit.
//         vendor/stable-core.patch:21 removes the base core's `const allowMixed = true` and
//         :22 replaces it with `nameToken.lexeme === 'use' || 'midi' || 'audio'`, and
//         test/dsl-kwarg-diagnostics-2x.test.mjs:285-286 pins P007 port-wide for ordinary calls.
//         So this tree narrowed arg mixing; it did not inherit the restriction.
//       - P001 on arithmetic over a member (`1.7 * i.index`, `i.index / i.count`) is the shipped
//         front end's folded-operand rule ("Expected number"); no port patch touches it.
//     The same tree written with keyword children parses in full. Whether the port should widen
//     `allowMixed` for these scene forms is UNRESOLVED here (see the last test) and is not
//     something these tests decide.
//   * `scene`/`camera`/`fog`/`mesh`/`replicate`/`iterate` are unregistered in the shipped kit
//     registry (S001), so the canonical chain does not compile even when it parses. This is a
//     PORT GAP recorded as unresolved, not required behaviour: the test below pins the current
//     observation so a later registry fix is visible as a change, and says so in its name.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
const SKIP = existsSync(CORE) ? false : 'kit engine missing — run `bash vendor/fetch.sh`'

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || { define () {}, get () {}, whenDefined () { return Promise.resolve() } }
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement: () => ({ style: {}, getContext: () => null, appendChild () {}, setAttribute () {} }),
  createElementNS: () => ({ style: {} }),
  head: { appendChild () {} },
  body: { appendChild () {} },
}

const core = existsSync(CORE) ? await import(CORE) : null

const program = (statement) => `search synth\n${statement}\nrender(o0)`
const firstStep = (statement) => core.parse(core.lex(program(statement))).plans[0].chain[0]

/** Front-end failure as `{ code, stage, message, line, column, text }`; `text` is the exact
 * source slice the diagnostic spans, which is how a test proves *where* the parser stopped. */
function failure (statement) {
  const source = program(statement)
  try {
    core.parse(core.lex(source))
    assert.fail(`expected a front-end error in ${JSON.stringify(statement)}`)
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error
    const d = error.diagnostic
    assert.equal(typeof d?.code, 'string', `no diagnostic for ${statement}: ${error.message}`)
    return {
      code: d.code, stage: d.stage, message: d.message, line: d.location.line,
      column: d.location.column, text: source.slice(d.span.start, d.span.end),
    }
  }
}

/** The card's canonical W26 Phase 1 chain, verbatim. */
const canonical = 'scene(camera(projection: "orthographic", height: 4), fog(mode: "linear", near: 2, far: 12, color: hsl(h: 0.5, s: 0.8, l: 0.55)), replicate(copies: 4, translation: [1, 0, 0], mesh("box")), iterate(i: 4, mesh("sphere", pos: [1.7 * cos(i.index / i.count), 0, 0]).material(solid(color: colorMix([1, 0, 0], [0, 0, 1], 0.5, "hsl")))), mesh("grid", width: 2, height: 2, segX: 4, segY: 4)).write(o0)'

test('the front end under test is the kit bundle: `src/` ships no lexer or parser', { skip: SKIP }, () => {
  for (const fn of ['lex', 'parse', 'validate']) assert.equal(typeof core[fn], 'function', fn)
  const files = readdirSync(fileURLToPath(new URL('../src', import.meta.url)), { recursive: true })
    .filter((name) => typeof name === 'string' && name.endsWith('.js'))
  assert.ok(files.length > 0, 'src/ unexpectedly empty')
  for (const name of files) {
    const text = readFileSync(fileURLToPath(new URL(`../src/${name}`, import.meta.url)), 'utf8')
    assert.equal(/export\s+(?:function|const)\s+(?:lex|parse|validate)\b/.test(text), false, name)
  }
})

test('D25.4 division is real float division folded at parse time (supported today)', { skip: SKIP }, () => {
  assert.equal(firstStep('cos(1 / 4)').args[0].value, 0.25)
  assert.equal(firstStep('cos(7 / 2)').args[0].value, 3.5)
  assert.equal(firstStep('cos(-7 / 3)').args[0].value, -7 / 3)
  assert.equal(firstStep('cos(1 + 7 * 3 / 2)').args[0].value, 11.5)
  assert.equal(firstStep('cos(1.7 * 4)').args[0].value, 6.8)
  // `/` is not a stand-in for `%`: 7/3 is fractional, so truncating remainder stays out of reach
  // here (see the evaluation test below for where `%` does compute).
  assert.equal(Number.isInteger(firstStep('cos(7 / 3)').args[0].value), false)
})

test('`%` has no infix grammar in DSL source: L001 on the percent sign at every value site', { skip: SKIP }, () => {
  // `column` is the lexer's own 1-based position of the `%`, measured here once per site.
  const sites = [
    ['cos(7 % 3)', 7], // plain operand position
    ['cos(-7 % 3)', 8], // after unary minus
    ['cos(5.5 % 2)', 9], // fractional lhs
    ['cos(1 + 7 % 3 * 2)', 11], // precedence site: where a `*`-level operator would sit
    ['cos(7 * 3 % 2)', 11],
    ['let x = 7 % 3', 11], // let value
    ['fog(near: 1, far: 5, color: hsl(h: 7 % 3))', 38], // kwarg value, nested call
    ['mesh(pos: [7 % 3, 0, 0])', 14], // array element
  ]
  for (const [statement, column] of sites) {
    const f = failure(statement)
    assert.equal(f.code, 'L001', statement)
    assert.equal(f.stage, 'lexer', statement)
    assert.equal(f.line, 2, statement)
    assert.equal(f.column, column, statement)
    assert.equal(f.text, '%', `span must cover the percent sign in ${statement}`)
    assert.equal(f.message, `Unexpected character '%' at line 2 col ${column}`, statement)
  }
  // `mod` is not an operator either: it lexes as an identifier and the argument list stops on it.
  const modIdent = failure('cos(7 mod 3)')
  assert.equal(modIdent.code, 'P002')
  assert.equal(modIdent.stage, 'parser')
  assert.equal(modIdent.text, 'mod')
  assert.equal(modIdent.message, "Expect ')' at line 2 col 7")
  // Inside a string the character is inert text, so it never reaches an operator table.
  assert.equal(firstStep('cos("50%")').args[0].value, '50%')
  // An `if` condition is a value site too: same L001, same single-character span, on line 2.
  const condition = failure('if (7 % 3 == 1) { render(o0) }')
  assert.equal(condition.code, 'L001')
  assert.equal(condition.stage, 'lexer')
  assert.equal(condition.line, 2)
  assert.equal(condition.column, 7)
  assert.equal(condition.text, '%')
})

test('`%` inside a comment lexes as COMMENT text, so the L001 claim is scoped to DSL source', { skip: SKIP }, () => {
  // Boundary of the claim above, measured rather than assumed: the scanner's comment branch
  // consumes to end-of-line/`*/` before the character table runs, so a `%` in a comment produces
  // no L001 and no operator. A test that said "at every site" would be wrong; these are the sites
  // where it is not true, and they must keep parsing cleanly.
  const comments = ['cos(1) // 7 % 3', 'cos(1) /* 7 % 3 */']
  for (const source of comments) {
    const tokens = core.lex(`search synth\n${source}\nrender(o0)\n`)
    assert.ok(tokens.some((t) => t.type === 'COMMENT'), source)
    const percent = tokens.filter((t) => t.lexeme.includes('%'))
    assert.deepEqual(percent.map((t) => t.type), ['COMMENT'], `% must be comment text in ${source}`)
    // The chain is unaffected: one step, the one written before the comment.
    assert.deepEqual(core.parse(tokens).plans[0].chain.map((n) => n.name), ['cos'], source)
  }
  // Token positions confirm why: the FUNC arrow body is one token covering its whole raw span.
  const arrow = core.lex(program('cos(()=>7 % 3)')).filter((t) => t.type === 'FUNC')
  assert.deepEqual(arrow.map((t) => t.lexeme), ['7 % 3'])
  assert.equal(arrow[0].col, 5)
})

test('D25.4 values are reachable where `%` is evaluated: the arrow-body parameter surface', { skip: SKIP }, async () => {
  // An arrow body is never parsed as DSL. The lexer emits one FUNC token (`()=>` + raw span) and
  // the parser stores it as `{ type: 'Func', src }`, so `%` survives lexical scanning there and
  // is evaluated by the backend, which compiles the src into `with(state){ return src; }`. This
  // is the only surface in this port where the card's truncating-remainder values are computed
  // at all (a comment keeps `%` as inert text but computes nothing; see the next test).
  const { bootEngine } = await import('./support/offline-canvas-engine.mjs')
  const engine = await bootEngine()
  engine.registerOp('user.dslprobe', { name: 'dslprobe', args: [{ name: 'amount', type: 'float', default: 0 }] })
  engine.registerStarterOps(['user.dslprobe'])

  const evaluator = (body) => {
    const compiled = engine.compile(`search user\ndslprobe(amount: () =>${body}).write(o0)`)
    assert.deepEqual(compiled.diagnostics, [], body)
    const arg = compiled.plans[0].chain[0].args.amount
    assert.equal(arg._ast.type, 'Func', body)
    assert.equal(arg._ast.src, body, body)
    assert.equal(typeof arg.fn, 'function', body)
    return arg.fn
  }
  // The card's four D25.4 vectors, as `%` actually evaluates them: truncating remainder, so the
  // sign follows the dividend (`-7 % 3` is -1, not 2) and `%` binds tighter than `+`.
  assert.equal(evaluator('7 % 3')({}), 1)
  assert.equal(evaluator('-7 % 3')({}), -1)
  assert.equal(evaluator('5.5 % 2')({}), 1.5)
  assert.equal(evaluator('1 + 7 % 3 * 2')({}), 3)
  assert.equal(evaluator('(7 % 3)')({}), 1)
  // Sign boundaries of a truncating remainder: the result takes the dividend's sign, so
  // `7 % -3` is +1 (not -2) and `-7 % -3` is -1. A Euclidean/dividend-agnostic `%` would differ.
  assert.equal(evaluator('7 % -3')({}), 1)
  assert.equal(evaluator('-7 % -3')({}), -1)
  assert.equal(evaluator('-7.5 % 2')({}), -1.5)
  // A zero divisor yields NaN rather than throwing, so a body cannot crash the compile.
  assert.equal(Number.isNaN(evaluator('7 % 0')({})), true)
  // ...and `/` is still not a `%` substitute at the same site: it does not truncate.
  assert.equal(evaluator('7 / 3')({}), 7 / 3)
  // The body sees dot members through `with(state)`, and `/` stays real division next to `%`.
  assert.equal(evaluator('i.index % i.count')({ i: { index: 1, count: 4 } }), 1)
  assert.equal(evaluator('i.index / i.count')({ i: { index: 1, count: 4 } }), 0.25)
  // A body that is not valid JavaScript is rejected at compile time with S001, not silently kept.
  const broken = engine.compile('search user\ndslprobe(amount: () =>7 mod 3).write(o0)')
  const bad = broken.diagnostics.find((d) => d.code === 'S001')
  assert.ok(bad, 'expected S001 for an unevaluable arrow body')
  assert.equal(bad.message, "Invalid function for 'amount': '7 mod 3'")
})

test('a positional argument after a keyword argument is P007 — this port\'s allowMixed narrowing, not upstream', { skip: SKIP }, () => {
  // Attribution, read from the repo rather than assumed: this tree ships a pin patch that
  // *removes* the base core's unrestricted `allowMixed` and restricts it to three call names.
  const pin = readFileSync(fileURLToPath(new URL('../vendor/stable-core.patch', import.meta.url)), 'utf8').split('\n')
  assert.equal(pin[20], '-        const allowMixed = true', 'base core allowed mixing (patch line 21)')
  assert.match(pin[21], /^\+ {8}const allowMixed = nameToken\.lexeme === 'use' \|\| nameToken\.lexeme === 'midi' \|\| nameToken\.lexeme === 'audio'$/, 'patch line 22 narrows it')
  // and the sibling suite pins the same rule port-wide for ordinary calls.
  const kwarg = readFileSync(fileURLToPath(new URL('./dsl-kwarg-diagnostics-2x.test.mjs', import.meta.url)), 'utf8').split('\n')
  assert.equal(kwarg[284].trim(), "assert.equal(parseError('noise(1, scaleX: 2)').diagnostic.code, 'P007')", 'sibling pin at line 285')
  // Therefore the refusals below are a deliberate port choice. They are recorded as the current
  // behaviour so a future widening of `allowMixed` (a scoped vendor/stable-core.patch change with
  // regenerated override digests, tracked under 74d10c95) shows up as a failing test, not as a
  // silent drift. These tests do not assert that the narrowed rule is *required*.
  const cases = [
    ['snoise(1, 2, 3, seed: 7)', 'seed', 17],
    ['replicate(copies: 4, translation: [1, 0, 0], mesh("box"))', 'mesh', 46],
    ['iterate(i: 4, mesh("sphere"))', 'mesh', 15],
    ['mesh("box", width: 2)', 'width', 13],
  ]
  for (const [statement, argument, column] of cases) {
    const f = failure(statement)
    assert.equal(f.code, 'P007', statement)
    assert.equal(f.text, argument, `span must cover ${argument} in ${statement}`)
    assert.equal(f.column, column, statement)
    assert.equal(f.message, `Cannot mix positional and keyword arguments at line 2 col ${column}`, statement)
  }
  // The canonical card chain stops on its first positional-after-keyword child, `mesh("box")`
  // inside `replicate(...)`; `iterate(...)`'s own list is never reached.
  const f = failure(canonical)
  assert.equal(f.code, 'P007')
  assert.equal(f.text, 'mesh')
  assert.equal(f.column, canonical.indexOf('mesh("box"') + 1)
  assert.ok(f.column < canonical.indexOf('iterate(') + 1)
})

test('each card call parses when its own argument list is uniformly positional or keyword', { skip: SKIP }, () => {
  assert.deepEqual(firstStep('snoise(1, 2, 3)').args.map((node) => node.value), [1, 2, 3])
  assert.equal(firstStep('snoise(seed: 7)').kwargs.seed.value, 7)
  for (const statement of ['replicate(4, mesh("box"))', 'iterate(4, mesh("sphere"))']) {
    const step = firstStep(statement)
    assert.equal(step.args[0].value, 4, statement)
    assert.equal(step.args[1].type, 'Call', statement)
    assert.equal(step.args[1].name, 'mesh', statement)
  }
  assert.deepEqual(
    firstStep('map(0.5, [0, 1], [0, 10])').args.map((node) => node.type),
    ['Number', 'ArrayLiteral', 'ArrayLiteral'],
  )
  const chained = core.parse(core.lex(program('mesh("grid").material(solid(colorMix([1, 0, 0], [0, 0, 1], 0.5, "hsl")))'))).plans[0].chain
  assert.deepEqual(chained.map((node) => node.name), ['mesh', 'material'])
  assert.equal(chained[1].args[0].type, 'Call')
  assert.equal(chained[1].args[0].name, 'solid')
  assert.equal(chained[1].args[0].args[0].name, 'colorMix')
  assert.equal(chained[1].args[0].args[0].args[3].value, 'hsl')
})

test('the whole scene tree parses with keyword children, card order included', { skip: SKIP }, () => {
  const leaf = 'mesh(type: "sphere").material(solid(color: colorMix([1, 0, 0], [0, 0, 1], 0.5, "hsl")))'
  const step = firstStep(`scene(camera: camera(projection: "orthographic", height: 4), fog: fog(mode: "linear", near: 2, far: 12, color: hsl(h: 0.5, s: 0.8, l: 0.55)), replicate: replicate(copies: 4, translation: [1, 0, 0], mesh: mesh(type: "box")), iterate: iterate(i: 4, mesh: ${leaf}))`)
  assert.equal(step.name, 'scene')
  assert.deepEqual(Object.keys(step.kwargs), ['camera', 'fog', 'replicate', 'iterate'])
  assert.equal(step.kwargs.camera.kwargs.projection.value, 'orthographic')
  assert.equal(step.kwargs.camera.kwargs.height.value, 4)
  assert.equal(step.kwargs.fog.kwargs.mode.value, 'linear')
  assert.equal(step.kwargs.fog.kwargs.near.value, 2)
  assert.equal(step.kwargs.fog.kwargs.far.value, 12)
  assert.equal(step.kwargs.fog.kwargs.color.name, 'hsl')
  assert.deepEqual(step.kwargs.replicate.kwargs.translation.elements.map((node) => node.value), [1, 0, 0])
  assert.equal(step.kwargs.replicate.kwargs.mesh.kwargs.type.value, 'box')
  assert.equal(step.kwargs.iterate.kwargs.i.value, 4)
  // The material chain survives nesting: `.material(...)` stays a sibling entry of its own chain.
  assert.deepEqual(step.kwargs.iterate.kwargs.mesh.chain.map((node) => node.name), ['mesh', 'material'])
})

test('dot-property access parses; arithmetic on a member is P001 (the card radius expression)', { skip: SKIP }, () => {
  assert.deepEqual(firstStep('cos(i.index)').args[0].path, ['i', 'index'])
  assert.deepEqual(
    firstStep('cos([i.index, i.pos, i.count])').args[0].elements.map((node) => node.path.join('.')),
    ['i.index', 'i.pos', 'i.count'],
  )
  // Folded arithmetic operands must be numeric literals, so `1.7 * cos(i.index / i.count)` cannot
  // be written as one folded scalar — the card's radius expression is refused at the member.
  for (const [statement, column] of [
    ['cos(i.index / i.count)', 5],
    ['cos(1.7 * i.index)', 11],
    ['cos(1.7 * cos(i.index / i.count))', 15],
  ]) {
    const f = failure(statement)
    assert.equal(f.code, 'P001', statement)
    assert.equal(f.stage, 'parser', statement)
    assert.equal(f.column, column, statement)
    assert.equal(f.message, 'Expected number', statement)
    assert.equal(f.text, 'i.index', statement)
  }
})

test('unresolved port gap: `scene` and its children are unregistered in the shipped kit (S001, recorded as observed)', { skip: SKIP }, () => {
  // Recorded as a CURRENT OBSERVATION, not as required behaviour: the shipped kit registry
  // has no `scene`/`camera`/`fog`/`mesh` entry, so the canonical chain never compiles. If a later
  // change registers these names, this test fails on purpose and the gap record must be updated.
  const manifest = { 'synth/scene': { func: 'scene' }, 'synth/mesh': { func: 'mesh' } }
  const source = 'scene(mesh: mesh("box")).write(o0)'
  for (const options of [undefined, { manifest }]) {
    const found = core.validate(core.parse(core.lex(program(source))), options).diagnostics
    assert.equal(found.some((d) => d.code === 'S001' && d.message === "Unknown effect: 'scene'"), true)
  }
  const vendored = JSON.parse(readFileSync(fileURLToPath(new URL('../export-kit/engine/effects/manifest.json', import.meta.url)), 'utf8'))
  for (const id of ['synth/scene', 'synth/camera', 'synth/fog', 'synth/mesh']) {
    assert.equal(Object.hasOwn(vendored, id), false, id)
  }
  // Name resolution still works, so the gap is the registry, not the manifest lookup.
  assert.deepEqual(
    core.extractEffectNamesFromDsl(program(source), manifest).map((entry) => entry.effectId),
    ['synth/scene', 'synth/mesh'],
  )
})
