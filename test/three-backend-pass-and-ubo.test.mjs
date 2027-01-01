import assert from 'node:assert/strict'
import test from 'node:test'
import { installOfflineEngine } from './support/offline-engine.mjs'

// Resolve hooks must exist before `three` and the backend are imported; ESM hoists
// static imports above this call, so both are imported dynamically instead. A
// checkout with the real peer installed keeps `three: 'installed'` and every
// assertion below then runs against the real package.
const selection = installOfflineEngine()

// The offline substitution lives in the support module only; nothing here
// patches whatever `three` resolved to. When the real peer is installed this is
// the real package and every primitive below is asserted, not reprovided.
const THREE = await import('three')
const usingStub = selection.three === 'stub'

// What this suite actually exercises differs by checkout: with the real peer
// installed every primitive comes from three, while the offline stub is narrower
// (no Vector4.set / Color.getHex / WebGLCubeRenderTarget, so the doubles below
// fill those in only when selection.three === 'stub'). Assert the contract that
// is really in force, so neither branch is reported as the other and neither is
// skipped.
test('three primitives exercised by this suite match the selected package', () => {
  if (usingStub) {
    const target = new THREE.WebGLRenderTarget(8, 4)
    assert.equal(target.width, 8)
    assert.ok(target.texture, 'stub render target must expose .texture for FBO seeding')
    assert.equal(new THREE.Color(0x112233).value, 0x112233)
    assert.equal(typeof THREE.Color.prototype.copy, 'function')
    // The offline fixture has no cube render target at all, which is exactly why
    // sharedRenderer() uses the local stand-in there; an installed three supplies
    // the real class and the assertion below pins the difference.
    assert.equal(typeof THREE.WebGLCubeRenderTarget, 'undefined')
    const host = new stubCubeTarget(32)
    assert.equal(host.isWebGLCubeRenderTarget, true)
    assert.deepEqual([host.width, host.height], [32, 32])
    return
  }
  assert.equal(typeof THREE.Color.prototype.getHex, 'function')
  assert.equal(typeof THREE.Vector4.prototype.set, 'function')
  assert.equal(typeof THREE.WebGLCubeRenderTarget, 'function')
  assert.equal(new THREE.WebGLCubeRenderTarget(32).isWebGLCubeRenderTarget, true)
})

// Stub-only gap fill, never applied to an installed three: _applyPassViewport()
// builds a Vector4 and calls set() on it, which the real prototype provides.
if (usingStub) {
  THREE.Vector4.prototype.set ??= function set (x, y, z, w) {
    this.x = x; this.y = y; this.z = z; this.w = w
    return this
  }
}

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

const { ThreeBackend } = await import('../src/backend/three-backend.js')

// Stub-only local stand-ins for the primitives the offline fixture lacks. Gated
// on selection.three === 'stub' so an installed three is never shadowed:
// `sharedRenderer()` builds the real class when it is not the stub, and `toHex`
// prefers the real Color.getHex().
const stubCubeTarget = class {
  constructor (size) {
    this.width = size
    this.height = size
    this.isWebGLCubeRenderTarget = true
  }
}

function makeTrackingRenderer({ withStateViewport = true, withClearGetters = true, declaredBlockSize = 16 } = {}) {
  const calls = []
  const propsMap = new WeakMap()
  const bufferDataCalls = []
  let fboCounter = 1
  let texCounter = 1
  let currentClearColor = new THREE.Color(0x112233)
  let currentClearAlpha = 0.75
  // The double has to answer what the backend writes back through
  // setClearColor()/getClearColor(). Real three exposes Color.getHex(); the
  // stub keeps the constructor value on `.value`. Only the stub is read from
  // `.value`; an installed three must report through getHex() or this throws.
  const toHex = (color) => {
    if (typeof color?.getHex === 'function') return color.getHex()
    if (!usingStub) throw new TypeError('three Color has no getHex(); clear-color restore cannot be observed')
    if (typeof color?.value === 'number') return color.value
    throw new TypeError(`offline stub Color carries no value: ${String(color)}`)
  }

  const gl = {
    FRAMEBUFFER: 0x8d40,
    RENDERBUFFER: 0x8d41,
    DEPTH_ATTACHMENT: 0x8d00,
    DEPTH_COMPONENT24: 0x81fa,
    COLOR_ATTACHMENT0: 0x8ce0,
    TEXTURE_2D: 0x0de1,
    ACTIVE_UNIFORMS: 0x8b86,
    ACTIVE_UNIFORM_BLOCKS: 0x8a36,
    UNIFORM_BLOCK_DATA_SIZE: 0x8a40,
    UNIFORM_BUFFER: 0x8a11,
    DYNAMIC_DRAW: 0x88e8,
    SAMPLER_2D: 0x8b5e,
    DEPTH_BUFFER_BIT: 0x0100,
    COLOR_BUFFER_BIT: 0x4000,
    MAX_DRAW_BUFFERS: 0x8824,
    MAX_TEXTURE_SIZE: 0x0d33,
    READ_FRAMEBUFFER_BINDING: 0x8caa,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
    TEXTURE_BINDING_2D: 0x8069,
    NO_ERROR: 0,
    drawingBufferWidth: 128,
    drawingBufferHeight: 96,
    getParameter(p) {
      if (p === this.MAX_DRAW_BUFFERS) return 4
      if (p === this.MAX_TEXTURE_SIZE) return 4096
      return null
    },
    getError() { return 0 },
    createFramebuffer() { return null },
    createRenderbuffer() { return { id: 1 } },
    deleteRenderbuffer() {},
    bindFramebuffer(_target, fbo) { calls.push(['gl.bindFramebuffer', fbo]) },
    bindRenderbuffer() {},
    renderbufferStorage() {},
    framebufferRenderbuffer() {},
    framebufferTexture2D(_target, attachment, _texTarget, tex) {
      calls.push(['gl.framebufferTexture2D', attachment - 0x8ce0, tex])
    },
    viewport(x, y, w, h) { calls.push(['gl.viewport', x, y, w, h]) },
    depthMask(flag) { calls.push(['gl.depthMask', flag]) },
    clear(bits) { calls.push(['gl.clear', bits]) },
    getProgramParameter(_prog, pname) {
      if (pname === this.ACTIVE_UNIFORM_BLOCKS) return 1
      if (pname === this.ACTIVE_UNIFORMS) return 0
      return 0
    },
    getActiveUniformBlockName() { return 'Params' },
    getActiveUniformBlockParameter() { return declaredBlockSize },
    createBuffer() { return { id: bufferDataCalls.length + 1 } },
    deleteBuffer() {},
    bindBuffer() {},
    bufferData(target, size, usage) { bufferDataCalls.push({ target, size, usage }) },
    bufferSubData() {},
    bindBufferBase() {},
    uniformBlockBinding() {},
  }

  const renderer = {
    autoClear: true,
    getContext() { return gl },
    properties: {
      get(obj) {
        if (!propsMap.has(obj)) {
          const rec = {}
          if (obj?.isWebGLRenderTarget) rec.__webglFramebuffer = { fboId: fboCounter++ }
          if (obj?.isTexture) rec.__webglTexture = { texId: texCounter++ }
          propsMap.set(obj, rec)
        }
        return propsMap.get(obj)
      },
    },
    compile(scene) {
      const mat = scene?.children?.[0]?.material
      if (mat) propsMap.set(mat, { currentProgram: { program: { id: 1 } } })
    },
    resetState() { calls.push(['resetState']) },
    getRenderTarget() { return null },
    setRenderTarget(target) {
      calls.push(['setRenderTarget', target ? `${target.width}x${target.height}` : null])
    },
    setClearColor(color, alpha = 1) {
      // Real three normalises whatever it is handed (number, string or Color)
      // into its own Color; the stub's constructor stores a Color argument
      // as-is, so accept an already-built Color instead of re-wrapping it.
      const next = color instanceof THREE.Color ? color : new THREE.Color(color)
      currentClearColor = next
      currentClearAlpha = alpha
      calls.push(['setClearColor', toHex(next), alpha])
    },
    clear(color, depth, stencil) {
      calls.push(['renderer.clear', Boolean(color), Boolean(depth), Boolean(stencil)])
    },
    render() { calls.push(['renderer.render']) },
  }

  if (withStateViewport) {
    renderer.state = {
      viewport(vec4) {
        calls.push(['state.viewport', vec4.x, vec4.y, vec4.z, vec4.w])
      },
    }
  }

  if (withClearGetters) {
    renderer.getClearColor = (target) => target.copy(currentClearColor)
    renderer.getClearAlpha = () => currentClearAlpha
  }

  return {
    renderer,
    gl,
    calls,
    bufferDataCalls,
    getClearColorHex: () => toHex(currentClearColor),
    getClearAlpha: () => currentClearAlpha,
  }
}

function seedTarget(backend, id, width = 64, height = 64) {
  const rt = new THREE.WebGLRenderTarget(width, height)
  const info = { target: rt, texture: rt.texture, width, height, format: 'rgba16f' }
  backend.textures.set(id, info)
  return info
}

test('init and frame draws preserve the host autoClear setting', async () => {
  const { renderer } = makeTrackingRenderer()
  const backend = new ThreeBackend(renderer)
  const draws = []
  renderer.render = () => draws.push(renderer.autoClear)
  await backend.init()
  assert.equal(renderer.autoClear, true)
  await backend.compileProgram('p0', { fragment: 'void main() {}' })
  seedTarget(backend, 'outTex')
  seedTarget(backend, 'media').mediaTopDown = true
  const state = { globalUniforms: {}, surfaces: {}, writeSurfaces: {} }
  for (const autoClear of [true, false]) {
    renderer.autoClear = autoClear
    draws.length = 0
    backend.beginFrame(state)
    backend.executePass({ program: 'p0', outputs: { color: 'outTex' } }, state)
    backend.endFrame()
    assert.equal(renderer.autoClear, autoClear)
    backend.present('outTex')
    assert.equal(renderer.autoClear, autoClear)
    assert.deepEqual(draws, [false, false, false])
  }
})

test('init respects a host that already disabled autoClear', async () => {
  const { renderer } = makeTrackingRenderer()
  renderer.autoClear = false
  await new ThreeBackend(renderer).init()
  assert.equal(renderer.autoClear, false)
})

test('a failed init leaves the host autoClear setting untouched', async () => {
  const { renderer } = makeTrackingRenderer()
  const backend = new ThreeBackend(renderer)
  const failure = new Error('material setup failed')
  Object.defineProperty(backend, 'presentMaterial', { set() { throw failure } })
  await assert.rejects(backend.init(), failure)
  assert.equal(renderer.autoClear, true)
})

test('a failed draw restores autoClear even when the frame never ends', async () => {
  const { renderer } = makeTrackingRenderer()
  const backend = new ThreeBackend(renderer)
  await backend.init()
  await backend.compileProgram('p0', { fragment: 'void main() {}' })
  const out = seedTarget(backend, 'outTex')
  const state = { globalUniforms: {}, surfaces: {}, writeSurfaces: {} }
  const failure = new Error('draw failed')
  renderer.render = () => {
    assert.equal(renderer.autoClear, false)
    throw failure
  }
  for (const autoClear of [true, false]) {
    renderer.autoClear = autoClear
    backend.beginFrame(state)
    assert.throws(() => backend.executePass({ program: 'p0', outputs: { color: 'outTex' } }, state), failure)
    assert.equal(renderer.autoClear, autoClear)
    assert.throws(() => backend.present('outTex'), failure)
    assert.equal(renderer.autoClear, autoClear)
    assert.throws(() => backend._copyMediaTopDown(out), failure)
    assert.equal(renderer.autoClear, autoClear)
  }
})

test('executePass honors viewportResolved/viewport, clears color when pass.clear is truthy, and binds defaultTexture for null inputs', async () => {
  const { renderer, calls, getClearColorHex, getClearAlpha } = makeTrackingRenderer({
    withStateViewport: true,
    withClearGetters: true,
  })
  const backend = new ThreeBackend(renderer)
  await backend.init()
  const outInfo = seedTarget(backend, 'outTex', 64, 64)
  const validIn = seedTarget(backend, 'validTex', 64, 64)
  await backend.compileProgram('p0', { fragment: 'void main() {}' })
  calls.length = 0

  backend.executePass({
    id: 'pass_0',
    program: 'p0',
    viewport: { x: 1, y: 1, w: 10, h: 10 },
    viewportResolved: { x: 4, y: 8, w: 16, h: 24 },
    clear: true,
    inputs: { missingTex: 'missing_tex_id', okTex: 'validTex' },
    outputs: { color: 'outTex' },
  }, { globalUniforms: {}, surfaces: {}, writeSurfaces: {} })

  const mat = backend.programs.get('p0').material
  assert.equal(mat.uniforms.missingTex.value, backend.defaultTexture)
  assert.equal(mat.uniforms.okTex.value, validIn.texture)
  assert.ok(outInfo.target)

  const vpIdx = calls.findIndex((c) => c[0] === 'state.viewport')
  const clearIdx = calls.findIndex((c) => c[0] === 'renderer.clear')
  const renderIdx = calls.findIndex((c) => c[0] === 'renderer.render')
  assert.ok(vpIdx > 0 && vpIdx < renderIdx, `viewport must run after setRenderTarget and before render: ${JSON.stringify(calls)}`)
  assert.deepEqual(calls[vpIdx], ['state.viewport', 4, 8, 16, 24])
  assert.ok(clearIdx > 0 && clearIdx < renderIdx, `clear must run before render: ${JSON.stringify(calls)}`)
  assert.deepEqual(calls[clearIdx], ['renderer.clear', true, false, false])
  // Caller's clear color/alpha restored after clear.
  assert.equal(getClearColorHex(), 0x112233)
  assert.equal(getClearAlpha(), 0.75)
})

test('executePass falls back to raw pass.viewport and gl.viewport when renderer.state is absent, and skips clear when pass.clear is falsy', async () => {
  const { renderer, calls } = makeTrackingRenderer({ withStateViewport: false, withClearGetters: false })
  const backend = new ThreeBackend(renderer)
  await backend.init()
  seedTarget(backend, 'outTex', 64, 64)
  await backend.compileProgram('p0', { fragment: 'void main() {}' })
  calls.length = 0

  backend.executePass({
    id: 'pass_raw_vp',
    program: 'p0',
    viewport: { x: 2, y: 6, w: 12, h: 18 },
    clear: false,
    outputs: { color: 'outTex' },
  }, { globalUniforms: {}, surfaces: {}, writeSurfaces: {} })

  assert.ok(calls.some((c) => c[0] === 'gl.viewport' && c[1] === 2 && c[2] === 6 && c[3] === 12 && c[4] === 18))
  assert.equal(calls.some((c) => c[0] === 'renderer.clear'), false)
})

test('executeMRT applies pass viewport and clears color attachments after re-attaching MRT textures', async () => {
  const { renderer, calls } = makeTrackingRenderer()
  const backend = new ThreeBackend(renderer)
  await backend.init()
  seedTarget(backend, 'mrt0', 64, 64)
  seedTarget(backend, 'mrt1', 64, 64)
  await backend.compileProgram('pmrt', { fragment: 'void main() {}' })
  calls.length = 0

  backend.executePass({
    id: 'pass_mrt',
    program: 'pmrt',
    drawBuffers: 2,
    viewportResolved: { x: 0, y: 0, w: 16, h: 16 },
    clear: true,
    outputs: { a: 'mrt0', b: 'mrt1' },
  }, { globalUniforms: {}, surfaces: {}, writeSurfaces: {} })

  const lastAttachIdx = calls.findLastIndex((c) => c[0] === 'gl.framebufferTexture2D')
  const vpIdx = calls.findIndex((c) => c[0] === 'state.viewport')
  const clearIdx = calls.findIndex((c) => c[0] === 'renderer.clear')
  const renderIdx = calls.findIndex((c) => c[0] === 'renderer.render')
  assert.ok(lastAttachIdx >= 0, 'MRT textures must be attached')
  assert.ok(vpIdx > lastAttachIdx && vpIdx < renderIdx, `viewport must follow attachments and precede render: ${JSON.stringify(calls)}`)
  assert.deepEqual(calls[vpIdx], ['state.viewport', 0, 0, 16, 16])
  assert.ok(clearIdx > lastAttachIdx && clearIdx < renderIdx, `clear must follow attachments and precede render: ${JSON.stringify(calls)}`)
  assert.deepEqual(calls[clearIdx], ['renderer.clear', true, false, false])
})

test('executePoints honors viewportResolved and pass.clear before rendering points', async () => {
  const { renderer, calls } = makeTrackingRenderer()
  const backend = new ThreeBackend(renderer)
  await backend.init()
  seedTarget(backend, 'acc', 64, 64)
  await backend.compileProgram('ppts', { vertex: 'void main() {}', fragment: 'void main() {}' })
  calls.length = 0

  backend.executePass({
    id: 'pass_pts',
    program: 'ppts',
    drawMode: 'points',
    count: 16,
    blend: true,
    viewportResolved: { x: 4, y: 4, w: 32, h: 32 },
    clear: true,
    outputs: { color: 'acc' },
  }, { globalUniforms: {}, surfaces: {}, writeSurfaces: {} })

  const vpIdx = calls.findIndex((c) => c[0] === 'state.viewport')
  const clearIdx = calls.findIndex((c) => c[0] === 'renderer.clear')
  const renderIdx = calls.findIndex((c) => c[0] === 'renderer.render')
  assert.ok(vpIdx > 0 && vpIdx < renderIdx)
  assert.deepEqual(calls[vpIdx], ['state.viewport', 4, 4, 32, 32])
  assert.ok(clearIdx > 0 && clearIdx < renderIdx)
  assert.deepEqual(calls[clearIdx], ['renderer.clear', true, false, false])
})

test('executeTriangles honors viewportResolved and clears color only when pass.clear is truthy while still clearing depth', async () => {
  const { renderer, gl, calls } = makeTrackingRenderer()
  const backend = new ThreeBackend(renderer)
  await backend.init()
  seedTarget(backend, 'meshOut', 64, 64)
  await backend.compileProgram('ptri', { vertex: 'void main() {}', fragment: 'void main() {}' })
  calls.length = 0

  backend.executePass({
    id: 'pass_tri_clear',
    program: 'ptri',
    drawMode: 'triangles',
    count: 3,
    viewportResolved: { x: 5, y: 6, w: 20, h: 22 },
    clear: true,
    outputs: { color: 'meshOut' },
  }, { globalUniforms: {}, surfaces: {}, writeSurfaces: {} })

  const vpIdx = calls.findIndex((c) => c[0] === 'state.viewport')
  const colorClearIdx = calls.findIndex((c) => c[0] === 'renderer.clear')
  const depthClearIdx = calls.findIndex((c) => c[0] === 'gl.clear' && c[1] === gl.DEPTH_BUFFER_BIT)
  const renderIdx = calls.findIndex((c) => c[0] === 'renderer.render')
  assert.ok(vpIdx > 0 && vpIdx < renderIdx)
  assert.deepEqual(calls[vpIdx], ['state.viewport', 5, 6, 20, 22])
  assert.ok(colorClearIdx > 0 && colorClearIdx < renderIdx)
  assert.ok(depthClearIdx > 0 && depthClearIdx < renderIdx)

  calls.length = 0
  backend.executePass({
    id: 'pass_tri_noclear',
    program: 'ptri',
    drawMode: 'triangles',
    count: 3,
    clear: false,
    outputs: { color: 'meshOut' },
  }, { globalUniforms: {}, surfaces: {}, writeSurfaces: {} })

  assert.equal(calls.some((c) => c[0] === 'renderer.clear'), false)
  assert.equal(calls.some((c) => c[0] === 'gl.clear' && c[1] === gl.DEPTH_BUFFER_BIT), true)
})

test('extractUniformBlocks and packUniformsWithLayout handle byte-offset uniformLayout matching WebGL2Backend', () => {
  const { renderer, bufferDataCalls } = makeTrackingRenderer({ declaredBlockSize: 16 })
  const backend = new ThreeBackend(renderer)

  const byteLayout = {
    type: 'byte',
    layout: [
      { name: 'gain', offset: 0, size: 4, type: 'f32' },
      { name: 'steps', offset: 4, size: 4, type: 'i32' },
      { name: 'flags', offset: 8, size: 4, type: 'u32' },
      { name: 'enabled', offset: 12, size: 4, type: 'f32' },
      { name: 'tint', offset: 16, size: 12, type: 'vec3f' },
      { name: 'width', offset: 28, size: 4, type: 'f32' },
      { name: 'basis', offset: 32, size: 48, type: 'mat3' },
      { name: 'pair', offset: 80, size: 8, type: 'ivec2' },
    ],
  }

  const blocks = backend.extractUniformBlocks({ id: 1 }, { uniformLayout: byteLayout })
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].size, 96)
  assert.equal(bufferDataCalls.length, 1)
  assert.equal(bufferDataCalls[0].size, 96)

  const bytes = backend.packUniformsWithLayout({
    gain: 2.5,
    steps: -3.4,
    flags: 7.6,
    enabled: true,
    tint: '#ff8000',
    resolution: [320, 240],
    basis: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    pair: new Int32Array([-2, 9]),
  }, byteLayout, blocks[0].size)

  assert.equal(bytes.byteLength, 96)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  assert.equal(view.getFloat32(0, true), 2.5)
  assert.equal(view.getInt32(4, true), -3)
  assert.equal(view.getUint32(8, true), 8)
  assert.equal(view.getFloat32(12, true), 1.0)
  assert.ok(Math.abs(view.getFloat32(16, true) - 1.0) < 1e-6)
  assert.ok(Math.abs(view.getFloat32(20, true) - 128 / 255) < 1e-6)
  assert.equal(view.getFloat32(24, true), 0)
  assert.equal(view.getFloat32(28, true), 320)
  // std140 mat3: 3 vec3 columns padded to 16-byte stride
  assert.deepEqual(
    [0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44].map((o) => view.getFloat32(32 + o, true)),
    [1, 2, 3, 0, 4, 5, 6, 0, 7, 8, 9, 0]
  )
  assert.equal(view.getInt32(80, true), -2)
  assert.equal(view.getInt32(84, true), 9)
})

test('packUniformsWithLayout respects structSize and minSize for byte-offset layouts', () => {
  const { renderer } = makeTrackingRenderer({ declaredBlockSize: 0 })
  const backend = new ThreeBackend(renderer)

  const layout = {
    type: 'byte',
    structSize: 48,
    layout: [{ name: 'gain', offset: 0, size: 4, type: 'f32' }],
  }
  const blocks = backend.extractUniformBlocks({ id: 1 }, { uniformLayout: layout })
  assert.equal(blocks[0].size, 48)

  const packed = backend.packUniformsWithLayout({ gain: 1.25 }, layout, 64)
  assert.equal(packed.byteLength, 64)
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength)
  assert.equal(view.getFloat32(0, true), 1.25)
})

function sharedRenderer() {
  const fixture = makeTrackingRenderer()
  const { renderer } = fixture
  const host = usingStub ? new stubCubeTarget(32) : new THREE.WebGLCubeRenderTarget(32)
  let active = [host, 3, 2]
  renderer.xr = { enabled: true }
  renderer.getRenderTarget = () => active[0]
  renderer.getActiveCubeFace = () => active[1]
  renderer.getActiveMipmapLevel = () => active[2]
  renderer.setRenderTarget = (target, face = 0, mip = 0) => { active = [target, face, mip] }
  renderer.resetState = () => { active = [null, 0, 0] }
  function restored() {
    assert.equal(active[0], host)
    assert.deepEqual(active.slice(1), [3, 2])
    assert.equal(renderer.xr.enabled, true)
  }
  return { ...fixture, restored }
}

test('internal draws preserve the host target, cube face, mip level and XR mode', async () => {
  const { renderer, gl, restored } = sharedRenderer()
  const backend = new ThreeBackend(renderer)
  const state = { globalUniforms: {}, surfaces: {}, writeSurfaces: {} }
  await backend.init()
  await backend.compileProgram('p', { fragment: 'void main() {}' })
  const output = seedTarget(backend, 'out')
  const media = seedTarget(backend, 'media')
  media.mediaTopDown = true
  const pass = { program: 'p', outputs: { color: 'out' } }
  for (const draw of [
    () => backend.clearTargetTransparent(output.target),
    () => backend.beginFrame(state),
    () => backend.executePass(pass, state),
    () => backend.executePass({ ...pass, outputs: { a: 'out', b: 'media' } }, state),
    () => backend.executePass({ ...pass, drawMode: 'points', count: 3 }, state),
    () => backend.executePass({ ...pass, drawMode: 'triangles', count: 3 }, state),
    () => backend.present('out'),
    () => backend.copyTexture('media', 'out'),
    () => backend.blitToTarget(media.texture, output.target),
    () => backend.readPixels('out'),
  ]) {
    for (const fail of [false, true]) {
      const xrDuringDraw = []
      renderer.render = renderer.clear = gl.readPixels = () => {
        xrDuringDraw.push(renderer.xr.enabled)
        if (fail) throw new Error('draw failed')
      }
      if (fail) assert.throws(draw, /draw failed/)
      else draw()
      restored()
      assert.deepEqual(xrDuringDraw, [false])
    }
  }
})

test('shared texture updates, pass renders and readback return control to the XR host', async () => {
  const { NoisemakerTexture } = await import('../src/integration/texture.js')
  const { NoisemakerPass } = await import('../src/integration/pass.js')
  const { renderer, gl, restored } = sharedRenderer()
  const texture = new NoisemakerTexture(renderer)
  const pass = new NoisemakerPass(renderer)
  const backend = new ThreeBackend(renderer)
  await backend.init()
  const output = seedTarget(backend, 'out')
  backend.presentedTextureId = 'out'
  for (const fail of [false, true]) {
    function render() {
      assert.equal(renderer.xr.enabled, false)
      renderer.setRenderTarget(output.target)
      if (fail) throw new Error('draw failed')
    }
    texture.pipeline = pass.pipeline = { render, backend }
    gl.readPixels = render
    for (const draw of [() => texture.update(), () => pass.render(renderer, output.target), () => texture.readPixels()]) {
      if (fail) assert.throws(draw, /draw failed/)
      else draw()
      restored()
    }
  }
})

for (const failure of [null, 'upload', 'render']) {
  test(`remap restores the indexed and generic uniform bindings after ${failure || 'success'}`, async () => {
    const { renderer, gl, restored } = sharedRenderer()
    const backend = new ThreeBackend(renderer)
    await backend.init()
    seedTarget(backend, 'out')
    await backend.compileProgram('remap', {
      fragment: 'void main() {}',
      uniformLayout: { seed: { slot: 0, components: 'x' } },
    })
    const global = {}
    const host = {}
    let generic = global
    let indexed = [host, 256, 512]
    const getParameter = gl.getParameter.bind(gl)
    gl.UNIFORM_BUFFER_BINDING = 0x8a28
    gl.UNIFORM_BUFFER_START = 0x8a29
    gl.UNIFORM_BUFFER_SIZE = 0x8a2a
    gl.getParameter = (name) => name === gl.UNIFORM_BUFFER_BINDING ? generic : getParameter(name)
    gl.getIndexedParameter = (name, point) => {
      assert.equal(point, 0)
      return indexed[name - gl.UNIFORM_BUFFER_BINDING]
    }
    gl.bindBuffer = (_, buffer) => { generic = buffer }
    gl.bindBufferRange = (_, point, buffer, offset, size) => {
      assert.equal(point, 0)
      indexed = [buffer, offset, size]
      generic = buffer
    }
    gl.bindBufferBase = (target, point, buffer) => gl.bindBufferRange(target, point, buffer, 0, 0)
    gl.bufferSubData = () => { if (failure === 'upload') throw new Error('upload failed') }
    renderer.render = () => {
      assert.equal(indexed[0], backend.programs.get('remap').uniformBlocks[0].buffer)
      if (failure === 'render') throw new Error('render failed')
    }
    const draw = () => backend.executePass(
      { program: 'remap', outputs: { color: 'out' } },
      { globalUniforms: { seed: 7 }, surfaces: {}, writeSurfaces: {} },
    )
    for (const binding of [[host, 256, 512], [host, 0, 0], [null, 0, 0]]) {
      indexed = binding
      if (failure) assert.throws(draw, new RegExp(failure + ' failed'))
      else draw()
      assert.equal(indexed[0], binding[0])
      assert.deepEqual(indexed.slice(1), binding.slice(1))
      assert.equal(generic, global)
      restored()
    }
  })
}
