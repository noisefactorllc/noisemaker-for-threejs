import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Verify (2.x, engine git_hash 0bd35aa1 / pre.27): `audio()` band names and `midi()` mode
// names are keywords, not symbol lookups — so `let low = 0` / `let velocity = 0` placed in
// the same program never shadow them — and a random call in `_seed:` (e.g.
// `use(p, _seed: randInt(1, 5))`) is S013, "A random call cannot set _seed: it must be a
// literal". Driven through the shipped export-kit engine, booted like test/element-seed.test.mjs.
const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
const skip = existsSync(CORE) ? false : 'kit engine missing — run `bash vendor/fetch.sh`'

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
async function boot () {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  const { default: instance } = await import('../export-kit/engine/effects/synth/noise.js')
  await registerEffectInstance(core, 'synth', 'noise', instance, choices)
  await finalizeEnums(core, choices)
  engine = { core }
  return engine
}

const program = (...body) => ['search synth', ...body, 'render(o0)'].join('\n')

// First pass of the first chain carries `scaleX` as the compiled automation node.
async function scaleX (...body) {
  const { core } = await boot()
  const graph = core.compileGraph(program(...body))
  assert.ok(graph.passes.length >= 1, 'graph has passes')
  return graph.passes[0].uniforms.scaleX
}

async function diagnostics (...body) {
  const { core } = await boot()
  const compiled = core.compile(program(...body))
  return (compiled.diagnostics ?? []).map((d) => `${d.code}:${d.message}`)
}

test('audio() band keywords are not shadowed by let bindings', { skip }, async () => {
  const bands = { low: 0, mid: 1, high: 2, vol: 3 }
  for (const [band, value] of Object.entries(bands)) {
    const bare = await scaleX(`noise(scaleX: audio(${band})).write(o0)`)
    assert.equal(bare.type, 'Audio', `audio(${band}) compiles to an Audio node`)
    assert.equal(bare.band, value, `audio(${band}) keeps band ${value} with no let in scope`)

    // A same-named let with a contradicting numeric value must not win.
    const shadowed = await scaleX(`let ${band} = 99`, `noise(scaleX: audio(${band})).write(o0)`)
    assert.equal(shadowed.type, 'Audio')
    assert.equal(shadowed.band, value, `let ${band} = 99 must not shadow the audio() band keyword`)

    // Nor does a let of a different band name leak into another band's slot.
    const other = band === 'low' ? 'high' : 'low'
    const crossed = await scaleX(`let ${other} = ${value}`, `noise(scaleX: audio(${band})).write(o0)`)
    assert.equal(crossed.band, value, `let ${other} must not change audio(${band})`)
  }
})

test('audio() band keyword ignores a let-bound string of the same name', { skip }, async () => {
  const node = await scaleX('let low = "mid"', 'noise(scaleX: audio(low)).write(o0)')
  assert.equal(node.type, 'Audio')
  assert.equal(node.band, 0, 'audio(low) stays band 0 even when `let low` holds the string "mid"')
})

test('midi() mode keywords are not shadowed by let bindings', { skip }, async () => {
  const modes = { noteChange: 0, gateNote: 1, gateVelocity: 2, triggerNote: 3, velocity: 4 }
  for (const [mode, value] of Object.entries(modes)) {
    const bare = await scaleX(`noise(scaleX: midi(channel: 1, mode: ${mode})).write(o0)`)
    assert.equal(bare.type, 'Midi', `midi(mode: ${mode}) compiles to a Midi node`)
    assert.equal(bare.mode, value, `midi mode ${mode} keeps value ${value} with no let in scope`)

    // `let note = 9` is the shape the bug report names; a numeric let must not become the mode.
    const shadowed = await scaleX(`let note = 9`, `let ${mode} = 0`, `noise(scaleX: midi(channel: 1, mode: ${mode})).write(o0)`)
    assert.equal(shadowed.type, 'Midi')
    assert.equal(shadowed.mode, value, `let ${mode} = 0 (and let note = 9) must not shadow midi() mode`)
  }
})

test('midi() mode keyword is distinct per mode name', { skip }, async () => {
  const velocity = await scaleX('noise(scaleX: midi(channel: 1, mode: velocity)).write(o0)')
  const noteChange = await scaleX('noise(scaleX: midi(channel: 1, mode: noteChange)).write(o0)')
  assert.equal(velocity.mode, 4)
  assert.equal(noteChange.mode, 0)
  assert.notEqual(velocity.mode, noteChange.mode, 'mode names must not collapse onto one value')
})

test('random calls in _seed: report S013', { skip }, async () => {
  const onEffect = await diagnostics('noise(_seed: randInt(1, 5)).write(o0)')
  assert.ok(
    onEffect.some((d) => d.startsWith('S013:') && d.includes('A random call cannot set _seed')),
    `noise(_seed: randInt(1, 5)) must be S013, got ${JSON.stringify(onEffect)}`
  )

  const onUse = await diagnostics('part p { noise() }', 'use(p, _seed: randInt(1, 5)).write(o0)')
  assert.ok(
    onUse.some((d) => d.startsWith('S013:') && d.includes('A random call cannot set _seed')),
    `use(p, _seed: randInt(1, 5)) must be S013, got ${JSON.stringify(onUse)}`
  )

  // pick() is the other random surface; it must be rejected in _seed: the same way.
  const onPick = await diagnostics('noise(_seed: pick(1, 2, 3)).write(o0)')
  assert.ok(
    onPick.some((d) => d.startsWith('S013:') && d.includes('A random call cannot set _seed')),
    `noise(_seed: pick(1, 2, 3)) must be S013, got ${JSON.stringify(onPick)}`
  )
})

test('literal _seed: values stay clean', { skip }, async () => {
  const direct = await diagnostics('noise(_seed: 3).write(o0)')
  assert.deepEqual(direct, [], `noise(_seed: 3) must not diagnose, got ${JSON.stringify(direct)}`)
  const viaUse = await diagnostics('part p { noise() }', 'use(p, _seed: 3).write(o0)')
  assert.deepEqual(viaUse, [], `use(p, _seed: 3) must not diagnose, got ${JSON.stringify(viaUse)}`)

  // A literal _seed: is still applied: with `seed 7` it queues draw 9, which resolves to 92
  // (same expectation as test/element-seed.test.mjs), and distinct literals differ.
  const { core } = await boot()
  const seeded = (body) => core.compileGraph(['search synth', 'seed 7', ...body, 'render(o0)'].join('\n')).passes[0].uniforms.seed
  assert.equal(seeded(['noise(_seed: 9).write(o0)']), 92, '_seed literal reaches the pass')
  assert.notEqual(seeded(['noise(_seed: 3).write(o0)']), seeded(['noise(_seed: 4).write(o0)']), 'distinct _seed literals differ')
  // A non-random, resolvable expression is not a random call either.
  const expr = await diagnostics('let s = 3', 'noise(_seed: 2).write(o0)')
  assert.deepEqual(expr, [], `let-bound values must not be mistaken for random calls, got ${JSON.stringify(expr)}`)
})
