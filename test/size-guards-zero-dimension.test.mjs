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

// --- boundary regressions -------------------------------------------------
// The cases below pin the guard edges a resize path can realistically hit:
// signed zero, values that floor to 0, the exact 1px minimum, strings that
// look numeric, and previous sizes that are themselves unusable.

test('sanitizeDimension rejects signed zero and values that floor below 1', () => {
  assert.equal(sanitizeDimension(-0), 1)
  assert.ok(Object.is(sanitizeDimension(-0), 1), 'signed zero must not survive as -0')
  assert.equal(sanitizeDimension(0.999), 1)
  assert.equal(sanitizeDimension(Number.MIN_VALUE), 1)
  assert.equal(sanitizeDimension('8'), 1)
  assert.equal(sanitizeDimension(true), 1)
  // 1 is the smallest value that may reach a texture; 1.9 floors to it.
  assert.equal(sanitizeDimension(1), 1)
  assert.equal(sanitizeDimension(1.9), 1)
  // A real 1px wins over a larger fallback: the minimum is not "greater than 1".
  assert.equal(sanitizeDimension(1, 320), 1)
  assert.equal(sanitizeDimension(1, 4096), 1)
  assert.equal(sanitizeDimension(1.9, 320), 1)
  // ...while anything that floors to 0 defers to that fallback instead.
  assert.equal(sanitizeDimension(0.999, 320), 320)
  assert.equal(sanitizeDimension(0, 320), 320)
})

test('sanitizeDimension floors a usable fallback and ignores unusable ones', () => {
  assert.equal(sanitizeDimension(0, 8), 8)
  assert.equal(sanitizeDimension(0, 100.9), 100)
  assert.equal(sanitizeDimension(NaN, 1), 1)
  // A valid value always wins, even against a fractional fallback.
  assert.equal(sanitizeDimension(8, 0.5), 8)
  for (const fallback of [0, -1, 0.5, NaN, Infinity, -Infinity, undefined, null, '64']) {
    const got = sanitizeDimension(0, fallback)
    assert.equal(got, 1, `fallback ${String(fallback)} -> ${got}`)
  }
})

test('sanitizeSize survives a missing or unusable previous size', () => {
  assert.deepEqual(sanitizeSize(0, 0, null), { width: 1, height: 1 })
  assert.deepEqual(sanitizeSize(0, 0, {}), { width: 1, height: 1 })
  assert.deepEqual(sanitizeSize(0, 0, { width: NaN, height: -3 }), { width: 1, height: 1 })
  // The fallback is sanitized too: a fractional previous size is floored.
  assert.deepEqual(sanitizeSize(0, 0, { width: 640.9, height: 480.2 }), { width: 640, height: 480 })
  // A usable current pair ignores a collapsed previous size entirely.
  assert.deepEqual(sanitizeSize(640, 480, { width: 0, height: 0 }), { width: 640, height: 480 })
  // A sub-pixel pair floors to 0, which is below 1, so it takes the fallback
  // (it must not quietly become the 1px minimum).
  assert.deepEqual(sanitizeSize(0.4, 0.6, { width: 2, height: 3 }), { width: 2, height: 3 })
  // One step up is a real 1px and wins: the exact minimum is usable, so a
  // genuine 1x1 surface is kept instead of being replaced by the last size.
  assert.deepEqual(sanitizeSize(1, 1, { width: 640, height: 480 }), { width: 1, height: 1 })
  assert.deepEqual(sanitizeSize(1, 480, { width: 640, height: 480 }), { width: 1, height: 480 })
  assert.deepEqual(sanitizeSize(640, 1, { width: 640, height: 480 }), { width: 640, height: 1 })
  assert.deepEqual(sanitizeSize(1.9, 1.9, { width: 640, height: 480 }), { width: 1, height: 1 })
})

test('sanitizeSize keeps the valid axis for every bad value on the other axis', () => {
  for (const value of BAD) {
    assert.deepEqual(
      sanitizeSize(value, 240, { width: 640, height: 480 }),
      { width: 640, height: 240 },
      `bad width ${String(value)}`
    )
    assert.deepEqual(
      sanitizeSize(320, value, { width: 640, height: 480 }),
      { width: 320, height: 480 },
      `bad height ${String(value)}`
    )
  }
})

test('a repeated zero-size resize keeps the last good size', () => {
  let size = { width: 800, height: 600 }
  for (const bad of [0, -0, NaN, -Infinity, null, undefined]) {
    size = sanitizeSize(bad, bad, size)
    assert.deepEqual(size, { width: 800, height: 600 }, `after ${String(bad)}`)
  }
  // Once a real size arrives the guard adopts it and keeps guarding it.
  size = sanitizeSize(1024, 512, size)
  assert.deepEqual(size, { width: 1024, height: 512 })
})

test('isUsableSize treats 1 as the exact minimum and rejects look-alike numbers', () => {
  assert.equal(isUsableSize(1, 1), true)
  assert.equal(isUsableSize(1, 4096), true)
  assert.equal(isUsableSize(0.999, 4), false)
  assert.equal(isUsableSize(4, 0.999), false)
  assert.equal(isUsableSize(1e-9, 4), false)
  assert.equal(isUsableSize('4', 4), false)
  assert.equal(isUsableSize(true, 4), false)
  assert.equal(isUsableSize(4, null), false)
  // The gate checks positivity, not integrality; sanitizeSize does the flooring.
  assert.equal(isUsableSize(4.5, 4), true)
})

test('safeAspect collapses an invalid axis against the valid one', () => {
  // Only the broken axis is replaced by 1, so the valid axis still shows up.
  assert.equal(safeAspect(0, 100), 1 / 100)
  assert.equal(safeAspect(100, 0), 100 / 1)
  assert.equal(safeAspect(1, 1000), 1 / 1000)
  assert.equal(safeAspect(NaN, 0), 1)
  assert.equal(safeAspect(-0, -0), 1)
})

test('safeAspect never lets a degenerate size leak a bad aspect or fallback', () => {
  // sanitizeSize already floors both axes to >= 1, so the aspect of a
  // degenerate pair is deterministic (1x1 -> 1) whatever fallback is passed.
  // The callers still pass one, so assert it can never become the result.
  for (const fallback of [1.5, 2, 0.5, 0, -2, NaN, Infinity, -Infinity, '1.5', null, undefined]) {
    const aspect = safeAspect(0, 0, fallback)
    assert.equal(aspect, 1, `fallback ${String(fallback)} -> ${aspect}`)
    assert.ok(Number.isInteger(aspect), `fallback ${String(fallback)} -> ${aspect}`)
  }
  // Same for the zero/non-finite cross product: always finite, always > 0.
  for (const width of BAD) {
    for (const height of BAD) {
      assert.equal(safeAspect(width, height, 0), safeAspect(width, height), `${String(width)}x${String(height)}`)
    }
  }
})
