import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { bootEngine } from '../vendor/engine.mjs'

// Port of the async-init overlay upload cases from upstream
// shaders/tests/test_async_overlay_uploads.js (noisemaker 0c96a71a, GAP-126):
// progressive asyncInit canvas uploads coalesce into at most one pending
// upload per texture, flush once per rendered frame before any pass samples
// them (and once on asyncInit completion), a cancelled or disposed asyncInit
// drops its pending uploads without touching a replacement generation, and a
// pass error inside Pipeline.render() aborts the frame instead of ending it.
// The WebGL2Backend off-frame upload budget cases stay upstream-side: the
// adapter executes ThreeBackend, not WebGL2Backend. Skips cleanly when the
// engine isn't fetched yet.
const CORE = fileURLToPath(new URL('../vendor/noisemaker/noisemaker-shaders-core.esm.js', import.meta.url))
const skip = existsSync(CORE) ? false : 'engine not fetched — run `bash vendor/fetch.sh` first'

const { core, compileGraph, Pipeline, Backend, Effect } = await bootEngine()

// ---------------------------------------------------------------------------

let activeAsyncDriver = null

const uploadProbeDef = {
  name: 'Async Upload Probe',
  namespace: 'synth',
  func: 'asyncUploadProbe',
  description: 'asyncInit upload coalescing probe used by tests',
  tags: ['util'],
  globals: {
    seed: {
      type: 'int', default: 1, min: 1, max: 100, uniform: 'seed',
      ui: { label: 'seed', control: 'slider' },
    },
  },
  textures: {
    overlayTex: { width: 32, height: 32, format: 'rgba8' },
  },
  shaders: {
    probe: {
      fragment: `#version 300 es
precision highp float;
out vec4 fragColor;
void main() { fragColor = vec4(0.0); }`,
      wgsl: `@fragment
fn main() -> @location(0) vec4<f32> {
    return vec4f(0.0);
}`,
      fragmentEntryPoint: 'main',
    },
  },
  passes: [
    {
      name: 'probePass',
      program: 'probe',
      inputs: { overlayTex: 'overlayTex' },
      outputs: { color: 'o0' },
    },
  ],
  asyncInit: (context) => {
    if (!activeAsyncDriver) return Promise.resolve()
    return activeAsyncDriver(context)
  },
}

const uploadProbe = new Effect(uploadProbeDef)
uploadProbe.shaders = uploadProbeDef.shaders
core.registerEffect(uploadProbeDef.func, uploadProbe)
core.registerEffect(`synth.${uploadProbeDef.func}`, uploadProbe)
core.registerOp(`synth.${uploadProbeDef.func}`, {
  name: uploadProbeDef.func,
  args: [{ name: 'seed', type: 'int', default: 1 }],
})
core.registerStarterOps([`synth.${uploadProbeDef.func}`])

function fakeCanvas(tag) {
  const ctx2d = { tag }
  const canvas = {
    tag,
    width: 1920,
    height: 1080,
    getContext(kind) {
      return kind === '2d' ? ctx2d : null
    },
  }
  ctx2d.canvas = canvas
  return { canvas, ctx2d }
}

class UploadRecordingBackend extends Backend {
  constructor () {
    super(null)
    this.uploads = []
    this.events = []
  }

  async init () {}

  createTexture (id, spec) {
    const rec = { id, width: spec.width, height: spec.height, format: spec.format }
    this.textures.set(id, rec)
    return rec
  }

  createTexture3D (id, spec) {
    const rec = { id, width: spec.width, height: spec.height, depth: spec.depth, format: spec.format, is3D: true }
    this.textures.set(id, rec)
    return rec
  }

  destroyTexture (id) { this.textures.delete(id) }

  async compileProgram (id, spec) { return { handle: id, type: spec.type } }

  executePass (pass) { this.events.push({ kind: 'pass', id: pass.id }) }

  beginFrame () { this.events.push({ kind: 'beginFrame' }) }

  endFrame () { this.events.push({ kind: 'endFrame' }) }

  abortFrame () { this.events.push({ kind: 'abortFrame' }) }

  resize () {}

  updateTextureFromSource (id, source, options) {
    this.uploads.push({ id, source, options })
    this.events.push({ kind: 'upload', id, tag: source?.tag })
    return { width: source?.width ?? 0, height: source?.height ?? 0 }
  }

  async readPixels () {
    return { width: 1, height: 1, data: new Uint8Array(4) }
  }

  getName () { return 'UploadRecording' }

  static isAvailable () { return true }
}

function makePipeline (dsl = 'search synth\nasyncUploadProbe(seed: 1).write(o0)\nrender(o0)') {
  const graph = compileGraph(dsl)
  graph.renderSurface = null // recording backend has no present path
  const backend = new UploadRecordingBackend()
  const pipeline = new Pipeline(graph, backend)
  return { pipeline, backend }
}

test('paused asyncInit coalesces repeated updateTexture calls into one final GPU upload', { skip }, async () => {
  const { canvas, ctx2d } = fakeCanvas('final-paused')
  activeAsyncDriver = async ({ updateTexture }) => {
    for (let i = 0; i < 500; i++) {
      updateTexture('overlayTex', canvas)
      if (i % 50 === 0) await Promise.resolve()
    }
  }
  const { pipeline, backend } = makePipeline()
  await pipeline.init(64, 64)
  await pipeline.whenAsyncInitsSettled()

  assert.equal(backend.uploads.length, 1,
    `expected 500 paused progress calls to coalesce to 1 upload, got ${backend.uploads.length}`)
  assert.equal(backend.uploads[0].source, canvas)
  assert.equal(backend.uploads[0].options.flipY, true)
  assert.equal(backend.uploads[0].options.context2d, ctx2d)
  pipeline.dispose()
})

test('animated rendering flushes coalesced asyncInit uploads once per frame before passes execute', { skip }, async () => {
  let releasePhase1
  let releasePhase2
  const phase1Ready = new Promise(resolve => { releasePhase1 = resolve })
  const phase2Ready = new Promise(resolve => { releasePhase2 = resolve })
  let markPhase1Done
  let markPhase2Done
  const phase1Done = new Promise(resolve => { markPhase1Done = resolve })
  const phase2Done = new Promise(resolve => { markPhase2Done = resolve })

  const c1 = fakeCanvas('phase1').canvas
  const c2 = fakeCanvas('phase2').canvas
  const c3 = fakeCanvas('final').canvas

  activeAsyncDriver = async ({ updateTexture }) => {
    for (let i = 0; i < 10; i++) updateTexture('overlayTex', c1)
    markPhase1Done()
    await phase1Ready
    for (let i = 0; i < 10; i++) updateTexture('overlayTex', c2)
    markPhase2Done()
    await phase2Ready
    updateTexture('overlayTex', c3)
  }

  const { pipeline, backend } = makePipeline()
  await pipeline.init(64, 64)
  await phase1Done

  // Before any render(), nothing was eagerly uploaded.
  assert.equal(backend.uploads.length, 0, 'no upload should run before first render or completion')

  pipeline.render(0)
  assert.equal(backend.uploads.length, 1, 'first render should flush 1 coalesced upload')
  assert.equal(backend.uploads[0].source, c1)
  const uploadIdx = backend.events.findIndex(e => e.kind === 'upload')
  const passIdx = backend.events.findIndex(e => e.kind === 'pass')
  assert.ok(uploadIdx >= 0 && uploadIdx < passIdx, 'coalesced upload must happen before passes sample it')

  // Rendering again with no new progress uploads nothing.
  pipeline.render(0.1)
  assert.equal(backend.uploads.length, 1, 'second render without new progress should not re-upload')

  releasePhase1()
  await phase2Done
  pipeline.render(0.2)
  assert.equal(backend.uploads.length, 2, 'render after phase2 should flush once')
  assert.equal(backend.uploads[1].source, c2)

  releasePhase2()
  await pipeline.whenAsyncInitsSettled()
  assert.equal(backend.uploads.length, 3, 'completion should flush the final unconsumed upload')
  assert.equal(backend.uploads[2].source, c3)
  pipeline.dispose()
})

test('cancelling or disposing an in-flight asyncInit drops pending coalesced uploads', { skip }, async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  let queued
  const queuedReady = new Promise(resolve => { queued = resolve })
  const { canvas } = fakeCanvas('cancelled')

  activeAsyncDriver = async ({ updateTexture, isCancelled }) => {
    updateTexture('overlayTex', canvas)
    queued()
    await gate
    if (!isCancelled()) updateTexture('overlayTex', canvas)
  }

  const { pipeline, backend } = makePipeline()
  await pipeline.init(64, 64)
  await queuedReady
  pipeline.dispose()
  release()
  await pipeline.whenAsyncInitsSettled()

  assert.equal(backend.uploads.length, 0, 'disposed pipeline must drop pending coalesced uploads')
})

test('a cancelled asyncInit completion does not clear its replacement generation pending upload', { skip }, async () => {
  let releaseOld
  let releaseNew
  const oldGate = new Promise(resolve => { releaseOld = resolve })
  const newGate = new Promise(resolve => { releaseNew = resolve })
  const oldCanvas = fakeCanvas('old').canvas
  const newCanvas = fakeCanvas('replacement').canvas

  activeAsyncDriver = async ({ updateTexture }) => {
    updateTexture('overlayTex', oldCanvas)
    await oldGate
  }
  const { pipeline, backend } = makePipeline()
  await pipeline.init(64, 64)
  const nodeId = [...pipeline._asyncInitPromises.keys()][0]
  const oldRun = pipeline._asyncInitPromises.get(nodeId)

  activeAsyncDriver = async ({ updateTexture }) => {
    updateTexture('overlayTex', newCanvas)
    await newGate
  }
  pipeline._startAsyncInit(nodeId, uploadProbeDef, { params: { seed: 2 } })

  // Old cancelled promise settles after the replacement has already queued its canvas.
  releaseOld()
  await oldRun

  // Replacement now completes while paused; its queued upload must survive and flush.
  releaseNew()
  await pipeline.whenAsyncInitsSettled()

  assert.equal(backend.uploads.length, 1,
    `expected replacement generation to upload once, got ${backend.uploads.length}`)
  assert.equal(backend.uploads[0].source, newCanvas,
    'cancelled completion must not delete its replacement upload')
  pipeline.dispose()
})

test('a pass error inside Pipeline.render aborts the frame instead of ending it', { skip }, async () => {
  const { pipeline, backend } = makePipeline()
  await pipeline.init(64, 64)
  await pipeline.whenAsyncInitsSettled()
  backend.events.length = 0
  backend.executePass = () => { throw new Error('simulated pass failure') }

  assert.throws(() => pipeline.render(0), /simulated pass failure/)

  const kinds = backend.events.map(e => e.kind)
  assert.ok(kinds.includes('beginFrame'), 'the failed frame must still begin')
  assert.ok(!kinds.includes('endFrame'), 'a failed frame must not reach endFrame()')
  assert.ok(kinds.includes('abortFrame'), 'a failed frame must abort so in-frame backend state clears')

  pipeline.dispose()
})
