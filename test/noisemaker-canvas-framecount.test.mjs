import { test } from 'node:test'
import assert from 'node:assert/strict'
// A plain checkout has neither `three` nor the git-ignored vendor/ cache; this boots the
// committed export-kit engine in their place so compileGraph is the real parser/compiler.
import { bootEngine } from './support/offline-canvas-engine.mjs'

await bootEngine()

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

test('first-frame stall protection flips exactly at the second drawn frame', async () => {
  const restore = stubRenderer()
  const originalWarn = console.warn
  const warned = []
  console.warn = (message) => {
    const text = String(message)
    if (text.includes('lost while it drew its first frames')) warned.push(text)
  }
  // Draw `frames` frames, then lose the context, and report the canvas. Both sides of
  // the boundary are probed: the flag is `_frameCount < 2`, so one drawn frame must
  // still skip the rebuild and two drawn frames must allow it.
  const lostAfter = async (frames) => {
    const canvas = makeCanvas()
    const nc = new NoisemakerCanvas(canvas)
    await nc.compile('search synth\nnoise().write(o0)')
    nc.pipeline.render = () => {}
    for (let i = 0; i < frames; i++) nc.renderFrame(i * 0.1)
    assert.equal(nc._frameCount, frames)
    canvas.setLost(true)
    canvas.dispatch('webglcontextlost', { preventDefault() {} })
    return nc
  }
  try {
    // Zero frames drawn: a freshly compiled program that never drew is protected too.
    const none = await lostAfter(0)
    try {
      assert.equal(none._frameCount, 0)
      assert.equal(none._contextLostBeforeSecondFrame, true)
      assert.equal(none._rebuildsAfterContextLoss(), false)
      assert.equal(warned.length, 1, 'the skip is reported once, for a program that drew nothing')
    } finally {
      none.dispose() // clears the pending recovery timer so it cannot fire after the test
    }

    // One frame drawn: still protected, and the skip is reported once.
    warned.length = 0
    const early = await lostAfter(1)
    try {
      assert.equal(early._contextLostBeforeSecondFrame, true)
      assert.equal(early._rebuildsAfterContextLoss(), false)
      assert.equal(warned.length, 1, 'the skip is reported once, at the boundary that triggers it')
    } finally {
      early.dispose() // clears the pending recovery timer so it cannot fire after the test
    }

    // Two frames drawn: the protection is off and a rebuild is allowed, silently.
    warned.length = 0
    const drawn = await lostAfter(2)
    try {
      assert.equal(drawn._contextLostBeforeSecondFrame, false)
      assert.equal(drawn._rebuildsAfterContextLoss(), true)
      assert.equal(warned.length, 0, 'no skip warning once the program drew its second frame')
    } finally {
      drawn.dispose()
    }
  } finally {
    console.warn = originalWarn
    restore()
  }
})

test('a non-integer frame count renders whole frames only, and a thrown draw stops the count there', async () => {
  const restore = stubRenderer()
  try {
    const nc = new NoisemakerCanvas(makeCanvas())
    await nc.compile('search synth\nnoise().write(o0)')

    let draws = 0
    nc.pipeline.render = () => { draws++ }
    nc.renderFrames(0.25, 3.9)
    assert.equal(draws, 3, '3.9 frames is three whole frames')
    assert.equal(nc._frameCount, 3)

    // A negative or non-numeric count loops zero times rather than throwing.
    draws = 0
    nc.renderFrames(0.25, -2)
    nc.renderFrames(0.25, '4')
    assert.equal(draws, 0)
    assert.equal(nc._frameCount, 3)

    // Counts advance only for frames actually drawn: the throw lands mid-loop.
    let seen = 0
    nc.pipeline.render = () => { if (++seen === 2) throw new Error('draw failed') }
    assert.throws(() => nc.renderFrames(0.25, 5), /draw failed/)
    assert.equal(nc._frameCount, 4, 'only the one frame that completed before the throw is counted')

    // renderFrame with an unusable time still draws at t=0 and counts once.
    const times = []
    nc.pipeline.render = (t) => { times.push(t) }
    nc.renderFrame(Number.NaN)
    nc.renderFrame('0.5')
    assert.deepEqual(times, [0, 0])
    assert.equal(nc._frameCount, 6)
  } finally {
    restore()
  }
})
