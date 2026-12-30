// Argument-list diagnostics vs. accepted mixed calls in the stable 2.x DSL
// parser/validator, driven through the shipped engine.
//
// Canonical contract (reference/01-dsl-frontend.md §4.2 parseCall/parseKwarg,
// reference/02-validator.md §6.14 unknown-kwarg sweep and §7 diagnostics):
//   * A plain effect call takes either all positionals or all keywords. A
//     positional after a keyword, or a keyword after a positional, throws
//     P007 "Cannot mix positional and keyword arguments" at the first token
//     that breaks the mode — the offending positional, or the offending
//     keyword token.
//   * Duplicate keywords are folded while parsing: the last one wins, no
//     diagnostic is raised, and unparse prints the surviving keyword once.
//   * An unknown keyword name is a validator S001 ("Unknown argument '<key>'
//     for <effect>()"), reported at the name's value node, never silently bound.
//   * midi()/audio() are the special forms that legitimately accept a mix;
//     positionals fill the remaining unbound names in declaration order.
//   * Positional-only and keyword-only spellings of the same call must bind
//     the same parameter values.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
if (!existsSync(CORE)) {
  throw new Error(`kit engine missing at ${CORE} — run \`bash vendor/fetch.sh\``)
}

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || {
  define() {},
  get() {},
  whenDefined() { return Promise.resolve() },
}
globalThis.window = globalThis
globalThis.document = globalThis.document || {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}

const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
await bootCore(core)
const choices = {}
for (const [ns, eff] of [['synth', 'noise'], ['synth', 'cell']]) {
  const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
  await registerEffectInstance(core, ns, eff, instance, choices)
}
await finalizeEnums(core, choices)

// The probed call sits on its own line so a shifted column is unambiguous.
const program = (call) => ['search synth', 'seed 7', `${call}.write(o0)`, 'render(o0)'].join('\n')
const parseError = (call) => {
  try { core.parse(core.lex(program(call))); return null } catch (err) { return err }
}
const noiseStep = (call) => {
  const result = core.compile(program(call))
  const plan = result.plans[0]
  assert.ok(plan, `plan for ${call}`)
  const step = plan.chain.find((s) => s.op === 'synth.noise')
  assert.ok(step, `noise step for ${call}`)
  return { result, step }
}

test('positional after a keyword is P007 at the offending positional', () => {
  const call = 'noise(scaleX: 2, 4)'
  const src = program(call)
  const err = parseError(call)
  assert.ok(err, 'a positional after a keyword must not parse')
  assert.ok(err instanceof SyntaxError, `expected SyntaxError, got ${err?.name}`)
  assert.equal(err.diagnostic?.code, 'P007')
  assert.equal(err.diagnostic.stage, 'parser')
  assert.equal(err.diagnostic.severity, 'error')
  assert.match(err.message, /^Cannot mix positional and keyword arguments/)
  // Line 3 of the program; column points at the bare `4`, one past `2)`.
  assert.deepEqual(err.diagnostic.location, { line: 3, column: 18 })
  const { start, end } = err.diagnostic.span
  assert.equal(src.slice(start, end), '4', 'span covers exactly the stray positional')
  assert.equal(src.slice(start, start + 1), '4')
  // Determinism: the same source yields an identical diagnostic every parse.
  for (let i = 0; i < 3; i++) assert.deepEqual(parseError(call).diagnostic, err.diagnostic)
})

test('a keyword after a positional is P007 at the offending keyword token', () => {
  for (const [call, column] of [['noise(1, scaleX: 2)', 10], ['noise(1, 2, scaleX: 3)', 13]]) {
    const src = program(call)
    const err = parseError(call)
    assert.ok(err instanceof SyntaxError, `${call} must throw SyntaxError`)
    assert.equal(err.diagnostic?.code, 'P007', call)
    assert.deepEqual(err.diagnostic.location, { line: 3, column }, `${call} location`)
    assert.equal(src.slice(err.diagnostic.span.start, err.diagnostic.span.end), 'scaleX', `${call} span`)
  }
})

test('duplicate keyword folds to the last binding with no diagnostic', () => {
  const { result, step } = noiseStep('noise(scaleX: 2, scaleX: 3)')
  assert.deepEqual(result.diagnostics, [], 'duplicates are folded, not diagnosed')
  assert.equal(step.args.scaleX, 3, 'last duplicate wins')
  // Non-vacuity: each spelling binds something different from the others.
  assert.equal(noiseStep('noise(scaleX: 2)').step.args.scaleX, 2)
  assert.notEqual(noiseStep('noise(scaleX: 5)').step.args.scaleX, step.args.scaleX)
  // A duplicate on a later line still folds identically, and unparse prints it once.
  const wrapped = 'noise(scaleX: 2,\n      scaleX: 3)'
  const multiline = noiseStep(wrapped)
  assert.equal(multiline.step.args.scaleX, 3, 'multi-line duplicate also takes the last value')
  assert.equal(multiline.step.args.scaleY, noiseStep('noise(scaleX: 2, scaleX: 3)').step.args.scaleY,
    'duplicate folding leaves other defaults untouched')
  const printed = core.unparse(multiline.result)
  assert.equal((printed.match(/scaleX:/g) ?? []).length, 1, 'one scaleX keyword after folding')
  assert.match(printed, /scaleX: 3/)
})

test('unknown keyword name is S001 at the value node and binds nothing', () => {
  const { result, step } = noiseStep('noise(scaleX: 2, nope: 3)')
  const diags = result.diagnostics ?? []
  assert.equal(diags.length, 1, JSON.stringify(diags))
  const [d] = diags
  assert.equal(d.code, 'S001')
  assert.equal(d.severity, 'error')
  assert.match(d.message, /Unknown argument 'nope' for noise\(\)/)
  assert.deepEqual(d.location, { line: 3, column: 24 }, 'column of the unknown kwarg value')
  assert.equal(step.args.nope, undefined, 'unknown name is never bound')
  assert.equal(step.args.scaleX, 2, 'the valid keyword alongside it still binds')
  // Two unknown names are reported separately, each at its own value.
  const both = core.compile(program('noise(scaleX: 2, nope: 3, other: 4)')).diagnostics ?? []
  assert.deepEqual(both.map((x) => [x.code, x.message, x.location.line, x.location.column]), [
    ['S001', "Unknown argument 'nope' for noise()", 3, 24],
    ['S001', "Unknown argument 'other' for noise()", 3, 34],
  ])
})

test('positional-only and keyword-only spellings bind identically', () => {
  // noise() parameters start (type, octaves), so those two are the positional slots.
  const positional = noiseStep('noise(2, 3)').step.args
  const keyword = noiseStep('noise(type: 2, octaves: 3)').step.args
  assert.equal(positional.type, 2)
  assert.equal(positional.octaves, 3)
  assert.deepEqual(keyword, positional, 'same call, same parameter bindings')
  // Non-vacuity: swapping the keyword order changes what binds.
  const swapped = noiseStep('noise(type: 3, octaves: 2)').step.args
  assert.notDeepEqual(swapped, keyword)
  assert.equal(swapped.type, 3)
  assert.equal(swapped.octaves, 2)
})

test('only the surviving keyword of a duplicate pair is range-checked', () => {
  // The discarded value is neither bound nor diagnosed: a folded-away out-of-range
  // value must stay silent, while an out-of-range survivor is reported once, at the
  // survivor's own value node (col 26 of `noise(scaleX: 2, scaleX: 99999)`).
  const quiet = noiseStep('noise(scaleX: 0, scaleX: 50)')
  assert.deepEqual(quiet.result.diagnostics, [], 'the clamped-away duplicate raises nothing')
  assert.equal(quiet.step.args.scaleX, 50)

  const loud = core.compile(program('noise(scaleX: 2, scaleX: 99999)'))
  assert.equal(loud.diagnostics.length, 1, JSON.stringify(loud.diagnostics))
  assert.equal(loud.diagnostics[0].code, 'S002')
  assert.deepEqual(loud.diagnostics[0].location, { line: 3, column: 26 })
  assert.equal(loud.diagnostics[0].severity, 'warning')
})

test('range diagnostics bracket the declared bounds exactly', () => {
  // scaleX is declared 1..100: both bounds are inclusive and silent, one step
  // outside each is clamped with S002.
  assert.deepEqual(core.compile(program('noise(scaleX: 1)')).diagnostics, [])
  assert.deepEqual(core.compile(program('noise(scaleX: 100)')).diagnostics, [])
  for (const [value, clamped] of [[0.5, 1], [0, 1], [100.4, 100], [-3, 1]]) {
    const { result, step } = noiseStep(`noise(scaleX: ${value})`)
    assert.equal(result.diagnostics.length, 1, `scaleX: ${value}`)
    assert.equal(result.diagnostics[0].code, 'S002')
    assert.match(result.diagnostics[0].message, new RegExp(`clamped to ${clamped}`))
    assert.equal(step.args.scaleX, clamped, `scaleX: ${value} clamps to ${clamped}`)
  }
  // Integer params round before clamping, so the boundary is 8.5, not 8.4, and the
  // message reports the rounded value (9) rather than the literal (8.5).
  assert.deepEqual(core.compile(program('noise(octaves: 8.4)')).diagnostics, [])
  assert.equal(noiseStep('noise(octaves: 8.4)').step.args.octaves, 8)
  const tie = noiseStep('noise(octaves: 8.5)')
  assert.equal(tie.step.args.octaves, 8)
  assert.equal(tie.result.diagnostics.length, 1)
  assert.match(tie.result.diagnostics[0].message, /got 9, clamped to 8/)
  const low = noiseStep('noise(octaves: 0)')
  assert.equal(low.step.args.octaves, 1)
  assert.match(low.result.diagnostics[0].message, /got 0, clamped to 1/)
})

test('unknown names are swept after every spec argument, in source order', () => {
  // The sweep runs once the declared parameters are resolved, so the S002 raised by
  // an out-of-range scaleX precedes the S001 for `nope` even though `nope` comes
  // first in the source. Both are still reported; neither suppresses the other.
  const { result, step } = noiseStep('noise(nope: 1, scaleX: 99999)')
  assert.deepEqual(result.diagnostics.map((d) => [d.code, d.location.line, d.location.column]), [
    ['S002', 3, 24],
    ['S001', 3, 13],
  ])
  assert.match(result.diagnostics[1].message, /Unknown argument 'nope' for noise\(\)/)
  assert.equal(step.args.scaleX, 100, 'the clamped value still binds')
  assert.equal(step.args.nope, undefined)
})

test('object-prototype names are rejected as unknown and never pollute', () => {
  const before = Object.getOwnPropertyNames(Object.prototype).sort()
  for (const key of ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty']) {
    const { result, step } = noiseStep(`noise(${key}: 1)`)
    assert.equal(result.diagnostics.length, 1, `${key}: ${JSON.stringify(result.diagnostics)}`)
    assert.equal(result.diagnostics[0].code, 'S001')
    assert.match(result.diagnostics[0].message, new RegExp(`Unknown argument '${key}'`))
    assert.equal(Object.hasOwn(step.args, key), false, `${key} is not an own arg`)
    assert.equal(step.args.scaleX, 75, 'defaults untouched')
  }
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), before, 'Object.prototype is unchanged')
  // A hostile name alongside a valid one leaves the valid binding intact, and a
  // duplicate hostile name folds to a single diagnostic at the surviving value.
  const mixed = noiseStep('noise(__proto__: 5, scaleX: 2)')
  assert.equal(mixed.step.args.scaleX, 2)
  assert.deepEqual(mixed.result.diagnostics.map((d) => [d.code, d.location.column]), [['S001', 18]])
  const dup = noiseStep('noise(__proto__: 5, __proto__: 6)')
  assert.equal(dup.result.diagnostics.length, 1, 'the duplicate folds like any other keyword')
  assert.deepEqual(dup.result.diagnostics[0].location, { line: 3, column: 32 })
})

test('_skip is a meta-argument: never unknown, always boolean, last-wins', () => {
  // `_skip` is consumed by the sweep itself, so it never earns an S001 even when the
  // value is not a boolean — it degrades to false instead of binding the literal.
  const str = noiseStep('noise(_skip: "yes", scaleX: 2)')
  assert.deepEqual(str.result.diagnostics, [])
  assert.equal(str.step.args._skip, false)
  assert.equal(str.step.args.scaleX, 2, 'the sibling keyword still binds')
  const num = noiseStep('noise(_skip: 1)')
  assert.deepEqual(num.result.diagnostics, [])
  assert.equal(num.step.args._skip, false)
  const bw = noiseStep('noise(_skip: true, _skip: false)')
  assert.deepEqual(bw.result.diagnostics, [])
  assert.equal(bw.step.args._skip, false, 'last duplicate wins here too')
  assert.equal(noiseStep('noise(_skip: true)').step.args._skip, true)
})

test('positional arity is bounded by the declared parameter count', () => {
  const atLimit = 'noise(1,2,3,4,5,6,7,8,9,10,11,12,13)'
  const exact = noiseStep(atLimit)
  assert.deepEqual(exact.result.diagnostics, [], '13 positionals fill every parameter')
  assert.equal(exact.step.args.type, 1)
  assert.equal(exact.step.args.hueRotation, 12)
  assert.equal(exact.step.args.hueRange, 13)
  // The 14th positional is the first excess one: S009 points at it (col 37) and the
  // first 13 still bind rather than the whole call being discarded.
  const over = noiseStep('noise(1,2,3,4,5,6,7,8,9,10,11,12,13,14)')
  assert.equal(over.result.diagnostics.length, 1)
  assert.equal(over.result.diagnostics[0].code, 'S009')
  assert.deepEqual(over.result.diagnostics[0].location, { line: 3, column: 37 })
  assert.equal(over.step.args.hueRange, 13, 'the in-range positionals keep their bindings')
})

test('diagnostics and bindings do not leak between compiles', () => {
  // Each compile gets its own args object, so a call that clamps cannot poison the
  // defaults of the next one, and repeated compiles are structurally identical.
  const bad = noiseStep('noise(scaleX: 0)')
  const clean = noiseStep('noise()')
  assert.equal(bad.step.args.scaleX, 1)
  assert.equal(clean.step.args.scaleX, 75, 'default restored in an independent args object')
  assert.notEqual(bad.step.args, clean.step.args)
  assert.deepEqual(clean.result.diagnostics, [])
  const again = noiseStep('noise(scaleX: 0)')
  assert.notEqual(again.step.args, bad.step.args)
  assert.deepEqual(again.step.args, bad.step.args)
  assert.deepEqual(again.result.diagnostics.map((d) => d.code), ['S002'])
})

test('valid mixed calls keep their exact bindings, and the mix stays lexically exclusive', () => {
  const midi = (call) => noiseStep(`noise(scaleX: ${call})`).step.args.scaleX
  // midi(): positionals fill the remaining unbound names in declaration order.
  const plain = midi('midi(2, 1)')
  assert.equal(plain.type, 'Midi')
  assert.equal(plain.channel, 2)
  assert.equal(plain.mode, 1)
  const mixed = midi('midi(2, mode: 1, 0.5)')
  assert.equal(mixed.channel, 2)
  assert.equal(mixed.mode, 1)
  assert.equal(mixed.min, 0.5, 'trailing positional lands past the bound keyword')
  assert.notEqual(mixed.min, plain.min, 'the trailing positional, not a default, set min')
  const audio = midi('audio(1, band: 2)')
  assert.equal(audio.type, 'Audio')
  assert.equal(audio.band, 2, 'explicit keyword wins for band')
  assert.equal(audio.min, 1, 'the positional skips the bound name and lands on min')
  // Outside the special forms the mix is still rejected, never partly applied.
  assert.equal(parseError('noise(1, scaleX: 2)').diagnostic.code, 'P007')
  assert.equal(parseError('noise(scaleX: 1, 2)').diagnostic.code, 'P007')
})
