import { test } from 'node:test'
import assert from 'node:assert'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { bootEngine } from '../vendor/engine.mjs'

// Port of upstream shaders/tests/test_reserved_choice_names.mjs (noisemaker cb22a05e..e30f09e62704:
// 29e76468) onto the PUBLISHED engine bundle. A parameter's own choice names win over the DSL's
// state values: the unparser writes choices by bare name, so `geometry: seed` and `channel: a`
// have to compile back to the choice, not to the `seed` or `a` state value. The adapter executes
// the served bundle verbatim, so the contract is pinned against the vendored bytes (the mini-
// bundles register their choices/enums through the loader, as production does).
// Skips cleanly when the engine isn't fetched yet.
const CORE = fileURLToPath(new URL('../vendor/noisemaker/noisemaker-shaders-core.esm.js', import.meta.url))
const skip = existsSync(CORE) ? false : 'engine not fetched — run `bash vendor/fetch.sh` first'
const eng = skip ? null : await bootEngine()
const core = eng?.core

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
