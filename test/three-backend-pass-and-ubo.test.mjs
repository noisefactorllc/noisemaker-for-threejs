import assert from 'node:assert/strict'
import test from 'node:test'
import * as THREE from 'three'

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

function makeTrackingRenderer({ withStateViewport = true, withClearGetters = true, declaredBlockSize = 16 } = {}) {
  const calls = []
  const propsMap = new WeakMap()
  const bufferDataCalls = []
  let fboCounter = 1
  let texCounter = 1
  let currentClearColor = new THREE.Color(0x112233)
  let currentClearAlpha = 0.75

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
      currentClearColor = new THREE.Color(color)
      currentClearAlpha = alpha
      calls.push(['setClearColor', currentClearColor.getHex(), alpha])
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
    getClearColorHex: () => currentClearColor.getHex(),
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
