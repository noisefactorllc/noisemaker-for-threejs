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
