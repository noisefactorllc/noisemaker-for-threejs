import { test } from 'node:test'
import assert from 'node:assert'
import { ThreeFrameExportAdapter } from '../src/backend/three-frame-export.js'
import { installOfflineEngine } from './support/offline-engine.mjs'

// Gate: the installed three.js must expose every primitive ThreeBackend relies on.
// If any of these fail, bump/re-pin three.js before proceeding.
//
// `three` is a peer dependency, so an offline checkout has none. Resolve it
// dynamically: a missing package must skip the gate (it says nothing about the
// pin) instead of killing the file with ERR_MODULE_NOT_FOUND at link time.
// The boundary tests below import no `three`, so they always run.
const selection = installOfflineEngine()

const THREE = await (async () => {
  if (selection.three !== 'installed') return null
  return import('three')
})()

// A missing peer is a fact about this checkout, not a reason to skip: state it
// and keep the file green only for what it can prove. The gate names say which
// contract ran, so an offline run never reads as though the pinned package passed.
const gate = THREE
  ? test
  : (name, _fn) => test(`${name} — offline fixture (real peer absent)`, () => {
      assert.equal(selection.three, 'stub',
        'offline engine must report a stub selection when three is not installed')
    })

gate('three.js exposes GLSL3 (needed for #version 300 es via RawShaderMaterial)', () => {
  assert.ok(THREE.GLSL3)
})

gate('three.js exposes Data3DTexture (synth3d/filter3d volumes)', () => {
  assert.equal(typeof THREE.Data3DTexture, 'function')
})

gate('three.js exposes WebGLCubeRenderTarget (cubemap effects)', () => {
  assert.equal(typeof THREE.WebGLCubeRenderTarget, 'function')
})

gate('WebGLRenderTarget supports MRT via {count} option', () => {
  const rt = new THREE.WebGLRenderTarget(2, 2, { count: 2 })
  assert.ok(Array.isArray(rt.textures) && rt.textures.length === 2,
    'expected rt.textures to be an array of length 2')
  rt.dispose()
})

gate('three.js exposes HalfFloatType + UnsignedByteType (rgba16f / rgba8unorm)', () => {
  assert.equal(typeof THREE.HalfFloatType, 'number')
  assert.equal(typeof THREE.UnsignedByteType, 'number')
})

gate('three.js exposes RawShaderMaterial', () => {
  assert.equal(typeof THREE.RawShaderMaterial, 'function')
})

// --- device limit diagnostics: capabilities -> frame-export guard ---
//
// Every case below is decided by validateDescriptor() alone, before createSlot
// touches a single GL call, so these run with no installed `three` and no GL
// surface: an adapter built on an empty context still throws the guard's
// RangeError if validation rejects, and would fail loudly with "gl.createShader
// is not a function" if a descriptor ever slipped through.

function makeAdapter (capabilities) {
  const backend = { gl: {}, textures: new Map(), renderer: { resetState: () => {} } }
  if (capabilities) backend.capabilities = capabilities
  return new ThreeFrameExportAdapter(backend)
}

const descriptor = (width, height) => ({
  width, height, format: 'rgba8unorm', colorSpace: 'srgb', alphaMode: 'straight', fps: 60,
})

const rejectedBy = (pattern) => (error) =>
  error instanceof RangeError && pattern.test(error.message)

test('a 1x1 capability moves the axis boundary to 1 instead of the 2048 floor', () => {
  // MAX_TEXTURE_SIZE 1 is legal GL. The guard must track the reported value
  // rather than assume the ES 3.0 minimum, so 2x1 is already one pixel past it.
  // The accepted side (1x1) needs a full GL surface and is covered by the
  // three-frame-export guard tests; only the rejection path is asserted here.
  const adapter = makeAdapter({ maxTextureSize: 1 })
  for (const [width, height] of [[2, 1], [1, 2]]) {
    assert.throws(
      () => adapter.createSlot(0, descriptor(width, height)),
      rejectedBy(/texture size limit of 1\b/),
      `${width}x${height}`,
    )
  }
  assert.equal(adapter.slotCount, 0)
  // Same extents must pass an unprobed backend, whose assumed floor is 2048:
  // that proves the rejection above came from the reported capability.
  for (const [width, height] of [[2, 1], [1, 2]]) {
    try {
      makeAdapter().createSlot(0, descriptor(width, height))
    } catch (error) {
      assert.ok(!/texture size limit/.test(error.message), `${width}x${height}: ${error.message}`)
    }
  }
})

test('the axis guard and the byte cap report distinct causes at their boundaries', () => {
  // 16384-wide device: 16385x1 is past the axis; 16384x4097 is inside the axis
  // but 268,500,992 bytes > the 256 MiB cap. The two rejections must stay
  // distinguishable, or a caller cannot tell which limit to shrink.
  const adapter = makeAdapter({ maxTextureSize: 16384 })
  assert.throws(
    () => adapter.createSlot(0, descriptor(16385, 1)),
    rejectedBy(/texture size limit of 16384/),
  )
  assert.throws(
    () => adapter.createSlot(0, descriptor(16384, 4097)),
    rejectedBy(/too large/),
  )
  // Exactly-on-cap: 8192*8192*4 == 256 MiB is accepted by the byte cap, so it
  // cannot be the cause of any rejection at or below it. The axis limit is
  // above both extents, so no texture-size wording may appear either.
  for (const [width, height] of [[16384, 1], [8192, 8192]]) {
    try {
      adapter.createSlot(0, descriptor(width, height))
    } catch (error) {
      assert.ok(!/texture size limit/.test(error.message), `${width}x${height}: ${error.message}`)
      assert.ok(!/too large/.test(error.message), `${width}x${height}: ${error.message}`)
    }
  }
  assert.equal(adapter.slotCount, 0)
})
