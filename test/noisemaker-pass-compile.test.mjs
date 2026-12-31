import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'

// Offline harness: `vendor/noisemaker/` is a git-ignored fetch cache and `three` is a peer
// dependency, so neither exists in a clean checkout. The production modules under test
// (src/integration/pass.js, src/runtime/create-three-pipeline.js, src/backend/three-backend.js)
// run unmodified: resolve hooks map `three` to an inert stub and both engine entry points to a
// shim over the committed export-kit core, so no network or host binary is needed.
// Static imports are hoisted above registration, so every specifier is loaded dynamically below.
const KIT = new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url).href
const KIT_EFFECTS = new URL('../export-kit/engine/effects/', import.meta.url).href
const REGISTER = new URL('../src/effects/register-effect.js', import.meta.url).href
const PRAGMA = new URL('../src/runtime/shaders-pragma.js', import.meta.url).href

const THREE_STUB = `
export class Color { constructor () {} }
export class Vector2 { constructor (x = 0, y = 0) { this.x = x; this.y = y } }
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
  // three exposes the first attachment as a getter; the backend sets target.texture.colorSpace.
  get texture () { return this.textures[0] }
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

// Engine entry point shim: the committed kit core plus the kit's per-effect mini-bundles, read
// from disk with the same registration the production loader uses (src/effects/register-effect.js).
const ENGINE_STUB = `
import * as core from ${JSON.stringify(KIT)}
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { bootCore, registerEffectInstance, finalizeEnums } from ${JSON.stringify(REGISTER)}
import { compileDslForHost, stripBom } from ${JSON.stringify(PRAGMA)}

export { Backend, FrameExportQueue, Pipeline, WebGL2Backend, compileGraph, createPipeline, extractEffectNamesFromDsl } from ${JSON.stringify(KIT)}
export { core }

const EFFECTS_BASE = ${JSON.stringify(KIT_EFFECTS)}
let _booted = false
const _loaded = new Set()

async function ensureBooted () {
  if (_booted) return
  await bootCore(core)
  _booted = true
}

async function getManifest () {
  return JSON.parse(stripBom(await readFile(fileURLToPath(EFFECTS_BASE + 'manifest.json'), 'utf8')))
}

export async function loadEffects (ids) {
  if (!Array.isArray(ids)) throw new TypeError('loadEffects expects an array of effect ids')
  await ensureBooted()
  const choices = {}
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0 || _loaded.has(id)) continue
    const [ns, eff] = id.split('/')
    try {
      const mod = await import(new URL(EFFECTS_BASE + ns + '/' + eff + '.js').href)
      await registerEffectInstance(core, ns, eff, mod.default, choices)
      _loaded.add(id)
    } catch (err) {
      throw new Error('failed to load effect ' + id + ': ' + (err?.message || err))
    }
  }
  await finalizeEnums(core, choices)
}

export async function loadEffectsForDsl (dsl) {
  await loadEffects(core.extractEffectNamesFromDsl(dsl, await getManifest()).map((e) => e?.effectId))
}

export async function compileDsl (dsl, options = {}) {
  return compileDslForHost(core, dsl, {
    loadEffectsForDsl,
    legacyShadersOrigin: options.legacyShadersOrigin ?? null,
    legacyShadersProvider: options.legacyShadersProvider ?? null,
    legacyEditions: options.legacyEditions ?? null,
  })
}

export async function bootEngine () {
  await ensureBooted()
  return { core, compileGraph: core.compileGraph, compileDsl, loadEffects }
}
`

const stub = (source) => 'data:text/javascript,' + encodeURIComponent(source)

// The kit core registers custom elements while its module body evaluates, so the globals it
// reads must exist before the first import; these are the minimum it touches.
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
    if (specifier.endsWith('/vendor/engine.mjs') || specifier.endsWith('/engine-browser.js')) {
      return { url: stub(ENGINE_STUB), shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

// Engine adapter and pass are loaded on demand, after the hooks above.
const engine = await import('../vendor/engine.mjs')
await engine.bootEngine()

const originalFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  const data = await readFile(fileURLToPath(String(url)), 'utf8')
  return {
    ok: true,
    status: 200,
    json: async () => JSON.parse(data),
    text: async () => data,
  }
}
after(() => {
  globalThis.fetch = originalFetch
})

const { NoisemakerPass } = await import('../src/integration/pass.js')

function createMockRenderer(shouldFailInit) {
  const gl = {
    MAX_DRAW_BUFFERS: 0x8824,
    MAX_TEXTURE_SIZE: 0x0d33,
    READ_FRAMEBUFFER_BINDING: 0x8caa,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
    TEXTURE_BINDING_2D: 0x8069,
    DRAW_FRAMEBUFFER: 0x8ca9,
    READ_FRAMEBUFFER: 0x8ca8,
    TEXTURE_2D: 0x0de1,
    COLOR_ATTACHMENT0: 0x8ce0,
    RGBA: 0x1908,
    RGBA32F: 0x8814,
    RGBA16F: 0x881a,
    FLOAT: 0x1406,
    HALF_FLOAT: 0x140b,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    NO_ERROR: 0,
    getParameter(param) {
      if (shouldFailInit()) throw new Error('simulated pipeline init failure')
      if (param === 0x8824) return 4
      if (param === 0x0d33) return 4096
      return null
    },
    createFramebuffer: () => ({}),
    deleteFramebuffer: () => {},
    bindFramebuffer: () => {},
    createTexture: () => ({}),
    deleteTexture: () => {},
    bindTexture: () => {},
    texImage2D: () => {},
    framebufferTexture2D: () => {},
    drawBuffers: () => {},
    checkFramebufferStatus: () => 0x8cd5,
    getError: () => 0,
  }
  return {
    autoClear: false,
    getContext: () => gl,
    getRenderTarget: () => null,
    setRenderTarget: () => {},
    getClearColor: (target) => target,
    getClearAlpha: () => 1,
    setClearColor: () => {},
    clear: () => {},
    render: () => {},
  }
}

test('NoisemakerPass.compile leaves graph and sourceIds unchanged when initial pipeline creation fails', async () => {
  let failInit = true
  const pass = new NoisemakerPass(createMockRenderer(() => failInit), { width: 64, height: 64 })
  try {
    await assert.rejects(
      () => pass.compile('search synth\nnoise().write(o0)'),
      /simulated pipeline init failure/,
    )
    assert.equal(pass.pipeline, null)
    assert.equal(pass.graph, null)
    assert.equal(pass.sourceIds, null)

    failInit = false
    await pass.compile('search synth\nmedia().write(o0)')
    assert.ok(pass.pipeline !== null)
    assert.equal(pass.graph, pass.pipeline.graph)
    assert.deepEqual(pass.sourceIds, ['imageTex_step_0'])

    const bound = []
    const origSetExternalTexture = pass.pipeline.backend.setExternalTexture.bind(pass.pipeline.backend)
    pass.pipeline.backend.setExternalTexture = (id, tex, w, h) => {
      bound.push({ id, tex, w, h })
      return origSetExternalTexture(id, tex, w, h)
    }
    pass.pipeline.render = () => {}
    pass.pipeline.backend.getPresentedTexture = () => ({})
    pass.pipeline.backend.blitToTarget = () => {}

    const sceneTexture = { isTexture: true }
    pass.render(pass.renderer, null, { texture: sceneTexture, width: 64, height: 64 }, 0.016)
    assert.deepEqual(bound, [{ id: 'imageTex_step_0', tex: sceneTexture, w: 64, h: 64 }])
  } finally {
    pass.dispose()
  }
})

test('NoisemakerPass.compile keeps graph aligned with active pipeline when recompile fails', async () => {
  let failInit = false
  const pass = new NoisemakerPass(createMockRenderer(() => failInit), { width: 64, height: 64 })
  try {
    const firstGraph = await pass.compile('search synth\nnoise().write(o0)')
    const firstPipeline = pass.pipeline
    assert.equal(pass.graph, firstGraph)
    assert.equal(pass.graph, firstPipeline.graph)
    assert.deepEqual(pass.sourceIds, [])

    failInit = true
    await assert.rejects(
      () => pass.compile('search synth\ncell().write(o0)'),
      /simulated pipeline init failure/,
    )
    assert.equal(pass.pipeline, firstPipeline)
    assert.equal(pass.graph, firstGraph)
    assert.equal(pass.graph, pass.pipeline.graph)
    assert.deepEqual(pass.sourceIds, [])
  } finally {
    pass.dispose()
  }
})

test('NoisemakerPass.render never uploads a NaN time for a subnormal loopDuration or an overflowed clock', () => {
  // `loopDuration > 0 && isFinite` alone is not enough: a subnormal duration makes
  // `_elapsed / loopDuration` Infinity, and `Infinity % 1` is NaN. The pipeline would
  // then upload time NaN and freeze the animation. A finite quotient must survive.
  const cases = [
    { loopDuration: Number.MIN_VALUE, deltas: [0.5] }, // 5e-324 — a subnormal duration
    { loopDuration: 1e-320, deltas: [0.5] },
    { loopDuration: 1e-200, deltas: [0.5] },
    { loopDuration: 4, deltas: [1e308, 1e308] }, // the accumulated clock overflows to Infinity
  ]
  for (const { loopDuration, deltas } of cases) {
    const times = []
    const pass = new NoisemakerPass(createMockRenderer(() => false), { width: 64, height: 64, loopDuration })
    pass.pipeline = {
      graph: {},
      setUniform () {},
      resize () {},
      render (t) { times.push(t) },
      dispose () {},
      backend: { setExternalTexture () {}, getPresentedTexture: () => ({}), blitToTarget () {} },
    }
    for (const delta of deltas) pass.render(pass.renderer, null, null, delta)
    const label = `loopDuration ${loopDuration}`
    assert.ok(times.length > 0, `${label}: the pipeline was never driven`)
    for (const t of times) {
      assert.equal(typeof t, 'number', `${label}: time is not a number`)
      assert.ok(Number.isFinite(t), `${label}: time ${t} is not finite`)
      assert.ok(t >= 0 && t < 1, `${label}: time ${t} is outside [0, 1)`)
    }
    pass.dispose()
  }

  // A duration the division cannot overflow keeps its exact normalized value.
  const exact = []
  const healthy = new NoisemakerPass(createMockRenderer(() => false), { width: 64, height: 64, loopDuration: 4 })
  healthy.pipeline = {
    graph: {},
    setUniform () {},
    resize () {},
    render (t) { exact.push(t) },
    dispose () {},
    backend: { setExternalTexture () {}, getPresentedTexture: () => ({}), blitToTarget () {} },
  }
  healthy.render(healthy.renderer, null, null, 0.5)
  healthy.render(healthy.renderer, null, null, 1.5)
  assert.deepEqual(exact, [0.125, 0.5], 'a usable duration still normalizes exactly')
  healthy.dispose()
})

test('NoisemakerPass.render keeps advancing after the accumulator would overflow to Infinity', () => {
  // Guarding each deltaTime is not enough: finite deltas still SUM past 1e308, and
  // Infinity + x stays Infinity, so every later frame reads phase 0 — a permanently
  // frozen animation. Even a merely huge finite clock (~2^53) swallows the increment.
  const pass = new NoisemakerPass(createMockRenderer(() => false), { width: 64, height: 64, loopDuration: 4 })
  const times = []
  pass.pipeline = {
    graph: {},
    setUniform () {},
    resize () {},
    render (t) { times.push(t) },
    dispose () {},
    backend: { setExternalTexture () {}, getPresentedTexture: () => ({}), blitToTarget () {} },
  }
  try {
    for (const delta of [1e308, 1e308]) pass.render(pass.renderer, null, null, delta)
    for (const t of times) assert.ok(Number.isFinite(t) && t >= 0 && t < 1, `overflowed clock produced ${t}`)
    assert.ok(Number.isFinite(pass._elapsed), `accumulator stuck at ${pass._elapsed}`)

    // The pass must still animate: a normal frame after the overflow moves the phase.
    pass.render(pass.renderer, null, null, 1)
    assert.equal(times.at(-1), 0.25, 'the clock resumes after an overflowed sum')

    // A clock pinned at ~2^53 (where x + small loses to rounding) must wrap, not freeze:
    // with loopDuration 4 the accumulator is reduced every frame, so 0.5 always lands.
    const stepping = new NoisemakerPass(createMockRenderer(() => false), { width: 64, height: 64, loopDuration: 4 })
    const phases = []
    stepping.pipeline = {
      graph: {},
      setUniform () {},
      resize () {},
      render (t) { phases.push(t) },
      dispose () {},
      backend: { setExternalTexture () {}, getPresentedTexture: () => ({}), blitToTarget () {} },
    }
    try {
      for (const delta of [1e307, 1e307, 0.5]) stepping.render(stepping.renderer, null, null, delta)
      for (const t of phases) assert.ok(Number.isFinite(t) && t >= 0 && t < 1, `phase ${t} out of range`)
      assert.equal(phases.at(-1), 0.125, 'an increment still registers after a huge clock')
      assert.ok(stepping._elapsed < 4, `accumulator ${stepping._elapsed} must stay bounded by the loop`)
    } finally {
      stepping.dispose()
    }
  } finally {
    pass.dispose()
  }
})

test('NoisemakerPass.compile preserves explicit sourceId across failed and succeeded compiles', async () => {
  let failInit = true
  const pass = new NoisemakerPass(createMockRenderer(() => failInit), {
    width: 64,
    height: 64,
    sourceId: 'customTex_step_0',
  })
  try {
    await assert.rejects(
      () => pass.compile('search synth\nmedia().write(o0)'),
      /simulated pipeline init failure/,
    )
    assert.equal(pass.pipeline, null)
    assert.equal(pass.graph, null)
    assert.deepEqual(pass.sourceIds, ['customTex_step_0'])

    failInit = false
    await pass.compile('search synth\nmedia().write(o0)')
    assert.equal(pass.graph, pass.pipeline.graph)
    assert.deepEqual(pass.sourceIds, ['customTex_step_0'])

    await pass.compile('search synth\nnoise().write(o0)')
    assert.equal(pass.graph, pass.pipeline.graph)
    assert.deepEqual(pass.sourceIds, ['customTex_step_0'])
  } finally {
    pass.dispose()
  }
})

test('NoisemakerPass.compile refreshes auto-detected sourceIds across generative and filter recompiles', async () => {
  let failInit = false
  const pass = new NoisemakerPass(createMockRenderer(() => failInit), { width: 64, height: 64 })
  try {
    await pass.compile('search synth\nnoise().write(o0)')
    assert.deepEqual(pass.sourceIds, [])

    await pass.compile('search synth\nmedia().write(o0)')
    assert.deepEqual(pass.sourceIds, ['imageTex_step_0'])

    const boundFilter = []
    const origFilterBind = pass.pipeline.backend.setExternalTexture.bind(pass.pipeline.backend)
    pass.pipeline.backend.setExternalTexture = (id, tex, w, h) => {
      boundFilter.push({ id, tex, w, h })
      return origFilterBind(id, tex, w, h)
    }
    pass.pipeline.render = () => {}
    pass.pipeline.backend.getPresentedTexture = () => ({})
    pass.pipeline.backend.blitToTarget = () => {}
    const sceneTexture = { isTexture: true }
    pass.render(pass.renderer, null, { texture: sceneTexture, width: 64, height: 64 }, 0.016)
    assert.deepEqual(boundFilter, [{ id: 'imageTex_step_0', tex: sceneTexture, w: 64, h: 64 }])

    // Failed recompile must preserve active filter sourceIds.
    failInit = true
    await assert.rejects(
      () => pass.compile('search synth\nnoise().write(o0)'),
      /simulated pipeline init failure/,
    )
    assert.deepEqual(pass.sourceIds, ['imageTex_step_0'])

    // Recompiling filter back into generative clears auto-detected sourceIds and skips external binding.
    failInit = false
    await pass.compile('search synth\nnoise().write(o0)')
    assert.deepEqual(pass.sourceIds, [])

    const boundGen = []
    pass.pipeline.backend.setExternalTexture = (id, tex, w, h) => {
      boundGen.push({ id, tex, w, h })
    }
    pass.pipeline.render = () => {}
    pass.pipeline.backend.getPresentedTexture = () => ({})
    pass.pipeline.backend.blitToTarget = () => {}
    pass.render(pass.renderer, null, { texture: sceneTexture, width: 64, height: 64 }, 0.016)
    assert.deepEqual(boundGen, [])
  } finally {
    pass.dispose()
  }
})

test('NoisemakerPass.compile rebuilds unconditionally and dispose clears the stale graph', async () => {
  const pass = new NoisemakerPass(createMockRenderer(() => false), { width: 64, height: 64 })
  try {
    const program = 'search synth\nnoise().write(o0)'
    const firstGraph = await pass.compile(program)
    const firstPipeline = pass.pipeline
    assert.ok(firstPipeline)

    // Compiling the same source again must not short-circuit: the returned graph is a new
    // object, and the pipeline is replaced (the previous one disposed, not reused).
    const secondGraph = await pass.compile(program)
    assert.notEqual(secondGraph, firstGraph, 'an identical program still yields a fresh graph')
    assert.notEqual(pass.pipeline, firstPipeline, 'an identical program still yields a fresh pipeline')
    assert.equal(pass.graph, secondGraph)
    assert.equal(pass.graph, pass.pipeline.graph, 'graph stays the active pipeline\'s graph')

    // dispose() releases the pipeline *and* the graph/sourceIds that described it: reporting
    // a graph whose pipeline is gone would advertise a program the pass cannot render.
    const live = pass.pipeline
    pass.dispose()
    assert.equal(pass.pipeline, null)
    assert.equal(pass.graph, null, 'dispose drops the released compilation')
    assert.equal(pass.sourceIds, null, 'dispose drops the auto-detected inputs of the released graph')

    const revived = await pass.compile(program)
    assert.ok(revived, 'compile after dispose builds again')
    assert.notEqual(pass.pipeline, live)
    assert.equal(pass.graph, pass.pipeline.graph)
    assert.deepEqual(pass.sourceIds, [])
  } finally {
    pass.dispose()
  }
})

test('NoisemakerPass.compile lets only the newest program win when called concurrently', async () => {
  const pass = new NoisemakerPass(createMockRenderer(() => false), { width: 64, height: 64 })
  try {
    const older = pass.compile('search synth\nnoise().write(o0)')
    const newer = pass.compile('search synth\ncell().write(o0)')
    const [olderGraph, newerGraph] = await Promise.all([older, newer])

    // The superseded compile resolves null rather than attaching its pipeline.
    assert.equal(olderGraph, null, 'a superseded compile reports no graph')
    assert.ok(newerGraph, 'the newest compile reports its graph')
    assert.equal(pass.graph, newerGraph)
    assert.equal(pass.graph, pass.pipeline.graph, 'a superseded compile never replaces the active pipeline')

    // setSize during the compile updates the pass; the new pipeline ends up at that size.
    const sized = pass.compile('search synth\nnoise().write(o0)')
    pass.setSize(128, 96)
    await sized
    assert.equal(pass.width, 128)
    assert.equal(pass.pipeline.width, 128)
    assert.equal(pass.pipeline.height, 96)
  } finally {
    pass.dispose()
  }
})

test('NoisemakerPass.compile resizes the new pipeline when EffectComposer resizes during its init', async () => {
  // The window the resize branch guards is narrow: the pass measures itself before
  // createThreePipeline, EffectComposer may call setSize while that init is in flight,
  // and only the post-init comparison notices. Reaching the window from outside needs
  // the init to still be running, so the renderer's getContext (which the backend's
  // init calls) resizes the pass exactly once, mid-init.
  const base = createMockRenderer(() => false)
  let armed = false
  let resizeCalls = 0
  const renderer = {
    ...base,
    getContext: () => {
      if (armed) {
        armed = false
        pass.setSize(128, 96)
        resizeCalls++
      }
      return base.getContext()
    },
  }
  let pass
  try {
    pass = new NoisemakerPass(renderer, { width: 64, height: 64 })
    await pass.compile('search synth\nnoise().write(o0)')
    assert.equal(pass.pipeline.width, 64, 'the first pipeline starts at the pass size')

    armed = true
    const graph = await pass.compile('search synth\ncell().write(o0)')
    assert.equal(resizeCalls, 1, 'the resize landed while the pipeline initialized')
    assert.ok(graph)
    assert.equal(pass.width, 128)
    assert.equal(pass.height, 96)
    // Without the post-init comparison the fresh pipeline would keep its 64x64 build
    // size while the pass reports 128x96, so the composer would present a stale surface.
    assert.equal(pass.pipeline.width, 128, 'a mid-init resize reaches the new pipeline')
    assert.equal(pass.pipeline.height, 96)
    assert.equal(pass.graph, pass.pipeline.graph)
  } finally {
    pass?.dispose()
  }
})
