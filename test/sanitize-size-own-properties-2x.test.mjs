import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeSize, sanitizeDimension } from '../src/runtime/sanitize-size.js'

// The per-axis fallback in sanitizeSize is the previous size handed back by a
// caller (EffectComposer's renderer size, a pass's own width/height). Only the
// components the caller actually set may become a surface: an inherited
// Object.prototype width (a polluted prototype, or a size object built on a
// prototype) and an accessor are not caller-supplied dimensions. These cases
// run in plain Node; the module imports nothing.

function withPrototypeDimension (descriptor, run) {
  Object.defineProperty(Object.prototype, 'width', descriptor)
  Object.defineProperty(Object.prototype, 'height', { value: 2048, writable: true, configurable: true })
  try {
    return run()
  } finally {
    delete Object.prototype.width
    delete Object.prototype.height
  }
}

test('an inherited Object.prototype size never becomes the fallback surface', () => {
  withPrototypeDimension({ value: 4096, writable: true, configurable: true }, () => {
    assert.deepEqual(sanitizeSize(0, 0, {}), { width: 1, height: 1 })
    assert.deepEqual(sanitizeSize(NaN, -1, {}), { width: 1, height: 1 })
    // A real own component still wins; only the missing one falls to 1.
    assert.deepEqual(sanitizeSize(0, 0, { width: 300 }), { width: 300, height: 1 })
  })
})

test('a size object built on a prototype falls back only for its own axes', () => {
  const prototype = { width: 640, height: 480 }
  const previous = Object.create(prototype)
  assert.deepEqual(sanitizeSize(0, 0, previous), { width: 1, height: 1 })
  previous.width = 300
  assert.deepEqual(sanitizeSize(0, 0, previous), { width: 300, height: 1 })
})

test('an accessor fallback is ignored and cannot throw out of the guard', () => {
  const throwing = {
    get width () { throw new Error('fallback getter ran') },
    get height () { throw new Error('fallback getter ran') },
  }
  assert.deepEqual(sanitizeSize(0, 0, throwing), { width: 1, height: 1 })
  // A getter that would return a plausible number is still not a plain size.
  assert.deepEqual(sanitizeSize(0, 0, { get width () { return 4096 }, height: 480 }), { width: 1, height: 480 })
  // A usable current pair never reads the fallback at all.
  assert.deepEqual(sanitizeSize(640, 480, throwing), { width: 640, height: 480 })
})

test('plain, frozen and null-prototype fallbacks keep working', () => {
  assert.deepEqual(sanitizeSize(0, 0, { width: 640, height: 480 }), { width: 640, height: 480 })
  assert.deepEqual(sanitizeSize(0, 0, Object.freeze({ width: 640, height: 480 })), { width: 640, height: 480 })
  const bare = Object.create(null)
  bare.width = 320
  bare.height = 240
  assert.deepEqual(sanitizeSize(0, 0, bare), { width: 320, height: 240 })
  // Non-object fallbacks are unchanged: they are not read at all.
  for (const fallback of [null, undefined, 0, 5, '640', true]) {
    assert.deepEqual(sanitizeSize(0, 0, fallback), { width: 1, height: 1 }, String(fallback))
    assert.deepEqual(sanitizeSize(640, 480, fallback), { width: 640, height: 480 }, String(fallback))
  }
})

test('a repeated bad resize keeps the last good size under a polluted prototype', () => {
  withPrototypeDimension({ value: 4096, writable: true, configurable: true }, () => {
    let size = { width: 800, height: 600 }
    for (const bad of [0, -0, NaN, -Infinity, null, undefined]) {
      size = sanitizeSize(bad, bad, size)
      assert.deepEqual(size, { width: 800, height: 600 }, String(bad))
    }
    size = sanitizeSize(1024, 512, size)
    assert.deepEqual(size, { width: 1024, height: 512 })
  })
})

test('sanitizeDimension keeps its frozen-constant contract', () => {
  // The default fallback is a frozen literal; the guard must not depend on
  // reading it through the prototype chain either.
  assert.equal(sanitizeDimension(0), 1)
  assert.equal(sanitizeDimension(0, 8), 8)
  assert.equal(sanitizeDimension(0, undefined), 1)
})
