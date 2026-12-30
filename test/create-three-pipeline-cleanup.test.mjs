import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// `three` is a peer/dev dependency and the fetched engine cache is git-ignored, so neither is
// guaranteed in an offline checkout. This suite only needs the engine's Pipeline/Backend types
// and the three.js surface the backend touches, so register resolve hooks that map `three` to an
// inert stub and the browser entry point to the committed export-kit core; the production code
// paths under test still run unmodified. Static imports are hoisted above registration, so every
// specifier is loaded dynamically below.
const KIT = new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url).href

const THREE_STUB = `
export class Color { constructor () {} }
export class Vector3 { constructor (x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z } }
export class Vector4 { constructor () {} }
export class Sphere { constructor (center = new Vector3(), radius = 0) { this.center = center; this.radius = radius } }
export class BufferAttribute {
  constructor (array, itemSize = 1) { this.array = array; this.itemSize = itemSize; this.count = Math.floor(array.length / itemSize) }
}
export class BufferGeometry {
  constructor () { this.attributes = {}; this.boundingSphere = null }
  setAttribute (name, attribute) { this.attributes[name] = attribute; return this }
  getAttribute (name) { return this.attributes[name] }
  dispose () {}
}
export class Scene { constructor () { this.children = [] } add (object) { this.children.push(object) } }
export class Camera {}
export class Mesh { constructor (geometry, material) { this.geometry = geometry; this.material = material; this.frustumCulled = true } }
export class Points extends Mesh {}
export class RawShaderMaterial { constructor (options) { Object.assign(this, options || {}) } dispose () {} }
export class Texture { constructor () { this.mipmaps = [] } dispose () {} }
export class DataTexture extends Texture { constructor (data) { super(); this.image = { data } } }
export class WebGLRenderTarget extends Texture {
  constructor (width, height, options) { super(); this.width = width; this.height = height; this.options = options; this.textures = [new Texture()] }
  setSize (width, height) { this.width = width; this.height = height }
}
export const ColorManagement = { enabled: true }
export const GLSL3 = '300 es'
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
export const RGBAFormat = 1023
export const NoColorSpace = ''
export const HalfFloatType = 1016
export const FloatType = 1015
export const UnsignedByteType = 1009
`

const ENGINE_STUB = `
export { Backend, FrameExportQueue, Pipeline, WebGL2Backend, compileGraph, createPipeline, extractEffectNamesFromDsl } from ${JSON.stringify(KIT)}
`

const stub = (source) => 'data:text/javascript,' + encodeURIComponent(source)

// The engine bundle registers custom elements while its module body evaluates, so the
// globals it reads must exist before the first import; these are the minimum it touches.
globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || {
  define () {},
  get () {},
  whenDefined () { return Promise.resolve() },
}
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement () { return { style: {}, getContext () { return null }, appendChild () {}, setAttribute () {} } },
  createElementNS () { return { style: {} } },
  head: { appendChild () {} },
  body: { appendChild () {} },
}

registerHooks({
  resolve (specifier, context, nextResolve) {
    if (specifier === 'three') return { url: stub(THREE_STUB), shortCircuit: true }
    if (specifier.endsWith('/engine-browser.js')) return { url: stub(ENGINE_STUB), shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const { Pipeline } = await import('../src/engine-browser.js')
const { ThreeBackend } = await import('../src/backend/three-backend.js')
const { createThreePipeline } = await import('../src/runtime/create-three-pipeline.js')

function makeMockRenderer() {
  const deletedBuffers = []
  const deletedTextures = []
  const gl = {
    MAX_DRAW_BUFFERS: 1,
    MAX_TEXTURE_SIZE: 2,
    READ_FRAMEBUFFER_BINDING: 3,
    DRAW_FRAMEBUFFER_BINDING: 4,
    TEXTURE_BINDING_2D: 5,
    NO_ERROR: 0,
    getParameter(param) {
      if (param === 1) return 4
      if (param === 2) return 4096
      return 0
    },
    getError: () => 0,
    createFramebuffer: () => null,
    deleteBuffer: (buf) => deletedBuffers.push(buf),
    deleteTexture: (tex) => deletedTextures.push(tex),
    deleteRenderbuffer() {},
  }
  return {
    deletedBuffers,
    deletedTextures,
    autoClear: true,
    getContext: () => gl,
    properties: { get: () => ({}) },
    getRenderTarget: () => null,
    setRenderTarget() {},
    setClearColor() {},
    clear() {},
    render() {},
    resetState() {},
  }
}

test('createThreePipeline disposes ThreeBackend resources when pipeline.init fails after backend.init', async () => {
  const originalCompilePrograms = Pipeline.prototype.compilePrograms
  const originalDestroy = ThreeBackend.prototype.destroy
  let capturedBackend = null
  let destroyCalls = 0
  let disposedGeo = 0
  let disposedPresent = 0
  let disposedMedia = 0
  let disposedDefaultTex = 0

  Pipeline.prototype.compilePrograms = async function () {
    capturedBackend = this.backend
    const origGeoDispose = this.backend.geometry.dispose.bind(this.backend.geometry)
    this.backend.geometry.dispose = () => { disposedGeo++; origGeoDispose() }
    const origPresentDispose = this.backend.presentMaterial.dispose.bind(this.backend.presentMaterial)
    this.backend.presentMaterial.dispose = () => { disposedPresent++; origPresentDispose() }
    const origMediaDispose = this.backend.mediaTopDownMaterial.dispose.bind(this.backend.mediaTopDownMaterial)
    this.backend.mediaTopDownMaterial.dispose = () => { disposedMedia++; origMediaDispose() }
    const origDefaultDispose = this.backend.defaultTexture.dispose.bind(this.backend.defaultTexture)
    this.backend.defaultTexture.dispose = () => { disposedDefaultTex++; origDefaultDispose() }
    throw new Error('simulated shader compile failure')
  }
  ThreeBackend.prototype.destroy = function (...args) {
    destroyCalls++
    return originalDestroy.apply(this, args)
  }

  try {
    await assert.rejects(
      () => createThreePipeline({ passes: [], textures: {} }, { renderer: makeMockRenderer(), width: 32, height: 32 }),
      /simulated shader compile failure/,
    )
    assert.ok(capturedBackend, 'backend should have been initialized before compilePrograms threw')
    assert.equal(destroyCalls, 1)
    assert.equal(disposedGeo, 1)
    assert.equal(disposedPresent, 1)
    assert.equal(disposedMedia, 1)
    assert.equal(disposedDefaultTex, 1)
  } finally {
    Pipeline.prototype.compilePrograms = originalCompilePrograms
    ThreeBackend.prototype.destroy = originalDestroy
  }
})

test('createThreePipeline disposes constructor geometry when backend.init throws before material allocation', async () => {
  const originalBackendInit = ThreeBackend.prototype.init
  const originalDestroy = ThreeBackend.prototype.destroy
  let destroyCalls = 0
  let disposedGeo = 0

  ThreeBackend.prototype.init = async function () {
    const origGeoDispose = this.geometry.dispose.bind(this.geometry)
    this.geometry.dispose = () => { disposedGeo++; origGeoDispose() }
    throw new Error('simulated backend init failure')
  }
  ThreeBackend.prototype.destroy = function (...args) {
    destroyCalls++
    return originalDestroy.apply(this, args)
  }

  try {
    await assert.rejects(
      () => createThreePipeline({ passes: [], textures: {} }, { renderer: makeMockRenderer(), width: 32, height: 32 }),
      /simulated backend init failure/,
    )
    assert.equal(destroyCalls, 1)
    assert.equal(disposedGeo, 1)
  } finally {
    ThreeBackend.prototype.init = originalBackendInit
    ThreeBackend.prototype.destroy = originalDestroy
  }
})

test('createThreePipeline initializes at the sanitized canvas size and returns the pipeline', async () => {
  const originalInit = Pipeline.prototype.init
  const originalDispose = Pipeline.prototype.dispose
  const originalDestroy = ThreeBackend.prototype.destroy
  const calls = []
  let disposeCalls = 0
  let destroyCalls = 0

  Pipeline.prototype.init = async function (width, height) {
    calls.push({ width, height, present: this.backend.presentToScreen })
  }
  Pipeline.prototype.dispose = function () { disposeCalls++ }
  ThreeBackend.prototype.destroy = function () { destroyCalls++ }

  try {
    // A 0x0, non-finite, negative, or non-numeric canvas size must never reach init;
    // a fractional one is floored. Omitted dimensions keep the documented defaults.
    const cases = [
      { options: { width: 32, height: 32 }, width: 32, height: 32 },
      { options: {}, width: 800, height: 600 },
      { options: { width: 0, height: 0 }, width: 1, height: 1 },
      { options: { width: NaN, height: Infinity }, width: 1, height: 1 },
      { options: { width: -8, height: 12.9 }, width: 1, height: 12 },
      { options: { width: '64', height: null }, width: 1, height: 1 },
    ]
    for (const { options, width, height } of cases) {
      const pipeline = await createThreePipeline(
        { passes: [], textures: {} },
        { renderer: makeMockRenderer(), ...options },
      )
      assert.ok(pipeline instanceof Pipeline)
      assert.deepEqual(calls.at(-1), { width, height, present: true })
    }
    assert.equal(calls.length, cases.length)
    assert.equal(disposeCalls, 0)
    assert.equal(destroyCalls, 0)
  } finally {
    Pipeline.prototype.init = originalInit
    Pipeline.prototype.dispose = originalDispose
    ThreeBackend.prototype.destroy = originalDestroy
  }
})

test('createThreePipeline forwards presentToScreen: false to the backend', async () => {
  const originalInit = Pipeline.prototype.init
  let present = null

  Pipeline.prototype.init = async function () { present = this.backend.presentToScreen }

  try {
    await createThreePipeline(
      { passes: [], textures: {} },
      { renderer: makeMockRenderer(), width: 8, height: 8, presentToScreen: false },
    )
    assert.equal(present, false)
  } finally {
    Pipeline.prototype.init = originalInit
  }
})

test('createThreePipeline falls back to backend.destroy when the pipeline has no dispose', async () => {
  const originalInit = Pipeline.prototype.init
  const originalDispose = Pipeline.prototype.dispose
  const originalDestroy = ThreeBackend.prototype.destroy
  let destroyCalls = 0

  delete Pipeline.prototype.dispose
  Pipeline.prototype.init = async function () {
    throw new Error('init failure without dispose')
  }
  ThreeBackend.prototype.destroy = function () { destroyCalls++ }

  try {
    await assert.rejects(
      () => createThreePipeline({ passes: [], textures: {} }, { renderer: makeMockRenderer(), width: 32, height: 32 }),
      /init failure without dispose/,
    )
    assert.equal(destroyCalls, 1)
  } finally {
    Pipeline.prototype.init = originalInit
    Pipeline.prototype.dispose = originalDispose
    ThreeBackend.prototype.destroy = originalDestroy
  }
})

test('createThreePipeline rethrows a non-Error init rejection unchanged after cleanup', async () => {
  const originalInit = Pipeline.prototype.init
  const originalDispose = Pipeline.prototype.dispose
  const sentinel = { code: 'sentinel-rejection' }
  let disposeCalls = 0

  Pipeline.prototype.init = async function () { throw sentinel }
  Pipeline.prototype.dispose = function () { disposeCalls++ }

  try {
    await assert.rejects(
      () => createThreePipeline({ passes: [], textures: {} }, { renderer: makeMockRenderer(), width: 32, height: 32 }),
      (error) => error === sentinel,
    )
    assert.equal(disposeCalls, 1)
  } finally {
    Pipeline.prototype.init = originalInit
    Pipeline.prototype.dispose = originalDispose
  }
})

test('createThreePipeline ignores a non-function dispose property and destroys the backend', async () => {
  const originalInit = Pipeline.prototype.init
  const originalDispose = Pipeline.prototype.dispose
  const originalDestroy = ThreeBackend.prototype.destroy
  let destroyCalls = 0

  // A truthy non-callable is the case that separates a `typeof` check from a
  // plain truthiness check: calling it would throw inside cleanup and skip destroy.
  Pipeline.prototype.init = async function () { throw new Error('init failure with a non-function dispose') }
  Pipeline.prototype.dispose = 'not-a-function'
  ThreeBackend.prototype.destroy = function () { destroyCalls++ }

  try {
    await assert.rejects(
      () => createThreePipeline({ passes: [], textures: {} }, { renderer: makeMockRenderer(), width: 32, height: 32 }),
      /init failure with a non-function dispose/,
    )
    assert.equal(destroyCalls, 1, 'a non-callable dispose must not be invoked as a cleanup hook')
  } finally {
    Pipeline.prototype.init = originalInit
    Pipeline.prototype.dispose = originalDispose
    ThreeBackend.prototype.destroy = originalDestroy
  }
})

test('createThreePipeline cleans up through exactly one path when init fails', async () => {
  const originalInit = Pipeline.prototype.init
  const originalDispose = Pipeline.prototype.dispose
  const originalDestroy = ThreeBackend.prototype.destroy
  const order = []

  Pipeline.prototype.init = async function () { throw new Error('init failure with both hooks') }
  Pipeline.prototype.dispose = function () { order.push('dispose') }
  ThreeBackend.prototype.destroy = function () { order.push('destroy') }

  try {
    await assert.rejects(
      () => createThreePipeline({ passes: [], textures: {} }, { renderer: makeMockRenderer(), width: 32, height: 32 }),
      /init failure with both hooks/,
    )
    // dispose delegates to the backend, so calling both would release twice.
    assert.deepEqual(order, ['dispose'])
  } finally {
    Pipeline.prototype.init = originalInit
    Pipeline.prototype.dispose = originalDispose
    ThreeBackend.prototype.destroy = originalDestroy
  }
})

test('createThreePipeline cleans up once when init fails partway through', async () => {
  const originalInit = Pipeline.prototype.init
  const originalDispose = Pipeline.prototype.dispose
  const originalDestroy = ThreeBackend.prototype.destroy
  const sentinel = new Error('mid-init failure')
  const order = []

  // Fail after init has already started allocating backend state, so a partial
  // init is still released exactly once and its error is the one rethrown.
  Pipeline.prototype.init = async function (width, height) {
    order.push('init')
    this.backend.presentMaterial = null
    throw sentinel
  }
  Pipeline.prototype.dispose = function () { order.push('dispose') }
  ThreeBackend.prototype.destroy = function () { order.push('destroy') }

  try {
    await assert.rejects(
      () => createThreePipeline({ passes: [], textures: {} }, { renderer: makeMockRenderer(), width: 16, height: 9 }),
      (error) => error === sentinel,
    )
    assert.deepEqual(order, ['init', 'dispose'])
  } finally {
    Pipeline.prototype.init = originalInit
    Pipeline.prototype.dispose = originalDispose
    ThreeBackend.prototype.destroy = originalDestroy
  }
})

test('createThreePipeline rejects a malformed graph after a single cleanup', async () => {
  const originalDispose = Pipeline.prototype.dispose
  const originalDestroy = ThreeBackend.prototype.destroy
  let disposeCalls = 0
  let destroyCalls = 0

  Pipeline.prototype.dispose = function () { disposeCalls++ }
  ThreeBackend.prototype.destroy = function () { destroyCalls++ }

  try {
    // A missing or shape-invalid graph must surface as a rejection, not an
    // unhandled throw, and must not leave the backend allocated. The rejection
    // value differs by failure kind (invalid shape vs. no programs), so only
    // the rejection itself is asserted.
    for (const graph of [null, undefined, {}, { passes: 'not-a-list' }]) {
      await assert.rejects(
        () => createThreePipeline(graph, { renderer: makeMockRenderer(), width: 8, height: 8 }),
      )
    }
    assert.equal(disposeCalls, 4)
    assert.equal(destroyCalls, 0)
  } finally {
    Pipeline.prototype.dispose = originalDispose
    ThreeBackend.prototype.destroy = originalDestroy
  }
})

test('createThreePipeline preserves the original init error if cleanup throws', async () => {
  const originalInit = Pipeline.prototype.init
  const originalDispose = Pipeline.prototype.dispose
  let disposeAttempts = 0

  Pipeline.prototype.init = async function () {
    throw new Error('primary init failure')
  }
  Pipeline.prototype.dispose = function () {
    disposeAttempts++
    throw new Error('secondary dispose failure')
  }

  try {
    await assert.rejects(
      () => createThreePipeline({ passes: [], textures: {} }, { renderer: makeMockRenderer(), width: 32, height: 32 }),
      /primary init failure/,
    )
    assert.equal(disposeAttempts, 1)
  } finally {
    Pipeline.prototype.init = originalInit
    Pipeline.prototype.dispose = originalDispose
  }
})

// The cleanup is synchronous: `pipeline.dispose()` / `backend.destroy()` are called inside the
// catch block, whose own try only catches a *synchronous* throw. A dispose that returns a
// rejected promise (an async dispose) must therefore be handled explicitly: dropping the
// promise turns a cleanup failure into a process-level unhandled rejection, which crashes the
// host instead of warning, and awaiting it in the catch block would replace the init error.
test('createThreePipeline keeps the init error when cleanup returns a rejected promise', async () => {
  const originalInit = Pipeline.prototype.init
  const originalDispose = Pipeline.prototype.dispose
  const originalWarn = console.warn
  const unhandled = []
  const warnings = []
  const onUnhandled = (reason) => unhandled.push(reason)
  let disposeCalls = 0

  Pipeline.prototype.init = async function () {
    throw new Error('primary init failure with async cleanup')
  }
  Pipeline.prototype.dispose = function () {
    disposeCalls++
    return Promise.reject(new Error('asynchronous dispose failure'))
  }
  console.warn = (...args) => { warnings.push(args) }

  process.on('unhandledRejection', onUnhandled)
  try {
    await assert.rejects(
      () => createThreePipeline({ passes: [], textures: {} }, { renderer: makeMockRenderer(), width: 32, height: 32 }),
      /primary init failure with async cleanup/,
    )
    assert.equal(disposeCalls, 1, 'cleanup must be attempted exactly once')
    // Let the rejection settle: without the handler it would surface here as unhandled.
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.deepEqual(unhandled, [], 'a rejected async cleanup must not leak as an unhandled rejection')
    const cleanupWarning = warnings.find((args) => /Failed to dispose ThreeBackend/.test(String(args[0])))
    assert.ok(cleanupWarning, 'the rejected cleanup is reported through console.warn')
    assert.match(String(cleanupWarning[1]), /asynchronous dispose failure/)
  } finally {
    process.off('unhandledRejection', onUnhandled)
    console.warn = originalWarn
    Pipeline.prototype.init = originalInit
    Pipeline.prototype.dispose = originalDispose
  }
})

// A cleanup that returns a non-thenable is the other side of the `typeof cleanup.then`
// branch: only a rejected promise is covered above, so a returned number, string, null,
// or a `then` that is not a function must be neither awaited nor reported as a failure.
test('createThreePipeline ignores a numeric or object cleanup return value', async () => {
  const originalInit = Pipeline.prototype.init
  const originalDispose = Pipeline.prototype.dispose
  const originalWarn = console.warn
  const warnings = []

  Pipeline.prototype.init = async function () { throw new Error('init failure with a non-thenable cleanup') }
  console.warn = (...args) => { warnings.push(args) }

  try {
    for (const returned of [123, 'done', { then: 'not-a-function' }, null, undefined]) {
      Pipeline.prototype.dispose = function () { return returned }
      await assert.rejects(
        () => createThreePipeline({ passes: [], textures: {} }, { renderer: makeMockRenderer(), width: 8, height: 8 }),
        /init failure with a non-thenable cleanup/,
      )
    }
    assert.deepEqual(warnings, [], 'a non-thenable cleanup value is not a failure and must not warn')
  } finally {
    Pipeline.prototype.init = originalInit
    Pipeline.prototype.dispose = originalDispose
    console.warn = originalWarn
  }
})
