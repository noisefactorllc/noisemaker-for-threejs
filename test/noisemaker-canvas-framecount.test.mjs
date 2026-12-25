import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { bootEngine } from '../vendor/engine.mjs'

await bootEngine()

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

function stubRenderer() {
  const orig = NoisemakerCanvas.prototype._createRenderer
  NoisemakerCanvas.prototype._createRenderer = function (canvas) {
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
      dispose: () => {},
      setPixelRatio: () => {},
      setSize: () => {},
    }
  }
  return () => {
    NoisemakerCanvas.prototype._createRenderer = orig
  }
}

test('NoisemakerCanvas._compile resets _frameCount on recompile so new programs keep first-frame stall protection', async () => {
  const restore = stubRenderer()
  try {
    const canvas = makeCanvas()
    const events = []
    const nc = new NoisemakerCanvas(canvas, {
      onContextLost: () => events.push('lost'),
      onContextRestored: () => events.push('restored'),
    })
    const programA = 'search synth\nnoise().write(o0)'
    const programB = 'search synth\ncell().write(o0)'

    await nc.compile(programA)
    nc.pipeline.render = () => {}
    nc.renderFrame(0)
    nc.renderFrame(0.25)
    assert.equal(nc._frameCount, 2)

    await nc.compile(programB)
    assert.equal(nc._frameCount, 0)

    // Simulate a context loss before program B completes 2 frames.
    nc.pipeline.render = () => {}
    nc.renderFrame(0)
    assert.equal(nc._frameCount, 1)

    canvas.setLost(true)
    canvas.dispatch('webglcontextlost', { preventDefault() {} })
    assert.equal(nc._contextLostBeforeSecondFrame, true)
    assert.equal(nc._rebuildsAfterContextLoss(), false)

    await nc._handleContextRestored()
    assert.equal(nc.pipeline, null)
    assert.deepEqual(events, ['lost', 'restored'])

    // Explicit compile after skipped rebuild attaches a fresh pipeline with _frameCount === 0.
    await nc.compile(programA)
    assert.ok(nc.pipeline !== null)
    assert.equal(nc._frameCount, 0)
    nc.dispose()
  } finally {
    restore()
  }
})

test('NoisemakerCanvas._compile preserves _frameCount on failed recompile and resets it on revive', async () => {
  const restore = stubRenderer()
  try {
    const nc = new NoisemakerCanvas(makeCanvas())
    await nc.compile('search synth\nnoise().write(o0)')
    nc.pipeline.render = () => {}
    nc.renderFrame(0)
    nc.renderFrame(0.25)
    assert.equal(nc._frameCount, 2)

    await assert.rejects(
      () => nc.compile('search synth\nnoise(notAParam: 1).write(o0)'),
      (err) => err?.code === 'ERR_COMPILATION_FAILED',
    )
    assert.equal(nc._frameCount, 2)

    nc.dispose()
    await nc.compile('search synth\nnoise().write(o0)')
    assert.equal(nc._frameCount, 0)
    nc.dispose()
  } finally {
    restore()
  }
})
