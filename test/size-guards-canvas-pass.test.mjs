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
