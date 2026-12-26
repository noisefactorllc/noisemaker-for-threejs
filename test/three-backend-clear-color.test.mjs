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

// Models the three.js renderer clear-state surface. A real renderer keeps the
// clear color and its alpha on the renderer itself, so every clear a shared
// renderer performs later uses them; the backend must not leave its own
// transparent black behind.
function makeRenderer(clearColor = 0xff8800, clearAlpha = 0.5) {
  const state = {
    clearColor: new THREE.Color(clearColor),
    clearAlpha,
    renderTarget: null,
    clears: [],
  }
  const renderer = {
    getContext: () => ({}),
    properties: { get: () => ({}) },
    getRenderTarget: () => state.renderTarget,
    setRenderTarget(target) {
      state.renderTarget = target
    },
    getClearColor(target) {
      return target.copy(state.clearColor)
    },
    getClearAlpha: () => state.clearAlpha,
    setClearColor(color, alpha) {
      state.clearColor.set(color)
      state.clearAlpha = alpha
    },
    clear() {
      state.clears.push({
        target: state.renderTarget,
        color: state.clearColor.clone(),
        alpha: state.clearAlpha,
      })
    },
  }
  return { renderer, state }
}

test('only opted-in targets allocate mip levels; replacement disposes the old chain', () => {
  const { renderer } = makeRenderer()
  const backend = new ThreeBackend(renderer)
  const spec = { width: 7, height: 2, format: 'rgba32f' }
  const first = backend.createTexture('a', { ...spec, mipmaps: true })
  assert.equal(first.mipLevels, 3)
  assert.equal(first.texture.mipmaps.length, 3)
  assert.equal(first.texture.minFilter, THREE.LinearMipmapLinearFilter)
  assert.equal(first.texture.magFilter, THREE.NearestFilter)
  assert.equal(first.texture.generateMipmaps, false)
  let disposed = 0
  first.target.addEventListener('dispose', () => disposed++)
  const next = backend.createTexture('a', { ...spec, height: 16, mipmaps: true })
  assert.equal(disposed, 1)
  assert.equal(next.texture.mipmaps.length, 5)
  next.target.addEventListener('dispose', () => disposed++)
  backend.destroyTexture('a')
  assert.equal(disposed, 2)
  for (const input of [spec, { width: 1, height: 1, mipmaps: true }]) {
    const { texture } = backend.createTexture('plain', input)
    assert.equal(texture.minFilter, THREE.NearestFilter)
    assert.equal(texture.wrapS, THREE.ClampToEdgeWrapping)
    assert.equal(texture.wrapT, THREE.ClampToEdgeWrapping)
    assert.equal(texture.generateMipmaps, false)
    assert.equal(texture.mipmaps.length, 0)
  }
  backend.generateMipmaps(['plain', 'a'])
})

test('nearest mip blits restore split host bindings and scissor even on failure', () => {
  const { renderer, state } = makeRenderer()
  const host = state.renderTarget = {}
  let read = 'host read', draw = 'host draw', scissor = true
  const calls = []
  const gl = {
    READ_FRAMEBUFFER: 1, DRAW_FRAMEBUFFER: 2, READ_FRAMEBUFFER_BINDING: 3,
    DRAW_FRAMEBUFFER_BINDING: 4, SCISSOR_TEST: 5, COLOR_BUFFER_BIT: 6, NEAREST: 7,
    getParameter: key => ({ 3: read, 4: draw })[key],
    isEnabled: key => key === 5 && scissor,
    disable(key) { if (key === 5) scissor = false },
    enable(key) { if (key === 5) scissor = true },
    bindFramebuffer(key, value) { if (key === 1) read = value; else draw = value },
    blitFramebuffer(...args) { calls.push([read, draw, scissor, ...args]) },
  }
  renderer.getContext = () => gl
  const backend = new ThreeBackend(renderer)
  const info = backend.createTexture('a', { width: 7, height: 2, mipmaps: true })
  renderer.properties.get = target => {
    assert.equal(target, info.target)
    return { __webglFramebuffer: ['base', 'half', 'last'] }
  }
  backend.generateMipmaps(['a'])
  assert.deepEqual(calls, [
    ['base', 'half', false, 0, 0, 7, 2, 0, 0, 3, 1, 6, 7],
    ['half', 'last', false, 0, 0, 3, 1, 0, 0, 1, 1, 6, 7],
  ])
  assert.deepEqual([read, draw, scissor], ['host read', 'host draw', true])
  gl.blitFramebuffer = () => { throw new Error('lost') }
  assert.throws(() => backend.generateMipmaps(['a']), /lost/)
  assert.deepEqual([read, draw, scissor], ['host read', 'host draw', true])
  assert.equal(state.renderTarget, host)
})

test('createTexture clears to transparent black and keeps the renderer clear color, alpha, and target', () => {
  const { renderer, state } = makeRenderer(0xff8800, 0.5)
  const callerTarget = { caller: 'create' }
  state.renderTarget = callerTarget
  const backend = new ThreeBackend(renderer)

  const info = backend.createTexture('surface', { width: 2, height: 2, format: 'rgba32f' })

  assert.equal(state.clears.length, 1, 'the new target is cleared once')
  assert.equal(state.clears[0].target, info.target, 'the clear lands on the new target')
  assert.equal(state.clears[0].color.getHex(), 0x000000, 'the clear is transparent black')
  assert.equal(state.clears[0].alpha, 0, 'the clear alpha is 0')
  assert.equal(state.clearColor.getHex(), 0xff8800, 'the caller clear color survives')
  assert.equal(state.clearAlpha, 0.5, 'the caller clear alpha survives')
  assert.equal(state.renderTarget, callerTarget, 'the previous render target is restored')
})

test('clearTexture clears to transparent black and keeps the renderer clear color, alpha, and target', () => {
  const { renderer, state } = makeRenderer(0xff8800, 0.5)
  const backend = new ThreeBackend(renderer)
  const info = backend.createTexture('surface', { width: 2, height: 2, format: 'rgba32f' })

  const callerTarget = { caller: 'clear' }
  state.renderTarget = callerTarget
  state.clears.length = 0

  backend.clearTexture('surface')

  assert.equal(state.clears.length, 1)
  assert.equal(state.clears[0].target, info.target, 'the clear lands on the surface target')
  assert.equal(state.clears[0].color.getHex(), 0x000000)
  assert.equal(state.clears[0].alpha, 0)
  assert.equal(state.clearColor.getHex(), 0xff8800, 'the caller clear color survives')
  assert.equal(state.clearAlpha, 0.5, 'the caller clear alpha survives')
  assert.equal(state.renderTarget, callerTarget, 'the caller render target is restored')
})

test('clearTexture leaves the renderer untouched for an unknown id', () => {
  const { renderer, state } = makeRenderer(0xff8800, 0.5)
  const backend = new ThreeBackend(renderer)

  backend.clearTexture('missing')

  assert.equal(state.clears.length, 0, 'no clear without a target')
  assert.equal(state.clearColor.getHex(), 0xff8800)
  assert.equal(state.clearAlpha, 0.5)
  assert.equal(state.renderTarget, null)
})
