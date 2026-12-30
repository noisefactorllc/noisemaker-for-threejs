import { test } from 'node:test'
import assert from 'node:assert'

// three-resources.js imports `three` (peer/dev dependency, absent in an offline
// checkout). Resolve the real package when installed; otherwise map `three` to the
// inert stub so the production code paths are exercised instead of skipped. Static
// imports are hoisted above hook registration, so the module is loaded dynamically.
await (async () => {
  try {
    const { createRequire } = await import('node:module')
    createRequire(import.meta.url).resolve('three')
  } catch {
    const { registerHooks } = await import('node:module')
    const stub = new URL('./fixtures/three-stub/three.js', import.meta.url).href
    registerHooks({
      resolve (specifier, context, nextResolve) {
        if (specifier === 'three') return { url: stub, shortCircuit: true }
        return nextResolve(specifier, context)
      },
    })
  }
})()

const THREE = await import('three')
const {
  formatToType,
  parseUniformSizes,
  parseUniformTypes,
  coerceDiscreteInt,
  roundDiscreteIntForUpload,
  DISCRETE_INT_LIMIT,
} = await import('../src/backend/three-resources.js')

test('formatToType: inherited member names fall back to UnsignedByteType', () => {
  // A plain lookup table answers obj['constructor'] / obj['toString'] from
  // Object.prototype, i.e. with a function instead of a format. A format string can
  // arrive from an effect spec, so the fallback must not depend on the spelling.
  // (Documents current behaviour; the alias table already falls through here.)
  for (const name of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', 'isPrototypeOf']) {
    assert.equal(formatToType(name), THREE.UnsignedByteType, name)
  }
  // Real aliases and canonical formats keep their precision.
  assert.equal(formatToType('rgba16float'), THREE.HalfFloatType)
  assert.equal(formatToType('r32float'), THREE.FloatType)
  assert.equal(formatToType('rgba16f'), THREE.HalfFloatType)
})

test('formatToType: non-string and absent formats fall back without throwing', () => {
  for (const value of [undefined, null, 0, {}, [], true, Symbol('f')]) {
    assert.equal(formatToType(value), THREE.UnsignedByteType, String(value?.toString?.() ?? value))
  }
})

test('parseUniformSizes: an inherited member name never yields a non-numeric size', () => {
  // The binder reads sizes?.[name]; an inherited function there is not a component
  // count and would corrupt the vec coercion instead of being treated as unknown.
  const sizes = parseUniformSizes('uniform float constructor;\nuniform float valueOf;')
  assert.equal(sizes.constructor, 1)
  assert.equal(sizes.valueOf, 1)
  assert.equal(typeof sizes.tint, 'undefined')
  assert.ok(!('tint' in sizes))
  // Ordinary literal shape is preserved for callers that deep-compare or spread it.
  assert.equal(Object.getPrototypeOf(sizes), Object.prototype)
})

test('parseUniformSizes: a uniform named __proto__ is recorded as an own key', () => {
  // `sizes['__proto__'] = c` on an object literal goes through the prototype setter,
  // silently dropping the declaration (and mutating nothing, but losing the entry).
  const sizes = parseUniformSizes('uniform float __proto__;')
  assert.equal(Object.hasOwn(sizes, '__proto__'), true)
  assert.equal(Object.getOwnPropertyDescriptor(sizes, '__proto__').value, 1)
  assert.equal(Object.getPrototypeOf(sizes), Object.prototype)
  assert.deepEqual(Object.keys(sizes), ['__proto__'])
})

test('parseUniformTypes: inherited names are neither types nor owners of real ones', () => {
  // GLSL_UNIFORM_COMPONENTS['__proto__'] is Object.prototype (truthy), so an unknown
  // type spelled that way used to be reported as a declared type.
  assert.deepEqual(Object.keys(parseUniformTypes('uniform __proto__ x;')), [])
  assert.deepEqual(Object.keys(parseUniformTypes('uniform valueOf x;')), [])

  const types = parseUniformTypes('uniform float toString;')
  assert.equal(Object.hasOwn(types, 'toString'), true)
  assert.equal(types.toString, 'float')
  assert.equal(types.tint, undefined)
})

test('uniform scans keep the documented shape for ordinary declarations', () => {
  // Contract check: callers compare these maps to plain object literals and spread
  // them into program records, so the guarded tables must stay plain data.
  const src = 'uniform highp vec3 color;\nuniform int seed;\nuniform vec4 c[2];\nuniform sampler2D t;'
  assert.deepEqual(parseUniformSizes(src), { color: 3, seed: 1 })
  assert.deepEqual(parseUniformTypes(src), { color: 'vec3', seed: 'int' })
  assert.deepEqual(parseUniformSizes(''), {})
  assert.deepEqual(parseUniformTypes(undefined), {})
  assert.deepEqual(parseUniformSizes('uniform float a' + ' '.repeat(4096) + 'x'), {})
})

test('coerceDiscreteInt: the 2^24 boundary rejects before and after rounding', () => {
  assert.equal(DISCRETE_INT_LIMIT, 16777216)
  assert.equal(coerceDiscreteInt(DISCRETE_INT_LIMIT - 1), 16777215)
  assert.equal(coerceDiscreteInt(-(DISCRETE_INT_LIMIT - 1)), -16777215)
  assert.throws(() => coerceDiscreteInt(DISCRETE_INT_LIMIT), RangeError)
  assert.throws(() => coerceDiscreteInt(-DISCRETE_INT_LIMIT), RangeError)
  // In range before rounding, out of range after: |value| < 2^24 but rounds to it.
  assert.throws(() => coerceDiscreteInt(DISCRETE_INT_LIMIT - 0.4), RangeError)
  assert.throws(() => coerceDiscreteInt(-(DISCRETE_INT_LIMIT - 0.4)), RangeError)
})

test('coerceDiscreteInt: non-finite input is a TypeError, not a silent NaN', () => {
  for (const value of [NaN, Infinity, -Infinity, '3', null, undefined, {}]) {
    assert.throws(() => coerceDiscreteInt(value), TypeError, String(value))
  }
  assert.equal(coerceDiscreteInt(true), 1)
  assert.equal(coerceDiscreteInt(false), 0)
})

test('coerceDiscreteInt: -0 is canonicalized and unsigned refuses negatives', () => {
  for (const value of [-0, -0.4, 0.4]) {
    const out = coerceDiscreteInt(value)
    assert.equal(Object.is(out, -0), false, String(value))
    assert.equal(out, 0, String(value))
  }
  assert.equal(coerceDiscreteInt(-0, { truncate: true }), 0)
  assert.equal(coerceDiscreteInt(2.5), 3)
  assert.equal(coerceDiscreteInt(-2.5), -2)
  assert.equal(coerceDiscreteInt(-2.5, { truncate: true }), -2)
  // Unsigned accepts the non-negative sub-set of the same |value| < 2^24 range.
  assert.equal(coerceDiscreteInt(16777215, { unsigned: true }), 16777215)
  assert.equal(coerceDiscreteInt(-0.4, { unsigned: true }), 0)
  assert.throws(() => coerceDiscreteInt(-1, { unsigned: true }), RangeError)
  assert.throws(() => coerceDiscreteInt(DISCRETE_INT_LIMIT, { unsigned: true }), RangeError)
})

test('coerceDiscreteInt: diagnostics name the offending uniform', () => {
  const named = (fn) => {
    try { fn() } catch (err) { return err.message }
    return ''
  }
  assert.match(named(() => coerceDiscreteInt(NaN, { name: 'iteration' })), /"iteration"/)
  assert.match(named(() => coerceDiscreteInt(DISCRETE_INT_LIMIT, { name: 'seed' })), /"seed"/)
  // No name supplied: the message stays free of an empty quoted placeholder.
  assert.doesNotMatch(named(() => coerceDiscreteInt(NaN)), /""/)
  assert.match(named(() => coerceDiscreteInt(NaN)), /finite number/)
})

test('rounding options are read from own properties only', () => {
  // Destructured defaults read the prototype chain, so a polluted Object.prototype
  // (or any prototype-supplied bag) used to flip truncate/unsigned and inject a name.
  const pollute = { truncate: true, unsigned: true, name: 'polluted' }
  const previous = {}
  for (const [key, value] of Object.entries(pollute)) {
    previous[key] = Object.getOwnPropertyDescriptor(Object.prototype, key)
    Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true })
  }
  try {
    // Math.round, not (value | 0): 2.5 -> 3 and -2.5 -> -2 are the documented rounding.
    assert.equal(coerceDiscreteInt(2.5), 3)
    assert.equal(coerceDiscreteInt(-2.5), -2)
    assert.equal(roundDiscreteIntForUpload(2.5), 3)
    // unsigned inherited would have turned this into 4294967291.
    assert.equal(coerceDiscreteInt(-1), -1)
    let message = ''
    try { coerceDiscreteInt(NaN) } catch (err) { message = err.message }
    assert.doesNotMatch(message, /polluted/)
    assert.match(message, /finite number/)
  } finally {
    for (const key of Object.keys(pollute)) {
      if (previous[key]) Object.defineProperty(Object.prototype, key, previous[key])
      else delete Object.prototype[key]
    }
  }
})

test('rounding options accept a prototype-supplied bag and a non-object bag', () => {
  const bag = Object.create({ truncate: true, unsigned: true })
  // Inherited flags are not own properties: defaults (round, signed) apply.
  assert.equal(coerceDiscreteInt(2.5, bag), 3)
  assert.equal(coerceDiscreteInt(-1, bag), -1)
  assert.equal(roundDiscreteIntForUpload(2.5, bag), 3)
  // Own properties on the same bag still work.
  bag.truncate = true
  assert.equal(coerceDiscreteInt(2.5, bag), 2)
  // Non-object bags carry no options instead of throwing on destructuring.
  for (const options of [null, undefined, 0, 'truncate', true]) {
    assert.equal(coerceDiscreteInt(2.5, options), 3, String(options))
    assert.equal(roundDiscreteIntForUpload(2.5, options), 3, String(options))
  }
})

test('coerceDiscreteInt: a name that cannot stringify only matters on the throw path', () => {
  // The label is for diagnostics; converting the name eagerly turned a successful
  // coercion into the caller's toString error, which is not a validation failure.
  const hostileName = { toString () { throw new Error('toString-boom') } }
  assert.equal(coerceDiscreteInt(2.5, { name: hostileName }), 3)
  assert.equal(coerceDiscreteInt(-2.5, { name: hostileName }), -2)
  assert.equal(coerceDiscreteInt(true, { name: hostileName }), 1)
  assert.equal(coerceDiscreteInt(false, { name: hostileName }), 0)
  assert.equal(coerceDiscreteInt(7, { name: hostileName, truncate: true }), 7)
  assert.equal(roundDiscreteIntForUpload(2.5, { name: hostileName }), 3)
})

test('coerceDiscreteInt: a Symbol name still reports the intended error', () => {
  // Template interpolation throws on a Symbol, so `${name}` inside the message
  // replaced the diagnostic with "Cannot convert a Symbol value to a string" and lost
  // both the error class check and the text. String(name) keeps the contract.
  const capture = (fn) => {
    try { fn() } catch (err) { return err }
    return null
  }
  const symbol = Symbol('seed')
  const nonFinite = capture(() => coerceDiscreteInt(NaN, { name: symbol }))
  assert.ok(nonFinite instanceof TypeError)
  assert.match(nonFinite.message, /finite number/)
  assert.match(nonFinite.message, /Symbol\(seed\)/)

  const outOfRange = capture(() => coerceDiscreteInt(DISCRETE_INT_LIMIT, { name: symbol }))
  assert.ok(outOfRange instanceof RangeError)
  assert.match(outOfRange.message, /2\^24/)

  const negative = capture(() => coerceDiscreteInt(-1, { name: symbol, unsigned: true }))
  assert.ok(negative instanceof RangeError)
  assert.match(negative.message, /non-negative/)

  // Non-string names that do stringify are still rendered, and a falsy name adds
  // no placeholder — the documented behaviour the label helper must preserve.
  assert.match(capture(() => coerceDiscreteInt(NaN, { name: 0 })).message, /finite number$/)
  assert.doesNotMatch(capture(() => coerceDiscreteInt(NaN, { name: 0 })).message, /"/)
  assert.match(capture(() => coerceDiscreteInt(NaN, { name: 'exposure' })).message, /"exposure"/)
})
