import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// Frame-driving guards for NoisemakerCanvas: the host calls renderFrame() from
// an animation loop that outlives the pipeline (dispose, failed compile) and
// feeds it times from a clock that can stall. These tests run the shipped
// canvas.js against a recording fake driver; `three` and the engine bundle are
// stubbed because neither is installed in a plain Node checkout.
const THREE_STUB = `
export const ColorManagement = { enabled: true }
export const LinearSRGBColorSpace = 'srgb-linear'
export class WebGLRenderer {
  constructor (options) { this.options = options; this.canvas = options.canvas; this.setSizeCalls = [] }
  setPixelRatio () {}
  setSize (width, height, updateStyle) { this.setSizeCalls.push({ width, height, updateStyle }) }
  getContext () { return {} }
  getRenderTarget () { return null }
  setRenderTarget () {}
  setClearColor () {}
  clear () {}
  render () {}
  dispose () {}
}
`

const ENGINE_STUB = `
export function compileDsl () { throw new Error('stub: compileDsl is not exercised here') }
export function registerPortableEffectInstance () {}
export class Backend { constructor () { this.textures = new Map(); this.capabilities = {} } }
export class FrameExportQueue {}
export class WebGL2Backend { constructor () { this.textures = new Map() } }
export class Pipeline { constructor () { this.backend = null } }
`

registerHooks({
  resolve (specifier, context, nextResolve) {
    if (specifier === 'three') return { url: 'data:text/javascript,' + encodeURIComponent(THREE_STUB), shortCircuit: true }
    if (specifier.endsWith('/engine-browser.js')) return { url: 'data:text/javascript,' + encodeURIComponent(ENGINE_STUB), shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const { NoisemakerCanvas } = await import('../src/integration/canvas.js')

function makeCanvas () {
  return {
    width: 64,
    height: 64,
    style: {},
    addEventListener () {},
    removeEventListener () {},
    cloneNode () { return makeCanvas() },
    getContext: () => ({}),
  }
}

function makeInstance () {
  return new NoisemakerCanvas(makeCanvas(), {})
}

// A pipeline stand-in that records what the canvas forwards and what it reads.
// It refuses to record more than RUNAWAY draws so an unbounded loop in the
// canvas fails as an assertion instead of exhausting the heap.
const RUNAWAY = 64
function recordingPipeline () {
  const drawn = []
  const record = (call) => {
    if (drawn.length >= RUNAWAY) throw new Error(`render loop ran away (>${RUNAWAY} draws)`)
    drawn.push(call)
  }
  let readbacks = 0
  return {
    drawn,
    get readbacks () { return readbacks },
    render (t, timestamp) { record({ t, timestamp }) },
    backend: { readPixels: () => { readbacks++; return { width: 2, height: 2, data: new Float32Array(16) } } },
  }
}

test('renderFrame and renderFrames are no-ops without a pipeline instead of dereferencing null', () => {
  const instance = makeInstance()
  assert.equal(instance.pipeline, null)
  assert.doesNotThrow(() => instance.renderFrame(0.5))
  assert.doesNotThrow(() => instance.renderFrames(0.5, 4))
  assert.equal(instance._frameCount, 0, 'a skipped frame must not be counted')

  // The same loop keeps running after dispose() nulls the pipeline.
  const pipeline = recordingPipeline()
  instance.pipeline = pipeline
  instance.renderFrame(0.25)
  assert.equal(instance._frameCount, 1)
  instance.dispose()
  assert.equal(instance.pipeline, null)
  assert.doesNotThrow(() => instance.renderFrame(0.5))
  assert.doesNotThrow(() => instance.renderFrames(0.5, 4))
  assert.equal(pipeline.drawn.length, 1, 'no draw may reach a disposed pipeline')
})

test('renderFrame draws a non-finite or non-number time at t=0', () => {
  for (const value of [NaN, Infinity, -Infinity, undefined, null, 'frame', {}, [], true]) {
    const instance = makeInstance()
    const pipeline = recordingPipeline()
    instance.pipeline = pipeline
    instance.renderFrame(value)
    const label = `renderFrame(${String(value)})`
    assert.equal(pipeline.drawn.length, 1, `${label} drew once`)
    assert.equal(pipeline.drawn[0].t, 0, `${label} forwarded ${pipeline.drawn[0].t}`)
    assert.equal(instance._frameCount, 1, `${label} counted`)
  }
  // Finite times are forwarded verbatim, including 0 and negative-to-1 wraps.
  const instance = makeInstance()
  const pipeline = recordingPipeline()
  instance.pipeline = pipeline
  instance.renderFrame(0.75, -7.5)
  assert.deepEqual(pipeline.drawn, [{ t: 0.75, timestamp: -7.5 }])
})

test('renderFrames bounds its frame count so a hostile count cannot spin forever', () => {
  const instance = makeInstance()
  const pipeline = recordingPipeline()
  instance.pipeline = pipeline

  // A non-finite count renders nothing rather than looping without end.
  instance.renderFrames(0.25, Infinity)
  instance.renderFrames(0.25, NaN)
  instance.renderFrames(0.25, 'eight')
  assert.equal(pipeline.drawn.length, 0, 'hostile counts rendered frames')
  assert.equal(instance._frameCount, 0)

  // Negative counts are zero frames, fractional counts floor.
  instance.renderFrames(0.25, -3)
  assert.equal(pipeline.drawn.length, 0)
  instance.renderFrames(0.25, 2.9)
  assert.equal(pipeline.drawn.length, 2, 'a fractional count floored')
  assert.ok(pipeline.drawn.every((call) => call.t === 0.25))
  assert.equal(instance._frameCount, 2)

  // The default settle stays 8 frames at t=0.25.
  instance.renderFrames()
  assert.equal(pipeline.drawn.length, 10)
  assert.equal(instance._frameCount, 10)
  assert.equal(pipeline.drawn.at(-1).t, 0.25)
})

test('renderFrames sanitises its time per frame', () => {
  const instance = makeInstance()
  const pipeline = recordingPipeline()
  instance.pipeline = pipeline
  instance.renderFrames(NaN, 3)
  assert.deepEqual(pipeline.drawn.map((call) => call.t), [0, 0, 0])
})

test('readPixels without a pipeline throws a named error instead of a null dereference', () => {
  const instance = makeInstance()
  assert.throws(() => instance.readPixels(), (error) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /no active pipeline/i)
    assert.match(error.message, /compile/)
    return true
  })
})

test('readPixels returns the pipeline backend readback', () => {
  const instance = makeInstance()
  const pipeline = recordingPipeline()
  instance.pipeline = pipeline
  const pixels = instance.readPixels()
  assert.deepEqual({ width: pixels.width, height: pixels.height }, { width: 2, height: 2 })
  assert.equal(pipeline.readbacks, 1)
})

test('a non-function context callback cannot break the loss/restore handlers', async () => {
  // The handlers run inside a DOM event dispatch: a throw there is uncaught and
  // also skips the recovery scheduling below the callback, so a lost context
  // never recovers. Options are user data; only functions are callbacks.
  const listeners = new Map()
  const canvas = {
    width: 32,
    height: 32,
    addEventListener (name, handler) { listeners.set(name, handler) },
    removeEventListener (name) { listeners.delete(name) },
    cloneNode () { return canvas },
    getContext: () => ({ isContextLost: () => false }),
  }
  const warn = console.warn
  const log = console.log
  const error = console.error
  console.warn = () => {}
  console.log = () => {}
  console.error = () => {}
  try {
    const instance = new NoisemakerCanvas(canvas, { onContextLost: 'oops', onContextRestored: 7 })
    assert.doesNotThrow(() => listeners.get('webglcontextlost')({ preventDefault () {} }))
    assert.equal(instance._isContextLost, true)
    assert.notEqual(instance._contextRecoveryTimer, null, 'the loss still schedules recovery')
    instance._clearContextRecovery()
    // A restore event with no usable callback still rebuilds rather than aborting.
    await listeners.get('webglcontextrestored')()
    assert.equal(instance._isContextLost, false)
  } finally {
    console.warn = warn
    console.log = log
    console.error = error
  }
})

test('a pipeline without a backend cannot report readable pixels', () => {
  const instance = makeInstance()
  instance.pipeline = { render () {}, backend: null }
  assert.throws(() => instance.readPixels(), (error) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /cannot read pixels/i)
    return true
  })
  instance.pipeline = { render () {}, backend: {} }
  assert.throws(() => instance.readPixels(), /cannot read pixels/i)
})
