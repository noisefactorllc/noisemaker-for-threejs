// test/support/offline-engine.mjs
//
// Two dependencies of these suites are not part of a plain offline checkout:
// `three` is an npm peer dependency (not committed) and src/engine-browser.js
// imports the git-ignored vendor/noisemaker/ engine cache. Neither is reachable
// without a network, so importing src/backend/three-backend.js dies with
// ERR_MODULE_NOT_FOUND before a single assertion runs. The committed
// export-kit/engine/ bundle is the local stand-in for the vendor engine.
//
// Hooks are registered only for what is actually missing, so a checkout with
// real dependencies is tested against the real ones: `three` is stubbed only
// when `resolve('three')` fails (a fake CommonJS-backed `three` still resolves),
// and the engine specifier is only redirected when vendor/noisemaker/ is absent.
//
// The three stub models the parts these suites depend on behaviorally, not just
// nominally: Texture/WebGLRenderTarget/BufferGeometry/material dispatch a
// `dispose` event (the dispose suite asserts on it), Texture carries a unique
// `uuid` (the media paths key records by it), Color supports copy/set
// (getClearColor(target) calls target.copy), and every constant the backend
// compares against is a distinct value.
import { registerHooks, createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const THREE_STUB = `
class Dispatcher {
  constructor () { Object.defineProperty(this, '_listeners', { value: {}, enumerable: false }) }
  addEventListener (type, fn) { (this._listeners[type] ||= []).push(fn) }
  removeEventListener (type, fn) {
    const list = this._listeners[type] || []
    const i = list.indexOf(fn)
    if (i >= 0) list.splice(i, 1)
  }
  dispatchEvent (event) {
    for (const fn of (this._listeners[event?.type] || []).slice()) fn(event)
    return true
  }
  dispose () { this.dispatchEvent({ type: 'dispose' }) }
}
let uid = 0
export class EventDispatcher extends Dispatcher {}
export class Color {
  constructor (value = 0) { this.value = value; this.r = 1; this.g = 1; this.b = 1 }
  copy (other) { this.value = other.value; this.r = other.r; this.g = other.g; this.b = other.b; return this }
  set (value) { this.value = value; return this }
}
export class Vector2 { constructor (x = 0, y = 0) { this.x = x; this.y = y } }
export class Vector3 { constructor (x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z } }
export class Vector4 { constructor (x = 0, y = 0, z = 0, w = 1) { this.x = x; this.y = y; this.z = z; this.w = w } }
export class Matrix4 { constructor () {} }
export class Quaternion { constructor () {} }
export class Euler { constructor () {} }
export class Box3 { constructor () {} }
export class Sphere { constructor (center = new Vector3(), radius = 0) { this.center = center; this.radius = radius } }
export class Object3D extends Dispatcher {
  constructor () { super(); this.children = [] }
  add (object) { this.children.push(object); return this }
  remove (object) { const i = this.children.indexOf(object); if (i >= 0) this.children.splice(i, 1) }
  clear () { this.children.length = 0 }
}
export class Scene extends Object3D {}
export class Camera extends Object3D { updateMatrixWorld () {} }
export class Mesh extends Object3D {
  constructor (geometry, material) {
    super()
    this.geometry = geometry
    this.material = material
    this.frustumCulled = true
  }
}
export class Points extends Mesh {}
export class BufferAttribute {
  constructor (array, itemSize = 1) {
    this.array = array
    this.itemSize = itemSize
    this.count = itemSize > 0 ? Math.floor(array.length / itemSize) : 0
  }
}
export class BufferGeometry extends Dispatcher {
  constructor () { super(); this.attributes = {}; this.boundingSphere = null }
  setAttribute (name, attribute) { this.attributes[name] = attribute; return this }
  getAttribute (name) { return this.attributes[name] }
  setIndex () { return this }
}
export class PlaneGeometry extends BufferGeometry {}
export class Material extends Dispatcher { constructor (options) { super(); Object.assign(this, options || {}) } }
export class ShaderMaterial extends Material {}
export class RawShaderMaterial extends Material {}
export class Texture extends Dispatcher {
  constructor () {
    super()
    this.uuid = 'three-texture-' + (++uid)
    this.version = 0
    this.mipmaps = []
    this.colorSpace = ''
    this.needsUpdate = false
    this.generateMipmaps = true
  }
}
export class DataTexture extends Texture {
  constructor (data, width, height, format, type) {
    super()
    this.image = { data, width, height }
    this.format = format
    this.type = type
  }
}
export class WebGLRenderTarget extends Dispatcher {
  constructor (width, height, options = {}) {
    super()
    this.width = width
    this.height = height
    this.options = options
    this.textures = Array.from({ length: options.count || 1 }, () => new Texture())
    this.texture = this.textures[0]
    this.depthBuffer = true
    this.stencilBuffer = false
  }
  setSize (width, height) { this.width = width; this.height = height }
}
export class WebGLRenderer {
  constructor () { this.properties = { get: () => ({}) }; this.autoClear = true }
  setPixelRatio () {}
  setSize () {}
  setRenderTarget () {}
  getRenderTarget () { return null }
  getContext () { return null }
  resetState () {}
  dispose () {}
}
export const ColorManagement = { enabled: true }
export const GLSL3 = 300
export const AddEquation = 100
export const CustomBlending = 1
export const NoBlending = 0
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
export const FrontSide = 0
export const BackSide = 1
export const DoubleSide = 2
export const LessDepth = 3
export const NearestFilter = 1003
export const LinearFilter = 1006
export const LinearMipmapLinearFilter = 1008
export const ClampToEdgeWrapping = 1001
export const RepeatWrapping = 1000
export const RGBAFormat = 1023
export const NoColorSpace = ''
export const SRGBColorSpace = 'srgb'
export const LinearSRGBColorSpace = 'srgb-linear'
export const HalfFloatType = 1016
export const FloatType = 1015
export const UnsignedByteType = 1009
`

const STUB_URL = 'data:text/javascript,' + encodeURIComponent(THREE_STUB)
const VENDOR_CORE = new URL('../../vendor/noisemaker/noisemaker-shaders-core.esm.js', import.meta.url)
const VENDOR_BASENAME = '/noisemaker-shaders-core.esm.js'
const KIT_CORE = new URL('../../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url).href

function resolves(specifier) {
  try {
    createRequire(import.meta.url).resolve(specifier)
    return true
  } catch {
    return false
  }
}

/**
 * Register resolve hooks for whichever dependency this checkout is missing.
 * Call it before importing the modules under test (ESM hoists static imports,
 * so those imports have to be dynamic).
 */
export function installOfflineEngine() {
  const stubThree = !resolves('three')
  const kitEngine = !existsSync(fileURLToPath(VENDOR_CORE)) && existsSync(fileURLToPath(KIT_CORE))

  if (!stubThree && !kitEngine) return { three: 'installed', engine: 'vendor' }

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (stubThree && specifier === 'three') return { url: STUB_URL, shortCircuit: true }
      // The engine import is written relative to src/, so match on the file name:
      // the vendor specifier arrives as '../vendor/noisemaker/...', not as a URL.
      if (kitEngine && specifier.endsWith(VENDOR_BASENAME)) return { url: KIT_CORE, shortCircuit: true }
      return nextResolve(specifier, context)
    },
  })

  return { three: stubThree ? 'stub' : 'installed', engine: kitEngine ? 'export-kit' : 'vendor' }
}
