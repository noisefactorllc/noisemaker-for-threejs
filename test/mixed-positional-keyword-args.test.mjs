import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// 2.x mixed positional + keyword argument contract, driven through the shipped export-kit engine
// (booted like test/audio-midi-shadow-and-seed-s013.test.mjs).
//
// The contract, as the stable compiler implements it:
//   * ordinary effect calls reject mixing outright (P007 "Cannot mix positional and keyword
//     arguments") — see test/stable-source.test.mjs "experimental grammar ... absent from the
//     stable compiler";
//   * the special forms `midi()` / `audio()` (and `use()` for its part operand) accept a mix:
//     kwargs bind first, then each positional binds to the next still-unbound parameter in
//     declaration order, and an explicit kwarg always wins over a positional that would land on
//     the same name;
//   * unknown names and positional overflow are rejected (P003 / P007).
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
  for (const [ns, eff] of [['synth', 'noise'], ['synth', 'cell']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = { core }
  return engine
}

// Compile `noise(scaleX: <expr>)` and return the value node bound to scaleX by the first step.
async function scaleX(expr) {
  const { core } = await boot()
  const result = core.compile(`search synth\nnoise(scaleX: ${expr}).write(o0)\nrender(o0)`)
  assert.deepEqual(result.diagnostics, [], `no diagnostics for ${expr}`)
  const plan = result.plans[0]
  const step = plan.chain.find((s) => s.op === 'synth.noise')
  assert.ok(step, 'noise step present')
  return step.args.scaleX
}

const signal = (node, kind) => {
  assert.equal(node.type, kind, `${kind} signal`)
  return node
}

test('midi(): positionals bind sequentially to the remaining unbound parameters', { skip }, async () => {
  // Baseline: two positionals fill channel then mode; min keeps its default of 0.
  const plain = signal(await scaleX('midi(2, 1)'), 'Midi')
  assert.equal(plain.channel, 2)
  assert.equal(plain.mode, 1)
  assert.equal(plain.min, 0)

  // Keyword on mode pushes positional 1 past it, onto min. min/max are clamp01 (reference
  // §6.12 / H15), so the probe value stays inside [0,1] and equals what it binds.
  const skipped = signal(await scaleX('midi(2, mode: 1, 0.5)'), 'Midi')
  assert.equal(skipped.channel, 2)
  assert.equal(skipped.mode, 1)
  assert.equal(skipped.min, 0.5)

  // Non-vacuity: the same call without the trailing positional keeps min at 0, so the 0.5 above
  // is bound by the third positional, not by a default or by a uniform union.
  const noTail = signal(await scaleX('midi(2, mode: 1)'), 'Midi')
  assert.equal(noTail.min, 0)
  assert.notEqual(noTail.min, skipped.min)

  // Out-of-range positionals land on the same name and are then clamped, not re-bound:
  // midi(2, mode: 1, 3) puts 3 on min, and min resolves to clamp01(3) === 1.
  const clamped = signal(await scaleX('midi(2, mode: 1, 3)'), 'Midi')
  assert.equal(clamped.min, 1, 'third positional bound min before clamping')

  // Keyword first, positional after it: the positional still fills the first unbound name.
  const reversed = signal(await scaleX('midi(mode: 1, 7)'), 'Midi')
  assert.equal(reversed.channel, 7)
  assert.equal(reversed.mode, 1)
})

test('midi(): an explicit keyword keeps its value against a positional for the same name', { skip }, async () => {
  const overridden = signal(await scaleX('midi(2, channel: 5)'), 'Midi')
  assert.equal(overridden.channel, 5, 'kwarg wins over the positional channel')
  assert.equal(overridden.mode, 2, 'the displaced positional lands on the next unbound name')
  const control = signal(await scaleX('midi(2)'), 'Midi')
  assert.equal(control.channel, 2)
  assert.equal(control.mode, 4, 'default midiMode.velocity survives when nothing binds mode')
})

test('audio(): mixed binding follows the same sequential rule', { skip }, async () => {
  const plain = signal(await scaleX('audio(1, 0.5)'), 'Audio')
  assert.equal(plain.band, 1)
  assert.equal(plain.min, 0.5)
  assert.equal(plain.max, 1, 'max keeps its default')

  const kwBand = signal(await scaleX('audio(1, band: 2)'), 'Audio')
  assert.equal(kwBand.band, 2, 'kwarg wins for band')
  assert.equal(kwBand.min, 1, 'positional 1 skips the bound band and lands on min')

  const kwMin = signal(await scaleX('audio(1, 0.5, min: 0)'), 'Audio')
  assert.equal(kwMin.band, 1)
  assert.equal(kwMin.min, 0)
  assert.equal(kwMin.max, 0.5, 'second positional skips the bound min and lands on max')
})

test('midi(): positional-only and keyword-only forms agree with the mixed form', { skip }, async () => {
  const positional = signal(await scaleX('midi(2, 1, 0.5)'), 'Midi')
  const keyword = signal(await scaleX('midi(channel: 2, mode: 1, min: 0.5)'), 'Midi')
  assert.equal(positional.channel, keyword.channel)
  assert.equal(positional.mode, keyword.mode)
  assert.equal(positional.min, keyword.min)
  assert.equal(positional.sensitivity, keyword.sensitivity)
})

test('use(): part positional plus kwargs bind at chain head and after a dot', { skip }, async () => {
  const { core } = await boot()
  const part = 'search synth\npart p {\n cell(scale: 60)\n}\n'
  const stepsOf = (dsl) => {
    const result = core.compile(dsl)
    assert.deepEqual(result.diagnostics, [], 'clean compile')
    return result.plans[0].chain
  }

  const head = stepsOf(`${part}use(p, _seed: 12).write(o0)\nrender(o0)`)
  const headCell = head.find((s) => s.op === 'synth.cell')
  assert.ok(headCell, 'part body inlined at head')
  assert.notEqual(headCell.args.seed, 1, '_seed kwarg reached the part effect')

  const dot = stepsOf(`${part}cell().use(p, _seed: 12).write(o0)\nrender(o0)`)
  const cells = dot.filter((s) => s.op === 'synth.cell')
  assert.equal(cells.length, 2, 'starter plus the dot-applied part')
  assert.equal(cells[0].args.seed, 1, 'leading cell untouched')
  assert.equal(headCell.args.seed, cells[1].args.seed, 'same seed head and after a dot')

  // Non-vacuity: a different literal seed compiles to a different value.
  const other = stepsOf(`${part}use(p, _seed: 13).write(o0)\nrender(o0)`).find((s) => s.op === 'synth.cell')
  assert.notEqual(other.args.seed, headCell.args.seed)
})

test('mixed midi()/audio() bind identically after a dot as at the chain head', { skip }, async () => {
  const { core } = await boot()
  const bound = (expr, dot) => {
    const head = dot ? 'cell(scale: 50).' : ''
    const result = core.compile(`search synth\n${head}noise(scaleX: ${expr}).write(o0)\nrender(o0)`)
    assert.deepEqual(result.diagnostics, [], `no diagnostics for ${expr}`)
    const step = result.plans[0].chain.find((s) => s.op === 'synth.noise')
    assert.ok(step, `noise step present for ${expr}`)
    const { type, channel, band, mode, min, max, sensitivity } = step.args.scaleX
    return { type, channel, band, mode, min, max, sensitivity }
  }

  const cases = [
    ['midi(2, 1)', 'Midi'],
    ['midi(2, mode: 1, 0.5)', 'Midi'],
    ['midi(2, channel: 5)', 'Midi'],
    ['midi(mode: 1, 7)', 'Midi'],
    ['audio(1, 0.5, min: 0)', 'Audio'],
    ['audio(1, band: 2)', 'Audio'],
  ]
  for (const [expr, kind] of cases) {
    const head = bound(expr, false)
    const dot = bound(expr, true)
    assert.equal(head.type, kind, `${expr} type at head`)
    assert.equal(dot.type, kind, `${expr} type after a dot`)
    assert.deepEqual(dot, head, `${expr}: dot binding equals head binding`)
  }

  // Non-vacuity: the dot path is really reading the probed call, not the leading cell — the
  // four probes below must still differ from each other.
  const distinct = new Set([
    JSON.stringify(bound('midi(2, 1)', true)),
    JSON.stringify(bound('midi(2, mode: 1, 0.5)', true)),
    JSON.stringify(bound('midi(2, channel: 5)', true)),
    JSON.stringify(bound('audio(1, band: 2)', true)),
  ])
  assert.equal(distinct.size, 4, 'each probe binds a distinct tree')
  assert.notDeepEqual(bound('midi(2, channel: 5)', true), bound('midi(2, 5)', true),
    'kwarg channel displaces the positional instead of duplicating it')
  assert.equal(bound('midi(2, 5)', true).channel, 2, 'positional form keeps channel from positional 2')
})

test('duplicate keyword: the last binding wins and unparse keeps one keyword', { skip }, async () => {
  // Documented stable behaviour: duplicate names are folded, not rejected, and the last one wins.
  const { core } = await boot()
  const dup = signal(await scaleX('midi(2, max: 0.4, max: 0.75)'), 'Midi')
  assert.equal(dup.max, 0.75, 'last duplicate binds')
  const single = signal(await scaleX('midi(2, max: 0.75)'), 'Midi')
  assert.equal(dup.max, single.max, 'duplicate folds to the same tree as a single kwarg')
  assert.notEqual(dup.max, signal(await scaleX('midi(2, max: 0.4)'), 'Midi').max, 'first duplicate dropped')

  // Unparse of the folded call prints the surviving keyword once.
  const printed = core.unparse(core.compile(`search synth\nnoise(scaleX: midi(2, max: 0.4, max: 0.75)).write(o0)\nrender(o0)`))
  assert.equal((printed.match(/max:/g) ?? []).length, 1, 'one max keyword after folding')
  assert.match(printed, /max: 0\.75/)
})

test('unknown names and positional overflow are rejected, never silently bound', { skip }, async () => {
  const { core } = await boot()
  const wrap = (expr) => `search synth\nnoise(scaleX: ${expr}).write(o0)\nrender(o0)`
  for (const [expr, code, pattern] of [
    ['midi(2, nope: 1)', 'P003', /midi\(\) unknown parameter 'nope'/],
    ['midi(1, 2, 3, 4, 5, 6)', 'P003', /keyword-only/],
    ['audio(1, 2, 3, 4)', 'P003', /keyword-only/],
  ]) {
    assert.throws(
      () => core.compile(wrap(expr)),
      (err) => {
        assert.equal(err.diagnostic?.code, code, `${expr} code`)
        assert.match(err.message, pattern, `${expr} message`)
        return true
      }
    )
  }
  // Ordinary effect calls still refuse a mix outright.
  for (const source of [
    'search synth\nnoise(1, scaleX: 2).write(o0)',
    'search synth\nnoise(scaleX: 1, 2).write(o0)',
    'search synth\npart p {\n cell(scale: 60)\n}\nuse(p, 1, _seed: 12).write(o0)'
  ]) {
    assert.throws(() => core.compile(source), /Cannot mix positional and keyword|takes one part/)
  }
})
