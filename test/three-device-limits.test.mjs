import assert from 'node:assert/strict'
import test from 'node:test'

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || {
  define() {},
  get() {},
  whenDefined() { return Promise.resolve() },
}
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } },
  head: { appendChild() {} },
  body: { appendChild() {} },
}

// src/backend/three-backend.js has two module-scope dependencies absent in a plain offline
// checkout: the `three` peer/dev package, and the git-ignored vendored engine bundle that
// src/engine-browser.js imports statically (`vendor/noisemaker/` is fetched by vendor/fetch.sh).
// Either one fails the file with ERR_MODULE_NOT_FOUND before a single test runs, even though every
// test here only drives ThreeBackend.init() / probeColorBytesPerSample against a fake GL context.
// Resolve the real modules when installed; otherwise map each to an inert stub. Register the hooks
// before the dynamic import below, since static imports are hoisted above hook installation.
const THREE_STUB = `
export const ColorManagement = { enabled: true }
export const GLSL3 = '300 es'
export const HalfFloatType = 1016
export const FloatType = 1015
export const UnsignedByteType = 1009
export const RGBAFormat = 1023
export const NearestFilter = 1003
export const LinearFilter = 1006
export const LinearMipmapLinearFilter = 1008
export const ClampToEdgeWrapping = 1001
export const NoColorSpace = ''
export const AddEquation = 100
export const CustomBlending = 101
export const NoBlending = 102
export const LessDepth = 103
export const BackSide = 104
export const DoubleSide = 105
export const FrontSide = 106
export const ZeroFactor = 200
export const OneFactor = 201
export const SrcColorFactor = 202
export const OneMinusSrcColorFactor = 203
export const SrcAlphaFactor = 204
export const OneMinusSrcAlphaFactor = 205
export const DstAlphaFactor = 206
export const OneMinusDstAlphaFactor = 207
export const DstColorFactor = 208
export const OneMinusDstColorFactor = 209
export class Vector3 { constructor (x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z } }
export class Vector4 { constructor (x = 0, y = 0, z = 0, w = 1) { this.x = x; this.y = y; this.z = z; this.w = w } }
export class Color { constructor (r = 1, g = 1, b = 1) { this.r = r; this.g = g; this.b = b } }
export class Sphere { constructor (center, radius) { this.center = center; this.radius = radius } }
export class BufferAttribute { constructor (array, itemSize = 1) { this.array = array; this.itemSize = itemSize } }
export class BufferGeometry { setAttribute () { return this } }
export class Scene { constructor () { this.children = [] } add (o) { this.children.push(o) } }
export class Camera { constructor () {} }
export class Points { constructor (geometry, material) { this.geometry = geometry; this.material = material } }
export class Mesh { constructor (geometry, material) { this.geometry = geometry; this.material = material } }
export class Texture { constructor (o) { Object.assign(this, o || {}); this.needsUpdate = false } dispose () {} }
export class RawShaderMaterial { constructor (o) { Object.assign(this, o || {}); this.uniforms = this.uniforms || {} } dispose () {} }
export class DataTexture { constructor (data, w, h) { this.image = { data, width: w, height: h }; this.needsUpdate = false } dispose () {} }
export class WebGLRenderTarget {
  constructor (width, height, options = {}) {
    this.width = width; this.height = height
    this.textures = Array.from({ length: options.count || 1 }, () => ({}))
    this.texture = this.textures[0]
  }
  setSize () {} dispose () {}
}
`

const ENGINE_STUB = `
export class Backend {
  constructor () { this.capabilities = {}; this.programs = new Map(); this.textures = new Map() }
  async init () {}
}
export class FrameExportQueue { constructor () {} }
export class WebGL2Backend extends Backend {}
export class Pipeline { constructor () {} }
export const createPipeline = () => null
export const compileGraph = () => ({})
export const extractEffectNamesFromDsl = () => []
export const core = {}
`

await (async () => {
  const { createRequire, registerHooks } = await import('node:module')
  const { existsSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const require = createRequire(import.meta.url)
  const installed = (specifier) => {
    try { require.resolve(specifier); return true } catch { return false }
  }
  const dataUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`
  const threeUrl = installed('three') ? null : dataUrl(THREE_STUB)
  // The vendored engine is git-ignored; src/engine-browser.js imports it by relative path from
  // src/, so the hook matches that specifier wherever it is resolved from.
  const vendorCore = fileURLToPath(new URL('../vendor/noisemaker/noisemaker-shaders-core.esm.js', import.meta.url))
  const engineUrl = existsSync(vendorCore) ? null : dataUrl(ENGINE_STUB)
  registerHooks({
    resolve (specifier, context, nextResolve) {
      if (threeUrl && specifier === 'three') return { url: threeUrl, shortCircuit: true }
      if (engineUrl && specifier.endsWith('noisemaker-shaders-core.esm.js')) {
        return { url: engineUrl, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
})()

const { ThreeBackend } = await import('../src/backend/three-backend.js')

function makeGl({
  maxTextureSize = 8192,
  maxColorBytes = 32,
  framebufferAvailable = true,
  textureFailureAt = -1,
  textureThrowAt = -1,
  probeError = false,
  maxDrawBuffers = 8,
} = {}) {
  const readFramebuffer = { name: 'caller-read' }
  const drawFramebuffer = { name: 'caller-draw' }
  const boundTexture = { name: 'caller-texture' }
  let readBinding = readFramebuffer
  let drawBinding = drawFramebuffer
  let textureBinding = boundTexture
  let currentTexture = null
  let nextId = 0
  const attachments = new Map()
  const deletedTextures = []
  const deletedFramebuffers = []
  const framebufferBindCalls = []
  const errors = []
  let textureAllocationCount = 0

  const gl = {
    MAX_DRAW_BUFFERS: 1,
    MAX_TEXTURE_SIZE: 2,
    READ_FRAMEBUFFER_BINDING: 3,
    DRAW_FRAMEBUFFER_BINDING: 4,
    TEXTURE_BINDING_2D: 5,
    READ_FRAMEBUFFER: 6,
    DRAW_FRAMEBUFFER: 7,
    FRAMEBUFFER: 8,
    TEXTURE_2D: 9,
    RGBA32F: 10,
    RGBA16F: 11,
    RGBA: 12,
    FLOAT: 13,
    HALF_FLOAT: 14,
    COLOR_ATTACHMENT0: 20,
    FRAMEBUFFER_COMPLETE: 30,
    FRAMEBUFFER_UNSUPPORTED: 31,
    INVALID_OPERATION: 32,
    OUT_OF_MEMORY: 33,
    NO_ERROR: 0,

    getParameter(parameter) {
      if (parameter === this.MAX_DRAW_BUFFERS) return maxDrawBuffers
      if (parameter === this.MAX_TEXTURE_SIZE) return maxTextureSize
      if (parameter === this.READ_FRAMEBUFFER_BINDING) return readBinding
      if (parameter === this.DRAW_FRAMEBUFFER_BINDING) return drawBinding
      if (parameter === this.TEXTURE_BINDING_2D) return textureBinding
      throw new Error(`unexpected getParameter(${parameter})`)
    },
    createFramebuffer() {
      if (!framebufferAvailable) {
        errors.push(this.OUT_OF_MEMORY)
        return null
      }
      return { name: `probe-fbo-${nextId++}` }
    },
    bindFramebuffer(target, framebuffer) {
      framebufferBindCalls.push({ target, framebuffer })
      if (target === this.READ_FRAMEBUFFER) readBinding = framebuffer
      else if (target === this.DRAW_FRAMEBUFFER) drawBinding = framebuffer
      else if (target === this.FRAMEBUFFER) readBinding = drawBinding = framebuffer
      else throw new Error(`unexpected framebuffer target ${target}`)
    },
    deleteFramebuffer(framebuffer) { deletedFramebuffers.push(framebuffer) },
    createTexture() {
      if (textureAllocationCount === textureThrowAt) {
        textureAllocationCount++
        throw new Error('context lost')
      }
      if (textureAllocationCount++ === textureFailureAt) {
        errors.push(this.OUT_OF_MEMORY)
        return null
      }
      return { name: `probe-texture-${nextId++}`, bytes: 0 }
    },
    bindTexture(target, texture) {
      assert.equal(target, this.TEXTURE_2D)
      textureBinding = texture
      currentTexture = texture
    },
    texImage2D(target, _level, internalFormat) {
      assert.equal(target, this.TEXTURE_2D)
      currentTexture.bytes = internalFormat === this.RGBA32F ? 16 : 8
    },
    framebufferTexture2D(target, attachment, _textureTarget, texture) {
      assert.equal(target, this.DRAW_FRAMEBUFFER)
      if (texture) attachments.set(attachment, texture)
      else attachments.delete(attachment)
    },
    drawBuffers() {},
    checkFramebufferStatus(target) {
      assert.equal(target, this.DRAW_FRAMEBUFFER)
      const bytes = [...attachments.values()].reduce((sum, texture) => sum + texture.bytes, 0)
      if (probeError && bytes > maxColorBytes) errors.push(this.INVALID_OPERATION)
      return bytes > 0 && bytes <= maxColorBytes
        ? this.FRAMEBUFFER_COMPLETE
        : this.FRAMEBUFFER_UNSUPPORTED
    },
    deleteTexture(texture) { deletedTextures.push(texture) },
    getError() { return errors.shift() ?? this.NO_ERROR },
  }

  return {
    gl,
    readFramebuffer,
    drawFramebuffer,
    boundTexture,
    deletedTextures,
    deletedFramebuffers,
    framebufferBindCalls,
    errors,
    bindings: () => ({ readBinding, drawBinding, textureBinding }),
  }
}

test('ThreeBackend reports device texture and MRT limits without disturbing shared GL state', async () => {
  const harness = makeGl({ maxTextureSize: 8192, maxColorBytes: 32, probeError: true })
  const renderer = { getContext: () => harness.gl }
  const backend = new ThreeBackend(renderer)

  await backend.init()

  assert.equal(backend.capabilities.maxTextureSize, 8192)
  assert.equal(backend.capabilities.maxDrawBuffers, 8)
  assert.equal(backend.capabilities.maxColorBytesPerSample, 32)
  assert.deepEqual(harness.bindings(), {
    readBinding: harness.readFramebuffer,
    drawBinding: harness.drawFramebuffer,
    textureBinding: harness.boundTexture,
  })
  assert.equal(harness.deletedFramebuffers.length, 1)
  assert.equal(harness.deletedTextures.length, 13)
  assert.deepEqual(harness.errors, [])
})

test('ThreeBackend falls back without touching the default framebuffer when probe allocation fails', async () => {
  const harness = makeGl({ framebufferAvailable: false })
  const backend = new ThreeBackend({ getContext: () => harness.gl })

  await backend.init()

  assert.equal(backend.capabilities.maxColorBytesPerSample, 16)
  assert.deepEqual(harness.framebufferBindCalls, [])
  assert.deepEqual(harness.deletedFramebuffers, [])
  assert.deepEqual(harness.deletedTextures, [])
  assert.deepEqual(harness.errors, [])
})

test('ThreeBackend cleans a partial MRT combination after a texture allocation failure', async () => {
  const harness = makeGl({ maxColorBytes: 32, textureFailureAt: 1 })
  const backend = new ThreeBackend({ getContext: () => harness.gl })

  await backend.init()

  assert.equal(backend.capabilities.maxColorBytesPerSample, 32)
  assert.equal(harness.deletedFramebuffers.length, 1)
  assert.equal(harness.deletedTextures.length, 10)
  assert.deepEqual(harness.bindings(), {
    readBinding: harness.readFramebuffer,
    drawBinding: harness.drawFramebuffer,
    textureBinding: harness.boundTexture,
  })
  assert.deepEqual(harness.errors, [])
})

test('probeColorBytesPerSample falls back to 16 when no combo fits the device draw-buffer count', async () => {
  // Every probe combo needs 3 or 4 color attachments, so MAX_DRAW_BUFFERS < 3
  // can complete none of them: the budget must stay at the conservative 16
  // instead of reporting a combination the device could never render. No
  // texture may be allocated for a skipped combo, and each call must still
  // return every binding it borrowed.
  const harness = makeGl({ maxColorBytes: 64, probeError: true })
  const backend = new ThreeBackend({ getContext: () => harness.gl })

  for (const maxDrawBuffers of [0, 1, 2]) {
    assert.equal(backend.probeColorBytesPerSample(maxDrawBuffers), 16, `budget at ${maxDrawBuffers}`)
    assert.deepEqual(harness.bindings(), {
      readBinding: harness.readFramebuffer,
      drawBinding: harness.drawFramebuffer,
      textureBinding: harness.boundTexture,
    }, `bindings restored at ${maxDrawBuffers}`)
  }
  // A skipped combo allocates nothing: three probes that skip all four combos
  // still leave the texture list empty.
  assert.deepEqual(harness.deletedTextures, [])
  // ...but each probe still creates and deletes exactly one framebuffer.
  assert.equal(harness.deletedFramebuffers.length, 3)
  assert.deepEqual(harness.errors, [])

  // At 3 draw buffers only the 3-attachment combos are reachable; the
  // 4-attachment (64-byte) one is unreachable even though the device supports
  // it, so the reported budget is 48.
  assert.equal(backend.probeColorBytesPerSample(3), 48)
  assert.equal(harness.deletedTextures.length, 3)
  // At 4 the full 64-byte combination completes.
  assert.equal(backend.probeColorBytesPerSample(4), 64)
  assert.equal(harness.deletedTextures.length, 7)
  assert.equal(harness.deletedFramebuffers.length, 5)
  assert.deepEqual(harness.errors, [])
})

test('probeColorBytesPerSample treats the aggregate byte cap as inclusive at each combo', async () => {
  // checkFramebufferStatus is modelled as `bytes <= maxColorBytes`, so a device
  // whose cap lands exactly on a combo must be reported at that combo, while one
  // byte less must step down to the next combination rather than keep it.
  const exact = makeGl({ maxColorBytes: 48 })
  const exactBackend = new ThreeBackend({ getContext: () => exact.gl })
  assert.equal(exactBackend.probeColorBytesPerSample(4), 48)

  const short = makeGl({ maxColorBytes: 47 })
  const shortBackend = new ThreeBackend({ getContext: () => short.gl })
  assert.equal(shortBackend.probeColorBytesPerSample(4), 40)

  // Just under the smallest 3-attachment combo (32 bytes): nothing completes,
  // so the 16 floor holds rather than reporting an unreachable 32.
  const tiny = makeGl({ maxColorBytes: 31 })
  const tinyBackend = new ThreeBackend({ getContext: () => tiny.gl })
  assert.equal(tinyBackend.probeColorBytesPerSample(4), 16)

  for (const harness of [exact, short, tiny]) {
    assert.deepEqual(harness.bindings(), {
      readBinding: harness.readFramebuffer,
      drawBinding: harness.drawFramebuffer,
      textureBinding: harness.boundTexture,
    })
    assert.deepEqual(harness.errors, [])
  }
})

test('probeColorBytesPerSample treats a non-finite draw-buffer count as zero draw buffers', async () => {
  // A lost or stubbed context can hand back NaN/null/'8' from MAX_DRAW_BUFFERS.
  // `formats.length > NaN` is false for every combo, so a naive comparison would
  // probe and report all 64 bytes on a device that may expose only one draw
  // buffer. Each rejected input must stay at the conservative 16 floor and must
  // not allocate a single probe texture.
  const harness = makeGl({ maxColorBytes: 64 })
  const backend = new ThreeBackend({ getContext: () => harness.gl })

  for (const reported of [NaN, null, '8', Infinity, -Infinity, -1, 2.5]) {
    assert.equal(backend.probeColorBytesPerSample(reported), 16, `budget for ${String(reported)}`)
    assert.deepEqual(harness.bindings(), {
      readBinding: harness.readFramebuffer,
      drawBinding: harness.drawFramebuffer,
      textureBinding: harness.boundTexture,
    }, `bindings restored for ${String(reported)}`)
  }
  // Nothing was probed: no combo ran, so no texture or attachment was created.
  assert.deepEqual(harness.deletedTextures, [])
  // Every call still creates and deletes its own probe framebuffer.
  assert.equal(harness.deletedFramebuffers.length, 7)
  assert.deepEqual(harness.errors, [])

  // The same guard must apply on the init() path, where the value is read from GL.
  const nanGl = makeGl({ maxColorBytes: 64, maxDrawBuffers: NaN })
  const nanBackend = new ThreeBackend({ getContext: () => nanGl.gl })
  await nanBackend.init()
  assert.equal(nanBackend.capabilities.maxColorBytesPerSample, 16)
  assert.deepEqual(nanGl.errors, [])
})

test('probeColorBytesPerSample restores state and frees the probe framebuffer when GL throws mid-probe', async () => {
  // A lost context makes createTexture throw rather than return null. The inner
  // finally must still free the textures allocated so far (2 here), and the outer
  // finally must still delete the probe framebuffer and hand back the caller's
  // read/draw/texture bindings — otherwise three.js keeps a dangling FBO and the
  // probe texture bound. The throw is not swallowed: the caller sees it.
  const harness = makeGl({ maxColorBytes: 64, textureThrowAt: 2 })
  const backend = new ThreeBackend({ getContext: () => harness.gl })

  assert.throws(() => backend.probeColorBytesPerSample(4), /context lost/)
  assert.equal(harness.deletedTextures.length, 2, 'the two textures already attached are freed')
  assert.equal(harness.deletedFramebuffers.length, 1, 'the probe framebuffer is deleted')
  assert.deepEqual(harness.bindings(), {
    readBinding: harness.readFramebuffer,
    drawBinding: harness.drawFramebuffer,
    textureBinding: harness.boundTexture,
  }, 'the throw path still returns every binding it borrowed')
  assert.deepEqual(harness.errors, [], 'no GL error is left queued for three.js to trip over')

  // The budget stays at the verified floor because no combo completed: the throw
  // happens before checkFramebufferStatus, so nothing may be reported as usable.
  const retry = makeGl({ maxColorBytes: 64 })
  const retryBackend = new ThreeBackend({ getContext: () => retry.gl })
  assert.equal(retryBackend.probeColorBytesPerSample(4), 64, 'a healthy context still probes normally')
})

test('probeColorBytesPerSample treats a whole draw-buffer count as an inclusive attachment bound', async () => {
  // The combos are 4, 3, 3 and 3 attachments wide, so a count in [3, 4) reaches
  // only the 3-attachment combos (48) and 4 or more reaches the 64-byte one:
  // the bound is inclusive at 3 and at 4, and exclusive just below 4. A
  // fractional count must therefore never resolve to the wider combination.
  const fractional = makeGl({ maxColorBytes: 64 })
  const fractionalBackend = new ThreeBackend({ getContext: () => fractional.gl })
  for (const count of [3, 3.5, 3.999]) {
    assert.equal(fractionalBackend.probeColorBytesPerSample(count), 48, `budget at ${count}`)
  }
  assert.equal(fractionalBackend.probeColorBytesPerSample(4), 64)

  // A zero/negative count is real (software rasterizers): no combo may be probed.
  const none = makeGl({ maxColorBytes: 64 })
  const noneBackend = new ThreeBackend({ getContext: () => none.gl })
  assert.equal(noneBackend.probeColorBytesPerSample(0), 16)
  assert.equal(noneBackend.probeColorBytesPerSample(-3), 16)
  assert.deepEqual(none.deletedTextures, [])
  assert.deepEqual(none.errors, [])
})

test('probeColorBytesPerSample stops at the first complete combo on a generous device', async () => {
  // A device with room for every combination must report the widest one and
  // stop: probing on past a complete combo would allocate and free textures it
  // already knows it does not need. The counter is the observation — 4 probe
  // textures means exactly one (the 4-attachment) combo ran, out of four.
  const harness = makeGl({ maxColorBytes: 64 })
  const backend = new ThreeBackend({ getContext: () => harness.gl })

  for (const count of [4, 8, 1e9]) {
    assert.equal(backend.probeColorBytesPerSample(count), 64, `budget at ${count}`)
    assert.deepEqual(harness.bindings(), {
      readBinding: harness.readFramebuffer,
      drawBinding: harness.drawFramebuffer,
      textureBinding: harness.boundTexture,
    }, `bindings restored at ${count}`)
  }
  assert.equal(harness.deletedTextures.length, 12)
  assert.equal(harness.deletedFramebuffers.length, 3)
  assert.deepEqual(harness.errors, [])
})
