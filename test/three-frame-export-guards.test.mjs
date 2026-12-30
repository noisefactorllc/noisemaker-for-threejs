import assert from 'node:assert/strict'
import test from 'node:test'
import { ThreeFrameExportAdapter } from '../src/backend/three-frame-export.js'

const FRAMEBUFFER_COMPLETE = 17

// Descriptor validation and slot allocation both happen before any GL object is
// created, so the rejection paths need no fake GL surface at all: an empty
// context would fail with "gl.createShader is not a function" if a descriptor
// ever slipped past validation.
function makeAdapter ({ gl = {}, maxTextureSize } = {}) {
  const backend = {
    gl,
    textures: new Map(),
    renderer: { resetState: () => {} },
  }
  if (maxTextureSize !== undefined) backend.capabilities = { maxTextureSize }
  return new ThreeFrameExportAdapter(backend)
}

// Just enough GL to let createSlot reach bufferData, which is the only place the
// validated byte length is observable from outside the module.
function makeAllocatingGl () {
  const allocated = []
  const gl = {
    TEXTURE_2D: 5,
    RGBA8: 6,
    RGBA: 7,
    UNSIGNED_BYTE: 8,
    TEXTURE_MIN_FILTER: 9,
    TEXTURE_MAG_FILTER: 10,
    TEXTURE_WRAP_S: 11,
    TEXTURE_WRAP_T: 12,
    NEAREST: 13,
    CLAMP_TO_EDGE: 14,
    FRAMEBUFFER: 15,
    COLOR_ATTACHMENT0: 16,
    FRAMEBUFFER_COMPLETE,
    PIXEL_PACK_BUFFER: 18,
    STREAM_READ: 19,
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    createShader: (type) => ({ kind: 'shader', type }),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => {},
    createProgram: () => ({ kind: 'program' }),
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    getUniformLocation: () => ({ kind: 'uniform' }),
    deleteProgram: () => {},
    createVertexArray: () => ({ kind: 'vao' }),
    deleteVertexArray: () => {},
    createTexture: () => ({ kind: 'texture' }),
    bindTexture: () => {},
    texImage2D: () => {},
    texParameteri: () => {},
    deleteTexture: () => {},
    createFramebuffer: () => ({ kind: 'framebuffer' }),
    bindFramebuffer: () => {},
    framebufferTexture2D: () => {},
    checkFramebufferStatus: () => FRAMEBUFFER_COMPLETE,
    deleteFramebuffer: () => {},
    createBuffer: () => ({ kind: 'buffer' }),
    bindBuffer: () => {},
    bufferData: (_target, byteLength) => { allocated.push(byteLength) },
    deleteBuffer: () => {},
    bindVertexArray: () => {},
    useProgram: () => {},
  }
  return { gl, allocated }
}

function desc (overrides = {}) {
  return { width: 4, height: 2, format: 'rgba8unorm', colorSpace: 'srgb', alphaMode: 'straight', fps: 60, ...overrides }
}

test('createSlot rejects non-object descriptors before touching GL', () => {
  const adapter = makeAdapter()
  for (const invalid of [null, undefined, 0, 'x', true]) {
    assert.throws(() => adapter.createSlot(0, invalid), TypeError, String(invalid))
  }
  // An array is an object, so it must fall through to the width check instead.
  assert.throws(() => adapter.createSlot(0, []), RangeError)
  assert.equal(adapter.slotCount, 0)
})

test('createSlot rejects zero, negative, fractional, and non-finite extents', () => {
  const adapter = makeAdapter()
  for (const width of [0, -1, 1.5, NaN, Infinity]) {
    assert.throws(() => adapter.createSlot(0, desc({ width })), RangeError, String(width))
  }
  for (const height of [0, -1, 1.5, NaN, Infinity]) {
    assert.throws(() => adapter.createSlot(0, desc({ height })), RangeError, String(height))
  }
  assert.equal(adapter.slotCount, 0)
})

test('createSlot refuses extents past the backend maxTextureSize before allocating', () => {
  // A 4096 device accepts 8192x1 nowhere: the guard must fire here rather than
  // surfacing later as an incomplete framebuffer.
  const adapter = makeAdapter({ maxTextureSize: 4096 })
  for (const [width, height] of [[8192, 1], [1, 8192], [4096, 4097]]) {
    assert.throws(
      () => adapter.createSlot(0, desc({ width, height })),
      (error) => error instanceof RangeError && /maxTextureSize|texture size/i.test(error.message),
      `${width}x${height}`,
    )
  }
  assert.equal(adapter.slotCount, 0)
})

test('createSlot falls back to the 2048 texture minimum when capabilities are absent or unusable', () => {
  // WebGL2 / ES 3.0 only guarantees MAX_TEXTURE_SIZE 2048, so an unprobed
  // backend must not assume a larger axis than that.
  for (const maxTextureSize of [undefined, 0, -4096, 1.5, NaN, Infinity, '4096']) {
    const adapter = makeAdapter({ maxTextureSize })
    assert.throws(
      () => adapter.createSlot(0, desc({ width: 2049, height: 1 })),
      (error) => error instanceof RangeError && /maxTextureSize|texture size/i.test(error.message),
      `limit ${String(maxTextureSize)}`,
    )
  }
  const { gl, allocated } = makeAllocatingGl()
  const adapter = makeAdapter({ gl })
  const slot = adapter.createSlot(0, desc({ width: 2048, height: 1 }))
  assert.equal(slot.data.length, 2048 * 4)
  assert.deepEqual(allocated, [2048 * 4])
})

test('createSlot accepts an extent at the device limit and rejects one pixel past it', () => {
  for (const [width, height] of [[4096, 2], [2, 4096]]) {
    const { gl, allocated } = makeAllocatingGl()
    const adapter = makeAdapter({ gl, maxTextureSize: 4096 })
    const slot = adapter.createSlot(0, desc({ width, height }))
    assert.equal(slot.frame.rowStride, width * 4, `${width}x${height} rowStride`)
    assert.equal(slot.data.length, width * height * 4, `${width}x${height} data length`)
    assert.deepEqual(allocated, [width * height * 4], `${width}x${height} pixel buffer size`)
    assert.equal(adapter.slotCount, 1)
  }
  for (const [width, height] of [[4097, 2], [2, 4097]]) {
    const adapter = makeAdapter({ maxTextureSize: 4096 })
    assert.throws(
      () => adapter.createSlot(0, desc({ width, height })),
      RangeError,
      `${width}x${height}`,
    )
    assert.equal(adapter.slotCount, 0)
  }
})

test('createSlot rejects extents past the byte budget even inside the device limit', () => {
  // 16384x16384 is legal for the device and a safe integer product, but it
  // would allocate a 1 GiB staging array plus a matching pixel-pack buffer.
  // These cases sit just above a 256 MiB budget so the observed failure is the
  // budget, not the axis limit.
  const adapter = makeAdapter({ maxTextureSize: 16384 })
  for (const [width, height] of [[8192, 8193], [16384, 4097]]) {
    assert.equal(Number.isSafeInteger(width * height * 4), true, `${width}x${height} product is safe`)
    assert.throws(
      () => adapter.createSlot(0, desc({ width, height })),
      (error) => error instanceof RangeError && /too large/i.test(error.message),
      `${width}x${height}`,
    )
  }
  // The largest budgeted extent still allocates exactly its derived size.
  const { gl, allocated } = makeAllocatingGl()
  const okAdapter = makeAdapter({ gl, maxTextureSize: 16384 })
  const slot = okAdapter.createSlot(0, desc({ width: 8192, height: 8192 }))
  assert.equal(slot.data.length, 8192 * 8192 * 4)
  assert.deepEqual(allocated, [8192 * 8192 * 4])
  assert.equal(okAdapter.slotCount, 1)
})

test('createSlot rejects a byte length that would overflow a safe integer', () => {
  // A backend that advertises an enormous MAX_TEXTURE_SIZE can still pair two
  // axis-legal extents whose RGBA8 product exceeds Number.MAX_SAFE_INTEGER.
  const limit = Number.MAX_SAFE_INTEGER
  const adapter = makeAdapter({ maxTextureSize: limit })
  const side = 2 ** 27
  assert.equal(Number.isSafeInteger(side), true)
  assert.equal(Number.isSafeInteger(side * side * 4), false)
  assert.throws(
    () => adapter.createSlot(0, desc({ width: side, height: side })),
    (error) => error instanceof RangeError && /too large/i.test(error.message),
  )
  assert.equal(adapter.slotCount, 0)
})

test('createSlot rejects unsupported format, colorSpace, alphaMode, and fps values', () => {
  const adapter = makeAdapter({ maxTextureSize: 4096 })
  assert.throws(() => adapter.createSlot(0, desc({ format: 'rgba16float' })), TypeError)
  assert.throws(() => adapter.createSlot(0, desc({ colorSpace: 'p3' })), TypeError)
  assert.throws(() => adapter.createSlot(0, desc({ alphaMode: 'STRAIGHT' })), TypeError)
  assert.throws(() => adapter.createSlot(0, desc({ alphaMode: 'toString' })), TypeError)
  assert.throws(() => adapter.createSlot(0, desc({ fps: 0 })), RangeError)
  assert.throws(() => adapter.createSlot(0, desc({ fps: NaN })), RangeError)
  assert.throws(() => adapter.createSlot(0, desc({ fps: '60' })), RangeError)
  assert.equal(adapter.slotCount, 0)
})

test('slot-state guards reject before any GL work', () => {
  const adapter = makeAdapter()
  const live = { destroyed: false, registered: true, fence: { kind: 'fence' }, ready: false, width: 4, height: 2 }

  // A second begin on a slot with a live fence must not issue GPU commands.
  assert.throws(() => adapter.begin(live, 'src'), /already pending/i)
  // poll/read on a slot with no fence, and read before the fence signals.
  assert.throws(() => adapter.poll({ ...live, fence: null }), /no pending fence/i)
  assert.throws(() => adapter.read(live), /not ready/i)

  // Destroyed or unregistered slots are unusable through every entry point.
  const dead = { ...live, destroyed: true }
  assert.throws(() => adapter.begin(dead, 'src'), /not usable/i)
  assert.throws(() => adapter.poll(dead), /not usable/i)
  assert.throws(() => adapter.read(dead), /not usable/i)
  assert.throws(() => adapter.poll({ ...live, registered: false }), /not usable/i)

  // destroySlot is idempotent and tolerates a missing slot.
  assert.doesNotThrow(() => adapter.destroySlot(null))
  assert.doesNotThrow(() => adapter.destroySlot({ destroyed: true }))
})
