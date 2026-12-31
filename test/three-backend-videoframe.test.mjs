import assert from 'node:assert/strict'
import test from 'node:test'
import { installOfflineEngine } from './support/offline-engine.mjs'

// Hooks first: ESM hoists static imports above the call below, so `three` and the
// backend are imported dynamically afterwards.
installOfflineEngine()

const { Texture } = await import('three')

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

class MockVideoFrame {
  constructor({ displayWidth, displayHeight, visibleRect, rotation = 0 }) {
    this.displayWidth = displayWidth
    this.displayHeight = displayHeight
    this.visibleRect = visibleRect || { width: displayWidth, height: displayHeight, x: 0, y: 0 }
    this.rotation = rotation
  }
}

function makeMockRenderer() {
  const glTextures = []
  const deletedTextures = []
  const calls = []
  let nextTexId = 100

  const parameters = new Map()
  const gl = {
    TEXTURE_2D: 0x0de1,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    TEXTURE_BINDING_2D: 0x8069,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    UNPACK_ALIGNMENT: 0x0cf5,
    UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243,
    BROWSER_DEFAULT_WEBGL: 0x9244,
    NONE: 0,
    NEAREST: 0x2600,
    FLOAT: 0x1406,
    RGBA32F: 0x8814,
    RGBA16F: 0x881a,
    getParameter(pname) { return parameters.get(pname) },
    createTexture() {
      const tex = { id: ++nextTexId }
      glTextures.push(tex)
      return tex
    },
    deleteTexture(tex) {
      deletedTextures.push(tex)
    },
    bindTexture(target, tex) {
      parameters.set(gl.TEXTURE_BINDING_2D, tex)
      calls.push(['bindTexture', target, tex])
    },
    texParameteri(target, pname, param) {
      calls.push(['texParameteri', target, pname, param])
    },
    pixelStorei(pname, param) {
      parameters.set(pname, param)
      calls.push(['pixelStorei', pname, param])
    },
    texImage2D(...args) {
      calls.push(['texImage2D', ...args])
    },
  }

  const propsMap = new WeakMap()
  const renderer = {
    getContext() { return gl },
    properties: {
      get(obj) {
        if (!propsMap.has(obj)) propsMap.set(obj, {})
        return propsMap.get(obj)
      },
    },
    resetState() {
      calls.push(['resetState'])
    },
  }

  return { renderer, gl, glTextures, deletedTextures, calls }
}

test('ThreeBackend.updateTextureFromSource supports borrowed VideoFrame and validates dimensions', async (t) => {
  const prevVideoFrame = globalThis.VideoFrame
  globalThis.VideoFrame = MockVideoFrame

  t.after(() => {
    if (prevVideoFrame !== undefined) {
      globalThis.VideoFrame = prevVideoFrame
    } else {
      delete globalThis.VideoFrame
    }
  })

  const { renderer, deletedTextures, calls } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)

  // 1. Valid borrowed VideoFrame (landscape, no rotation)
  const frame1 = new MockVideoFrame({
    displayWidth: 640,
    displayHeight: 480,
    visibleRect: { width: 640, height: 480, x: 0, y: 0 },
    rotation: 0,
  })
  const dim1 = backend.updateTextureFromSource('vf-cam', frame1, { flipY: true })
  assert.deepEqual(dim1, { width: 640, height: 480 })
  const texInfo1 = backend.textures.get('vf-cam')
  assert.ok(texInfo1)
  assert.equal(texInfo1.width, 640)
  assert.equal(texInfo1.height, 480)
  assert.equal(texInfo1.format, 'rgba8')
  assert.equal(texInfo1.isExternal, true)
  assert.ok(texInfo1.externalGL)

  // Verify flipY call
  const flipCall = calls.find((c) => c[0] === 'pixelStorei' && c[1] === 0x9240 && c[2] === true)
  assert.ok(flipCall, 'pixelStorei flipY was set to true')

  // 2. Rotated 90 degrees VideoFrame: display dimensions are swapped relative to visibleRect
  const frameRot90 = new MockVideoFrame({
    displayWidth: 480,
    displayHeight: 640,
    visibleRect: { width: 640, height: 480, x: 0, y: 0 },
    rotation: 90,
  })
  const dimRot90 = backend.updateTextureFromSource('vf-rot90', frameRot90)
  assert.deepEqual(dimRot90, { width: 480, height: 640 })

  // 3. Rotated 270 degrees VideoFrame
  const frameRot270 = new MockVideoFrame({
    displayWidth: 480,
    displayHeight: 640,
    visibleRect: { width: 640, height: 480, x: 0, y: 0 },
    rotation: 270,
  })
  const dimRot270 = backend.updateTextureFromSource('vf-rot270', frameRot270)
  assert.deepEqual(dimRot270, { width: 480, height: 640 })

  // 4. Anamorphic scaling rejection: displayWidth != visibleRect.width (matching reference WebGL2 behavior)
  const frameAnamorphic = new MockVideoFrame({
    displayWidth: 1920,
    displayHeight: 1080,
    visibleRect: { width: 1440, height: 1080, x: 0, y: 0 },
    rotation: 0,
  })
  const dimAnamorphic = backend.updateTextureFromSource('vf-bad', frameAnamorphic)
  assert.deepEqual(dimAnamorphic, { width: 0, height: 0 })
  assert.equal(backend.textures.get('vf-bad'), undefined)

  // 5. Zero dimension rejection
  const frameZero = new MockVideoFrame({
    displayWidth: 0,
    displayHeight: 480,
    visibleRect: { width: 0, height: 480, x: 0, y: 0 },
    rotation: 0,
  })
  const dimZero = backend.updateTextureFromSource('vf-zero', frameZero)
  assert.deepEqual(dimZero, { width: 0, height: 0 })

  // 6. Unknown source rejection
  const dimUnknown = backend.updateTextureFromSource('vf-unknown', { foo: 'bar' })
  assert.deepEqual(dimUnknown, { width: 0, height: 0 })

  // 7. Dimension resize recreates the GL texture and deletes the previous handle
  const oldHandle = texInfo1.externalGL
  const frameResized = new MockVideoFrame({
    displayWidth: 1280,
    displayHeight: 720,
    visibleRect: { width: 1280, height: 720, x: 0, y: 0 },
    rotation: 0,
  })
  const dimResized = backend.updateTextureFromSource('vf-cam', frameResized)
  assert.deepEqual(dimResized, { width: 1280, height: 720 })
  assert.ok(deletedTextures.includes(oldHandle), 'previous GL texture was deleted on resize')
  const newTexInfo = backend.textures.get('vf-cam')
  assert.notEqual(newTexInfo.externalGL, oldHandle)

  // 8. destroyTexture cleans up externalGL handle
  const currentHandle = newTexInfo.externalGL
  backend.destroyTexture('vf-cam')
  assert.ok(deletedTextures.includes(currentHandle), 'current GL texture was deleted on destroyTexture')
  assert.equal(backend.textures.has('vf-cam'), false)
})

for (const kind of ['mesh', 'media', 'overlay']) {
  for (const fail of [false, true]) {
    test(`raw ${kind} upload isolates host unpack state${fail ? ' on error' : ''}`, () => {
      const { renderer, gl, calls } = makeMockRenderer()
      const backend = new ThreeBackend(renderer)
      const texture = new Texture()
      const bound = gl.createTexture()
      gl.bindTexture(gl.TEXTURE_2D, bound)
      if (kind !== 'mesh') {
        texture.flipY = kind === 'media'
        texture.premultiplyAlpha = true
        texture.unpackAlignment = 1
      }
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, texture.flipY)
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, texture.premultiplyAlpha)
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, texture.unpackAlignment)
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
      const unpack = () => [
        gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL),
        gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL),
        gl.getParameter(gl.UNPACK_ALIGNMENT),
        gl.getParameter(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL),
      ]
      const before = unpack()
      const seen = []
      gl.texImage2D = () => {
        seen.push(unpack())
        if (fail) throw new Error('upload failed')
      }
      const upload = () => {
        if (kind === 'mesh') {
          const data = new Float32Array(16)
          backend.uploadMeshData('mesh0', data, data, data, 2, 2, 4)
        } else {
          backend.updateTextureFromSource(kind === 'media' ? 'imageTex_step_1' : 'overlay', { width: 2, height: 2 })
        }
      }
      if (fail) assert.throws(upload, /upload failed/)
      else upload()
      assert.equal(seen.length, kind === 'mesh' && !fail ? 3 : 1)
      for (const state of seen) assert.deepEqual(state, [kind === 'overlay', false, 4, gl.BROWSER_DEFAULT_WEBGL])
      assert.deepEqual(unpack(), before)
      assert.equal(gl.getParameter(gl.TEXTURE_BINDING_2D), bound)
      assert.ok(!calls.some(([name]) => name === 'resetState'))
    })
  }
}

function mediaFixture(t) {
  class Canvas { width = 1; height = 2 }
  class Photo extends Canvas {}
  const types = { HTMLCanvasElement: Canvas, HTMLImageElement: Photo, HTMLVideoElement: class {},
    ImageBitmap: class {}, VideoFrame: MockVideoFrame }
  for (const [name, type] of Object.entries(types)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value: type })
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : Reflect.deleteProperty(globalThis, name))
  }
  const { renderer, gl, deletedTextures, calls } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)
  backend.gamutOf = () => 'p3'
  const state = new Map()
  const uploads = []
  const deleted = []
  const shaders = []
  const flags = ['BLEND', 'SCISSOR_TEST', 'DEPTH_TEST', 'STENCIL_TEST', 'RASTERIZER_DISCARD', 'CULL_FACE']
  const bindings = ['CURRENT_PROGRAM', 'DRAW_FRAMEBUFFER_BINDING', 'READ_FRAMEBUFFER_BINDING',
    'ARRAY_BUFFER_BINDING', 'VERTEX_ARRAY_BINDING', 'PIXEL_UNPACK_BUFFER_BINDING', 'SAMPLER_BINDING']
  for (const k of [...flags, ...bindings, 'ACTIVE_TEXTURE', 'TEXTURE0', 'VIEWPORT', 'COLOR_WRITEMASK',
    'ARRAY_BUFFER', 'PIXEL_UNPACK_BUFFER', 'FRAMEBUFFER', 'DRAW_FRAMEBUFFER', 'READ_FRAMEBUFFER',
    'UNPACK_ROW_LENGTH', 'UNPACK_SKIP_PIXELS', 'UNPACK_SKIP_ROWS', 'RGBA8', 'HALF_FLOAT']) gl[k] = k
  for (const key of bindings) state.set(key, { key })
  for (const key of flags) state.set(key, true)
  state.set(gl.ACTIVE_TEXTURE, 'host')
  state.set(gl.VIEWPORT, [3, 4, 7, 9])
  state.set(gl.COLOR_WRITEMASK, [false, true, false, true])
  state.set('host', { texture: 1 })
  state.set(gl.TEXTURE0, { texture: 0 })
  for (const key of [gl.UNPACK_ALIGNMENT, gl.UNPACK_ROW_LENGTH, gl.UNPACK_SKIP_PIXELS, gl.UNPACK_SKIP_ROWS]) state.set(key, 1)
  state.set(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
  state.set(gl.UNPACK_FLIP_Y_WEBGL, true)
  state.set(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
  const active = () => state.get(gl.ACTIVE_TEXTURE)
  const snapshot = () => [gl.unpackColorSpace, new Map(state)]
  Object.assign(gl, {
    unpackColorSpace: 'srgb',
    getExtension: () => ({}),
    getParameter: key => state.get(key === gl.TEXTURE_BINDING_2D ? active() : key),
    pixelStorei: (k, v) => state.set(k, v),
    activeTexture: v => state.set(gl.ACTIVE_TEXTURE, v),
    bindTexture: (_, v) => state.set(active(), v),
    bindSampler: (_, v) => state.set(gl.SAMPLER_BINDING, v),
    bindBuffer: (k, v) => state.set(k + '_BINDING', v),
    bindVertexArray: v => state.set(gl.VERTEX_ARRAY_BINDING, v),
    useProgram: v => state.set(gl.CURRENT_PROGRAM, v),
    viewport: (...v) => state.set(gl.VIEWPORT, v),
    colorMask: (...v) => state.set(gl.COLOR_WRITEMASK, v),
    bindFramebuffer(k, v) {
      if (k !== gl.READ_FRAMEBUFFER) state.set(gl.DRAW_FRAMEBUFFER_BINDING, v)
      if (k !== gl.DRAW_FRAMEBUFFER) state.set(gl.READ_FRAMEBUFFER_BINDING, v)
    },
    isEnabled: k => state.get(k),
    enable: k => state.set(k, true),
    disable: k => state.set(k, false),
    createBuffer: () => ({}), createVertexArray: () => ({}), createFramebuffer: () => ({}),
    createShader: () => ({}), createProgram: () => ({}), getUniformLocation: () => ({}),
    getShaderParameter: () => true, getProgramParameter: () => true,
    shaderSource: (_, source) => shaders.push(source),
    texImage2D(...args) {
      if (args.at(-1) === null) return
      uploads.push({ args, space: gl.unpackColorSpace, flip: state.get(gl.UNPACK_FLIP_Y_WEBGL) })
      assert.equal(state.get(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL), false)
      assert.equal(state.get(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL), gl.BROWSER_DEFAULT_WEBGL)
      assert.equal(state.get(gl.UNPACK_ALIGNMENT), 4)
    },
    drawArrays() {
      assert.deepEqual(state.get(gl.COLOR_WRITEMASK), [true, true, true, true])
      for (const key of flags) assert.equal(state.get(key), false)
      assert.equal(state.get(gl.SAMPLER_BINDING), null)
      assert.equal(state.get(gl.PIXEL_UNPACK_BUFFER_BINDING), null)
      assert.deepEqual(state.get(gl.VIEWPORT), [0, 0, 1, 2])
      assert.ok(state.get(gl.DRAW_FRAMEBUFFER_BINDING))
      calls.push(['convert'])
    },
  })
  for (const fn of ['bufferData', 'enableVertexAttribArray', 'vertexAttribPointer', 'framebufferTexture2D',
    'compileShader', 'attachShader', 'bindAttribLocation', 'linkProgram', 'uniform1i', 'deleteShader']) gl[fn] = () => {}
  for (const fn of ['deleteFramebuffer', 'deleteBuffer', 'deleteVertexArray', 'deleteProgram']) gl[fn] = () => deleted.push(fn)
  return { backend, renderer, gl, Canvas, Photo, snapshot, uploads, shaders, deletedTextures, deleted, calls }
}

test('Display P3 canvas uses extended sRGB conversion and restores the shared GL context', t => {
  const { backend, renderer, gl, Canvas, snapshot, uploads, shaders, deletedTextures, deleted, calls } = mediaFixture(t)
  const canvas = new Canvas()
  const context2d = { canvas, getContextAttributes: () => ({ colorSpace: 'display-p3' }) }
  const before = snapshot()
  const upload = () => backend.updateTextureFromSource('imageTex_step_1', canvas, { context2d })
  assert.deepEqual(upload(), { width: 1, height: 2 })
  const info = backend.textures.get('imageTex_step_1')
  assert.equal(info.format, 'rgba16f')
  assert.equal(renderer.properties.get(info.texture).__webglTexture, info.externalGL)
  assert.equal(uploads[0].space, 'display-p3')
  assert.equal(uploads[0].flip, false)
  assert.equal(uploads[0].args[2], gl.RGBA16F)
  assert.equal(uploads[0].args.at(-2), gl.HALF_FLOAT)
  assert.equal(uploads[0].args.at(-1), canvas)
  const shader = shaders.find(s => s.includes('nmDisplayP3ToSrgb'))
  assert.match(shader, /vec4\(nmDisplayP3ToSrgb\(p3.rgb\), p3.a\)/)
  assert.doesNotMatch(shader, /clamp\(/)
  // The first column multiplies full Display P3 red, which exceeds sRGB.
  const column = shader.match(/NM_DISPLAY_P3_TO_SRGB = mat3\(([^)]+)/)[1].split(',').map(Number)
  assert.ok(column[0] > 1 && column[1] < 0 && column[2] < 0)
  assert.deepEqual(snapshot(), before)
  upload()
  assert.equal(backend.textures.get('imageTex_step_1').externalGL, info.externalGL)
  assert.equal(calls.filter(([k]) => k === 'convert').length, 2)
  backend.gamutOf = () => 'srgb'
  upload()
  assert.equal(backend.textures.get('imageTex_step_1').format, 'rgba8')
  assert.equal(uploads.at(-1).space, 'srgb')
  assert.equal(uploads.at(-1).args.at(-2), gl.UNSIGNED_BYTE)
  assert.deepEqual(snapshot(), before)
  assert.ok(deletedTextures.includes(info.externalGL))
  assert.equal(deletedTextures.length, 2)
  backend.destroy()
  assert.equal(deletedTextures.length, 3)
  assert.deepEqual(deleted.sort(), ['deleteBuffer', 'deleteFramebuffer', 'deleteProgram', 'deleteVertexArray'])
})

test('Display P3 photo fallback reads tagged ImageData and reverses straight rows once', t => {
  const { backend, gl, Photo, uploads, snapshot } = mediaFixture(t)
  delete gl.unpackColorSpace
  const photo = new Photo()
  const data = new Uint8ClampedArray([255, 0, 0, 128, 0, 255, 0, 255])
  const ctx = {
    getContextAttributes: () => ({ colorSpace: 'display-p3' }),
    drawImage: source => assert.equal(source, photo),
    getImageData(x, y, w, h, { colorSpace }) {
      assert.equal(colorSpace, 'display-p3')
      return { width: w, height: h, colorSpace, data }
    },
  }
  photo.ownerDocument = { createElement: () => ({ getContext: () => ctx }) }
  const before = snapshot()
  backend.updateTextureFromSource('photo', photo)
  assert.equal(backend.textures.get('photo').format, 'rgba16f')
  assert.equal(uploads[0].args[2], gl.RGBA8)
  assert.equal(uploads[0].flip, false)
  assert.deepEqual([...uploads[0].args.at(-1)], [0, 255, 0, 255, 255, 0, 0, 128])
  assert.deepEqual(snapshot(), before)
  backend.destroy()
})

test('Display P3 program keeps camera frames and sRGB canvases on the default upload', t => {
  const { backend, gl, Canvas, uploads, calls, snapshot } = mediaFixture(t)
  const canvas = new Canvas()
  const before = snapshot()
  backend.updateTextureFromSource('canvas', canvas, {
    context2d: { canvas, getContextAttributes: () => ({ colorSpace: 'srgb' }) },
  })
  backend.updateTextureFromSource('video', new MockVideoFrame({ displayWidth: 1, displayHeight: 2 }))
  assert.equal(calls.some(([k]) => k === 'convert'), false)
  assert.equal(uploads.length, 2)
  for (const { args, space } of uploads) {
    assert.equal(args.at(-2), gl.UNSIGNED_BYTE)
    assert.equal(space, 'srgb')
  }
  assert.deepEqual(snapshot(), before)
  backend.destroy()
})

for (const method of ['texImage2D', 'drawArrays']) {
  test(`Display P3 restores host state and discards new resources on ${method} failure`, t => {
    const { backend, gl, Canvas, snapshot, deletedTextures } = mediaFixture(t)
    const canvas = new Canvas()
    const before = snapshot()
    const orig = gl[method]
    gl[method] = (...args) => {
      if (method === 'texImage2D' && args.at(-1) === null) return orig(...args)
      throw new Error('media failure')
    }
    assert.throws(() => backend.updateTextureFromSource('photo', canvas), /media failure/)
    assert.deepEqual(snapshot(), before)
    assert.equal(backend.textures.has('photo'), false)
    assert.equal(deletedTextures.length, 2)
    backend.destroy()
  })
}

test('Display P3 texture moves keep the uploaded resource through a failed resize', t => {
  const { backend, Canvas, gl, snapshot, deletedTextures, deleted } = mediaFixture(t)
  const source = new Canvas()
  const before = snapshot()
  backend.updateTextureFromSource('input', source)
  const first = backend.textures.get('input')
  assert.equal(backend.moveTexture('input', 'moved'), true)
  const draw = gl.drawArrays
  gl.drawArrays = () => { throw new Error('resize failed') }
  source.width = 2
  assert.throws(() => backend.updateTextureFromSource('moved', source), /resize failed/)
  assert.equal(backend.textures.get('moved'), first)
  assert.ok(!deletedTextures.includes(first.externalGL))
  assert.deepEqual(snapshot(), before)
  gl.drawArrays = draw
  source.width = 1
  backend.updateTextureFromSource('moved', source)
  assert.equal(backend.textures.get('moved').externalGL, first.externalGL)
  backend.updateTextureFromSource('input', source)
  assert.notEqual(backend.textures.get('input').externalGL, first.externalGL)
  backend.setExternalTexture('moved', new Texture(), 1, 2)
  assert.ok(deletedTextures.includes(first.externalGL))
  backend.destroy()
  assert.equal(deleted.filter(fn => fn === 'deleteFramebuffer').length, 3)
  assert.equal(new Set(deletedTextures).size, 6)
  assert.equal(deletedTextures.length, 6)
})

test('Display P3 upload retains the byte path without a float render target', t => {
  const { backend, gl, Canvas, snapshot, calls, uploads } = mediaFixture(t)
  gl.getExtension = () => null
  const before = snapshot()
  backend.updateTextureFromSource('input', new Canvas())
  assert.equal(backend.textures.get('input').format, 'rgba8')
  assert.equal(uploads[0].args.at(-2), gl.UNSIGNED_BYTE)
  assert.ok(!calls.some(([name]) => name === 'convert'))
  assert.deepEqual(snapshot(), before)
  backend.destroy()
})
