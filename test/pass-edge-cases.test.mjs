import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// Edge-case coverage for NoisemakerPass input validation. `three` and the
// published engine bundle are not installed in a plain Node checkout, so both
// resolve to minimal in-memory stubs; the pass source under test is unmodified.
const THREE_STUB = `
export const ColorManagement = { enabled: true }
export const RGBAFormat = 1023
export const FloatType = 1015
export const NearestFilter = 1003
export const LinearFilter = 1006
export const ClampToEdgeWrapping = 1001
export const NoColorSpace = ''
export const UnsignedByteType = 1009
export const GLSL3 = '300 es'
export const AddEquation = 100
export const BackSide = 1
export const FrontSide = 0
export const DoubleSide = 2
export const CustomBlending = 5
export const NoBlending = 0
export const LessDepth = 3
export class WebGLRenderTarget {
  constructor (width, height) { this.width = width; this.height = height; this.texture = {} }
  setSize () {}
  dispose () {}
}
export class BufferGeometry { constructor () { this.attributes = {} } setAttribute () {} dispose () {} }
export class BufferAttribute { constructor () {} }
export class Sphere { constructor () {} }
export class Vector3 { constructor () {} }
export class Vector4 { constructor () {} }
export class Scene { constructor () { this.children = [] } add (object) { this.children.push(object) } }
export class Camera { constructor () {} }
export class Mesh { constructor () {} }
export class Points extends Mesh {}
export class RawShaderMaterial { constructor (options) { Object.assign(this, options || {}) } dispose () {} }
export class Texture { constructor () { this.uuid = 'texture-' + (Texture.count = (Texture.count || 0) + 1) } }
export class DataTexture extends Texture {}
export class Color { constructor () {} }
export class WebGLRenderer {
  constructor (options) { this.canvas = options && options.canvas }
  getContext () { return {} }
  setPixelRatio () {}
  setSize () {}
  getRenderTarget () { return null }
  setRenderTarget () {}
  render () {}
  clear () {}
  setClearColor () {}
}
`

const ENGINE_STUB = `
export class Backend { constructor () { this.textures = new Map() } }
export class FrameExportQueue {}
export class WebGL2Backend {}
export class Pipeline { constructor () { this.backend = null } async init () {} }
export function compileGraph () {}
export function createPipeline () {}
export function extractEffectNamesFromDsl () { return [] }
export function compileDsl () { throw new Error('stub: compileDsl is not exercised here') }
export function registerPortableEffectInstance () {}
export function bootCore () {}
export function registerEffectInstance () {}
export function finalizeEnums () {}
export function registerPortableEffect () {}
`

registerHooks({
  resolve (specifier, context, nextResolve) {
    if (specifier === 'three') return { url: 'data:text/javascript,' + encodeURIComponent(THREE_STUB), shortCircuit: true }
    if (specifier.endsWith('/engine-browser.js')) return { url: 'data:text/javascript,' + encodeURIComponent(ENGINE_STUB), shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const { NoisemakerPass } = await import('../src/integration/pass.js')

const RENDERER = { getRenderTarget: () => null, setRenderTarget () {} }

// A pipeline double that records the uniforms, external binds, resizes and the
// normalized time each frame is driven with.
function recordingPipeline () {
  const calls = []
  return {
    calls,
    graph: {
      elementKeys: {
        hero: { op: 'synth.cellularAutomata', state: { global_state: 'global_state_id_hero@op', hollow: undefined } },
      },
      stepStateKeys: { 0: { op: 'synth.cellularAutomata', state: { global_state: 'global_state_id_0@op' } } },
    },
    setUniform (name, value) { calls.push({ kind: 'uniform', name, value }) },
    resize (width, height) { calls.push({ kind: 'resize', width, height }) },
    render (t) { calls.push({ kind: 'time', t }) },
    moveState () { return true },
    dispose () {},
    backend: {
      setExternalTexture (id, texture, width, height) { calls.push({ kind: 'external', id, width, height }) },
      getPresentedTexture () { return 'presented' },
      blitToTarget () {},
    },
  }
}

function makePass (opts = {}) {
  const pass = new NoisemakerPass(RENDERER, { width: 64, height: 32, ...opts })
  pass.pipeline = recordingPipeline()
  pass.sourceIds = ['imageTex_step_0']
  return pass
}

const times = (pass) => pass.pipeline.calls.filter((call) => call.kind === 'time').map((call) => call.t)

test('render ignores a non-finite deltaTime instead of poisoning the clock', () => {
  const pass = makePass({ loopDuration: 4 })
  pass.render(RENDERER, {}, null, 0.5)
  const healthy = times(pass).at(-1)
  assert.ok(Number.isFinite(healthy), `first frame time ${healthy}`)
  assert.equal(healthy, 0.125)

  for (const bad of [NaN, Infinity, -Infinity, undefined, null, '0.25']) {
    pass.render(RENDERER, {}, null, bad)
    const t = times(pass).at(-1)
    assert.ok(Number.isFinite(t), `deltaTime ${String(bad)} produced ${t}`)
    assert.equal(t, healthy, `deltaTime ${String(bad)} must not move the clock`)
  }

  // A negative delta would rewind the animation; the clock only advances.
  pass.render(RENDERER, {}, null, -10)
  assert.equal(times(pass).at(-1), healthy, 'a negative deltaTime must not rewind the clock')

  // The clock keeps advancing normally afterwards and stays normalized.
  pass.render(RENDERER, {}, null, 0.5)
  const after = times(pass).at(-1)
  assert.ok(Number.isFinite(after) && after >= 0 && after < 1, `recovered time ${after}`)
  assert.equal(after, 0.25)
})

test('render normalizes time into [0, 1) when loopDuration is unusable', () => {
  for (const loopDuration of [0, -4, NaN, Infinity, -Infinity]) {
    const pass = makePass({ loopDuration })
    pass.render(RENDERER, {}, null, 1)
    const t = times(pass).at(-1)
    assert.ok(Number.isFinite(t) && t >= 0 && t < 1, `loopDuration ${String(loopDuration)} produced ${t}`)
    assert.equal(t, 0, `loopDuration ${String(loopDuration)} must pin time to 0`)
  }
})

test('render honours a manual .time only when it is a finite number', () => {
  const pass = makePass({ loopDuration: 4 })
  pass.time = 0
  pass.render(RENDERER, {}, null, 0.5)
  assert.equal(times(pass).at(-1), 0, 'time 0 is a real manual time, not "unset"')

  pass.time = -0.25
  pass.render(RENDERER, {}, null, 0.5)
  assert.equal(times(pass).at(-1), -0.25, 'a negative manual time is the caller\'s choice')

  for (const bad of [NaN, Infinity, -Infinity, '0.5', {}, []]) {
    pass.time = bad
    pass.render(RENDERER, {}, null, 0.5)
    const t = times(pass).at(-1)
    assert.ok(Number.isFinite(t), `time ${String(bad)} produced ${t}`)
    assert.ok(t >= 0 && t < 1, `time ${String(bad)} must fall back to the normalized clock (${t})`)
  }

  // A null time resumes the accumulated clock (fresh pass, so the clock is known).
  const resumed = makePass({ loopDuration: 4 })
  resumed.time = null
  resumed.render(RENDERER, {}, null, 1)
  assert.equal(times(resumed).at(-1), 0.25, 'null time resumes the clock')
})

test('render binds a usable imageSize for a 0x0 / NaN read buffer', () => {
  const cases = [
    { width: 0, height: 0 },
    { width: 0, height: NaN },
    { width: NaN, height: -8 },
    { width: Infinity, height: -Infinity },
    { width: undefined, height: undefined },
    { width: 2.7, height: 640.9 },
  ]
  for (const size of cases) {
    const pass = makePass()
    const readBuffer = { texture: {}, width: size.width, height: size.height }
    pass.render(RENDERER, {}, readBuffer, 0)
    const label = `readBuffer ${String(size.width)}x${String(size.height)}`

    const imageSize = pass.pipeline.calls.find((call) => call.kind === 'uniform' && call.name === 'imageSize')
    assert.ok(imageSize, `${label}: imageSize was not bound`)
    assert.equal(imageSize.value.length, 2, `${label}: imageSize must be a pair`)
    const [width, height] = imageSize.value
    for (const [axis, value] of [['width', width], ['height', height]]) {
      assert.equal(typeof value, 'number', `${label}: imageSize ${axis} is not a number`)
      assert.ok(Number.isInteger(value) && value >= 1, `${label}: imageSize ${axis} is ${value}`)
    }

    // The size the sampler is told about must match the record the texture was
    // bound with, or media() fits the scene to a surface that does not exist.
    const external = pass.pipeline.calls.find((call) => call.kind === 'external')
    assert.ok(external, `${label}: the source was not bound`)
    assert.deepEqual([width, height], [external.width, external.height], `${label}: imageSize diverged from setExternalTexture`)
  }

  const valid = makePass()
  valid.render(RENDERER, {}, { texture: {}, width: 800, height: 600 }, 0)
  const sized = valid.pipeline.calls.find((call) => call.kind === 'uniform' && call.name === 'imageSize')
  assert.deepEqual(sized.value, [800, 600], 'a valid read buffer keeps its exact size')
})

test('render does not bind a source for a buffer without a texture, and no-ops without a pipeline', () => {
  const pass = makePass()
  pass.render(RENDERER, {}, null, 0.1)
  pass.render(RENDERER, {}, { width: 64, height: 64 }, 0.1)
  assert.equal(pass.pipeline.calls.filter((call) => call.kind === 'external').length, 0)
  assert.equal(pass.pipeline.calls.filter((call) => call.kind === 'uniform').length, 0)
  assert.equal(times(pass).length, 2, 'the clock still advances for a missing source')

  const bare = new NoisemakerPass(RENDERER, {})
  bare.pipeline = null
  assert.equal(bare.render(RENDERER, {}, { texture: {}, width: 0, height: NaN }, NaN), undefined)
})

test('detectSourceIds survives malformed graph shapes and keeps the valid ids', () => {
  for (const graph of [undefined, null, {}, { mediaSteps: null }, { passes: null }]) {
    assert.deepEqual(NoisemakerPass.detectSourceIds(graph), [], `graph ${JSON.stringify(graph) ?? String(graph)}`)
  }
  // Non-array collections and null entries are not media declarations.
  assert.deepEqual(NoisemakerPass.detectSourceIds({ mediaSteps: {} }), [])
  assert.deepEqual(NoisemakerPass.detectSourceIds({ mediaSteps: 'imageTex_step_0' }), [])
  assert.deepEqual(NoisemakerPass.detectSourceIds({ passes: [null, undefined, { inputs: null }] }), [])
  assert.deepEqual(NoisemakerPass.detectSourceIds({ passes: [{ inputs: { tex: 42, other: {} } }] }), [])

  const mixed = {
    mediaSteps: [null, {}, { textureId: '' }, { textureId: 'id_hero@synth.media_imageTex' }],
    passes: [
      null,
      { inputs: null },
      { inputs: { tex: 'imageTex_step_2', other: 'o0' } },
      { inputs: { tex: "id_part/sub'1@synth.media_imageTex" } },
    ],
  }
  assert.deepEqual(NoisemakerPass.detectSourceIds(mixed).sort(), [
    'id_hero@synth.media_imageTex',
    "id_part/sub'1@synth.media_imageTex",
    'imageTex_step_2',
  ])
})

test('keyOf reports null, never undefined, for a hollow state entry', () => {
  const pass = makePass()
  assert.equal(pass.keyOf('hero', 'global_state'), 'global_state_id_hero@op')
  assert.equal(pass.keyOf('hero', 'hollow'), null, 'an own key holding undefined is not a state key')
  assert.equal(pass.keyOf('hero', 'missing'), null)
  assert.equal(pass.keyOf('unknown', 'global_state'), null)
  assert.equal(pass.stateKeysOf(0).global_state, 'global_state_id_0@op')
  assert.equal(pass.stateKeysOf(7), null)
})
