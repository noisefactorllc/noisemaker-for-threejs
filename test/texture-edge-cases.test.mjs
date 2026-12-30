import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// Edge-case coverage for NoisemakerTexture's own guards. `three`, the published
// engine bundle, the backend and the pipeline factory are replaced by minimal
// in-memory stubs so the class can be exercised in a plain Node checkout; the
// integration source under test is unmodified and the real sanitizeSize runs.
const THREE_STUB = `
export const HalfFloatType = 1016
export const RGBAFormat = 1023
export const LinearFilter = 1006
export const ClampToEdgeWrapping = 1001
export const NoColorSpace = ''
export class WebGLRenderTarget {
  constructor (width, height) {
    this.width = width
    this.height = height
    this.texture = { isTexture: true, colorSpace: 'unset' }
    this.disposeCalls = 0
  }
  dispose () { this.disposeCalls++ }
}
`

const BACKEND_STUB = `
export function withRendererState (renderer, action) {
  const target = renderer.getRenderTarget?.() ?? null
  try { return action() } finally { renderer.setRenderTarget?.(target) }
}
`

const ENGINE_STUB = `
export function compileDsl (dsl) { return globalThis.__nmTextureStub.compileDsl(dsl) }
export function registerPortableEffectInstance () {}
`

const PIPELINE_STUB = `
export async function createThreePipeline (graph, options) {
  return globalThis.__nmTextureStub.createThreePipeline(graph, options)
}
`

registerHooks({
  resolve (specifier, context, nextResolve) {
    const stubs = [
      ['three', THREE_STUB],
      ['/backend/three-backend.js', BACKEND_STUB],
      ['/engine-browser.js', ENGINE_STUB],
      ['/runtime/create-three-pipeline.js', PIPELINE_STUB],
    ]
    for (const [suffix, source] of stubs) {
      if (specifier === suffix || specifier.endsWith(suffix)) {
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
      }
    }
    return nextResolve(specifier, context)
  },
})

const { NoisemakerTexture } = await import('../src/integration/texture.js')

function pipelineDouble (graph) {
  const calls = []
  return {
    calls,
    graph,
    render (t) { calls.push({ kind: 'time', t }) },
    moveState () { return true },
    dispose () {},
    backend: {
      presented: 'surface',
      getPresentedTexture () { return this.presented },
      blitToTarget (src, target) { calls.push({ kind: 'blit', src, target }) },
    },
  }
}

function stubEngine ({ graph = { passes: [] }, pipeline } = {}) {
  const pipelines = []
  globalThis.__nmTextureStub = {
    compileDsl: async (dsl) => {
      if (dsl === 'boom') throw new Error('compile failed')
      return graph
    },
    createThreePipeline: async (compiled, options) => {
      const made = pipeline ?? pipelineDouble(compiled)
      pipelines.push({ pipeline: made, options })
      return made
    },
  }
  return pipelines
}

const RENDERER = { getRenderTarget: () => null, setRenderTarget () {} }

test('constructor clamps an unusable size to a renderable default', () => {
  const cases = [
    [{}, [256, 256]],
    [{ width: 0, height: 0 }, [1, 1]],
    [{ width: NaN, height: -8 }, [1, 1]],
    [{ width: Infinity, height: -Infinity }, [1, 1]],
    [{ width: 64.9, height: 32.2 }, [64, 32]],
    [{ width: 640, height: 0 }, [640, 1]],
    [{ width: '640', height: 480 }, [1, 480]],
  ]
  for (const [opts, [width, height]] of cases) {
    const texture = new NoisemakerTexture(RENDERER, opts)
    const label = JSON.stringify(opts)
    assert.deepEqual([texture.width, texture.height], [width, height], label)
    assert.deepEqual([texture.outputRT.width, texture.outputRT.height], [width, height], `${label}: target size`)
    assert.ok(Number.isInteger(width) && width >= 1 && Number.isInteger(height) && height >= 1, label)
  }
  const omitted = new NoisemakerTexture(RENDERER)
  assert.deepEqual([omitted.width, omitted.height], [256, 256], 'no options at all')
})

test('texture getter exposes the stable target texture and never a null surface', () => {
  const texture = new NoisemakerTexture(RENDERER, { width: 8, height: 4 })
  assert.equal(texture.texture, texture.outputRT.texture)
  assert.equal(texture.outputRT.texture.colorSpace, '', 'output texture is linear, not display-referred')
})

test('update no-ops without a pipeline instead of throwing', () => {
  const texture = new NoisemakerTexture(RENDERER, { width: 4, height: 4 })
  assert.equal(texture.pipeline, null)
  assert.equal(texture.update(), undefined, 'update before compile')
  assert.equal(texture.update(0.5), undefined)
  texture.dispose()
  assert.equal(texture.update(0.5), undefined, 'update after dispose')
})

test('update ignores a non-finite time and forwards a finite one unchanged', async () => {
  stubEngine()
  const texture = new NoisemakerTexture(RENDERER, { width: 4, height: 4 })
  await texture.compile('search synth\nnoise().write(o0)')
  const times = () => texture.pipeline.calls.filter((c) => c.kind === 'time').map((c) => c.t)

  texture.update(0.25)
  assert.equal(times().at(-1), 0.25, 'a finite time is forwarded exactly')

  for (const bad of [NaN, Infinity, -Infinity, '0.5', null, {}, undefined]) {
    texture.update(bad)
    const t = times().at(-1)
    assert.ok(Number.isFinite(t), `time ${String(bad)} produced ${t}`)
    assert.equal(t, 0, `time ${String(bad)} must fall back to 0`)
  }

  // Out-of-range finite times stay the caller's choice, like NoisemakerPass.
  texture.update(-0.5)
  assert.equal(times().at(-1), -0.5)
  texture.update(1.5)
  assert.equal(times().at(-1), 1.5)
})

test('update blits only when the pipeline presented a surface', async () => {
  stubEngine()
  const texture = new NoisemakerTexture(RENDERER, { width: 4, height: 4 })
  await texture.compile('p')
  texture.update(0)
  const blits = texture.pipeline.calls.filter((c) => c.kind === 'blit')
  assert.equal(blits.length, 1)
  assert.equal(blits[0].src, 'surface')
  assert.equal(blits[0].target, texture.outputRT, 'blits into the stable output target')

  texture.pipeline.backend.presented = null
  texture.update(0)
  assert.equal(texture.pipeline.calls.filter((c) => c.kind === 'blit').length, 1, 'no surface, no blit')
})

test('keyOf reports null, never undefined, for a hollow or malformed state entry', () => {
  const texture = new NoisemakerTexture(RENDERER, { width: 4, height: 4 })
  assert.equal(texture.keyOf('hero', 'global_state'), null, 'no pipeline yet')

  texture.pipeline = {
    graph: {
      elementKeys: {
        hero: { state: { global_state: 'id_hero@op', hollow: undefined } },
        bare: {},
        odd: { state: 'not-a-state' },
        nil: { state: null },
      },
    },
  }
  assert.equal(texture.keyOf('hero', 'global_state'), 'id_hero@op')
  assert.equal(texture.keyOf('hero', 'hollow'), null, 'own key holding undefined is not a state key')
  assert.equal(texture.keyOf('hero', 'missing'), null)
  assert.equal(texture.keyOf('bare', 'global_state'), null)
  assert.equal(texture.keyOf('nil', 'anything'), null)
  assert.equal(texture.keyOf('odd', 'anything'), null)
  assert.equal(texture.keyOf('unknown', 'global_state'), null)
  // Prototype members are not element ids, and no key may surface a prototype value.
  assert.equal(texture.keyOf('toString', 'x'), null)
  assert.equal(texture.keyOf('__proto__', 'x'), null)

  texture.pipeline.graph.elementKeys = null
  assert.equal(texture.keyOf('hero', 'global_state'), null)
  texture.pipeline.graph = null
  assert.equal(texture.keyOf('hero', 'global_state'), null)
})

test('stateKeysOf reports a copy for a valid step and null for an unusable entry', () => {
  const texture = new NoisemakerTexture(RENDERER, { width: 4, height: 4 })
  assert.equal(texture.stateKeysOf(0), null, 'no pipeline yet')

  const stepState = { global_state: 'id_0@op' }
  texture.pipeline = {
    graph: {
      stepStateKeys: {
        0: { state: stepState },
        1: { op: 'synth.noise' },
        2: { state: null },
        3: null,
      },
    },
  }
  const keys = texture.stateKeysOf(0)
  assert.deepEqual(keys, { global_state: 'id_0@op' })
  assert.notEqual(keys, stepState, 'the caller gets a copy, not the live map')
  keys.global_state = 'mutated'
  assert.equal(stepState.global_state, 'id_0@op', 'mutating the copy does not touch the pipeline')

  for (const index of [1, 2, 3, 7, -1]) {
    const value = texture.stateKeysOf(index)
    assert.ok(value === null, `step ${String(index)} produced ${JSON.stringify(value)}`)
  }
  assert.deepEqual(texture.stateKeysOf('0'), { global_state: 'id_0@op' }, 'a string index resolves the same step')
  texture.pipeline.graph.stepStateKeys = null
  assert.equal(texture.stateKeysOf(0), null)
})

test('moveState resolves to a boolean when the pipeline answers, false otherwise', () => {
  const texture = new NoisemakerTexture(RENDERER, { width: 4, height: 4 })
  assert.equal(texture.moveState('a', 'b'), false, 'no pipeline')

  const seen = []
  texture.pipeline = { moveState (from, to) { seen.push([from, to]); return true } }
  assert.equal(texture.moveState('a', 'b'), true)
  assert.deepEqual(seen, [['a', 'b']])

  texture.pipeline = { moveState () {} }
  assert.equal(texture.moveState('a', 'b'), false, 'a void return is a failed move')
  texture.pipeline = {}
  assert.equal(texture.moveState('a', 'b'), false, 'a pipeline without moveState is a failed move')
})

test('compile surfaces the engine error and leaves the previous pipeline live', async () => {
  stubEngine()
  const texture = new NoisemakerTexture(RENDERER, { width: 4, height: 4 })
  const graph = await texture.compile('p')
  assert.deepEqual(graph, { passes: [] })
  const live = texture.pipeline
  await assert.rejects(texture.compile('boom'), /compile failed/)
  assert.equal(texture.pipeline, live, 'a failed recompile keeps the running pipeline')
})

test('dispose disposes the pipeline and target exactly once and keeps the first error', () => {
  const texture = new NoisemakerTexture(RENDERER, { width: 4, height: 4 })
  let pipelineDisposals = 0
  texture.pipeline = { dispose () { pipelineDisposals++; throw new Error('sink close failed') } }
  assert.throws(() => texture.dispose(), /sink close failed/)
  assert.equal(texture.pipeline, null, 'the pipeline is released even when its dispose throws')
  assert.equal(texture.outputRT.disposeCalls, 1, 'the output target is still disposed')
  assert.equal(pipelineDisposals, 1)

  // Idempotent: a second dispose must not touch the released pipeline again.
  texture.dispose()
  assert.equal(pipelineDisposals, 1)
  assert.equal(texture.outputRT.disposeCalls, 2, 'the target dispose is retried, not duplicated')
})

test('NoisemakerCanvas reports the same hollow key and missing state map as null', async () => {
  const { NoisemakerCanvas } = await import('../src/integration/canvas.js')
  const host = Object.create(NoisemakerCanvas.prototype)
  host.pipeline = {
    graph: {
      elementKeys: { hero: { state: { live: 'id_hero@op', hollow: undefined } } },
      stepStateKeys: { 0: { op: 'synth.noise' }, 1: { state: { live: 'id_0@op' } } },
    },
  }
  assert.equal(host.keyOf('hero', 'live'), 'id_hero@op')
  assert.equal(host.keyOf('hero', 'hollow'), null)
  assert.equal(host.stateKeysOf(0), null)
  assert.deepEqual(host.stateKeysOf(1), { live: 'id_0@op' })
})
