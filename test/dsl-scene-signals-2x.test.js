// W26 W13/W14 — map()/snoise() signal-expression parsing in the Three.js 2.x DSL front end.
//
// The card asks whether the 2.x lexer/parser accepts the native (unwrapped) oracle
// strings and to fix a real parser divergence. Measured, from the bundle this tree
// ships and commits (`export-kit/engine/noisemaker-shaders-core.esm.min.js`): it
// accepts `map(time, 0, 1, -2, 2)` as a plain 5-positional Call, and rejects the
// other two with grammar-wide diagnostics that name neither call. map()/snoise()
// have no grammar of their own — the lexer emits `IDENT LPAREN …` exactly as for
// `foo(` — so there is no map()/snoise()-specific parser divergence to fix.
//
// The two rejections, and who owns each:
//   A. `map(i / 4, …)` -> P001 "Expected number" at `i`, raised while reading
//      argument 1. reference/01-dsl-frontend.md §4.4: parseAdditive/
//      parseMultiplicative fold at parse time and `toNumber` only accepts
//      `{type:'Number'}`, so arithmetic operands must be literals. The shipped
//      front end, not a port patch: `time / 4` fails the same way in whitelisted
//      calls (`use(time / 4, id: 1)`).
//   B. `snoise(x, y, z, seed: 42)` -> P007 "Cannot mix positional and keyword
//      arguments" at `seed`. Upstream allows the mix; this repo's
//      vendor/stable-core.patch replaces `const allowMixed = true` with
//      `nameToken.lexeme === 'use' || 'midi' || 'audio'`, and
//      test/dsl-kwarg-diagnostics-2x.test.mjs:285-286 pins P007 port-wide. Both
//      halves are asserted here from the patch text and the built bundle.
//
// Both rejections are therefore cross-cutting policy, not local bugs: they fire
// for every call name, they are already pinned by this repo's own tests, and one
// of them (`allowMixed`) sits behind the reviewed digests in
// vendor/engine-source.json, so changing it means regenerating the vendored pin,
// not touching `src/`. This suite pins the current behaviour so that a later,
// deliberate widening shows up as a failing test rather than silent drift, and
// proves the two rules are independent with a mutated-bundle negative control.
//
// The oracle intent does parse in both spellings the grammar allows, which is
// what a DSL author has to write today:
//   map(0.25, 0, 1, 0.2, 1.0, true) / map(v: time, inMin: 0, …, clamp: true)
//   snoise(x, y, z, 42)             / snoise(x: …, y: …, z: …, seed: 42)
//
// Lex/parse only: no browser, no GPU, no NM_REFERENCE_ROOT, no installs.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const CORE = new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url)
const skip = existsSync(CORE) ? false : 'kit engine missing — run `bash vendor/fetch.sh`'

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || {
  define () {}, get () {}, whenDefined () { return Promise.resolve() },
}
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement: () => ({ style: {}, getContext: () => null, appendChild () {}, setAttribute () {} }),
  createElementNS: () => ({ style: {} }),
  head: { appendChild () {} },
  body: { appendChild () {} },
}

let core = null
const boot = async () => (core = core || (await import(CORE.href)))

// The probed call always occupies line 3, so a reported column is unambiguous.
const program = (call) => `search synth\nseed 7\n${call}.write(o0)\nrender(o0)`
const callNode = (c, call) => c.parse(c.lex(program(call))).plans[0].chain[0]
const diagOf = (c, call) => {
  try {
    c.parse(c.lex(program(call)))
    return null
  } catch (error) {
    return error.diagnostic ?? null
  }
}
const col = (call, needle) => program(call).split('\n')[2].indexOf(needle) + 1
const shape = (node) => ({ type: node.type, args: node.args.map((a) => (a.type === 'Number' ? a.value : `${a.type}:${a.name ?? a.value ?? ''}`)) })

// The card's three D25.4 oracle strings, verbatim.
const MAP_TIME = 'map(time, 0, 1, -2, 2)'
const MAP_CLAMP = 'map(i / 4, 0, 1, 0.2, 1.0, clamp: true)'
const SNOISE_SEED = 'snoise(x, y, z, seed: 42)'

test('the three oracles verbatim: map(time, …) parses; the other two are rejected elsewhere', { skip }, async () => {
  const c = await boot()
  // Verbatim oracle 1: clean parse of a five-positional map() call.
  const mapTime = callNode(c, MAP_TIME)
  assert.equal(mapTime.type, 'Call')
  assert.equal(mapTime.name, 'map')
  assert.deepEqual(shape(mapTime), { type: 'Call', args: ['Ident:time', 0, 1, -2, 2] })
  assert.equal(mapTime.kwargs, undefined, 'no keyword arguments were read')
  assert.deepEqual(mapTime.loc, { line: 3, col: 1 })
  assert.equal(diagOf(c, MAP_TIME), null)

  // Verbatim oracle 2: rejected on argument 1, before `clamp` is ever reached.
  const clamp = diagOf(c, MAP_CLAMP)
  assert.equal(clamp.code, 'P001')
  assert.equal(clamp.stage, 'parser')
  assert.match(clamp.message, /^Expected number/)
  assert.deepEqual(clamp.location, { line: 3, column: col(MAP_CLAMP, 'i ') })

  // Verbatim oracle 3: rejected at the keyword, after three positionals.
  const seed = diagOf(c, SNOISE_SEED)
  assert.equal(seed.code, 'P007')
  assert.equal(seed.stage, 'parser')
  assert.match(seed.message, /^Cannot mix positional and keyword arguments/)
  assert.deepEqual(seed.location, { line: 3, column: col(SNOISE_SEED, 'seed') })

  // Neither diagnostic mentions the call: these are not map()/snoise() rules.
  for (const d of [clamp, seed]) assert.ok(!/map|snoise/.test(d.message), d.message)
})

test('map()/snoise() heads lex as plain IDENTs, indistinguishable from any other call', { skip }, async () => {
  const c = await boot()
  for (const [call, name] of [[MAP_TIME, 'map'], [SNOISE_SEED, 'snoise'], ['foo(time, 0, 1, -2, 2)', 'foo']]) {
    const toks = c.lex(program(call)).filter((t) => t.line === 3)
    assert.deepEqual([toks[0].type, toks[0].lexeme, toks[1].type], ['IDENT', name, 'LPAREN'])
    assert.ok(!toks.some((t) => /^[A-Z]\d{3}$/.test(t.type)), `${name}: lexer emitted a diagnostic token`)
  }
  // The two parsed heads build the same node shape, so no name branch exists.
  const same = [MAP_TIME, 'foo(time, 0, 1, -2, 2)'].map((call) => shape(callNode(c, call)))
  assert.deepEqual(same[0], same[1])
})

test('P001 on `i / 4` is §4.4 literal-only folding, and it is call-name agnostic', { skip }, async () => {
  const c = await boot()
  // Same rule in calls the grammar does let mix arguments, so it is not rule B.
  for (const call of ['map(time / 4, 0, 1, 0.2, 1.0)', 'use(time / 4, id: 1)', 'snoise(x / 4, y, z, 42)', 'noise(time / 4)']) {
    const d = diagOf(c, call)
    assert.equal(d?.code, 'P001', `${call} → ${d?.code}`)
    assert.match(d.message, /^Expected number/)
  }
  // Literal division folds; `1 / 4` is 0.25 in the AST, and a `let` carries the signal.
  const folded = callNode(c, 'map(1 / 4, 0, 1, 0.2, 1.0)')
  assert.equal(folded.args[0].type, 'Number')
  assert.equal(folded.args[0].value, 0.25)
  const bound = c.parse(c.lex('search synth\nseed 7\nlet q = 1 / 4\nmap(q, 0, 1, 0.2, 1.0).write(o0)\nrender(o0)'))
  assert.equal(bound.vars[0].name, 'q')
  assert.deepEqual(shape(bound.plans[0].chain[0]).args, ['Ident:q', 0, 1, 0.2, 1])
  // The rule is documented in the committed reference, not inferred here.
  const frontend = readFileSync(new URL('../reference/01-dsl-frontend.md', import.meta.url), 'utf8')
  assert.match(frontend, /`toNumber\(node\)` requires `node\.type==='Number'` else `throw "Expected number"`/)
  assert.match(frontend, /Mixed positional\+keyword args forbidden \(§4\.2\.4\); trailing comma allowed\./)
})

test('P007 on `seed: 42` is the vendored allowMixed narrowing, not a snoise() rule', { skip }, async () => {
  const c = await boot()
  // MAP_CLAMP is absent on purpose: its `i / 4` raises P001 while argument 1 is
  // read, so `clamp` is never reached. The same trailing keyword on a folding
  // first argument is the P007 case below.
  const cases = [
    [SNOISE_SEED, 'seed'],
    ['snoise(x, y, z, seed: -42)', 'seed'],
    ['map(0.25, 0, 1, 0.2, 1.0, clamp: true)', 'clamp'],
    ['foo(time, id: 1)', 'id'],
  ]
  for (const [call, key] of cases) {
    const d = diagOf(c, call)
    assert.equal(d?.code, 'P007', `${call} → ${d?.code}`)
    assert.equal(d.stage, 'parser')
    assert.deepEqual(d.location, { line: 3, column: col(call, key) })
  }
  // Positive controls: the identical mixed shape parses for the whitelisted names,
  // which is what makes this a name allowlist rather than an argument-list rule.
  for (const [call, type] of [['use(time, id: 1)', 'Use'], ['audio(time, band: 1)', 'Audio'], ['midi(time, channel: 1)', 'Midi']]) {
    assert.equal(diagOf(c, call), null, call)
    assert.equal(callNode(c, call).type, type, call)
  }
  // The allowlist, read from the patch this bundle is built from …
  const patch = readFileSync(new URL('../vendor/stable-core.patch', import.meta.url), 'utf8')
  assert.match(patch, /^-\s*const allowMixed = true$/m, 'upstream allowed the mix')
  assert.match(patch, /^\+\s*const allowMixed = nameToken\.lexeme === 'use' \|\| nameToken\.lexeme === 'midi' \|\| nameToken\.lexeme === 'audio'$/m)
  // … and from the built bundle, so the two cannot drift apart silently.
  assert.ok(readFileSync(CORE, 'utf8').includes('N.lexeme==="use"||N.lexeme==="midi"||N.lexeme==="audio"'))
})

test('the narrowing is a digest-locked vendored override, so a test-only fix is impossible', { skip }, () => {
  // vendor/build-stable-core.mjs refuses to emit parser.js unless its post-patch
  // sha256 equals this pin, and vendor/build-stable-kit.mjs rebuilds the committed
  // bundle from those sources. Widening allowMixed therefore means regenerating the
  // pin, not editing src/ — which is why this card records behaviour instead of
  // patching a parser. (The vendored source tree itself is fetched, not committed:
  // vendor/noisemaker is absent in a fresh checkout, asserted below rather than
  // assumed.)
  const lock = JSON.parse(readFileSync(new URL('../vendor/engine-source.json', import.meta.url), 'utf8'))
  const override = lock.overrides['shaders/src/lang/parser.js']
  assert.ok(override, 'parser.js is an overridden input')
  assert.match(override.outputSha256, /^[0-9a-f]{64}$/)
  assert.notEqual(override.inputSha256, override.outputSha256, 'the port patch changes parser.js')
  assert.equal(existsSync(new URL('../vendor/noisemaker/stable-source/shaders/src/lang/parser.js', import.meta.url)), false,
    'fetch-built sources are not committed, so no rebuilt source is asserted here')
  // The committed bundle is the artefact under test, and it is present.
  assert.ok(readFileSync(CORE, 'utf8').length > 100000)
})

test('the oracle intent parses in the positional and keyword spellings the grammar allows', { skip }, async () => {
  const c = await boot()
  assert.deepEqual(shape(callNode(c, 'map(0.25, 0, 1, 0.2, 1.0, true)')).args, [0.25, 0, 1, 0.2, 1, 'Boolean:true'])
  const kw = callNode(c, 'map(v: time, inMin: 0, inMax: 1, outMin: -2, outMax: 2, clamp: true)')
  assert.deepEqual(Object.keys(kw.kwargs), ['v', 'inMin', 'inMax', 'outMin', 'outMax', 'clamp'])
  assert.equal(kw.kwargs.clamp.value, true)
  assert.deepEqual(kw.args, [])
  assert.deepEqual(shape(callNode(c, 'snoise(x, y, z, 42)')).args, ['Ident:x', 'Ident:y', 'Ident:z', 42])
  const skw = callNode(c, 'snoise(x: 0.25, y: 0.5, z: 0.75, seed: 42)')
  assert.deepEqual(Object.keys(skw.kwargs), ['x', 'y', 'z', 'seed'])
  assert.equal(skw.kwargs.seed.value, 42)
  assert.deepEqual(skw.kwargs.seed.loc, { line: 3, col: col('snoise(x: 0.25, y: 0.5, z: 0.75, seed: 42)', '42') })
  // A map() call is a legal kwarg value and array element, i.e. it is a value node.
  assert.equal(callNode(c, `noise(scaleX: ${MAP_TIME})`).kwargs.scaleX.name, 'map')
  assert.equal(callNode(c, `osc(1, [${MAP_TIME}])`).args[1].elements[0].name, 'map')
})

test('whitespace, trailing commas, comments, CRLF and nesting do not change the parse', { skip }, async () => {
  const c = await boot()
  for (const call of ['map ( time , 0 , 1 , -2 , 2 )', 'map(time, 0, 1, -2, 2,)', 'map(time, 0, 1, -2, 2) // tail', 'map(time, /* in */ 0, 1, -2, 2)']) {
    assert.deepEqual(shape(callNode(c, call)).args, ['Ident:time', 0, 1, -2, 2], call)
  }
  const crlf = c.parse(c.lex(program('snoise(x, y, z, 42)').replaceAll('\n', '\r\n'))).plans[0].chain[0]
  assert.deepEqual(shape(crlf).args, ['Ident:x', 'Ident:y', 'Ident:z', 42])
  // Neither name has a registry entry in the shipped kit: compile() reports S001,
  // which is a missing effect, not a grammar failure.
  const manifest = JSON.parse(readFileSync(new URL('../export-kit/engine/effects/manifest.json', import.meta.url), 'utf8'))
  for (const id of ['map', 'snoise']) assert.ok(!Object.keys(manifest).some((k) => k.split('/').pop() === id), id)
  const compiled = c.compile(program(MAP_TIME))
  assert.equal(compiled.plans.length, 1)
  assert.deepEqual(compiled.diagnostics.map((d) => d.code), ['S001', 'S005'])
  assert.match(compiled.diagnostics[0].message, /Unknown effect: 'map'/)
})

// Negative control: restore upstream's unrestricted `allowMixed` in a scratch copy
// of the committed bundle. Both mixed oracles then parse while `i / 4` still raises
// P001, so the P007 is the patch's allowlist and the two rules are independent.
test('negative control: upstream allowMixed parses both mixed oracles, P001 remains', { skip }, async () => {
  const narrowed = 'N.lexeme==="use"||N.lexeme==="midi"||N.lexeme==="audio"'
  const src = readFileSync(CORE, 'utf8')
  assert.ok(src.includes(narrowed), 'narrowed guard present in the shipped bundle')
  const dir = join(tmpdir(), `nm-signals-${process.pid}`)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'core-upstream-mixed.mjs')
  writeFileSync(file, src.replace(narrowed, 'true'))
  try {
    const mutated = await import(`file://${file}`)
    for (const [call, name, positionals, keyword] of [[SNOISE_SEED, 'snoise', 3, 'seed'], ['map(0.25, 0, 1, 0.2, 1.0, clamp: true)', 'map', 5, 'clamp']]) {
      const node = mutated.parse(mutated.lex(program(call))).plans[0].chain[0]
      assert.equal(node.name, name, call)
      assert.equal(node.args.length, positionals, call)
      assert.deepEqual(Object.keys(node.kwargs), [keyword], call)
    }
    assert.throws(() => mutated.parse(mutated.lex(program(MAP_CLAMP))), (e) => e.diagnostic?.code === 'P001')
    // The shipped bundle still refuses the identical text.
    const c = await boot()
    assert.equal(diagOf(c, MAP_CLAMP).code, 'P001')
    assert.equal(diagOf(c, SNOISE_SEED).code, 'P007')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
