import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
// A plain checkout has neither `three` nor the git-ignored vendor/ cache; this boots the
// committed export-kit engine and maps both onto it.
const toKit = (url) => String(url)
  .replace('/vendor/noisemaker/', '/export-kit/engine/')
  .replace(/noisemaker-shaders-core\.esm\.js$/, 'noisemaker-shaders-core.esm.min.js')
import { bootEngine } from './support/offline-canvas-engine.mjs'

await bootEngine()

const originalFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  const data = await readFile(fileURLToPath(toKit(String(url))), 'utf8')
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

const { NoisemakerCanvas } = await import('../src/integration/canvas.js')

function makeCanvas(initialLost = false) {
  const listeners = new Map()
  let lost = initialLost
  const ctx = {
    isContextLost: () => lost,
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
    getParameter: (p) => (p === 0x8824 ? 4 : p === 0x0d33 ? 4096 : null),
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
    width: 64,
    height: 64,
    parentNode: null,
    addEventListener(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    removeEventListener(event, fn) {
      const list = listeners.get(event)
      if (!list) return
      const index = list.indexOf(fn)
      if (index >= 0) list.splice(index, 1)
    },
    dispatch(event, payload = {}) {
      for (const fn of [...(listeners.get(event) || [])]) fn(payload)
    },
    getContext: () => ctx,
    cloneNode: () => makeCanvas(false),
    setLost(value) {
      lost = value
    },
  }
}

test('NoisemakerCanvas.compile disposes every renderer created during repeated failed revives', async () => {
  const created = []
  const disposed = []
  const origCreateRenderer = NoisemakerCanvas.prototype._createRenderer
  NoisemakerCanvas.prototype._createRenderer = function (canvas) {
    const id = created.length + 1
    created.push(id)
    return {
      autoClear: false,
      getContext: () => canvas.getContext('webgl2'),
      getRenderTarget: () => null,
      setRenderTarget: () => {},
      getClearColor: (target) => target,
      getClearAlpha: () => 1,
      setClearColor: () => {},
      clear: () => {},
      render: () => {},
      dispose: () => {
        disposed.push(id)
      },
      setPixelRatio: () => {},
      setSize: () => {},
    }
  }
  try {
    const nc = new NoisemakerCanvas(makeCanvas())
    await nc.compile('search synth\nnoise().write(o0)')
    nc.dispose()
    for (let i = 0; i < 3; i++) {
      await assert.rejects(
        () => nc.compile('search synth\nnoise(notAParam: 1).write(o0)'),
        (err) => err?.code === 'ERR_COMPILATION_FAILED',
      )
      assert.equal(nc._isDisposed, true)
      assert.equal(nc.pipeline, null)
    }
    await nc.compile('search synth\nnoise().write(o0)')
    assert.equal(nc._isDisposed, false)
    assert.ok(nc.pipeline !== null)
    nc.dispose()

    const leaked = created.filter((id) => !disposed.includes(id))
    assert.deepEqual(leaked, [], `leaked renderer ids: ${JSON.stringify(leaked)}`)
    assert.deepEqual(disposed, created)
  } finally {
    NoisemakerCanvas.prototype._createRenderer = origCreateRenderer
  }
})

test('NoisemakerCanvas.compile disposes replacement renderer when lost-context revive fails', async () => {
  const created = []
  const disposed = []
  const origCreateRenderer = NoisemakerCanvas.prototype._createRenderer
  NoisemakerCanvas.prototype._createRenderer = function (canvas) {
    const id = created.length + 1
    created.push(id)
    return {
      autoClear: false,
      getContext: () => canvas.getContext('webgl2'),
      getRenderTarget: () => null,
      setRenderTarget: () => {},
      getClearColor: (target) => target,
      getClearAlpha: () => 1,
      setClearColor: () => {},
      clear: () => {},
      render: () => {},
      dispose: () => {
        disposed.push(id)
      },
      setPixelRatio: () => {},
      setSize: () => {},
    }
  }
  try {
    const canvas = makeCanvas()
    const nc = new NoisemakerCanvas(canvas)
    await nc.compile('search synth\nnoise().write(o0)')
    nc.dispose()
    canvas.setLost(true)
    canvas.dispatch('webglcontextlost', { preventDefault() {} })
    await assert.rejects(
      () => nc.compile('search synth\nnoise(notAParam: 1).write(o0)'),
      (err) => err?.code === 'ERR_COMPILATION_FAILED',
    )
    assert.equal(nc._isDisposed, true)
    assert.equal(nc.pipeline, null)

    await nc.compile('search synth\nnoise().write(o0)')
    nc.dispose()

    const leaked = created.filter((id) => !disposed.includes(id))
    assert.deepEqual(leaked, [], `leaked renderer ids: ${JSON.stringify(leaked)}`)
  } finally {
    NoisemakerCanvas.prototype._createRenderer = origCreateRenderer
  }
})
