import assert from 'node:assert/strict'
import test from 'node:test'
import { isLiveImage } from '../parity/live-image.mjs'

const samples = 65536

test('a noise render that reaches 0 in part of its field is live', () => {
  // The installed-consumer texture and recovery readbacks at 2.0.0-pre.22.
  assert.equal(isLiveImage({ samples, min: 0, max: 1.669922, mean: 0.639219 }, samples), true)
  assert.equal(isLiveImage({ samples, min: 0, max: 1, mean: 0.563842 }, samples), true)
})

test('a constant image is not live, whatever its value', () => {
  for (const value of [0.25, 0.5, 1, 1.5]) {
    assert.equal(isLiveImage({ samples, min: value, max: value, mean: value }, samples), false, String(value))
  }
})

test('an all-zero image is not live', () => {
  assert.equal(isLiveImage({ samples, min: 0, max: 0, mean: 0 }, samples), false)
})

test('a missing, short or dim readback is not live', () => {
  assert.equal(isLiveImage(undefined, samples), false)
  assert.equal(isLiveImage({}, samples), false)
  assert.equal(isLiveImage({ samples: samples - 4, min: 0, max: 1, mean: 0.5 }, samples), false)
  assert.equal(isLiveImage({ samples, min: 0, max: 0.9, mean: 0.5 }, samples), false)
  assert.equal(isLiveImage({ samples, min: 0.6, max: 1, mean: 0.8 }, samples), false)
  assert.equal(isLiveImage({ samples, min: 0, max: 1, mean: 0.05 }, samples), false)
})

test('a readback needs a usable sample count of its own', () => {
  // A stats object with no count must not borrow the caller's expectation.
  assert.equal(isLiveImage({ min: 0, max: 1, mean: 0.5 }), false)
  assert.equal(isLiveImage({ min: 0, max: 1, mean: 0.5 }, samples), false)
  // A zero-fill readback of an empty texture counts as no samples.
  assert.equal(isLiveImage({ samples: 0, min: 0, max: 1, mean: 0.5 }, 0), false)
  // A fractional or negative count is never a full readback.
  assert.equal(isLiveImage({ samples: samples - 0.5, min: 0, max: 1, mean: 0.5 }, samples), false)
  assert.equal(isLiveImage({ samples, min: 0, max: 1, mean: 0.5 }, -samples), false)
})

test('an unbounded readback extreme is not live', () => {
  // An infinite min or max satisfies both `max >= 1` and `max - min > 0.5`, so
  // a reduction that divided by zero would read as live without the finiteness
  // gate. A NaN extreme already fails every comparison; it is listed so the
  // gates cannot be relaxed without a test noticing.
  assert.equal(isLiveImage({ samples, min: 0, max: Infinity, mean: 0.5 }, samples), false)
  assert.equal(isLiveImage({ samples, min: -Infinity, max: 1, mean: 0.5 }, samples), false)
  assert.equal(isLiveImage({ samples, min: 0, max: NaN, mean: 0.5 }, samples), false)
  assert.equal(isLiveImage({ samples, min: 0, max: 1, mean: NaN }, samples), false)
  assert.equal(isLiveImage({ samples, min: NaN, max: 1, mean: 0.5 }, samples), false)
})

test('the liveness gates are strict at their boundaries', () => {
  // max >= 1 is inclusive; the mean > 0.1 gate is not.
  assert.equal(isLiveImage({ samples, min: 0, max: 1, mean: 1 }, samples), true)
  assert.equal(isLiveImage({ samples, min: 0, max: 0.999999, mean: 0.5 }, samples), false)
  assert.equal(isLiveImage({ samples, min: 0, max: 1, mean: 0.1000000001 }, samples), true)
  // `max - min > 0.5` is strict: a spread of exactly 0.5 is not live.
  assert.equal(isLiveImage({ samples, min: 0.5, max: 1, mean: 0.6 }, samples), false)
  assert.equal(isLiveImage({ samples, min: 0.499, max: 1, mean: 0.6 }, samples), true)
  // A mean of exactly 0.1 is not live.
  assert.equal(isLiveImage({ samples, min: 0, max: 1, mean: 0.1 }, samples), false)
})
