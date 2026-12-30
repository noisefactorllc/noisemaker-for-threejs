import { test } from 'node:test'
import assert from 'node:assert'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Port of upstream shaders/tests/test_reserved_choice_names.mjs (noisemaker cb22a05e..e30f09e62704:
// 29e76468) onto the PUBLISHED engine bundle. A parameter's own choice names win over the DSL's
// state values: the unparser writes choices by bare name, so `geometry: seed` and `channel: a`
// have to compile back to the choice, not to the `seed` or `a` state value. The adapter executes
// the reproducible stable bundle committed under export-kit/engine/ verbatim (as
// test/bundle-uniform-aliases.test.mjs and test/element-seed.test.mjs do), so the contract is
// pinned against those bytes (the mini-bundles register their choices/enums through the loader,
// as production does). Skips cleanly when the kit engine isn't present.
const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
const skip = existsSync(CORE) ? false : 'kit engine missing — run `bash vendor/fetch.sh`'

// Minimal DOM shim: the bundle declares a custom element at module scope.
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

// Boot the committed stable core and register exactly the two effects this file compiles
// against, mirroring vendor/engine.mjs (all 403) at a fraction of the boot cost.
let core = null
if (!skip) {
  core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [['synth', 'sacredGeometry'], ['filter', 'channel']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
}

const stepArgs = (compiled, op) => compiled.plans
  .flatMap(plan => plan.chain)
  .find(step => step.op === op).args

const geometryChoices = () => core.getEffect('synth.sacredGeometry').globals.geometry.choices

const geometryOf = source => stepArgs(core.compile(source), 'synth.sacredGeometry').geometry

test('an inline choice named `seed` selects the choice', { skip }, () => {
  const sacredGeometry = core.getEffect('synth.sacredGeometry')
  const compiled = core.compile('search synth\nsacredGeometry(geometry: seed).write(o0)\nrender(o0)')
  assert.equal(stepArgs(compiled, 'synth.sacredGeometry').geometry, sacredGeometry.globals.geometry.choices.seed)
})

test('an enum member named `a` selects the member', { skip }, () => {
  // The published bundle resolves `channel: a` through its merged enum registry; 3 pins the
  // channel enum's alpha member (upstream std_enums: channel.a = 3).
  const compiled = core.compile('search synth, filter\nsacredGeometry().channel(channel: a).write(o0)\nrender(o0)')
  assert.equal(stepArgs(compiled, 'filter.channel').channel, 3)
})

test('the unparsed program compiles back to the same choices', { skip }, () => {
  const source = 'search synth, filter\nsacredGeometry(geometry: seed).channel(channel: a).write(o0)\nrender(o0)'
  const again = core.compile(core.unparse(core.compile(source), {}, {}))
  const sacredGeometry = core.getEffect('synth.sacredGeometry')
  assert.equal(stepArgs(again, 'synth.sacredGeometry').geometry, sacredGeometry.globals.geometry.choices.seed)
  assert.equal(stepArgs(again, 'filter.channel').channel, 3)
})

test('a state value still binds a parameter that has no such choice', { skip }, () => {
  const compiled = core.compile('search synth\nsacredGeometry(scale: seed).write(o0)\nrender(o0)')
  assert.equal(typeof stepArgs(compiled, 'synth.sacredGeometry').scale?.fn, 'function')
})

// A choice name that also exists on Object.prototype must not resolve through inheritance:
// the value has to stay the parameter's default number, and the miss must be reported.
test('Object.prototype member names never resolve as choices', { skip }, () => {
  const def = core.getEffect('synth.sacredGeometry').globals.geometry.default
  const names = ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty', 'prototype', 'isPrototypeOf']
  for (const name of names) {
    const compiled = core.compile(`search synth\nsacredGeometry(geometry: ${name}).write(o0)\nrender(o0)`)
    const value = stepArgs(compiled, 'synth.sacredGeometry').geometry
    assert.equal(typeof value, 'number', `${name} must not bind an inherited member`)
    assert.equal(value, def, `${name} must fall back to the declared default`)
    assert.ok(compiled.diagnostics.length > 0, `${name} must be reported as an unknown choice`)
    assert.match(String(compiled.diagnostics[0].message), /Unknown value/, `${name} diagnostic names the value`)
  }
})

// The last binding in one argument list wins, in both orders — this is what makes the
// unparser's single canonical keyword safe to recompile.
test('a repeated keyword in one argument list: the last value wins', { skip }, () => {
  const choices = geometryChoices()
  const forward = geometryOf('search synth\nsacredGeometry(geometry: seed, geometry: flower).write(o0)\nrender(o0)')
  const reverse = geometryOf('search synth\nsacredGeometry(geometry: flower, geometry: seed).write(o0)\nrender(o0)')
  assert.equal(forward, choices.flower)
  assert.equal(reverse, choices.seed)
  assert.notEqual(choices.seed, choices.flower)
})

// A chained repeat is a different case: it is reported and does not override the first call.
test('a chained repeat of a choice keyword does not override the first call', { skip }, () => {
  const compiled = core.compile('search synth\nsacredGeometry(geometry: seed).geometry(geometry: borromean).write(o0)\nrender(o0)')
  assert.equal(stepArgs(compiled, 'synth.sacredGeometry').geometry, geometryChoices().seed)
  assert.ok(compiled.diagnostics.length > 0, 'the ignored chained binding must be reported')
})

// Numeric in, name out: an integer equal to a choice's value unparses as the member name and
// comes back as the same integer.
test('a numeric value unparses to the canonical choice name and round-trips', { skip }, () => {
  const seed = geometryChoices().seed
  const compiled = core.compile(`search synth\nsacredGeometry(geometry: ${seed}).write(o0)\nrender(o0)`)
  const printed = core.unparse(compiled, {}, {})
  assert.match(printed, /geometry:\s*seed\b/)
  assert.equal(geometryOf(printed), seed)
})

// Choice lookup is case sensitive: only the declared spelling resolves, the other is reported
// and leaves the default in place.
test('a choice name is matched case-sensitively', { skip }, () => {
  const choices = geometryChoices()
  const camel = geometryOf('search synth\nsacredGeometry(geometry: starPolygon).write(o0)\nrender(o0)')
  assert.equal(camel, choices.starPolygon)
  const lower = core.compile('search synth\nsacredGeometry(geometry: starpolygon).write(o0)\nrender(o0)')
  assert.equal(stepArgs(lower, 'synth.sacredGeometry').geometry, choices.flower)
  assert.ok(lower.diagnostics.length > 0, 'the undeclared spelling must be reported')
})

// The same name can be a choice for one parameter and a state value for another on one call.
test('choice and state bindings coexist on one call', { skip }, () => {
  const args = stepArgs(core.compile('search synth\nsacredGeometry(geometry: seed, scale: seed).write(o0)\nrender(o0)'), 'synth.sacredGeometry')
  assert.equal(args.geometry, geometryChoices().seed)
  assert.equal(typeof args.scale?.fn, 'function')
})

// An int that matches no choice must stay a bare number through unparse and recompile — never
// clamped into range and never rewritten to a neighbouring choice's name.
test('an out-of-range numeric value stays numeric and round-trips unchanged', { skip }, () => {
  const choices = geometryChoices()
  const values = [...Object.values(choices), 0]
  for (const value of [99, -1]) {
    assert.ok(!values.includes(value), `${value} must not collide with a declared choice`)
    const compiled = core.compile(`search synth\nsacredGeometry(geometry: ${value}).write(o0)\nrender(o0)`)
    assert.equal(stepArgs(compiled, 'synth.sacredGeometry').geometry, value)
    const printed = core.unparse(compiled, {}, {})
    assert.match(printed, new RegExp(`geometry:\\s*${value}\\b`), `${value} must print as a number`)
    assert.equal(geometryOf(printed), value, `${value} must survive the round trip`)
  }
})

// The default-valued choice is elided by the unparser (an omitted argument means the default),
// so it has to recompile to that choice's value rather than to "no binding".
test('a choice equal to the default unparses as an omitted argument and round-trips', { skip }, () => {
  const geometry = core.getEffect('synth.sacredGeometry').globals.geometry
  const defaultName = Object.keys(geometry.choices).find((name) => geometry.choices[name] === geometry.default)
  assert.equal(typeof defaultName, 'string', 'the default must correspond to a declared choice')
  const compiled = core.compile(`search synth\nsacredGeometry(geometry: ${defaultName}).write(o0)\nrender(o0)`)
  assert.equal(stepArgs(compiled, 'synth.sacredGeometry').geometry, geometry.default)
  const printed = core.unparse(compiled, {}, {})
  assert.doesNotMatch(printed, /geometry:/, 'the default choice is elided')
  assert.equal(geometryOf(printed), geometry.default, 'the elided default recompiles to the default')
})

// Malformed values fail loudly instead of silently compiling to the default.
test('malformed choice values throw a parse error', { skip }, () => {
  const bodies = ['geometry: star-polygon', 'geometry:', 'geometry: seed seed', 'geometry: ,']
  for (const body of bodies) {
    assert.throws(
      () => core.compile(`search synth\nsacredGeometry(${body}).write(o0)\nrender(o0)`),
      /Expected|Expect/,
      `${body} must not compile`
    )
  }
})

// An unknown enum member is reported and never binds the DSL's `seed` state as a channel.
test('an unknown enum member does not bind the state value of the same name', { skip }, () => {
  const unknown = core.compile('search synth, filter\nsacredGeometry().channel(channel: zzz).write(o0)\nrender(o0)')
  const value = stepArgs(unknown, 'filter.channel').channel
  assert.equal(typeof value, 'number', 'an unknown member must not become a state binding')
  assert.ok(unknown.diagnostics.length > 0, 'the unknown member must be reported')
  const state = stepArgs(core.compile('search synth, filter\nsacredGeometry().channel(channel: seed).write(o0)\nrender(o0)'), 'filter.channel').channel
  assert.equal(typeof state?.fn, 'function', 'a state name that is not a member still binds the state')
})

// A member enum's default is elided exactly like the geometry choice's: `channel: r` prints as
// a bare `.channel()`, which must recompile to the same member value rather than to "unset".
test('an enum member equal to the default unparses as an omitted argument and round-trips', { skip }, () => {
  const compiled = core.compile('search synth, filter\nsacredGeometry().channel(channel: r).write(o0)\nrender(o0)')
  assert.equal(stepArgs(compiled, 'filter.channel').channel, 0)
  const printed = core.unparse(compiled, {}, {})
  assert.doesNotMatch(printed, /channel:/, 'the default member is elided')
  assert.match(printed, /\.channel\(\)/, 'the call stays, with no argument')
  assert.equal(stepArgs(core.compile(printed), 'filter.channel').channel, 0, 'the elided default recompiles to the same member')
})

// Out-of-range member values behave like out-of-range choice values: never clamped into the
// enum, never rewritten to a neighbouring member name, unchanged through unparse.
test('an out-of-range enum member stays numeric and round-trips unchanged', { skip }, () => {
  for (const value of [4, -1, 99]) {
    const compiled = core.compile(`search synth, filter\nsacredGeometry().channel(channel: ${value}).write(o0)\nrender(o0)`)
    assert.equal(stepArgs(compiled, 'filter.channel').channel, value, `${value} must bind as given`)
    const printed = core.unparse(compiled, {}, {})
    assert.match(printed, new RegExp(`channel:\\s*${value}\\b`), `${value} must print as a number`)
    assert.equal(stepArgs(core.compile(printed), 'filter.channel').channel, value, `${value} must survive the round trip`)
  }
})

// A fractional numeric argument reaches the choice lookup only after rounding, so 2.5 selects
// the choice whose value is 3 and unparses as that choice's name — not as the literal 2.5.
test('a fractional choice value rounds to the nearest declared choice', { skip }, () => {
  const choices = geometryChoices()
  const nameForThree = Object.keys(choices).find((name) => choices[name] === 3)
  assert.equal(typeof nameForThree, 'string', 'a choice with value 3 must exist')
  const compiled = core.compile('search synth\nsacredGeometry(geometry: 2.5).write(o0)\nrender(o0)')
  assert.equal(stepArgs(compiled, 'synth.sacredGeometry').geometry, 3)
  const printed = core.unparse(compiled, {}, {})
  assert.match(printed, new RegExp(`geometry:\\s*${nameForThree}\\b`), 'the rounded value prints as its choice name')
  assert.equal(geometryOf(printed), 3, 'the name recompiles to the same integer')
})

// Rounding is asymmetric between the two parameter kinds: the int-typed choice rounds its
// numeric argument (1.5 -> 2), while the enum member keeps the fractional number verbatim and
// prints it as a number again — neither silently snaps to a neighbouring member.
test('a fractional value rounds on the int choice but stays fractional on the enum member', { skip }, () => {
  const compiled = core.compile('search synth, filter\nsacredGeometry(geometry: 1.5).channel(channel: 1.5).write(o0)\nrender(o0)')
  assert.equal(stepArgs(compiled, 'synth.sacredGeometry').geometry, 2, 'the int choice rounds 1.5 up to 2')
  assert.equal(stepArgs(compiled, 'filter.channel').channel, 1.5, 'the enum member keeps 1.5')
  assert.equal(compiled.diagnostics.length, 0, 'neither value is reported')
  const printed = core.unparse(compiled, {}, {})
  assert.match(printed, /geometry:\s*2\b/, 'the rounded int prints as a number, not a name (2 has no choice)')
  assert.match(printed, /channel:\s*1\.5\b/, 'the fractional member prints verbatim')
  // The same asymmetry survives a recompile, so unparse output is a faithful round trip.
  const again = core.compile(printed)
  assert.equal(stepArgs(again, 'synth.sacredGeometry').geometry, 2)
  assert.equal(stepArgs(again, 'filter.channel').channel, 1.5)
})

// Rounding into an existing choice works only on the int path, and rounding past the highest
// declared choice must stay numeric instead of wrapping to the first member.
test('a fractional int rounds inside the declared range but never past its top', { skip }, () => {
  const choices = geometryChoices()
  const top = Math.max(...Object.values(choices))
  const nameForTop = Object.keys(choices).find((name) => choices[name] === top)
  assert.equal(typeof nameForTop, 'string', 'a choice at the top of the range must exist')
  const topCompiled = core.compile(`search synth\nsacredGeometry(geometry: ${top - 0.5}).write(o0)\nrender(o0)`)
  assert.equal(stepArgs(topCompiled, 'synth.sacredGeometry').geometry, top, `${top - 0.5} rounds to ${top}`)
  assert.match(core.unparse(topCompiled, {}, {}), new RegExp(`geometry:\\s*${nameForTop}\\b`),
    'the top choice prints by name')
  // 0.5 past the top rounds outside the enum: still an int, never clamped to the first member.
  const pastCompiled = core.compile(`search synth\nsacredGeometry(geometry: ${top + 0.5}).write(o0)\nrender(o0)`)
  assert.equal(stepArgs(pastCompiled, 'synth.sacredGeometry').geometry, top + 1)
  assert.equal(geometryOf(core.unparse(pastCompiled, {}, {})), top + 1, 'the out-of-range value round-trips')
  // -0.5 rounds to 0, which is the default choice: it must elide and recompile to 0.
  const negTie = core.compile('search synth\nsacredGeometry(geometry: -0.5).write(o0)\nrender(o0)')
  assert.equal(stepArgs(negTie, 'synth.sacredGeometry').geometry, 0, '-0.5 rounds to the default 0')
  assert.equal(geometryOf(core.unparse(negTie, {}, {})), 0, 'the elided default recompiles to 0')
})

// The same inheritance guard the geometry parameter has must hold on the enum-member path, for
// the names that are most likely to leak: the Object.prototype accessor pair and the probe helpers.
// The declared upper bound of the int guard is |round(value)| < 2**24. The literal at the bound
// compiles silently; one step past it is reported as S016 and binds nothing at all — the value
// is not clamped and no neighbouring choice name is substituted. (The live-update path rejects
// the same input with a RangeError instead, see test/bundle-uniform-aliases.test.mjs.)
test('the compile-time integer guard accepts the top bound and rejects one step past it', { skip }, () => {
  const def = core.getEffect('synth.sacredGeometry').globals.geometry.default
  const topCompiled = core.compile('search synth\nsacredGeometry(geometry: 16777215).write(o0)\nrender(o0)')
  assert.equal(stepArgs(topCompiled, 'synth.sacredGeometry').geometry, 16777215, '2**24 - 1 is inside the guard')
  assert.equal(topCompiled.diagnostics.length, 0, 'the bound itself is not reported')
  for (const value of [16777216, -16777216]) {
    const compiled = core.compile(`search synth\nsacredGeometry(geometry: ${value}).write(o0)\nrender(o0)`)
    const bound = stepArgs(compiled, 'synth.sacredGeometry').geometry
    assert.equal(bound, def, `${value} falls back to the declared default, not to a choice value`)
    assert.equal(compiled.diagnostics.length, 1, `${value} is reported exactly once`)
    assert.equal(compiled.diagnostics[0].code, 'S016', `${value} is an integer-bound error`)
    assert.ok(String(compiled.diagnostics[0].message).includes(String(value)), `${value} is named in the diagnostic`)
  }
})

// The guard is applied to the *rounded* argument, so the accept/reject frontier sits on a half
// step, and it is asymmetric: 16777215.4 rounds down inside the bound, 16777215.5 rounds up onto
// 16777216 and is rejected; on the negative side -16777215.5 rounds to -16777215 (inside) while
// -16777215.6 rounds away to -16777216 (rejected). The rejected input binds the default and is
// reported once, exactly as the literal one step past the bound is.
test('the integer guard straddles the rounding half-step on both signs', { skip }, () => {
  const def = core.getEffect('synth.sacredGeometry').globals.geometry.default
  for (const [value, expected] of [[16777215.4, 16777215], [-16777215.5, -16777215]]) {
    const compiled = core.compile(`search synth\nsacredGeometry(geometry: ${value}).write(o0)\nrender(o0)`)
    assert.equal(stepArgs(compiled, 'synth.sacredGeometry').geometry, expected, `${value} rounds inside the bound`)
    assert.equal(compiled.diagnostics.length, 0, `${value} is not reported`)
  }
  for (const value of [16777215.5, -16777215.6]) {
    const compiled = core.compile(`search synth\nsacredGeometry(geometry: ${value}).write(o0)\nrender(o0)`)
    assert.equal(stepArgs(compiled, 'synth.sacredGeometry').geometry, def, `${value} rounds outside the bound and binds nothing`)
    assert.equal(compiled.diagnostics.length, 1, `${value} is reported exactly once`)
    assert.equal(compiled.diagnostics[0].code, 'S016', `${value} is an integer-bound error`)
  }
})

// Case sensitivity is not specific to the int choice: the enum-member path is exact too, so the
// capitalised spelling is an unknown member rather than a silent fallback to `a`.
test('an enum member is matched case-sensitively', { skip }, () => {
  const lower = core.compile('search synth, filter\nsacredGeometry().channel(channel: a).write(o0)\nrender(o0)')
  assert.equal(lower.diagnostics.length, 0, 'the declared lowercase spelling is not reported')
  assert.equal(stepArgs(lower, 'filter.channel').channel, 3, 'a is the alpha member')
  const upper = core.compile('search synth, filter\nsacredGeometry().channel(channel: A).write(o0)\nrender(o0)')
  assert.equal(stepArgs(upper, 'filter.channel').channel, 0, 'A is not a member; the default stays')
  assert.ok(upper.diagnostics.length > 0, 'the undeclared spelling must be reported')
  assert.match(String(upper.diagnostics[0].message), /Unknown value/)
})

test('Object.prototype member names never resolve as enum members', { skip }, () => {
  for (const name of ['valueOf', 'toString', 'constructor', '__proto__', 'prototype', 'hasOwnProperty', 'isPrototypeOf']) {
    const compiled = core.compile(`search synth, filter\nsacredGeometry().channel(channel: ${name}).write(o0)\nrender(o0)`)
    assert.equal(stepArgs(compiled, 'filter.channel').channel, 0, `${name} must fall back to the default member`)
    assert.ok(compiled.diagnostics.length > 0, `${name} must be reported as an unknown member`)
    assert.match(String(compiled.diagnostics[0].message), /Unknown value/, `${name} diagnostic names the value`)
  }
})
