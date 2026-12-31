import { test } from 'node:test'
import assert from 'node:assert'
import { registerEffectInstance, finalizeEnums } from '../src/effects/register-effect.js'

// Pure-CPU registration guards for registerEffectInstance / finalizeEnums: no engine bundle, no
// browser, no GPU. A recording fake core stands in for the published engine so each assertion
// sees exactly what the adapter would hand to mergeIntoEnums / registerOp / the lookups.
function fakeCore () {
  const merged = []
  const lookups = new Map()
  const ops = new Map()
  return {
    merged,
    lookups,
    ops,
    core: {
      registerEffect (name, instance) { lookups.set(name, instance) },
      unregisterEffect (name) { lookups.delete(name) },
      getEffect (name) { return lookups.get(name) },
      registerOp (name, op) { ops.set(name, op) },
      registerStarterOps () {},
      async mergeIntoEnums (enums) { merged.push(enums) },
      sanitizeEnumName (name) { return String(name).replace(/[^a-zA-Z0-9_]/g, '_') },
    },
  }
}

const pass = { name: 'main', inputs: { src: 'o0' }, outputs: { fragColor: 'outputTex' } }

test('non-record `choices` is not enumerated into the enum tree', async () => {
  const { core, merged, ops } = fakeCore()
  const sink = {}
  await registerEffectInstance(core, 'synth', 'stringChoices', {
    func: 'stringChoices',
    globals: { hue: { type: 'float', default: 0, choices: 'ab' } },
    passes: [pass],
  }, sink)
  await finalizeEnums(core, sink)
  assert.deepEqual(merged, [], 'a string choices value publishes no enum')
  assert.equal(Object.keys(sink).length, 0, 'nothing collected for the malformed spec')
  const arg = ops.get('synth.stringChoices').args[0]
  assert.equal(arg.name, 'hue')
  assert.equal(arg.enumPath, undefined, 'no enum path is invented for malformed choices')
})

test('array choices do not turn integer indices into choice names', async () => {
  const { core, merged, ops } = fakeCore()
  const sink = {}
  await registerEffectInstance(core, 'synth', 'arrayChoices', {
    func: 'arrayChoices',
    globals: { mode: { type: 'float', choices: [{ type: 'Number', value: 1 }] } },
    passes: [pass],
  }, sink)
  await finalizeEnums(core, sink)
  assert.deepEqual(merged, [])
  assert.equal(ops.get('synth.arrayChoices').args[0].enumPath, undefined)
})

test('a proper choices record still collects names, sanitized aliases, and drops proto keys', async () => {
  const { core, ops } = fakeCore()
  const sink = {}
  const globals = JSON.parse('{"blend":{"type":"float","default":0,' +
    '"choices":{"hard-light":1,"__proto__":2,"bad:":3,"constructor":4}}}')
  await registerEffectInstance(core, 'synth', 'namedChoices', {
    func: 'namedChoices', globals, passes: [pass],
  }, sink)
  const arg = ops.get('synth.namedChoices').args[0]
  assert.equal(arg.enumPath, 'synth.namedChoices.blend')
  const names = Object.keys(sink.synth.namedChoices.blend)
  assert.ok(names.includes('hard-light'), 'canonical name is collected')
  assert.ok(names.includes('hard_light'), 'sanitized alias is collected')
  assert.ok(!names.includes('__proto__'), 'prototype key is dropped')
  assert.ok(!names.includes('constructor'), 'prototype key is dropped')
  assert.ok(!names.includes('bad:'), 'trailing-colon name is dropped')
  assert.equal(Object.getPrototypeOf(sink.synth.namedChoices), null, 'store stays null-prototype')
  assert.equal(Object.hasOwn(Object.prototype, '0'), false)
})

test('an explicit enum path wins and no choices are collected', async () => {
  const { core, merged, ops } = fakeCore()
  const sink = {}
  await registerEffectInstance(core, 'synth', 'explicitEnum', {
    func: 'explicitEnum',
    globals: { blend: { type: 'float', choices: { normal: 0 }, enum: 'std.blend' } },
    passes: [pass],
  }, sink)
  await finalizeEnums(core, sink)
  assert.equal(ops.get('synth.explicitEnum').args[0].enumPath, 'std.blend')
  assert.deepEqual(merged, [])
})

test('a rejected definition leaves no lookup aliases behind', async () => {
  const { core, lookups } = fakeCore()
  await assert.rejects(
    registerEffectInstance(core, 'synth', 'badSpec', {
      func: 'badSpec', globals: { alpha: 1 }, passes: [pass],
    }, {}),
    { message: /globals\.alpha must be a parameter object/ },
  )
  assert.equal(lookups.size, 0, 'fail-closed before the first registry write')
})

test('non-finite numerics survive to the op unchanged and never reach the enum tree', async () => {
  const { core, merged, ops } = fakeCore()
  const sink = {}
  await registerEffectInstance(core, 'synth', 'bounds', {
    func: 'bounds',
    globals: { gain: { type: 'float', default: Number.NaN, min: -Infinity, max: Infinity } },
    passes: [pass],
  }, sink)
  await finalizeEnums(core, sink)
  const arg = ops.get('synth.bounds').args[0]
  assert.ok(Number.isNaN(arg.default))
  assert.equal(arg.min, -Infinity)
  assert.equal(arg.max, Infinity)
  assert.equal(arg.enumPath, undefined)
  assert.deepEqual(merged, [])
})

test('finalizeEnums tolerates a missing or non-record sink', async () => {
  const { core, merged } = fakeCore()
  await finalizeEnums(core, undefined)
  await finalizeEnums(core, 'not-a-sink')
  await finalizeEnums(core, {})
  assert.deepEqual(merged, [], 'no empty merge call')
})
