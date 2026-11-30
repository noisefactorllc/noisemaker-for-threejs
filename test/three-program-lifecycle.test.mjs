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

// Minimal mock context tracking GL buffer create/delete balance, mirroring the
// reference resource-lifecycle harness (upstream test_webgl2_resource_lifecycle).
function makeMockRenderer() {
  const buffers = []
  const deletedBuffers = []
  const propsMap = new WeakMap()

  const gl = {
    UNIFORM_BUFFER: 0x8a11,
    UNIFORM_BLOCK_DATA_SIZE: 0x8a14,
    ACTIVE_UNIFORM_BLOCKS: 0x8a2c,
    DYNAMIC_DRAW: 0x88e8,
    createBuffer() {
      const buffer = { id: buffers.length + 1 }
      buffers.push(buffer)
      return buffer
    },
    deleteBuffer(buffer) { deletedBuffers.push(buffer) },
    bindBuffer() {},
    bufferData() {},
    uniformBlockBinding() {},
  }

  const renderer = {
    getContext() { return gl },
    properties: {
      get(obj) {
        if (!propsMap.has(obj)) propsMap.set(obj, {})
        return propsMap.get(obj)
      },
    },
    resetState() {},
    getRenderTarget() { return null },
  }
  return { renderer, gl, buffers, deletedBuffers }
}

function trackedMaterial() {
  const material = new THREE.RawShaderMaterial()
  let disposed = false
  material.addEventListener('dispose', () => { disposed = true })
  return { material, disposed: () => disposed }
}

test('compileProgram overwriting an id releases the replaced program', async () => {
  const { renderer } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)

  await backend.compileProgram('p', { glsl: 'void main() {}\n', defines: {} })
  const firstEntry = backend.programs.get('p')
  let firstDisposed = false
  firstEntry.material.addEventListener('dispose', () => { firstDisposed = true })

  await backend.compileProgram('p', { glsl: 'void main() {}\n', defines: {} })

  assert.ok(firstDisposed, 'the replaced program material was disposed')
  assert.notEqual(backend.programs.get('p'), firstEntry)
})

test('compileProgram keeps a program an in-flight compile/swap window still owes', async () => {
  const { renderer } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)

  await backend.compileProgram('p', { glsl: 'void main() {}\n', defines: {} })
  const accepted = backend.programs.get('p')
  let acceptedDisposed = false
  accepted.material.addEventListener('dispose', () => { acceptedDisposed = true })
  backend._retainedPrograms = new Set([accepted])

  await backend.compileProgram('p', { glsl: 'void main() {}\n', defines: {} })

  assert.ok(!acceptedDisposed, 'the retained accepted program was not released')
  assert.notEqual(backend.programs.get('p'), accepted)
})

test('releaseProgram deletes the program uniform block buffers once and is idempotent', () => {
  const { renderer, gl, deletedBuffers } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)

  const { material, disposed } = trackedMaterial()
  const entry = {
    material,
    spec: {},
    uniformSizes: {},
    uniformBlocks: [{ name: 'g', index: 0, bindingPoint: 0, buffer: gl.createBuffer(), size: 16, layout: [] }],
  }
  backend.programs.set('p', entry)

  backend.releaseProgram(entry)
  assert.equal(deletedBuffers.length, 1, 'the block buffer was deleted')
  assert.equal(entry.uniformBlocks[0].buffer, null, 'the released block buffer is nulled')
  assert.ok(disposed(), 'the program material was disposed')
  assert.equal(entry.material, null, 'the release is idempotent')

  backend.releaseProgram(entry)
  assert.equal(deletedBuffers.length, 1, 'no double delete')
})

test('destroy releases programs and retained programs through releaseProgram', () => {
  const { renderer, gl, deletedBuffers } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)

  const { material: liveMaterial, disposed: liveDisposed } = trackedMaterial()
  const liveEntry = {
    material: liveMaterial,
    spec: {},
    uniformSizes: {},
    uniformBlocks: [{ name: 'g', index: 0, bindingPoint: 0, buffer: gl.createBuffer(), size: 16, layout: [] }],
  }
  backend.programs.set('live', liveEntry)

  const { material: retainedMaterial, disposed: retainedDisposed } = trackedMaterial()
  const retainedEntry = { material: retainedMaterial, spec: {}, uniformSizes: {}, uniformBlocks: [] }
  backend._retainedPrograms = new Set([retainedEntry])

  backend.destroy()
  assert.ok(liveDisposed(), 'the live program material was disposed')
  assert.ok(retainedDisposed(), 'the retained program material was disposed')
  assert.equal(deletedBuffers.length, 1, 'the live program block buffer was deleted once')
  assert.equal(backend._retainedPrograms, null, 'the retention window is cleared')
})

test('extractUniformBlocks deletes the buffers it allocated when a later block fails', () => {
  const { renderer, gl, buffers, deletedBuffers } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)

  let dataCalls = 0
  gl.bufferData = () => {
    dataCalls++
    if (dataCalls === 2) throw new Error('GL_OUT_OF_MEMORY')
  }
  gl.getProgramParameter = () => 2
  gl.getActiveUniformBlockName = (program, i) => `block${i}`
  gl.getActiveUniformBlockParameter = () => 32

  const glProgram = {}
  const spec = { uniformLayout: [{ name: 'x', slot: 0, components: ['x'] }] }
  assert.throws(() => backend.extractUniformBlocks(glProgram, spec), /GL_OUT_OF_MEMORY/)
  assert.equal(buffers.length, 2, 'two buffers were allocated')
  assert.equal(deletedBuffers.length, 2, 'both allocated buffers were deleted')
})

test('compilePrograms commits by releasing replaced accepted programs and clears the window', async () => {
  const { renderer } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)
  const { Pipeline } = await import('../src/engine-browser.js')

  const { material: acceptedMaterial, disposed: acceptedDisposed } = trackedMaterial()
  backend.programs.set('kept', { material: acceptedMaterial, spec: {}, uniformSizes: {} })

  const graph = {
    passes: [{ id: 'c0', program: 'kept' }, { id: 'c1', program: 'cand1' }],
    programs: new Map([
      ['kept', { glsl: 'void main() {}\n', defines: {} }],
      ['cand1', { glsl: 'void main() {}\n', defines: {} }],
    ]),
  }
  const pipeline = new Pipeline(graph, backend)
  await pipeline.compilePrograms(graph)

  assert.ok(acceptedDisposed, 'the replaced accepted program was released after the commit')
  assert.ok(backend.programs.get('kept')?.material, 'the committed candidate renders with a live material')
  assert.equal(backend._retainedPrograms, null, 'the retention window is cleared')
  assert.equal(pipeline.isCompiling, false)
})
