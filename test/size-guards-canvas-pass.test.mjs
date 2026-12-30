import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// Zero-dimension guard coverage for the real modules that size GPU surfaces:
// NoisemakerCanvas, NoisemakerPass and ThreeBackend.createTexture. They import
// `three` and the published engine bundle, neither of which is installed in a
// plain Node checkout, so both are resolved to minimal in-memory stubs. The
// code under test (canvas constructor, pass setSize, texture allocation) is the
// shipped source, unmodified; only the graphics driver underneath is fake.
const THREE_STUB = `
export const ColorManagement = { enabled: true }
export const RGBAFormat = 1023
export const NearestFilter = 1003
export const LinearFilter = 1006
export const LinearMipmapLinearFilter = 1008
export const ClampToEdgeWrapping = 1001
export const NoColorSpace = ''
export const UnsignedByteType = 1009
export const HalfFloatType = 1016
export const FloatType = 1015
export const LinearSRGBColorSpace = 'srgb-linear'
export const GLSL3 = '300 es'
export const AddEquation = 100
export const BackSide = 1
export const FrontSide = 0
export const DoubleSide = 2
export const CustomBlending = 5
export const NoBlending = 0
export const LessDepth = 3
export const SrcAlphaFactor = 1
export const OneMinusSrcAlphaFactor = 2
export const DstAlphaFactor = 3
export const OneMinusDstAlphaFactor = 4
export const DstColorFactor = 5
export const OneMinusDstColorFactor = 6
export const SrcColorFactor = 7
export const OneMinusSrcColorFactor = 8
export const ZeroFactor = 9
export const OneFactor = 10
export const sizes = []
export class WebGLRenderTarget {
  constructor (width, height, options) {
    this.width = width
    this.height = height
    this.options = options
    this.viewport = { x: 0, y: 0, width, height }
    this.scissor = { x: 0, y: 0, width, height }
    this.texture = { width, height, mipmaps: [], colorSpace: '' }
    this.textures = [this.texture]
    sizes.push({ kind: 'target', width, height })
  }
  setSize (width, height) { this.width = width; this.height = height }
  dispose () {}
}
export class BufferGeometry {
  constructor () { this.attributes = {} }
  setAttribute (name, attribute) { this.attributes[name] = attribute }
  dispose () {}
}
export class BufferAttribute { constructor (array, itemSize) { this.array = array; this.itemSize = itemSize } }
export class Sphere { constructor (center, radius) { this.center = center; this.radius = radius } }
export class Vector3 { constructor (x, y, z) { this.x = x; this.y = y; this.z = z } }
export class Vector4 {}
export class Scene { constructor () { this.children = [] } add (object) { this.children.push(object) } }
export class Camera {}
export class Mesh { constructor (geometry, material) { this.geometry = geometry; this.material = material; this.frustumCulled = true } }
export class Points extends Mesh {}
export class RawShaderMaterial { constructor (options) { Object.assign(this, options || {}) } dispose () {} }
export class Texture { constructor () { this.uuid = 'texture-' + (Texture.count = (Texture.count || 0) + 1); this.mipmaps = [] } dispose () {} }
export class DataTexture extends Texture { constructor (data) { super(); this.image = { data } } }
export class Color {}
export class WebGLRenderer {
  constructor (options) { this.options = options; this.canvas = options.canvas; this.setSizeCalls = [] }
  setPixelRatio () {}
  setSize (width, height, updateStyle) {
    this.setSizeCalls.push({ width, height, updateStyle })
    sizes.push({ kind: 'renderer', width, height })
  }
  getContext () { return {} }
  getRenderTarget () { return null }
  setRenderTarget () {}
  setClearColor () {}
  clear () {}
  render () {}
}
`

const ENGINE_STUB = `
export class Backend { constructor () { this.textures = new Map(); this.capabilities = {} } }
export class FrameExportQueue {}
export class WebGL2Backend { constructor () { this.textures = new Map() } }
export class Pipeline { constructor () { this.backend = null } async init () {} }
export class compileGraph {}
export function createPipeline () {}
export function extractEffectNamesFromDsl () { return [] }
export function compileDsl () { throw new Error('stub: compileDsl is not exercised here') }
export function registerPortableEffectInstance () {}
export function bootCore () {}
export function registerEffectInstance () {}
export function finalizeEnums () {}
export function registerPortableEffect () {}
`

registerHooks({
  resolve (specifier, context, nextResolve) {
    if (specifier === 'three') return { url: 'data:text/javascript,' + encodeURIComponent(THREE_STUB), shortCircuit: true }
    if (specifier.endsWith('/engine-browser.js')) return { url: 'data:text/javascript,' + encodeURIComponent(ENGINE_STUB), shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const THREE = await import('three')
const { NoisemakerCanvas } = await import('../src/integration/canvas.js')
const { NoisemakerPass } = await import('../src/integration/pass.js')
const { ThreeBackend } = await import('../src/backend/three-backend.js')
const { sanitizeSize, safeAspect } = await import('../src/runtime/sanitize-size.js')

const BAD = [0, -1, -256, -0.5, NaN, Infinity, -Infinity, undefined, null]

function makeCanvas (width, height) {
  const listeners = new Map()
  return {
    width,
    height,
    style: {},
    addEventListener: (type, handler) => listeners.set(type, handler),
    removeEventListener: (type) => listeners.delete(type),
    getContext: () => ({}),
  }
}

function assertUsableSize (width, height, label) {
  for (const [name, value] of [['width', width], ['height', height]]) {
    assert.equal(typeof value, 'number', `${label}: ${name} is not a number`)
    assert.ok(Number.isFinite(value), `${label}: ${name} is non-finite (${value})`)
    assert.ok(Number.isInteger(value), `${label}: ${name} is not an integer (${value})`)
    assert.ok(value >= 1, `${label}: ${name} is below 1 (${value})`)
  }
}

test('the module stubs are active, so these are the real modules under a fake driver', () => {
  assert.equal(typeof THREE.WebGLRenderer, 'function')
  assert.equal(typeof NoisemakerCanvas, 'function')
  assert.equal(typeof ThreeBackend.prototype.createTexture, 'function')
})

test('NoisemakerCanvas seeds a positive integer size for zero/non-finite canvas sizes', () => {
  const cases = [
    { width: 0, height: 0 },
    { width: NaN, height: 0 },
    { width: -32, height: -16 },
    { width: Infinity, height: -Infinity },
    { width: '640', height: 0 },
    { width: undefined, height: undefined },
  ]
  for (const size of cases) {
    const label = `canvas ${String(size.width)}x${String(size.height)}`
    const canvas = makeCanvas(size.width, size.height)
    const instance = new NoisemakerCanvas(canvas, {})
    assertUsableSize(instance.width, instance.height, label)
    const calls = instance.renderer.setSizeCalls
    assert.equal(calls.length, 1, `${label}: renderer.setSize not called exactly once`)
    assertUsableSize(calls[0].width, calls[0].height, `${label} renderer.setSize`)
    assert.equal(calls[0].updateStyle, false, `${label}: setSize must not touch CSS`)
  }
})

test('NoisemakerCanvas honours explicit valid options and keeps them', () => {
  const instance = new NoisemakerCanvas(makeCanvas(0, 0), { width: 320, height: 240 })
  assert.deepEqual({ width: instance.width, height: instance.height }, { width: 320, height: 240 })
  const overridden = new NoisemakerCanvas(makeCanvas(64, 64), { width: 0, height: NaN })
  assertUsableSize(overridden.width, overridden.height, 'explicit 0xNaN over 64x64')
})

test('NoisemakerPass.setSize keeps the last valid size when resized to 0x0', () => {
  const resizes = []
  const pass = new NoisemakerPass({}, { width: 640, height: 480 })
  pass.pipeline = { resize: (width, height) => resizes.push({ width, height }) }

  pass.setSize(800, 600)
  assert.deepEqual({ width: pass.width, height: pass.height }, { width: 800, height: 600 })
  assert.deepEqual(resizes.at(-1), { width: 800, height: 600 })

  // A hidden composer reports 0x0: the pipeline must not be collapsed to zero,
  // and the pass must keep reporting the last good size.
  pass.setSize(0, 0)
  assert.deepEqual({ width: pass.width, height: pass.height }, { width: 800, height: 600 })
  assert.deepEqual(resizes.at(-1), { width: 800, height: 600 })

  for (const value of BAD) {
    pass.setSize(value, value)
    assertUsableSize(pass.width, pass.height, `setSize(${String(value)}, ${String(value)})`)
  }
  assert.deepEqual({ width: pass.width, height: pass.height }, { width: 800, height: 600 })

  for (const call of resizes) assertUsableSize(call.width, call.height, 'pipeline.resize')
  // Recovering from a collapsed composer resumes at real sizes.
  pass.setSize(1024, 768)
  assert.deepEqual({ width: pass.width, height: pass.height }, { width: 1024, height: 768 })
})

test('NoisemakerPass falls back per axis and never divides by zero', () => {
  const resizes = []
  const pass = new NoisemakerPass({}, { width: 640, height: 480 })
  pass.pipeline = { resize: (width, height) => resizes.push({ width, height }) }
  pass.setSize(0, 300)
  assert.deepEqual({ width: pass.width, height: pass.height }, { width: 640, height: 300 })
  pass.setSize(NaN, -4)
  assert.deepEqual({ width: pass.width, height: pass.height }, { width: 640, height: 300 })
  for (const call of resizes) assertUsableSize(call.width, call.height, 'pipeline.resize')
  const aspect = safeAspect(pass.width, pass.height)
  assert.ok(Number.isFinite(aspect) && aspect > 0, `aspect ${aspect}`)
})

test('NoisemakerPass constructor rejects a 0x0 / non-finite option size', () => {
  for (const size of [{ width: 0, height: 0 }, { width: NaN, height: -8 }, { width: Infinity, height: 0 }]) {
    const pass = new NoisemakerPass({}, size)
    assertUsableSize(pass.width, pass.height, `pass opts ${String(size.width)}x${String(size.height)}`)
  }
  const sized = new NoisemakerPass({}, { width: 512, height: 256 })
  assert.deepEqual({ width: sized.width, height: sized.height }, { width: 512, height: 256 })
})

function makeBackend () {
  const gl = {
    getParameter: () => 0,
    getError: () => 0,
    NO_ERROR: 0,
    SCISSOR_TEST: 1,
    COLOR_BUFFER_BIT: 2,
    isEnabled: () => false,
    colorMask () {},
    clearColor () {},
  }
  const renderer = {
    getContext: () => gl,
    getRenderTarget: () => null,
    setRenderTarget () {},
    setClearColor () {},
    getClearColor: () => ({ r: 0, g: 0, b: 0, a: 0 }),
    getClearAlpha: () => 0,
    properties: { get: () => ({}) },
    clear () {},
  }
  return new ThreeBackend(renderer)
}

test('ThreeBackend.createTexture never allocates a 0x0, NaN or negative target', () => {
  const backend = makeBackend()
  const cases = [
    { width: 0, height: 0 },
    { width: NaN, height: -5 },
    { width: -64, height: NaN },
    { width: Infinity, height: -Infinity },
    { width: undefined, height: undefined },
    { width: 0, height: 0, mipmaps: true },
    { width: 32.7, height: 48.4 },
  ]
  for (const spec of cases) {
    const label = `spec ${String(spec.width)}x${String(spec.height)} mipmaps=${spec.mipmaps === true}`
    const info = backend.createTexture(`tex-${label}`, spec)
    assertUsableSize(info.width, info.height, label)
    assert.equal(info.target.width, info.width, `${label}: target width diverged`)
    assert.equal(info.target.height, info.height, `${label}: target height diverged`)
    assert.deepEqual(backend.textures.get(`tex-${label}`).width, info.width)
    for (const level of info.texture.mipmaps) {
      assertUsableSize(level.width, level.height, `${label} mip level`)
      assert.ok(level.width <= info.width && level.height <= info.height, `${label}: mip level grew`)
    }
    assert.ok(Number.isInteger(info.mipLevels) && info.mipLevels >= 1, `${label}: mipLevels ${info.mipLevels}`)
  }
})

test('ThreeBackend.createTexture keeps valid sizes exact', () => {
  const backend = makeBackend()
  const info = backend.createTexture('valid', { width: 256, height: 128, mipmaps: true })
  assert.equal(info.width, 256)
  assert.equal(info.height, 128)
  assert.equal(info.mipLevels, 9)
  assert.deepEqual(info.texture.mipmaps.map((level) => level.width), [256, 128, 64, 32, 16, 8, 4, 2, 1])
})

test('ThreeBackend.setExternalTexture records a usable size for bad input', () => {
  const backend = makeBackend()
  for (const [width, height] of [[0, 0], [NaN, -1], [Infinity, 0], [undefined, undefined]]) {
    const texture = new THREE.Texture()
    backend.setExternalTexture(`ext-${String(width)}-${String(height)}`, texture, width, height)
    const info = backend.textures.get(`ext-${String(width)}-${String(height)}`)
    assertUsableSize(info.width, info.height, `external ${String(width)}x${String(height)}`)
    assert.equal(info.external, true)
    assert.equal(info.texture, texture, 'the caller-owned texture must not be replaced')
  }
})

test('sanitizeSize is the single fallback path used by every caller', () => {
  assert.deepEqual(sanitizeSize(0, 0, { width: 640, height: 480 }), { width: 640, height: 480 })
  assert.deepEqual(sanitizeSize(0, 0), { width: 1, height: 1 })
})

// createTexture coerces its spec with `spec.width | 0`, so every size it
// allocates is an int32 by construction. The guard has to keep that coerced
// value usable, which is why the ceiling below is a property of the caller's
// truncation rather than a limit of the shared sanitize helper.
const INT32_MAX = 0x7fffffff
// Hostile values that reach the guards: negative zero, sub-pixel, fractional,
// non-finite, wrong types, and astronomically oversized finite numbers.
const HOSTILE = [0, -0, 0.5, 0.999, -0.5, 1.4, -256, NaN, Infinity, -Infinity, undefined, null, '64', {}, [], 1e21]

function assertBoundedSize (width, height, label) {
  assertUsableSize(width, height, label)
  for (const [name, value] of [['width', width], ['height', height]]) {
    assert.ok(value <= INT32_MAX, `${label}: ${name} exceeds int32 (${value})`)
  }
}

test('sanitizeSize and safeAspect stay usable across the hostile matrix', () => {
  for (const width of HOSTILE) {
    for (const height of HOSTILE) {
      const label = `sanitizeSize(${String(width)}, ${String(height)})`
      const got = sanitizeSize(width, height)
      assertUsableSize(got.width, got.height, label)
      const kept = sanitizeSize(width, height, { width: 640, height: 480 })
      assertUsableSize(kept.width, kept.height, `${label} with fallback`)
      const aspect = safeAspect(width, height)
      assert.ok(Number.isFinite(aspect) && aspect > 0, `${label}: aspect ${aspect}`)
    }
  }
  // Sub-pixel and fractional input floors to at least one whole pixel.
  assert.deepEqual(sanitizeSize(0.5, 0.5), { width: 1, height: 1 })
  assert.deepEqual(sanitizeSize(1.4, 1.999), { width: 1, height: 1 })
  assert.deepEqual(sanitizeSize(-0, -0), { width: 1, height: 1 })
})

test('sanitizeSize rejects an unusable fallback instead of trusting it', () => {
  for (const fallback of [{ width: 0, height: NaN }, { width: -5, height: -1 }, { width: 0 }, null, 'wide', 32]) {
    const got = sanitizeSize(0, 0, fallback)
    assertUsableSize(got.width, got.height, `fallback ${JSON.stringify(fallback) ?? String(fallback)}`)
  }
  assert.deepEqual(sanitizeSize(0, 0, { width: 0, height: NaN }), { width: 1, height: 1 })
  assert.deepEqual(sanitizeSize(null, null, { width: 640, height: 480 }), { width: 640, height: 480 })
})

test('NoisemakerCanvas falls back per axis instead of collapsing both', () => {
  for (const [width, height] of [[0, 480], [NaN, 300], [-16, 240]]) {
    const instance = new NoisemakerCanvas(makeCanvas(width, height), {})
    assert.equal(instance.width, 1, `canvas ${String(width)}x${String(height)} width`)
    assert.equal(instance.height, height, `canvas ${String(width)}x${String(height)} keeps height`)
    assert.equal(instance.renderer.setSizeCalls.length, 1)
    assert.equal(instance.renderer.setSizeCalls[0].height, height, 'renderer seeded with the kept height')
  }
  // Sub-pixel options floor before they reach the renderer.
  const fractional = new NoisemakerCanvas(makeCanvas(1, 1), { width: 1.9, height: 1.1 })
  assert.deepEqual({ width: fractional.width, height: fractional.height }, { width: 1, height: 1 })
})

test('NoisemakerCanvas keeps oversized sizes integral instead of wrapping negative', () => {
  // A detached/garbage layout can report a huge finite width. The canvas must
  // not floor it to 0, emit a non-integer, or wrap it negative; it forwards the
  // measured integer to the renderer untouched (the driver rejects it loudly
  // rather than the canvas silently substituting a different surface).
  const instance = new NoisemakerCanvas(makeCanvas(2 ** 31, 1e12), {})
  assertUsableSize(instance.width, instance.height, 'oversized canvas')
  assert.deepEqual({ width: instance.width, height: instance.height }, { width: 2 ** 31, height: 1e12 })
  assert.ok(instance.width > 0 && instance.height > 0, 'oversized sizes stay positive')
  const calls = instance.renderer.setSizeCalls
  assert.equal(calls.length, 1)
  assert.deepEqual({ width: calls[0].width, height: calls[0].height }, { width: instance.width, height: instance.height })
  assert.equal(calls[0].updateStyle, false)

  // Exactly at and just past the int32 boundary the value is preserved verbatim.
  const atMax = new NoisemakerCanvas(makeCanvas(INT32_MAX, INT32_MAX), {})
  assert.deepEqual({ width: atMax.width, height: atMax.height }, { width: INT32_MAX, height: INT32_MAX })
})

test('NoisemakerPass.setSize survives repeated collapse, non-numbers and a missing pipeline', () => {
  const resizes = []
  const pass = new NoisemakerPass({}, { width: 640, height: 480 })
  pass.pipeline = { resize: (width, height) => resizes.push({ width, height }) }

  for (const value of ['large', {}, [], true]) {
    pass.setSize(value, value)
    assert.deepEqual({ width: pass.width, height: pass.height }, { width: 640, height: 480 }, `setSize(${String(value)})`)
  }
  // Repeated 0x0 (a hidden composer re-measuring every frame) never collapses,
  // and every forwarded resize carries the last good size.
  for (let i = 0; i < 3; i++) pass.setSize(0, 0)
  assert.equal(resizes.length, 7)
  for (const call of resizes) assert.deepEqual(call, { width: 640, height: 480 })

  // Resizing with no pipeline attached is a no-op on the size, not a throw.
  pass.pipeline = null
  pass.setSize(0, 0)
  assert.deepEqual({ width: pass.width, height: pass.height }, { width: 640, height: 480 })
  pass.setSize(1, 1)
  assert.deepEqual({ width: pass.width, height: pass.height }, { width: 1, height: 1 })
})

test('NoisemakerPass keeps oversized sizes integral with a finite aspect', () => {
  const sized = new NoisemakerPass({}, { width: 2 ** 31, height: 1e21 })
  assertUsableSize(sized.width, sized.height, 'pass opts oversized')
  const aspect = safeAspect(sized.width, sized.height)
  assert.ok(Number.isFinite(aspect) && aspect > 0, `oversized aspect ${aspect}`)

  const resizes = []
  const pass = new NoisemakerPass({}, { width: 1024, height: 512 })
  pass.pipeline = { resize: (width, height) => resizes.push({ width, height }) }
  pass.setSize(3e9, 1e21)
  assertUsableSize(pass.width, pass.height, 'setSize(3e9, 1e21)')
  assert.deepEqual(resizes.at(-1), { width: pass.width, height: pass.height })
  // An oversized axis is still a whole, positive number and does not drag the
  // other axis or the aspect with it.
  assert.deepEqual({ width: pass.width, height: pass.height }, { width: 3e9, height: 1e21 })
  assert.ok(Number.isFinite(safeAspect(pass.width, pass.height)))
  // A single axis at the boundary keeps the other axis exact.
  pass.setSize(1, 1e21)
  assert.deepEqual({ width: pass.width, height: pass.height }, { width: 1, height: 1e21 })
})

test('ThreeBackend.createTexture never surfaces a negative size from int32 wrap', () => {
  const backend = makeBackend()
  // createTexture truncates its spec with `| 0`, so a spec above 2**31 wraps
  // negative before the guard ever sees it. The guard's job is to turn that
  // wrapped value into an allocatable surface instead of passing -2147483648 to
  // the driver: every result must be a positive integer.
  const specs = [
    { width: 2 ** 31, height: 4 },
    { width: 1e15, height: 1e12 },
    { width: 1e21, height: 1e21 },
    { width: Number.MAX_SAFE_INTEGER, height: 1 },
    { width: 2 ** 32 + 512, height: 4 },
    { width: INT32_MAX, height: 1 },
    { width: 65536, height: 4 },
    { width: 1.999, height: 2.5 },
  ]
  for (const spec of specs) {
    const label = `oversized ${String(spec.width)}x${String(spec.height)}`
    const info = backend.createTexture(`big-${label}`, { ...spec, mipmaps: true })
    assertBoundedSize(info.width, info.height, label)
    assert.equal(info.target.width, info.width, `${label}: target width diverged`)
    assert.equal(info.target.height, info.height, `${label}: target height diverged`)
    assert.equal(backend.textures.get(`big-${label}`).width, info.width, `${label}: registry width diverged`)
    assert.ok(Number.isInteger(info.mipLevels) && info.mipLevels >= 1, `${label}: mipLevels ${info.mipLevels}`)
    assert.equal(info.texture.mipmaps.length, info.mipLevels > 1 ? info.mipLevels : 0, `${label}: mip count`)
    for (const [index, level] of info.texture.mipmaps.entries()) {
      assertBoundedSize(level.width, level.height, `${label} mip ${index}`)
      const previous = info.texture.mipmaps[index - 1]
      if (previous) {
        assert.ok(level.width <= previous.width && level.height <= previous.height, `${label}: mip ${index} grew`)
      }
    }
  }
  // Concretely: a spec that wraps to the int32 minimum collapses to a 1x1
  // surface rather than reaching the driver as a negative width.
  assert.equal(backend.createTexture('wrapped', { width: 2 ** 31, height: 4 }).width, 1)
  assert.equal(backend.createTexture('wrapped-neg', { width: Number.MAX_SAFE_INTEGER, height: 4 }).width, 1)
  // A size that fits int32 is preserved exactly.
  assert.equal(backend.createTexture('inrange', { width: 65536, height: 4 }).width, 65536)
  // Fractional specs floor to whole pixels rather than reaching the driver.
  assert.deepEqual({ width: backend.createTexture('frac', { width: 1.999, height: 2.5 }).width,
    height: backend.createTexture('frac', { width: 1.999, height: 2.5 }).height }, { width: 1, height: 2 })
})

test('ThreeBackend.createTexture keeps the mip chain degenerate at 1x1 and odd sizes', () => {
  const backend = makeBackend()
  const single = backend.createTexture('single', { width: 1, height: 1, mipmaps: true })
  assert.equal(single.mipLevels, 1, '1x1 has no extra levels')
  assert.equal(single.mipmaps, false, '1x1 must not be reported as mipped')
  assert.deepEqual(single.texture.mipmaps, [])

  const odd = backend.createTexture('odd', { width: 3, height: 5, mipmaps: true })
  assert.deepEqual(odd.texture.mipmaps.map((level) => [level.width, level.height]), [[3, 5], [1, 2], [1, 1]])
  const tall = backend.createTexture('tall', { width: 5, height: 3, mipmaps: true })
  assert.deepEqual(tall.texture.mipmaps.map((level) => [level.width, level.height]), [[5, 3], [2, 1], [1, 1]])
})

test('ThreeBackend.createTexture re-allocates an existing id at a safe size', () => {
  const backend = makeBackend()
  const first = backend.createTexture('reused', { width: 8, height: 8 })
  const second = backend.createTexture('reused', { width: 0, height: 0 })
  assertBoundedSize(second.width, second.height, 're-allocated 0x0')
  assert.equal(second.width, 1)
  assert.notEqual(second.target, first.target, 'a collapsed re-allocation must not reuse the old target')
  assert.equal(backend.textures.get('reused').width, 1)
})

test('ThreeBackend.setExternalTexture falls back to the texture image, then to 1x1', () => {
  const backend = makeBackend()
  const sized = new THREE.Texture()
  sized.image = { width: 64, height: 32 }
  backend.setExternalTexture('from-image', sized, undefined, undefined)
  assert.deepEqual({ width: backend.textures.get('from-image').width, height: backend.textures.get('from-image').height },
    { width: 64, height: 32 })

  const zero = new THREE.Texture()
  zero.image = { width: 0, height: 0 }
  backend.setExternalTexture('zero-image', zero, undefined, undefined)
  assert.deepEqual({ width: backend.textures.get('zero-image').width, height: backend.textures.get('zero-image').height },
    { width: 1, height: 1 })

  // An explicit bad size wins over a valid image size and is still guarded.
  backend.setExternalTexture('explicit-bad', sized, 0, NaN)
  assertBoundedSize(backend.textures.get('explicit-bad').width, backend.textures.get('explicit-bad').height, 'explicit 0xNaN')
  assert.equal(backend.textures.get('explicit-bad').texture, sized, 'the caller-owned texture is preserved')
})
