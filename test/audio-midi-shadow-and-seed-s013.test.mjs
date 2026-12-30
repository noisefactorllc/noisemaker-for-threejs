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

test('audio() band rejects non-integral values, not just out-of-range ones', { skip }, async () => {
  // Out-of-range integers are covered above; these are the values that would slip through a
  // `band < 0 || band > 4` guard alone because they sat inside the numeric window.
  for (const bad of ['1.5', '4.5', '-0.5', '4 + 0.5', 'Math.PI']) {
    const found = await diagnostics(`noise(scaleX: audio(${bad})).write(o0)`)
    assert.ok(
      found.some((d) => d.startsWith('S002:') && d.includes('audio() band must resolve to an integer from 0 to 4')),
      `audio(${bad}) must be S002 for the fractional part, got ${JSON.stringify(found)}`
    )
    assert.ok(!found.some((d) => d.startsWith('S013:')), `audio(${bad}) must not be S013, got ${JSON.stringify(found)}`)
  }
  // Integral floats and folded arithmetic are still accepted, so the check is on the value.
  assert.equal((await scaleX('noise(scaleX: audio(2.0)).write(o0)')).band, 2, 'audio(2.0) is band 2')
  assert.equal((await scaleX('noise(scaleX: audio(4 * 1)).write(o0)')).band, 4, 'audio(4 * 1) is band 4')
  const folded = await diagnostics('noise(scaleX: audio(5 * 1)).write(o0)')
  assert.ok(folded.some((d) => d.startsWith('S002:') && d.includes('(got 5)')), `audio(5 * 1) must name 5, got ${JSON.stringify(folded)}`)
})

test('audio() band bound follows a let value instead of being skipped', { skip }, async () => {
  // The keyword lookup bypasses the `let`, so a numeric binding must still be range-checked.
  assert.equal((await scaleX('let b = 4', 'noise(scaleX: audio(b)).write(o0)')).band, 4, 'let b = 4 gives band 4')
  assert.deepEqual(await diagnostics('let b = 4', 'noise(scaleX: audio(b)).write(o0)'), [], 'let b = 4 is clean')
  const found = await diagnostics('let b = 5', 'noise(scaleX: audio(b)).write(o0)')
  assert.ok(found.some((d) => d.startsWith('S002:') && d.includes('(got 5)')), `let b = 5 must be S002, got ${JSON.stringify(found)}`)
})

test('midi() channel rejects fractional and non-finite values', { skip }, async () => {
  // 0 and 17 are covered above; these are the non-integer shapes that a pure range check misses.
  const integer = await diagnostics('noise(scaleX: midi(channel: 1.5, mode: velocity)).write(o0)')
  assert.ok(integer.some((d) => d.startsWith('S002:') && d.includes("channel must be an integer: '1.5'")), `channel 1.5 must be S002, got ${JSON.stringify(integer)}`)
  assert.ok(integer.some((d) => d.startsWith('S002:') && d.includes("'0.5'") === false), 'channel 1.5 must not report 0.5')

  const infinite = await diagnostics('noise(scaleX: midi(channel: 1 / 0, mode: velocity)).write(o0)')
  assert.ok(infinite.some((d) => d.startsWith('S002:') && d.includes("channel must resolve to a finite number: 'Infinity'")), `channel 1/0 must be S002 finite, got ${JSON.stringify(infinite)}`)

  // A folded expression is checked on its value: 32 / 2 is 16, 16 + 1 is past the bound.
  assert.equal((await scaleX('noise(scaleX: midi(channel: 32 / 2, mode: velocity)).write(o0)')).channel, 16, '32 / 2 is channel 16')
  const beyond = await diagnostics('noise(scaleX: midi(channel: 16 + 1, mode: velocity)).write(o0)')
  assert.ok(beyond.some((d) => d.startsWith('S002:') && d.includes('channel must be at most 16 (got 17)')), `channel 17 must be S002, got ${JSON.stringify(beyond)}`)
  // A float mode value is rejected on the enum lookup, not on the integer bound.
  const mode = await diagnostics('noise(scaleX: midi(channel: 1, mode: 10.5)).write(o0)')
  assert.ok(mode.some((d) => d.startsWith('S002:') && d.includes("mode must resolve to a supported enum value: '10.5'")), `mode 10.5 must be S002, got ${JSON.stringify(mode)}`)
})

test('midi() cc, cc14 and nrpn parameter bounds are inclusive at both ends', { skip }, async () => {
  // Every bound is two-sided: check the last accepted and the first rejected value of each mode.
  // `mode: cc14` still reads its parameter number from `cc:`; that is the only accepted key.
  const bounds = [
    ['cc', 'cc', 0, 'cc must be at least 0 (got -1)', -1],
    ['cc', 'cc', 127, 'cc must be at most 127 (got 128)', 128],
    ['cc14', 'cc', 31, 'cc must be at most 31 (got 32)', 32],
    ['nrpn', 'nrpn', 16382, 'nrpn must be at most 16382 (got 16383)', 16383],
  ]
  for (const [mode, key, ok, message, bad] of bounds) {
    const good = await scaleX(`noise(scaleX: midi(channel: 1, mode: ${mode}, ${key}: ${ok})).write(o0)`)
    assert.equal(good[key], ok, `${mode}: ${key} ${ok} must reach the pass`)
    assert.deepEqual(await diagnostics(`noise(scaleX: midi(channel: 1, mode: ${mode}, ${key}: ${ok})).write(o0)`), [], `${mode}: ${ok} is clean`)
    const found = await diagnostics(`noise(scaleX: midi(channel: 1, mode: ${mode}, ${key}: ${bad})).write(o0)`)
    assert.ok(found.some((d) => d.startsWith('S002:') && d.includes(message)), `${mode}: ${bad} must be S002, got ${JSON.stringify(found)}`)
    assert.ok(!found.some((d) => d.startsWith('S013:')), `${mode}: ${bad} must not be S013, got ${JSON.stringify(found)}`)
  }
  // `cc14:` is not a parameter name; only `cc:` is, whatever the mode.
  await assert.rejects(
    async () => diagnostics('noise(scaleX: midi(channel: 1, mode: cc14, cc14: 1)).write(o0)'),
    /midi\(\) unknown parameter 'cc14'/,
    'cc14: must be rejected as an unknown key'
  )
  // A string parameter number is a hard error, not a keyword or a parsed number.
  const str = await diagnostics('noise(scaleX: midi(channel: 1, mode: cc, cc: "64")).write(o0)')
  assert.ok(str.some((d) => d.startsWith('S001:') && d.includes("String literal not allowed for midi() cc: '64'")), `cc: "64" must be S001, got ${JSON.stringify(str)}`)
})

test('midi() zone is exclusive with channel and bounded to 0..1', { skip }, async () => {
  for (const zone of ['0', '1']) {
    const node = await scaleX(`noise(scaleX: midi(zone: ${zone}, mode: velocity)).write(o0)`)
    assert.equal(node.type, 'Midi', `midi(zone: ${zone}) is a Midi node`)
    assert.equal(node.zone, Number(zone), `midi(zone: ${zone}) keeps zone ${zone}`)
    assert.deepEqual(await diagnostics(`noise(scaleX: midi(zone: ${zone}, mode: velocity)).write(o0)`), [], `zone ${zone} is clean`)
  }
  for (const bad of ['2', '-1', '1.5']) {
    const found = await diagnostics(`noise(scaleX: midi(zone: ${bad}, mode: velocity)).write(o0)`)
    assert.ok(found.some((d) => d.startsWith('S002:') && d.includes('midi() zone must resolve to a supported enum value')), `zone ${bad} must be S002, got ${JSON.stringify(found)}`)
  }
  // Supplying both addresses is a parse error (P003), not a silent preference for one.
  await assert.rejects(
    async () => diagnostics('noise(scaleX: midi(channel: 1, zone: 0, mode: velocity)).write(o0)'),
    (err) => /channel' and 'zone' are mutually exclusive/.test(err.message) && err.diagnostic?.code === 'P003',
    'channel + zone must be P003'
  )
  // No address at all is also a parse error, not a defaulted channel 1.
  await assert.rejects(
    async () => diagnostics('noise(scaleX: midi()).write(o0)'),
    /requires 'channel' or 'zone' argument/,
    'midi() with no address must be rejected'
  )
  // An unknown keyword is named in the error rather than ignored.
  await assert.rejects(
    async () => diagnostics('noise(scaleX: midi(channel: 1, mode: velocity, foo: 2)).write(o0)'),
    /midi\(\) unknown parameter 'foo'/,
    'an unknown midi() key must be rejected'
  )
})

test('audio() positional arity: trailing comma ok, empty slot is a parse error', { skip }, async () => {
  // A trailing comma is legal and must not shift the band.
  const trailing = await scaleX('noise(scaleX: audio(low,)).write(o0)')
  assert.equal(trailing.band, 0, 'audio(low,) is band 0')
  assert.deepEqual(await diagnostics('noise(scaleX: audio(low,)).write(o0)'), [], 'audio(low,) is clean')
  // The schema is audio(band, min, max), so three positionals are in range, not an arity error.
  const full = await scaleX('noise(scaleX: audio(1, 2, 3)).write(o0)')
  assert.equal(full.type, 'Audio')
  assert.equal(full.band, 1, 'audio(1, 2, 3) keeps band 1')
  // An empty positional slot between commas is malformed, not skipped.
  await assert.rejects(
    async () => diagnostics('noise(scaleX: audio(low,,)).write(o0)'),
    (err) => err.diagnostic?.code === 'P001',
    'audio(low,,) must be P001'
  )
})

test('audio() min/max must name a known automation source', { skip }, async () => {
  // `high` is a band keyword, not an automation source, so it must be reported by name
  // rather than compiled into a silent default min.
  const found = await diagnostics('noise(scaleX: audio(low, high)).write(o0)')
  assert.ok(
    found.some((d) => d.startsWith('S003:') && d.includes("Undefined automation source 'high' for audio() min")),
    `audio(low, high) must be S003 naming high, got ${JSON.stringify(found)}`
  )
  assert.ok(!found.some((d) => d.startsWith('S013:')), `audio(low, high) must not be S013, got ${JSON.stringify(found)}`)
})

test('midi() zone keywords resolve and stay case-sensitive', { skip }, async () => {
  for (const [zone, value] of [['lower', 0], ['upper', 1]]) {
    const node = await scaleX(`noise(scaleX: midi(zone: ${zone}, mode: velocity)).write(o0)`)
    assert.equal(node.type, 'Midi', `midi(zone: ${zone}) is a Midi node`)
    assert.equal(node.zone, value, `zone ${zone} keeps value ${value}`)
    assert.deepEqual(await diagnostics(`noise(scaleX: midi(zone: ${zone}, mode: velocity)).write(o0)`), [], `zone ${zone} is clean`)
  }
  // The rejection lists the accepted spellings, so a misspelling stays actionable.
  const upper = await diagnostics('noise(scaleX: midi(zone: LOW, mode: velocity)).write(o0)')
  assert.ok(
    upper.some((d) => d.startsWith('S002:') && d.includes("'LOW'") && d.includes('Valid values: lower, upper')),
    `zone LOW must be S002 listing the valid zones, got ${JSON.stringify(upper)}`
  )
})

test('midi() mode 0 and the nrpn lower bound are both inclusive', { skip }, async () => {
  // Mode is the 0..10 enum; 0 is the first member and must not read as "absent".
  const first = await scaleX('noise(scaleX: midi(channel: 1, mode: 0)).write(o0)')
  assert.equal(first.type, 'Midi')
  assert.equal(first.mode, 0, 'mode 0 keeps value 0')
  assert.deepEqual(await diagnostics('noise(scaleX: midi(channel: 1, mode: 0)).write(o0)'), [], 'mode 0 is clean')

  // nrpn is bounded 0..16382; the upper end is covered above, so check the lower one.
  const zero = await scaleX('noise(scaleX: midi(channel: 1, mode: nrpn, nrpn: 0)).write(o0)')
  assert.equal(zero.nrpn, 0, 'nrpn 0 is the first valid parameter number')
  assert.deepEqual(await diagnostics('noise(scaleX: midi(channel: 1, mode: nrpn, nrpn: 0)).write(o0)'), [], 'nrpn 0 is clean')
  const under = await diagnostics('noise(scaleX: midi(channel: 1, mode: nrpn, nrpn: -1)).write(o0)')
  assert.ok(
    under.some((d) => d.startsWith('S002:') && d.includes('nrpn must be at least 0 (got -1)')),
    `nrpn -1 must be S002, got ${JSON.stringify(under)}`
  )
  // mode -1 is outside the enum and must be reported on the lookup, not defaulted.
  const negative = await diagnostics('noise(scaleX: midi(channel: 1, mode: -1)).write(o0)')
  assert.ok(
    negative.some((d) => d.startsWith('S002:') && d.includes("mode must resolve to a supported enum value: '-1'")),
    `mode -1 must be S002, got ${JSON.stringify(negative)}`
  )
})

test('_seed: folded arithmetic is judged on its value, not its spelling', { skip }, async () => {
  const { core } = await boot()
  const seeded = (body) => core.compileGraph(['search synth', 'seed 7', body, 'render(o0)'].join('\n')).passes[0].uniforms.seed
  // 2 / 2 folds to 1 and 0.0 to 0, so each pair must seed identically.
  assert.equal(seeded(['noise(_seed: 2 / 2).write(o0)']), seeded(['noise(_seed: 1).write(o0)']), '2 / 2 must seed like 1')
  assert.equal(seeded(['noise(_seed: 0.0).write(o0)']), seeded(['noise(_seed: 0).write(o0)']), '0.0 must seed like 0')
  assert.deepEqual(await diagnostics('noise(_seed: 4294967295 * 1).write(o0)'), [], '4294967295 * 1 is in range')
  // A fold that lands off the integer grid is S012 and names the folded value.
  const half = await diagnostics('noise(_seed: 1 / 2).write(o0)')
  assert.ok(
    half.some((d) => d.startsWith('S012:') && d.includes("'0.5'")),
    `_seed: 1 / 2 must be S012 naming 0.5, got ${JSON.stringify(half)}`
  )
  // Exactly one past the upper bound, written as a fold, is still rejected.
  const over = await diagnostics('noise(_seed: 4294967295 + 1).write(o0)')
  assert.ok(
    over.some((d) => d.startsWith('S012:') && d.includes("'4294967296'")),
    `_seed: 4294967295 + 1 must be S012, got ${JSON.stringify(over)}`
  )
})

test('graph compilation fails with a structured error carrying the diagnostic', { skip }, async () => {
  const { core } = await boot()
  // compile() returns diagnostics; compileGraph() must reject, and the rejection must still
  // carry the same S012 so a caller can report it without a second compile pass.
  await assert.rejects(
    async () => core.compileGraph(program('noise(_seed: 3.5).write(o0)')),
    (err) => {
      assert.equal(err.code, 'ERR_COMPILATION_FAILED', 'the failure is tagged ERR_COMPILATION_FAILED')
      assert.ok(Array.isArray(err.diagnostics), 'the failure carries a diagnostics array')
      assert.ok(
        err.diagnostics.some((d) => d.code === 'S012' && d.message.includes('_seed must be a whole number')),
        `the failure must carry S012, got ${JSON.stringify(err.diagnostics)}`
      )
      assert.equal(err.diagnostics[0].severity, 'error', 'the carried diagnostic is severity error')
      return true
    },
    '_seed: 3.5 must make compileGraph throw'
  )
})
