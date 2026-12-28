import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeDimension, sanitizeSize, isUsableSize, safeAspect } from '../src/runtime/sanitize-size.js'

// Canvas/output/atlas dimensions reach the runtime from user options, DOM client
// rects and resize callbacks. Zero, negative and non-finite values must never
// reach a texture/render-target/atlas size, and a resize must not lose the last
// valid size. These cases run in plain Node: the module has no three/GPU import.
const BAD = [0, -1, -8, -0.5, NaN, Infinity, -Infinity, undefined, null, '64', {}, []]

test('sanitizeDimension rejects zero, negative and non-finite sizes', () => {
  for (const value of [0, -1, -8, -0.5, NaN, Infinity, -Infinity]) {
    const got = sanitizeDimension(value)
    assert.ok(Number.isFinite(got) && got >= 1, `dimension ${String(value)} -> ${got}`)
    assert.equal(got, 1)
  }
})

test('sanitizeDimension keeps valid integers and floors fractions', () => {
  assert.equal(sanitizeDimension(320), 320)
  assert.equal(sanitizeDimension(320.9), 320)
  assert.equal(sanitizeDimension(1), 1)
})

test('sanitizeSize falls back per axis to the previous valid size', () => {
  for (const width of BAD) {
    for (const height of BAD) {
      const got = sanitizeSize(width, height, { width: 640, height: 480 })
      assert.deepEqual(got, { width: 640, height: 480 })
    }
  }
  // 0x0 (a collapsed/zero-size canvas) preserves the previous size, not 1x1.
  assert.deepEqual(sanitizeSize(0, 0, { width: 300, height: 150 }), { width: 300, height: 150 })
  // Mixed: a valid axis is kept, only the invalid one falls back.
  assert.deepEqual(sanitizeSize(0, 240, { width: 640, height: 480 }), { width: 640, height: 240 })
  // No previous state: a safe default, never 0/NaN.
  assert.deepEqual(sanitizeSize(0, NaN), { width: 1, height: 1 })
})

test('sanitizeSize never returns NaN, negative or zero dimensions', () => {
  for (const width of [...BAD, 16, 1]) {
    for (const height of [...BAD, 32, 1]) {
      const { width: w, height: h } = sanitizeSize(width, height, { width: 128, height: 128 })
      for (const value of [w, h]) {
        assert.equal(typeof value, 'number')
        assert.ok(Number.isFinite(value), `non-finite ${value}`)
        assert.ok(value >= 1, `out-of-range ${value}`)
        assert.ok(Number.isInteger(value), `non-integer ${value}`)
      }
    }
  }
})

test('isUsableSize gates texture allocation', () => {
  assert.equal(isUsableSize(4, 4), true)
  assert.equal(isUsableSize(0, 4), false)
  assert.equal(isUsableSize(4, 0), false)
  assert.equal(isUsableSize(NaN, 4), false)
  assert.equal(isUsableSize(4, Infinity), false)
  assert.equal(isUsableSize(-4, 4), false)
})

test('safeAspect stays finite and positive for zero and non-finite sizes', () => {
  for (const width of BAD) {
    for (const height of BAD) {
      const aspect = safeAspect(width, height)
      assert.ok(Number.isFinite(aspect) && aspect > 0, `aspect ${width}x${height} -> ${aspect}`)
    }
  }
  assert.equal(safeAspect(320, 160), 2)
  // A 0x0 resize would be 0/0 = NaN: report a usable aspect instead.
  assert.equal(safeAspect(0, 0, 1.5), 1)
})
