import { test } from 'node:test'
import assert from 'node:assert/strict'
// A plain checkout has neither `three` nor the git-ignored vendor/ cache; this boots the
// committed export-kit engine in their place so compileGraph is the real parser/compiler.
import { bootEngine } from './support/offline-canvas-engine.mjs'

await bootEngine()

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

test('NoisemakerCanvas.compile revives after dispose when the context reports no isContextLost', async () => {
  const origCreateRenderer = NoisemakerCanvas.prototype._createRenderer
  const created = []
  NoisemakerCanvas.prototype._createRenderer = function (canvas) {
    created.push(canvas)
    return makeFakeRenderer(canvas)
  }

  let nc = null
  try {
    const canvas = makeCanvas()
    // A minimal WebGL2 context: it can create the canvas's context but does not
    // implement isContextLost(). Reading that method unguarded threw a TypeError
    // out of compile() before any rebuild was attempted.
    delete canvas.getContext('webgl2').isContextLost

    nc = new NoisemakerCanvas(canvas)
    await nc.compile('search synth\nnoise().write(o0)')
    nc.dispose()
    assert.equal(nc._isDisposed, true)

    await nc.compile('search synth\nnoise().write(o0)')
    assert.equal(nc._isDisposed, false)
    assert.ok(nc.pipeline !== null)
    // The revive replaced the disposed renderer rather than reusing it.
    assert.equal(created.length, 2)
  } finally {
    nc?.dispose()
    NoisemakerCanvas.prototype._createRenderer = origCreateRenderer
  }
})

test('NoisemakerCanvas.compile revives onto a fresh canvas when the disposed context reports lost', async () => {
  const origCreateRenderer = NoisemakerCanvas.prototype._createRenderer
  const created = []
  NoisemakerCanvas.prototype._createRenderer = function (canvas) {
    const renderer = makeFakeRenderer(canvas)
    let disposed = false
    created.push({ canvas, renderer, isDisposed: () => disposed })
    renderer.dispose = () => { disposed = true }
    return renderer
  }

  let nc = null
  try {
    const canvas = makeCanvas()
    const ctx = canvas.getContext('webgl2')
    nc = new NoisemakerCanvas(canvas)
    await nc.compile('search synth\nnoise().write(o0)')
    nc.dispose()

    // The context is lost but its event never fired, so _isContextLost is
    // still false. Reviving must not build on the renderer dispose() closed.
    ctx.isContextLost = () => true
    // A revive on a lost context must settle (the fresh canvas takes a context at
    // once), so bound it: a hang here would otherwise pass a guarded assertion.
    // The timer is cleared so a fast revive does not hold the suite open.
    let watchdog
    await assert.doesNotReject(
      Promise.race([
        nc.compile('search synth\nnoise().write(o0)'),
        new Promise((resolve, reject) => {
          watchdog = setTimeout(() => reject(new Error('the revive did not settle')), 5000)
        }),
      ]),
    )
    clearTimeout(watchdog)

    assert.equal(nc._isDisposed, false)
    assert.equal(nc._isContextLost, false, 'the revive must not leave the canvas marked lost')
    assert.notEqual(nc.canvas, canvas, 'the lost context is replaced on a fresh canvas')
    assert.ok(nc.pipeline !== null, 'the revive must build a pipeline')
    // The pipeline is built for the current renderer, not the one dispose() closed.
    const current = created[created.length - 1]
    assert.deepEqual(created.map((entry) => entry.canvas), [canvas, nc.canvas])
    assert.equal(current.canvas, nc.canvas)
    assert.equal(nc.renderer, current.renderer)
    assert.equal(current.isDisposed(), false, 'the pipeline must not attach to a disposed renderer')
    assert.equal(created[0].isDisposed(), true, 'the disposed renderer stays closed')
  } finally {
    nc?.dispose()
    NoisemakerCanvas.prototype._createRenderer = origCreateRenderer
  }
})
