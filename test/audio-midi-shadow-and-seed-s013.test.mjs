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
  // A non-random, folded expression is not a random call either.
  const expr = await diagnostics('noise(_seed: 2 + 0).write(o0)')
  assert.deepEqual(expr, [], `a folded numeric expression must not be diagnosed, got ${JSON.stringify(expr)}`)
})

// `_seed:` classification is decided by the expression, not by where a value came from:
// `_seed: s` is rejected for not being a literal (S012), never as a random call (S013),
// even when `let s` was initialised from randInt(). This is the boundary the previous
// "let-bound values" assertion claimed to cover but never actually exercised.
test('a let-bound _seed: is S012, never S013', { skip }, async () => {
  for (const init of ['2', 'randInt(1, 5)']) {
    const found = await diagnostics(`let s = ${init}`, 'noise(_seed: s).write(o0)')
    assert.ok(found.some((d) => d.startsWith('S012:')), `let s = ${init}; _seed: s must be S012, got ${JSON.stringify(found)}`)
    assert.ok(
      !found.some((d) => d.startsWith('S013:')),
      `let s = ${init}; _seed: s must not be reported as a random call, got ${JSON.stringify(found)}`
    )
  }
})

test('_seed: 0 is applied, not treated as absent', { skip }, async () => {
  const { core } = await boot()
  const seeded = (body) => core.compileGraph(['search synth', 'seed 7', body, 'render(o0)'].join('\n')).passes[0].uniforms.seed
  // A falsy seed must still reach the pass: `seed 7` + `_seed: 0` queues draw 87 (86), while
  // omitting `_seed:` keeps the automatically derived seed (8). A `if (!seed)` style guard
  // would collapse both onto 8 and this pair would stop differing.
  const zero = seeded(['noise(_seed: 0).write(o0)'])
  const none = seeded(['noise().write(o0)'])
  assert.equal(zero, 86, '_seed: 0 must seed the pass')
  assert.notEqual(zero, none, '_seed: 0 must differ from an absent _seed:')
  assert.equal(seeded(['noise(_seed: -0).write(o0)']), zero, '-0 must seed exactly like 0')
  assert.equal(seeded(['noise(_seed: 4294967295).write(o0)']), 17, '4294967295 is the last valid _seed')
})

test('_seed: whole-number boundaries and type rejections are S012', { skip }, async () => {
  for (const bad of ['4294967296', '-1', '3.5', 'true', '"7"']) {
    const found = await diagnostics(`noise(_seed: ${bad}).write(o0)`)
    assert.ok(
      found.some((d) => d.startsWith('S012:') && d.includes('_seed must be a whole number from 0 to 4294967295')),
      `_seed: ${bad} must be S012, got ${JSON.stringify(found)}`
    )
    assert.ok(!found.some((d) => d.startsWith('S013:')), `_seed: ${bad} must not be S013, got ${JSON.stringify(found)}`)
  }
  // Exactly one past the upper bound is rejected; the bound itself is not.
  assert.deepEqual(await diagnostics('noise(_seed: 4294967295).write(o0)'), [], 'upper bound is accepted')
})

test('random calls nested anywhere inside _seed: are still S013', { skip }, async () => {
  const cases = {
    'parenthesised randInt': ['noise(_seed: (randInt(1, 5))).write(o0)'],
    'randInt inside arithmetic': ['noise(_seed: randInt(1, 5) * -1).write(o0)'],
    'randInt in a use _seed: expression': ['part p { noise() }', 'use(p, _seed: 1 + randInt(1, 5)).write(o0)'],
    'rand() in a use _seed:': ['part p { noise() }', 'use(p, _seed: rand()).write(o0)'],
    'pick() in a use _seed:': ['part p { noise() }', 'use(p, _seed: pick(1, 2)).write(o0)'],
  }
  for (const [label, body] of Object.entries(cases)) {
    const found = await diagnostics(...body)
    assert.ok(
      found.some((d) => d.startsWith('S013:') && d.includes('A random call cannot set _seed')),
      `${label} must be S013, got ${JSON.stringify(found)}`
    )
  }
  // A float-valued call is not a random-integer call: S012, not S013.
  for (const body of [['noise(_seed: randFloat(0, 1)).write(o0)'], ['part p { noise() }', 'use(p, _seed: randFloat(0, 1)).write(o0)']]) {
    const found = await diagnostics(...body)
    assert.ok(found.some((d) => d.startsWith('S012:')), `randFloat in _seed: must be S012, got ${JSON.stringify(found)}`)
    assert.ok(!found.some((d) => d.startsWith('S013:')), `randFloat in _seed: must not be S013, got ${JSON.stringify(found)}`)
  }
  // A random call in any other slot stays legal; S013 is scoped to _seed:.
  assert.deepEqual(await diagnostics('noise(scaleX: randInt(1, 5)).write(o0)'), [], 'scaleX: randInt is legal')
})

test('audio() band 4 (raw) is a keyword and the band upper bound', { skip }, async () => {
  const raw = await scaleX('noise(scaleX: audio(raw)).write(o0)')
  assert.equal(raw.type, 'Audio')
  assert.equal(raw.band, 4, 'raw is band 4, the last audio() band')

  // A same-named let, numeric or string, must not displace it.
  const numeric = await scaleX('let raw = 99', 'noise(scaleX: audio(raw)).write(o0)')
  assert.equal(numeric.band, 4, 'let raw = 99 must not shadow audio(raw)')
  const str = await scaleX('let raw = "low"', 'noise(scaleX: audio(raw)).write(o0)')
  assert.equal(str.band, 4, 'let raw = "low" must not shadow audio(raw)')

  // Bound: a numeric band is accepted at 0..4 and rejected outside it.
  assert.equal((await scaleX('noise(scaleX: audio(4)).write(o0)')).band, 4, 'audio(4) is valid')
  assert.deepEqual(await diagnostics('noise(scaleX: audio(4)).write(o0)'), [], 'audio(4) is clean')
  for (const bad of ['5', '-1']) {
    const found = await diagnostics(`noise(scaleX: audio(${bad})).write(o0)`)
    assert.ok(
      found.some((d) => d.startsWith('S002:') && d.includes('audio() band must resolve to an integer from 0 to 4')),
      `audio(${bad}) must be S002, got ${JSON.stringify(found)}`
    )
  }
})

test('audio() band lookup is case-sensitive and rejects string literals', { skip }, async () => {
  // `LOW` is not the `low` keyword: it must be reported, not silently read as band 0.
  const upper = await diagnostics('noise(scaleX: audio(LOW)).write(o0)')
  assert.ok(
    upper.some((d) => d.startsWith('S002:') && d.includes("got undefined): 'LOW'")),
    `audio(LOW) must be S002 naming LOW, got ${JSON.stringify(upper)}`
  )
  assert.ok(!upper.some((d) => d.startsWith('S001:')), `audio(LOW) is an identifier, not a string, got ${JSON.stringify(upper)}`)
  // A quoted band name is a hard error, not a keyword lookup.
  const quoted = await diagnostics('noise(scaleX: audio("low")).write(o0)')
  assert.ok(quoted.some((d) => d.startsWith('S001:')), `audio("low") must be S001, got ${JSON.stringify(quoted)}`)
  // No band at all is a parse error rather than a defaulted band.
  await assert.rejects(async () => diagnostics('noise(scaleX: audio()).write(o0)'), /requires 'band' argument/)
})

test('midi() mode names 5..10 are keywords and are not shadowed', { skip }, async () => {
  const modes = { cc: 5, cc14: 6, nrpn: 7, pitchBend: 8, pressure: 9, polyPressure: 10 }
  for (const [mode, value] of Object.entries(modes)) {
    const bare = await scaleX(`noise(scaleX: midi(channel: 1, mode: ${mode})).write(o0)`)
    assert.equal(bare.type, 'Midi', `midi(mode: ${mode}) compiles to a Midi node`)
    assert.equal(bare.mode, value, `midi mode ${mode} keeps value ${value} with no let in scope`)

    const shadowed = await scaleX(`let ${mode} = 0`, `noise(scaleX: midi(channel: 1, mode: ${mode})).write(o0)`)
    assert.equal(shadowed.mode, value, `let ${mode} = 0 must not shadow midi() mode ${mode}`)
  }
  // Only nrpn calls for a parameter number; the mode value itself must still be 7.
  const nrpn = await diagnostics('noise(scaleX: midi(channel: 1, mode: nrpn)).write(o0)')
  assert.ok(nrpn.every((d) => !d.startsWith('S013:')), `nrpn must not be a random-call error, got ${JSON.stringify(nrpn)}`)
  assert.ok(nrpn.some((d) => d.startsWith('S002:')), `nrpn without a parameter number must be S002, got ${JSON.stringify(nrpn)}`)

  // A let holding a string of another mode's name must not be read either.
  const str = await scaleX('let velocity = "noteChange"', 'noise(scaleX: midi(channel: 1, mode: velocity)).write(o0)')
  assert.equal(str.mode, 4, 'let velocity = "noteChange" must not change midi(mode: velocity)')
})

test('midi() mode and channel bounds, and the default mode', { skip }, async () => {
  // Mode bound: 0..10. One past the end must be reported, not silently kept.
  assert.deepEqual(await diagnostics('noise(scaleX: midi(channel: 1, mode: 10)).write(o0)'), [], 'mode 10 is valid')
  const beyond = await diagnostics('noise(scaleX: midi(channel: 1, mode: 11)).write(o0)')
  assert.ok(
    beyond.some((d) => d.startsWith('S002:') && d.includes('midi() mode must resolve to a supported enum value')),
    `mode 11 must be S002, got ${JSON.stringify(beyond)}`
  )
  // Channel bound: 1..16.
  for (const ok of ['1', '16']) {
    assert.deepEqual(await diagnostics(`noise(scaleX: midi(channel: ${ok}, mode: velocity)).write(o0)`), [], `channel ${ok} is valid`)
    assert.equal((await scaleX(`noise(scaleX: midi(channel: ${ok}, mode: velocity)).write(o0)`)).channel, Number(ok))
  }
  for (const bad of ['0', '17']) {
    const found = await diagnostics(`noise(scaleX: midi(channel: ${bad}, mode: velocity)).write(o0)`)
    assert.ok(found.some((d) => d.startsWith('S002:')), `channel ${bad} must be S002, got ${JSON.stringify(found)}`)
  }
  // Omitting mode: defaults to the velocity keyword, and does not diagnose.
  assert.deepEqual(await diagnostics('noise(scaleX: midi(channel: 1)).write(o0)'), [], 'an omitted mode is not an error')
  const dflt = await scaleX('noise(scaleX: midi(channel: 1)).write(o0)')
  assert.equal(dflt.mode, 4, 'omitted mode defaults to the velocity keyword value')
  assert.equal(dflt.mode, (await scaleX('noise(scaleX: midi(channel: 1, mode: velocity)).write(o0)')).mode)
})

test('midi() mode lookup is case-sensitive and rejects string literals', { skip }, async () => {
  const upper = await diagnostics('noise(scaleX: midi(channel: 1, mode: VELOCITY)).write(o0)')
  assert.ok(
    upper.some((d) => d.startsWith('S002:') && d.includes("'VELOCITY'")),
    `midi(mode: VELOCITY) must be S002 naming VELOCITY, got ${JSON.stringify(upper)}`
  )
  const quoted = await diagnostics('noise(scaleX: midi(channel: 1, mode: "velocity")).write(o0)')
  assert.ok(quoted.some((d) => d.startsWith('S001:')), `midi(mode: "velocity") must be S001, got ${JSON.stringify(quoted)}`)
})

test('band and mode keywords resolve inside a part body despite an outer let', { skip }, async () => {
  // The keywords are not symbol lookups, so an outer let of the same name must not reach
  // into the part body either.
  const band = await scaleX('let low = 99', 'part p { noise(scaleX: audio(low)) }', 'use(p).write(o0)')
  assert.equal(band.type, 'Audio')
  assert.equal(band.band, 0, 'an outer let low = 99 must not shadow audio(low) inside a part body')

  const mode = await scaleX('let velocity = 0', 'part p { noise(scaleX: midi(channel: 1, mode: velocity)) }', 'use(p).write(o0)')
  assert.equal(mode.type, 'Midi')
  assert.equal(mode.mode, 4, 'an outer let velocity = 0 must not shadow midi(mode: velocity) inside a part body')

  // S013 applies inside a part definition too, not only at the top level.
  const found = await diagnostics('part p { noise(_seed: randInt(1, 5)) }', 'use(p).write(o0)')
  assert.ok(
    found.some((d) => d.startsWith('S013:') && d.includes('A random call cannot set _seed')),
    `a random _seed: inside a part body must be S013, got ${JSON.stringify(found)}`
  )
})
