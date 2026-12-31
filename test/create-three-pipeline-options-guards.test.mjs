import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// `three` and the fetched engine cache are not present in an offline checkout, so map both
// specifiers onto inert stubs: `three` to the surface ThreeBackend touches, the browser entry
// point to the committed export-kit core. The production paths under test run unmodified.
// Static imports hoist above hook registration, so every specifier is imported dynamically.
const KIT = new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url).href

const THREE_STUB = `
export class Color { constructor () {} }
export class Vector3 { constructor (x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z } }
export class Vector4 { constructor () {} }
export class Sphere { constructor () { this.center = new Vector3(); this.radius = 0 } }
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

// The engine bundle registers custom elements while its module body evaluates.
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

const GRAPH = { passes: [], textures: {} }

function makeRenderer () {
  const gl = {
    MAX_DRAW_BUFFERS: 1,
    MAX_TEXTURE_SIZE: 2,
    READ_FRAMEBUFFER_BINDING: 3,
    DRAW_FRAMEBUFFER_BINDING: 4,
    TEXTURE_BINDING_2D: 5,
    NO_ERROR: 0,
    getParameter: (param) => (param === 2 ? 4096 : 0),
    getError: () => 0,
    createFramebuffer: () => null,
    deleteBuffer () {},
    deleteTexture () {},
    deleteRenderbuffer () {},
  }
  return {
    autoClear: true,
    getContext: () => gl,
    properties: { get: () => ({}) },
    getRenderTarget: () => null,
    setRenderTarget () {},
    setClearColor () {},
    clear () {},
    render () {},
    resetState () {},
  }
}

// Swap Pipeline/ThreeBackend hooks for one case and always restore them, so the suite is
// order-independent and never leaks a stub into another file's module instance.
async function withEngine (configure, run) {
  const saved = {
    init: Pipeline.prototype.init,
    dispose: Object.getOwnPropertyDescriptor(Pipeline.prototype, 'dispose'),
    destroy: ThreeBackend.prototype.destroy,
  }
  const state = { order: [], warnings: [], initArgs: [] }
  const hooks = typeof configure === 'function' ? (configure(state) || {}) : (configure || {})
  if (hooks.init !== undefined) Pipeline.prototype.init = hooks.init
  if (hooks.dispose === null) delete Pipeline.prototype.dispose
  else if (hooks.dispose !== undefined) Pipeline.prototype.dispose = hooks.dispose
  if (hooks.destroyFactory !== undefined) ThreeBackend.prototype.destroy = hooks.destroyFactory(state)
  if (hooks.destroy !== undefined) ThreeBackend.prototype.destroy = hooks.destroy
  const originalWarn = console.warn
  console.warn = (...args) => { state.warnings.push(args) }
  try {
    await run(state)
  } finally {
    console.warn = originalWarn
    Pipeline.prototype.init = saved.init
    Object.defineProperty(Pipeline.prototype, 'dispose', saved.dispose)
    ThreeBackend.prototype.destroy = saved.destroy
  }
}

const initRecords = (state, fail) => async function (width, height) {
  state.initArgs.push([width, height, this.backend.presentToScreen])
  if (fail) throw fail
}

const countingDestroy = (state, throwAfterRelease) => function () {
  state.order.push('destroy')
  if (throwAfterRelease) throw new Error(throwAfterRelease)
}

test('createThreePipeline names the renderer option instead of throwing a bare destructuring error', async () => {
  for (const options of [undefined, null, 'options', 42, []]) {
    await assert.rejects(
      () => createThreePipeline(GRAPH, options),
      (error) => error instanceof TypeError && /options\.renderer/.test(error.message),
      `options=${String(options)} should be a named TypeError`,
    )
  }
})

test('createThreePipeline rejects a renderer without a callable getContext', async () => {
  const shapes = [{}, { getContext: 'nope' }, { getContext: null }, 42, 'renderer', true]
  let backendCalls = 0
  await withEngine({ destroy: function () { backendCalls++ } }, async () => {
    for (const renderer of shapes) {
      await assert.rejects(
        () => createThreePipeline(GRAPH, { renderer }),
        (error) => error instanceof TypeError && /options\.renderer/.test(error.message),
        `renderer=${JSON.stringify(renderer)} should be a named TypeError`,
      )
    }
  })
  assert.equal(backendCalls, 0, 'a rejected renderer never reaches backend cleanup')
})

test('createThreePipeline names the renderer option when reading getContext throws', async () => {
  // Reading the guard property is caller code too: a hostile accessor must not
  // leak its own error out of the option check.
  const renderer = {}
  Object.defineProperty(renderer, 'getContext', {
    get () { throw new Error('renderer getContext getter must not escape') },
    configurable: true,
  })
  await assert.rejects(
    () => createThreePipeline(GRAPH, { renderer }),
    (error) => error instanceof TypeError && /options\.renderer/.test(error.message),
  )
})

test('createThreePipeline reads width/height/presentToScreen as own data properties only', async () => {
  await withEngine((state) => ({ init: initRecords(state) }), async (state) => {
    const options = Object.create({ width: 3, height: 4, presentToScreen: false })
    options.renderer = makeRenderer()
    await createThreePipeline(GRAPH, options)
    assert.deepEqual(state.initArgs.at(-1), [800, 600, true], 'inherited options are not caller input')

    let reads = 0
    const accessorBag = { renderer: makeRenderer() }
    Object.defineProperty(accessorBag, 'width', { get () { reads++; return 123 }, enumerable: true })
    Object.defineProperty(accessorBag, 'height', { get () { throw new Error('height getter must not run') }, enumerable: true })
    await createThreePipeline(GRAPH, accessorBag)
    assert.equal(reads, 0, 'an accessor width is never read')
    assert.deepEqual(state.initArgs.at(-1), [800, 600, true])

    await createThreePipeline(GRAPH, { renderer: makeRenderer(), width: undefined, height: undefined, presentToScreen: undefined })
    assert.deepEqual(state.initArgs.at(-1), [800, 600, true], 'explicit undefined means "not supplied"')
  })
})

test('createThreePipeline ignores Object.prototype pollution of options and cleanup hooks', async () => {
  let disposeCalls = 0
  Object.defineProperty(Object.prototype, 'width', { value: 7, configurable: true, writable: true })
  Object.defineProperty(Object.prototype, 'dispose', {
    value: function () { disposeCalls++ },
    configurable: true,
    writable: true,
  })
  try {
    await withEngine({
      init: async function () { throw new Error('init failed under pollution') },
      dispose: null,
      destroyFactory: (state) => countingDestroy(state),
    }, async (state) => {
      await assert.rejects(
        () => createThreePipeline(GRAPH, { renderer: makeRenderer(), height: 9 }),
        /init failed under pollution/,
      )
      assert.deepEqual(state.order, ['destroy'], 'the backend is released when the pipeline has no dispose')
    })
    assert.equal(disposeCalls, 0, 'a polluted Object.prototype.dispose is never invoked')

    await withEngine((state) => ({ init: initRecords(state) }), async (state) => {
      await createThreePipeline(GRAPH, { renderer: makeRenderer(), height: 9 })
      assert.deepEqual(state.initArgs.at(-1), [800, 9, true], 'a polluted prototype width is not a size')
    })
  } finally {
    delete Object.prototype.width
    delete Object.prototype.dispose
  }
})

test('createThreePipeline ignores a shadowing non-callable dispose and keeps the prototype hook', async () => {
  await withEngine({
    init: async function () {
      this.dispose = 'not-a-function'
      throw new Error('init failed with a shadowed dispose')
    },
    dispose: function () { this.disposeCalls = (this.disposeCalls || 0) + 1 },
    destroyFactory: (state) => countingDestroy(state),
  }, async (state) => {
    await assert.rejects(
      () => createThreePipeline(GRAPH, { renderer: makeRenderer() }),
      /init failed with a shadowed dispose/,
    )
    assert.deepEqual(state.order, [], 'the prototype dispose handles cleanup, so destroy is skipped')
  })
})

test('createThreePipeline never runs a dispose accessor during cleanup', async () => {
  let getterCalls = 0
  await withEngine({
    init: async function () {
      Object.defineProperty(this, 'dispose', {
        get () { getterCalls++; return function () {} },
        configurable: true,
      })
      throw new Error('init failed with a dispose accessor')
    },
    dispose: function () { this.disposeCalls = (this.disposeCalls || 0) + 1 },
    destroyFactory: (state) => countingDestroy(state),
  }, async (state) => {
    await assert.rejects(
      () => createThreePipeline(GRAPH, { renderer: makeRenderer() }),
      /init failed with a dispose accessor/,
    )
    assert.equal(getterCalls, 0, 'the accessor is never evaluated')
    assert.deepEqual(state.order, [], 'the prototype dispose still handles cleanup')
  })
})

test('createThreePipeline does not destroy the backend twice when dispose released it and then threw', async () => {
  await withEngine({
    // Pipeline.dispose() nulls `backend` after releasing it, then rethrows.
    init: async function () { throw new Error('init failed before dispose') },
    dispose: function () {
      this.backend = null
      throw new Error('dispose failed after release')
    },
    destroyFactory: (state) => countingDestroy(state),
  }, async (state) => {
    await assert.rejects(
      () => createThreePipeline(GRAPH, { renderer: makeRenderer() }),
      /init failed before dispose/,
    )
    assert.deepEqual(state.order, [], 'an already-released backend is not destroyed again')
    assert.equal(state.warnings.length, 1)
    assert.match(String(state.warnings[0][1]), /dispose failed after release/)
  })
})

test('createThreePipeline destroys the backend once when dispose throws before releasing it', async () => {
  await withEngine({
    init: async function () { throw new Error('init failed before a throwing dispose') },
    dispose: function () { throw new Error('dispose failed while still owning the backend') },
    destroyFactory: (state) => countingDestroy(state),
  }, async (state) => {
    await assert.rejects(
      () => createThreePipeline(GRAPH, { renderer: makeRenderer() }),
      /init failed before a throwing dispose/,
    )
    assert.deepEqual(state.order, ['destroy'], 'cleanup still releases the owned backend exactly once')
  })
})

// A cleanup return value is caller-controlled, so `cleanup.then` is as hostile a
// surface as `dispose` itself: a throwing `then` getter (or a `then` that throws)
// must be reported like any other cleanup failure instead of escaping the catch
// block and replacing the init error with zero diagnostics.
test('createThreePipeline keeps the init error when a cleanup thenable is hostile', async () => {
  const hostiles = [
    ['a throwing then getter', () => {
      const value = {}
      Object.defineProperty(value, 'then', { get () { throw new Error('then getter failure') }, configurable: true })
      return value
    }],
    ['a throwing then call', () => ({ then () { throw new Error('then call failure') } })],
  ]
  for (const [label, makeCleanup] of hostiles) {
    await withEngine(() => ({
      init: async function () { throw new Error('primary init failure with hostile cleanup') },
      dispose: function () { return makeCleanup() },
      destroyFactory: (state_) => countingDestroy(state_),
    }), async (state) => {
      await assert.rejects(
        () => createThreePipeline(GRAPH, { renderer: makeRenderer() }),
        /primary init failure with hostile cleanup/,
        `${label}: the init error must survive cleanup`,
      )
      assert.equal(state.warnings.length, 1, `${label}: the cleanup failure is reported exactly once`)
      assert.deepEqual(state.order, [], `${label}: a dispose that returned is not released twice`)
    })
  }
})

test('createThreePipeline keeps the init error when the fallback destroy throws', async () => {
  await withEngine({
    init: async function () { throw new Error('primary init failure') },
    dispose: function () { throw new Error('dispose failed while still owning the backend') },
    destroyFactory: (state) => countingDestroy(state, 'destroy failed too'),
  }, async (state) => {
    await assert.rejects(
      () => createThreePipeline(GRAPH, { renderer: makeRenderer() }),
      /primary init failure/,
    )
    assert.equal(state.warnings.length, 2, 'both cleanup failures are reported as warnings')
  })
})

test('createThreePipeline sanitizes boundary sizes before init', async () => {
  await withEngine((state) => ({ init: initRecords(state) }), async (state) => {
    const cases = [
      [{}, 800, 600],
      [{ width: 0, height: 0 }, 1, 1],
      [{ width: -8, height: 12.9 }, 1, 12],
      [{ width: NaN, height: Infinity }, 1, 1],
      [{ width: '64', height: null }, 1, 1],
      [{ width: 32, height: 32 }, 32, 32],
    ]
    for (const [options, width, height] of cases) {
      await createThreePipeline(GRAPH, { renderer: makeRenderer(), ...options })
      assert.deepEqual(state.initArgs.at(-1), [width, height, true], `size for ${JSON.stringify(options)}`)
    }
  })
})
