// Zero-dimension / negative / non-finite canvas, output and atlas size guards (2.x).
//
// Sizes reach the runtime from user options, DOM client rects, EffectComposer
// setSize and media/atlas bindings. None of them may become a render-target or
// atlas dimension: 0 would allocate an empty surface, a negative or NaN value
// produces NaN uniforms and a divide-by-zero aspect instead of a frame. A
// resize to 0x0 must keep the last valid size rather than collapsing the
// surface. This file runs in plain Node — the guard module imports no `three`,
// so no GPU, vendor bundle or npm install is needed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { sanitizeDimension, sanitizeSize, isUsableSize, safeAspect } from '../src/runtime/sanitize-size.js'

const BAD = [0, -1, -8, -0.5, NaN, Infinity, -Infinity, undefined, null, '64', {}, []]

function assertUsable (size, label) {
  for (const name of ['width', 'height']) {
    const value = size[name]
    assert.equal(typeof value, 'number', `${label}: ${name} is not a number`)
    assert.ok(Number.isFinite(value), `${label}: ${name} is non-finite (${value})`)
    assert.ok(Number.isInteger(value), `${label}: ${name} is not an integer (${value})`)
    assert.ok(value >= 1, `${label}: ${name} is below 1 (${value})`)
  }
}

test('a single dimension is a positive integer for every bad input', () => {
  for (const value of BAD) {
    const got = sanitizeDimension(value)
    assert.ok(Number.isFinite(got) && Number.isInteger(got) && got >= 1, `dimension ${String(value)} -> ${got}`)
  }
  assert.equal(sanitizeDimension(320.9), 320)
})

test('0x0 never throws RangeError and never yields a zero/NaN dimension', () => {
  for (const width of BAD) {
    for (const height of BAD) {
      const size = sanitizeSize(width, height)
      assertUsable(size, `${String(width)}x${String(height)}`)
      const aspect = safeAspect(width, height)
      assert.ok(Number.isFinite(aspect) && aspect > 0, `aspect ${String(width)}x${String(height)} -> ${aspect}`)
    }
  }
})

test('resizing to 0x0 preserves the previous valid state per axis', () => {
  assert.deepEqual(sanitizeSize(0, 0, { width: 300, height: 150 }), { width: 300, height: 150 })
  assert.deepEqual(sanitizeSize(0, 240, { width: 640, height: 480 }), { width: 640, height: 240 })
  assert.deepEqual(sanitizeSize(640, 480), { width: 640, height: 480 })
  // Repeated collapse keeps the last good size instead of drifting to 1x1.
  let state = { width: 512, height: 384 }
  for (const bad of BAD) state = sanitizeSize(bad, bad, state)
  assert.deepEqual(state, { width: 512, height: 384 })
})

test('isUsableSize gates texture and atlas allocation', () => {
  assert.equal(isUsableSize(4, 4), true)
  for (const bad of BAD) {
    assert.equal(isUsableSize(bad, 4), false, `${String(bad)} width accepted`)
    assert.equal(isUsableSize(4, bad), false, `${String(bad)} height accepted`)
  }
})

test('every sizing caller routes through the guard module', () => {
  const callers = {
    'src/integration/canvas.js': /sanitizeSize\(/,
    'src/integration/pass.js': /sanitizeSize\(/,
    'src/integration/texture.js': /sanitizeSize\(/,
    'src/runtime/create-three-pipeline.js': /sanitizeSize\(/,
    'src/backend/three-backend.js': /sanitizeDimension\(/,
  }
  for (const [file, pattern] of Object.entries(callers)) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    assert.match(source, /sanitize-size\.js/, `${file} does not import the size guard`)
    assert.match(source, pattern, `${file} does not apply the size guard`)
  }
})
