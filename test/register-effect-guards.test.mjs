import assert from 'node:assert/strict'
import test from 'node:test'
import { registerEffectInstance, finalizeEnums } from '../src/effects/register-effect.js'

// Pure-CPU harness: a mock core that records the lookups/op/starters/enums a registration
// performs, and can be told to fail at any one of those steps.
function makeCore (overrides = {}) {
  const effects = new Map()
  const ops = new Map()
  const starters = new Set()
  const enums = []
  return {
    effects,
    ops,
    starters,
    enums,
    registerEffect (key, inst) { effects.set(key, inst) },
    unregisterEffect (key) { effects.delete(key) },
    getEffect (key) { return effects.get(key) },
    registerOp (key, op) { ops.set(key, op) },
    registerStarterOps (list) { for (const name of list || []) starters.add(name) },
    async mergeIntoEnums (choices) { enums.push(choices) },
    isValidIdentifier (name) { return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) },
    ...overrides,
  }
}

const aliasKeys = (core) => [...core.effects.keys()].sort()

test('a namespace named after an Object.prototype member is rejected instead of reparenting a sink', async () => {
  const sink = {}
  const core = makeCore()
  await assert.rejects(
    () => registerEffectInstance(core, '__proto__', 'probe', {
      func: 'probe', passes: [], globals: { mode: { type: 'int', choices: { a: 0 } } },
    }, sink),
    /namespace __proto__ is reserved|must be a DSL identifier/,
  )
  assert.equal(Object.hasOwn(Object.prototype, 'probe'), false)
  assert.deepEqual(Object.keys(sink), [])
  assert.deepEqual(aliasKeys(core), [])

  // Same for a namespaced key that would ride the prototype chain.
  for (const ns of ['constructor', 'toString', 'hasOwnProperty', 's.filter', '1synth']) {
    await assert.rejects(
      () => registerEffectInstance(makeCore(), ns, 'probe', { func: 'probe', passes: [], globals: {} }, {}),
      /namespace/,
    )
  }
})

test('a func that is a DSL-invisible or prototype name never claims a lookup', async () => {
  for (const func of ['__proto__', 'constructor', 'prototype', 'toString', '1bad', 'has space']) {
    const core = makeCore()
    await assert.rejects(
      () => registerEffectInstance(core, 'synth', 'declared', { func, passes: [], globals: {} }, {}),
      /func/,
    )
    assert.deepEqual(aliasKeys(core), [])
  }
  // An empty func is not a name either: it falls back to the manifest name.
  const fallback = makeCore()
  await registerEffectInstance(fallback, 'synth', 'declared', { func: '', passes: [], globals: {} }, {})
  assert.deepEqual(aliasKeys(fallback), ['declared', 'synth.declared', 'synth/declared'])
})

test('a name that is a DSL identifier still registers all three aliases', async () => {
  const core = makeCore()
  const instance = { func: 'plain', passes: [], globals: {} }
  await registerEffectInstance(core, 'synth', 'plain', instance, {})
  assert.deepEqual(aliasKeys(core), ['plain', 'synth.plain', 'synth/plain'])
  assert.equal(core.effects.get('synth.plain'), instance)
  assert.equal(instance.namespace, 'synth')
})

test('a non-object module export fails closed before the registry is touched', async () => {
  for (const instance of [5, 'effect', [], true]) {
    const core = makeCore()
    await assert.rejects(
      () => registerEffectInstance(core, 'synth', 'shape', instance, {}),
      /expected an object or Effect class export/,
    )
    assert.deepEqual(aliasKeys(core), [])
  }
  // null/undefined stay a silent no-op, as before.
  for (const instance of [null, undefined]) {
    const core = makeCore()
    await registerEffectInstance(core, 'synth', 'shape', instance, {})
    assert.deepEqual(aliasKeys(core), [])
  }
})

test('a non-record globals value is rejected rather than enumerating as args 0..n', async () => {
  const core = makeCore()
  await assert.rejects(
    () => registerEffectInstance(core, 'synth', 'arr', {
      func: 'arr', passes: [], globals: [{ type: 'float' }],
    }, {}),
    /globals must be a parameter record/,
  )
  assert.deepEqual(aliasKeys(core), [])
  assert.equal(core.ops.size, 0)
})

test('a failing enum merge leaves no alias behind, so the retry succeeds', async () => {
  let failNext = true
  const lookups = new Map()
  const core = makeCore({
    registerEffect (key, inst) {
      const holder = lookups.get(key)
      if (holder && holder !== inst) throw new Error(`duplicate ${key}`)
      lookups.set(key, inst)
    },
    unregisterEffect (key) { lookups.delete(key) },
    getEffect (key) { return lookups.get(key) },
    async mergeIntoEnums () {
      if (failNext) { failNext = false; throw new Error('enum merge offline') }
    },
  })
  const instance = { func: 'rollback', passes: [], globals: {}, enums: { mode: { a: 0 } } }
  await assert.rejects(() => registerEffectInstance(core, 'synth', 'rollback', instance, {}), /enum merge offline/)
  assert.deepEqual([...lookups.keys()], [], 'no half-registered alias survives')

  const retried = { func: 'rollback', passes: [], globals: {} }
  await registerEffectInstance(core, 'synth', 'rollback', retried, {})
  assert.equal(lookups.get('synth.rollback'), retried)
})

test('a failing starter registry rolls back the lookups it installed', async () => {
  const core = makeCore({ registerStarterOps () { throw new Error('starter registry offline') } })
  await assert.rejects(
    () => registerEffectInstance(core, 'synth', 'starter', { func: 'starter', passes: [], globals: {} }, {}),
    /starter registry offline/,
  )
  assert.deepEqual(aliasKeys(core), [])
  core.registerStarterOps = (list) => { for (const name of list || []) core.starters.add(name) }
  await registerEffectInstance(core, 'synth', 'starter', { func: 'starter', passes: [], globals: {} }, {})
  assert.deepEqual(aliasKeys(core), ['starter', 'synth.starter', 'synth/starter'])
})

test('a duplicate-name rejection does not unregister the instance already holding the key', async () => {
  const lookups = new Map()
  const existing = { func: 'taken', passes: [], globals: {} }
  lookups.set('synth.taken', existing)
  const core = makeCore({
    registerEffect (key, inst) {
      const holder = lookups.get(key)
      if (holder && holder !== inst) throw new Error(`duplicate ${key}`)
      lookups.set(key, inst)
    },
    unregisterEffect (key) { lookups.delete(key) },
    getEffect (key) { return lookups.get(key) },
  })
  await assert.rejects(
    () => registerEffectInstance(core, 'synth', 'taken', { func: 'taken', passes: [], globals: {} }, {}),
    /duplicate synth\.taken/,
  )
  assert.equal(lookups.get('synth.taken'), existing, 'the original registration is untouched')
})

test('globals own-keyed __proto__ never becomes an arg or escapes into a sink', async () => {
  const sink = {}
  const core = makeCore()
  const globals = JSON.parse('{"__proto__":{"type":"float"},"ok":{"type":"int"}}')
  await registerEffectInstance(core, 'synth', 'ownProto', { func: 'ownProto', passes: [], globals }, sink)
  assert.deepEqual(core.ops.get('synth.ownProto').args.map((arg) => arg.name), ['ok'])
  assert.equal(Object.hasOwn(Object.prototype, 'ownProto'), false)
  assert.equal(Object.getPrototypeOf(sink), Object.prototype)
})

test('registration with a primitive choice sink still succeeds and collects nothing', async () => {
  const core = makeCore()
  const instance = { func: 'noSink', passes: [], globals: { mode: { type: 'int', choices: { a: 0 } } } }
  await registerEffectInstance(core, 'synth', 'noSink', instance, undefined)
  assert.deepEqual(aliasKeys(core), ['noSink', 'synth.noSink', 'synth/noSink'])
  assert.equal(core.ops.get('synth.noSink').args[0].enumPath, 'synth.noSink.mode')
})

test('finalizeEnums skips a non-record accumulator instead of merging an array', async () => {
  const core = makeCore()
  await finalizeEnums(core, [])
  await finalizeEnums(core, {})
  await finalizeEnums(core, null)
  assert.deepEqual(core.enums, [])
  await finalizeEnums(core, { synth: { plain: { mode: { a: { type: 'Number', value: 0 } } } } })
  assert.equal(core.enums.length, 1)
})

test('a failed registration restores a bare name another effect already owned', async () => {
  // The bare `func` alias is shared by every namespace, so a later effect that fails after its
  // lookups land used to leave the built-in that owned the name unbound: getEffect(func) went
  // from that effect to undefined, and every `search <ns>` program calling it broke.
  const lookups = new Map()
  const installed = { func: 'shared', passes: [], globals: {} }
  lookups.set('shared', installed)
  lookups.set('synth.shared', installed)
  lookups.set('synth/shared', installed)
  lookups.set('synth.shared', installed)
  const core = makeCore({
    registerEffect (key, inst) { lookups.set(key, inst) },
    unregisterEffect (key) { lookups.delete(key) },
    getEffect (key) { return lookups.get(key) },
    async mergeIntoEnums () { throw new Error('enum merge offline') },
  })
  const failing = { func: 'shared', passes: [], globals: {}, enums: { mode: { a: 0 } } }
  await assert.rejects(
    () => registerEffectInstance(core, 'filter', 'shared', failing, {}),
    /enum merge offline/,
  )
  assert.equal(lookups.get('shared'), installed, 'the pre-existing bare name is put back')
  assert.equal(lookups.get('synth.shared'), installed, 'the other namespace keeps its alias')
  assert.equal(lookups.has('filter.shared'), false, 'no alias of the failed attempt survives')
  assert.equal(lookups.has('filter/shared'), false)

  // And a retry that does not fail leaves the bare name on the new effect.
  const retried = { func: 'shared', passes: [], globals: {} }
  await registerEffectInstance(core, 'filter', 'shared', retried, {})
  assert.equal(lookups.get('shared'), retried)
})

