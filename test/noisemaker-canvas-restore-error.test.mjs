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

function makeCanvas() {
  const listeners = new Map()
  const ctx = {
    isContextLost: () => false,
    MAX_DRAW_BUFFERS: 0x8824,
    MAX_TEXTURE_SIZE: 0x0d33,
    READ_FRAMEBUFFER_BINDING: 0x8caa,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
    TEXTURE_BINDING_2D: 0x8069,
    NO_ERROR: 0,
    getParameter: (p) => (p === 0x8824 ? 4 : p === 0x0d33 ? 4096 : null),
    createFramebuffer: () => null,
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
    cloneNode: () => makeCanvas(),
  }
}

function makeFakeRenderer(canvas) {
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

test('NoisemakerCanvas._handleContextRestored catches recovery failures without unhandled rejections', async () => {
  const origCreateRenderer = NoisemakerCanvas.prototype._createRenderer
  const origConsoleError = console.error
  const loggedErrors = []
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)

  NoisemakerCanvas.prototype._createRenderer = function (canvas) {
    return makeFakeRenderer(canvas)
  }
  console.error = (...args) => loggedErrors.push(args)
  process.on('unhandledRejection', onUnhandled)

  let nc = null
  try {
    const canvas = makeCanvas()
    nc = new NoisemakerCanvas(canvas)
    await nc.compile('search synth\nnoise().write(o0)')
    nc._frameCount = 2

    canvas.dispatch('webglcontextlost', { preventDefault() {} })
    const origRecover = nc._recoverAfterContextLoss.bind(nc)
    nc._recoverAfterContextLoss = async () => {
      throw new Error('simulated context restore rebuild failure')
    }

    canvas.dispatch('webglcontextrestored')
    await new Promise((resolve) => setTimeout(resolve, 25))

    assert.equal(unhandled.length, 0, `unexpected unhandled rejections: ${unhandled.map(String).join(', ')}`)
    assert.ok(
      loggedErrors.some((args) =>
        String(args[0]).includes('Failed to rebuild after context restore') &&
        String(args[1]?.message || args[1]).includes('simulated context restore rebuild failure'),
      ),
      'expected context restore failure to be logged via console.error',
    )

    // Subsequent explicit compile after the caught restore error still runs cleanly on the queue.
    nc._recoverAfterContextLoss = origRecover
    await nc.compile('search synth\nnoise().write(o0)')
    assert.ok(nc.pipeline !== null)
  } finally {
    nc?.dispose()
    process.off('unhandledRejection', onUnhandled)
    console.error = origConsoleError
    NoisemakerCanvas.prototype._createRenderer = origCreateRenderer
  }
})
