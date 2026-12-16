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

// Minimal mock renderer: ThreeBackend only touches the GL context directly for the
// raw-GL paths under test here (mesh depth attachment, source uploads). No rendering.
function makeMockRenderer() {
  const renderbuffers = []
  const deletedRenderbuffers = []
  const glTextures = []
  const deletedTextures = []
  const glBuffers = []
  const deletedBuffers = []
  const propsMap = new WeakMap()

  const gl = {
    FRAMEBUFFER: 0x8d40,
    RENDERBUFFER: 0x8d41,
    DEPTH_ATTACHMENT: 0x8d00,
    DEPTH_COMPONENT24: 0x81fa,
    TEXTURE_2D: 0x0de1,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601,
    NEAREST: 0x2600,
    CLAMP_TO_EDGE: 0x812f,
    RGBA: 0x1908,
    RGBA16F: 0x881a,
    RGBA32F: 0x8814,
    UNSIGNED_BYTE: 0x1401,
    FLOAT: 0x1406,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    createRenderbuffer() {
      const rb = { id: renderbuffers.length + 1 }
      renderbuffers.push(rb)
      return rb
    },
    deleteRenderbuffer(rb) { deletedRenderbuffers.push(rb) },
    bindFramebuffer() {},
    bindRenderbuffer() {},
    renderbufferStorage() {},
    framebufferRenderbuffer() {},
    createTexture() {
      const tex = { id: glTextures.length + 1 }
      glTextures.push(tex)
      return tex
    },
    deleteTexture(tex) { deletedTextures.push(tex) },
    bindTexture() {},
    texParameteri() {},
    pixelStorei() {},
    texImage2D() {},
    ACTIVE_UNIFORM_BLOCKS: 0x8a36,
    UNIFORM_BLOCK_DATA_SIZE: 0x8a40,
    UNIFORM_BUFFER: 0x8a11,
    DYNAMIC_DRAW: 0x88e8,
    getProgramParameter(_p, pname) { return pname === 0x8a36 ? 1 : 0 },
    getActiveUniformBlockName() { return 'NoiseUniforms' },
    getActiveUniformBlockParameter() { return 64 },
    createBuffer() {
      const buf = { id: glBuffers.length + 1 }
      glBuffers.push(buf)
      return buf
    },
    deleteBuffer(buf) { deletedBuffers.push(buf) },
    bindBuffer() {},
    bufferData() {},
    uniformBlockBinding() {},
  }

  const clearColor = new THREE.Color(0x000000)
  const renderer = {
    getContext() { return gl },
    properties: {
      get(obj) {
        if (!propsMap.has(obj)) propsMap.set(obj, {})
        return propsMap.get(obj)
      },
    },
    compile(scene) {
      const mat = scene?.children?.[0]?.material
      if (mat) propsMap.set(mat, { currentProgram: { program: { id: 1 } } })
    },
    resetState() {},
    getRenderTarget() { return null },
    setRenderTarget() {},
    getClearColor(target) { return target.copy(clearColor) },
    getClearAlpha() { return 1 },
    setClearColor(color) { clearColor.set(color) },
    clear() {},
    render() {},
  }

  return { renderer, gl, renderbuffers, deletedRenderbuffers, glTextures, deletedTextures, glBuffers, deletedBuffers }
}

// An owned render target + texture-info record, as createTexture would leave them.
function seedOwnedTexture(backend, id, width = 4, height = 4) {
  const rt = new THREE.WebGLRenderTarget(width, height)
  let disposed = false
  rt.addEventListener('dispose', () => { disposed = true })
  backend.textures.set(id, { target: rt, texture: rt.texture, width, height, format: 'rgba32f' })
  return { rt, disposed: () => disposed }
}

test('destroyTexture releases the mesh-depth renderbuffer attached to its target', () => {
  const { renderer, renderbuffers, deletedRenderbuffers } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)
  const { rt } = seedOwnedTexture(backend, 'mesh_out')
  renderer.properties.get(rt).__webglFramebuffer = {}

  backend.ensureMeshDepth(rt)
  assert.equal(renderbuffers.length, 1)

  // The pipeline destroys + recreates surface textures on every resize; the old
  // target's DEPTH_COMPONENT24 renderbuffer must go with it.
  backend.destroyTexture('mesh_out')
  assert.ok(deletedRenderbuffers.includes(renderbuffers[0]))

  // A replacement target gets its own renderbuffer (no stale reuse).
  const replacement = seedOwnedTexture(backend, 'mesh_out', 8, 8)
  renderer.properties.get(replacement.rt).__webglFramebuffer = {}
  backend.ensureMeshDepth(replacement.rt)
  assert.equal(renderbuffers.length, 2)
})

test('destroy() releases depth renderbuffers not reclaimed per-texture', () => {
  const { renderer, renderbuffers, deletedRenderbuffers } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)
  const { rt } = seedOwnedTexture(backend, 'mesh_out')
  renderer.properties.get(rt).__webglFramebuffer = {}
  backend.ensureMeshDepth(rt)

  backend.destroy()
  assert.ok(deletedRenderbuffers.includes(renderbuffers[0]))
})

test('uploadDataTexture releases a replaced owned render target', () => {
  const { renderer } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)
  const { disposed } = seedOwnedTexture(backend, 'grid')

  backend.uploadDataTexture('grid', new Float32Array(8), 2, 2)
  assert.ok(disposed(), 'the owned render target was disposed')
  assert.ok(backend.textures.get('grid')?.dataTexture)
})

test('updateTextureFromSource releases a replaced owned render target', () => {
  const { renderer } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)
  const { disposed } = seedOwnedTexture(backend, 'src')

  const dim = backend.updateTextureFromSource('src', { width: 4, height: 4 })
  assert.deepEqual(dim, { width: 4, height: 4 })
  assert.ok(disposed(), 'the owned render target was disposed')
  assert.ok(backend.textures.get('src')?.externalGL)
})

test('getMRTHost releases the previous host when the surface size changes', () => {
  const { renderer } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)

  const first = backend.getMRTHost(2, 4, 4)
  let disposed = false
  first.addEventListener('dispose', () => { disposed = true })

  const second = backend.getMRTHost(2, 8, 8)
  assert.notEqual(second, first)
  assert.ok(disposed, 'the out-of-size host was disposed')

  // Same size and attachment count -> the host is reused.
  assert.equal(backend.getMRTHost(2, 8, 8), second)
})

test('destroy() disposes MRT hosts, cached draw geometries, and depth renderbuffers', () => {
  const { renderer, renderbuffers, deletedRenderbuffers } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)

  const host = backend.getMRTHost(2, 4, 4)
  let hostDisposed = false
  host.addEventListener('dispose', () => { hostDisposed = true })

  // Drive the point-geometry cache through the public draw path (renderer mocked).
  const pass = (count) => ({ id: 'p', program: 'prog', drawMode: 'points', count, outputs: { color: 'o0' } })
  backend.programs.set('prog', { material: new THREE.RawShaderMaterial(), spec: {}, uniformSizes: {} })
  backend.executePoints(pass(3), { surfaces: {} })
  backend.executePoints(pass(5), { surfaces: {} })
  assert.equal(backend._pointGeoCache.size, 2)
  const geos = [...backend._pointGeoCache.values()]
  const geoDisposed = geos.map((geo) => {
    let hit = false
    geo.addEventListener('dispose', () => { hit = true })
    return () => hit
  })

  const { rt } = seedOwnedTexture(backend, 'mesh_out')
  renderer.properties.get(rt).__webglFramebuffer = {}
  backend.ensureMeshDepth(rt)

  backend.destroy()
  assert.ok(hostDisposed, 'MRT host was disposed')
  assert.ok(geoDisposed.every((f) => f()), 'cached point geometries were disposed')
  assert.ok(deletedRenderbuffers.includes(renderbuffers.at(-1)), 'depth renderbuffer was deleted')
  assert.equal(backend._pointGeoCache.size, 0)
})

test('releaseProgram disposes the rejected program material and nothing else', () => {
  const { renderer } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)

  const kept = new THREE.RawShaderMaterial()
  let keptDisposed = false
  kept.addEventListener('dispose', () => { keptDisposed = true })
  const rejected = new THREE.RawShaderMaterial()
  let rejectedDisposed = false
  rejected.addEventListener('dispose', () => { rejectedDisposed = true })
  backend.programs.set('kept', { material: kept, spec: {}, uniformSizes: {} })
  backend.programs.set('rejected', { material: rejected, spec: {}, uniformSizes: {} })

  backend.releaseProgram(backend.programs.get('rejected'))
  assert.ok(rejectedDisposed, 'the rejected program material was disposed')
  assert.ok(!keptDisposed, 'the accepted program material stayed')

  // The engine calls releaseProgram for every entry of backend.programs, and an
  // entry can be absent when the compile failed before anything was stored.
  backend.releaseProgram(undefined)
  backend.releaseProgram({})
})

test('a rejected compile keeps the accepted programs and releases the candidate', async () => {
  const { renderer } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)
  const { Pipeline } = await import('../src/engine-browser.js')

  const kept = new THREE.RawShaderMaterial()
  let keptDisposed = false
  kept.addEventListener('dispose', () => { keptDisposed = true })
  backend.programs.set('kept', { material: kept, spec: {}, uniformSizes: {} })

  // The second pass has no program spec, so compilePrograms fails after the
  // first candidate pass was already compiled into the backend.
  const graph = {
    passes: [{ id: 'c0', program: 'cand0' }, { id: 'c1', program: 'missing' }],
    programs: new Map([['cand0', { glsl: 'void main() {}\n', defines: {} }]]),
  }
  const pipeline = new Pipeline(graph, backend)
  await assert.rejects(pipeline.compilePrograms(graph), (error) => error.code === 'ERR_PROGRAM_SPEC_MISSING')

  assert.equal(backend.programs.get('kept')?.material, kept, 'the accepted program stayed')
  assert.ok(!backend.programs.has('cand0'), 'the rejected candidate left the program map')
  assert.ok(!keptDisposed, 'the accepted program material was not disposed')
})

test('setExternalTexture deletes an earlier updateTextureFromSource GL handle once and does not dispose the caller texture', () => {
  const { renderer, glTextures, deletedTextures } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)
  const callerTexture = new THREE.Texture()
  let callerDisposed = false
  callerTexture.addEventListener('dispose', () => { callerDisposed = true })

  backend.updateTextureFromSource('imageTex_step_0', { width: 4, height: 4 })
  assert.equal(glTextures.length, 1)
  assert.equal(deletedTextures.length, 0)

  backend.setExternalTexture('imageTex_step_0', callerTexture, 4, 4)
  assert.equal(deletedTextures.length, 1)
  assert.equal(deletedTextures[0], glTextures[0])
  assert.equal(callerDisposed, false)

  backend.destroy()
  assert.equal(glTextures.length - deletedTextures.length, 0)
  assert.equal(deletedTextures.length, 1)
  assert.equal(callerDisposed, false)
})

test('ten updateTextureFromSource and setExternalTexture cycles on one id leave 0 live GL textures', () => {
  const { renderer, glTextures, deletedTextures } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)
  const disposedFlags = []

  for (let i = 0; i < 10; i++) {
    backend.updateTextureFromSource('imageTex_step_0', { width: 4, height: 4 })
    const callerTexture = new THREE.Texture()
    let disposed = false
    callerTexture.addEventListener('dispose', () => { disposed = true })
    disposedFlags.push(() => disposed)
    backend.setExternalTexture('imageTex_step_0', callerTexture, 4, 4)
  }

  backend.destroy()
  assert.equal(glTextures.length, 10)
  assert.equal(deletedTextures.length, 10)
  assert.equal(glTextures.length - deletedTextures.length, 0)
  assert.ok(disposedFlags.every((check) => !check()), 'caller textures must not be disposed')
})

test('setExternalTexture deletes the replaced uploadMeshData GL handle on global_mesh0_positions', () => {
  const { renderer, glTextures, deletedTextures } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)
  const data = new Float32Array(2 * 2 * 4)
  const callerTexture = new THREE.Texture()
  let callerDisposed = false
  callerTexture.addEventListener('dispose', () => { callerDisposed = true })

  backend.uploadMeshData('mesh0', data, data, data, 2, 2, 3)
  assert.equal(glTextures.length, 3)
  assert.equal(deletedTextures.length, 0)

  backend.setExternalTexture('global_mesh0_positions', callerTexture, 2, 2)
  assert.equal(deletedTextures.length, 1)
  assert.equal(deletedTextures[0], glTextures[0])
  assert.equal(callerDisposed, false)

  backend.destroy()
  assert.equal(glTextures.length, 3)
  assert.equal(deletedTextures.length, 3)
  assert.equal(glTextures.length - deletedTextures.length, 0)
  assert.equal(callerDisposed, false)
})

test('compileProgram replacement releases the previous material and uniform buffers', async () => {
  const { renderer, glBuffers, deletedBuffers } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)
  const spec = { glsl: 'void main() {}\n', uniformLayout: { seed: { slot: 0, components: 'x' } } }
  try {
    await backend.compileProgram('replace', spec)
    const first = backend.programs.get('replace')
    backend.ensureUniformBlocks(first, first.material)
    const firstBuffer = glBuffers.at(-1)
    let disposed = 0
    first.material.addEventListener('dispose', () => { disposed++ })

    await backend.compileProgram('retained', spec)
    const retained = backend.programs.get('retained')
    backend.ensureUniformBlocks(retained, retained.material)
    let retainedDisposed = false
    retained.material.addEventListener('dispose', () => { retainedDisposed = true })

    await backend.compileProgram('replace', spec)
    assert.equal(disposed, 1, 'replacement must dispose the previous material')
    assert.deepEqual(deletedBuffers, [firstBuffer], 'replacement must release only the previous UBO')
    assert.equal(backend.programs.get('retained'), retained)
    assert.equal(retainedDisposed, false)
    assert.notEqual(backend.programs.get('replace'), first)
    assert.ok(
      first.uniformBlocks.every((block) => block?.buffer === null),
      'replacement must release the previous uniform block buffers'
    )
  } finally {
    backend.destroy()
  }
})

test('compileProgram returns the stored record for rollback buffer cleanup', async () => {
  const { renderer, glBuffers, deletedBuffers } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)
  try {
    const returned = await backend.compileProgram('candidate', {
      glsl: 'void main() {}\n',
      uniformLayout: { seed: { slot: 0, components: 'x' } },
    })
    const stored = backend.programs.get('candidate')
    backend.ensureUniformBlocks(stored, stored.material)
    let disposed = false
    stored.material.addEventListener('dispose', () => { disposed = true })

    assert.equal(returned, stored, 'rollback must receive the complete stored record')
    backend.releaseProgram(returned)
    assert.equal(disposed, true)
    assert.deepEqual(deletedBuffers, glBuffers)
    backend.releaseProgram(returned)
    assert.deepEqual(deletedBuffers, glBuffers, 'repeated cleanup must not delete buffers twice')
  } finally {
    backend.destroy()
  }
})

test('createTexture on an existing id releases replaced render target, mesh depth, externalGL, and dataTexture', () => {
  const { renderer, renderbuffers, deletedRenderbuffers, deletedTextures } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)

  // Replace owned render target + attached mesh-depth renderbuffer.
  const rt1 = backend.createTexture('s', { width: 4, height: 4, format: 'rgba16f' })
  let rt1Disposed = false
  rt1.target.addEventListener('dispose', () => { rt1Disposed = true })
  renderer.properties.get(rt1.target).__webglFramebuffer = {}
  backend.ensureMeshDepth(rt1.target)
  const rb = renderbuffers.at(-1)
  backend.createTexture('s', { width: 8, height: 8, format: 'rgba16f' })
  assert.ok(rt1Disposed, 'replaced render target was disposed')
  assert.ok(deletedRenderbuffers.includes(rb), 'attached mesh-depth renderbuffer was deleted on overwrite')

  // Replace backend-owned externalGL handle from updateTextureFromSource.
  backend.updateTextureFromSource('ext', { width: 4, height: 4 })
  const ownedHandle = backend.textures.get('ext').externalGL
  backend.createTexture('ext', { width: 4, height: 4, format: 'rgba8' })
  assert.ok(deletedTextures.includes(ownedHandle), 'replaced externalGL handle was deleted')

  // Replace DataTexture from uploadDataTexture.
  backend.uploadDataTexture('grid', new Float32Array(16), 2, 2)
  let gridDisposed = false
  backend.textures.get('grid').dataTexture.addEventListener('dispose', () => { gridDisposed = true })
  backend.createTexture('grid', { width: 4, height: 4, format: 'rgba8' })
  assert.ok(gridDisposed, 'replaced dataTexture was disposed')
})

test('uploadMeshData on an id previously occupied by uploadDataTexture disposes the replaced dataTexture and topDownTarget', () => {
  const { renderer } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)

  backend.uploadDataTexture('global_m_positions', new Float32Array(16), 2, 2)
  let dataDisposed = false
  backend.textures.get('global_m_positions').dataTexture.addEventListener('dispose', () => { dataDisposed = true })
  const topDown = new THREE.WebGLRenderTarget(2, 2)
  let topDownDisposed = false
  topDown.addEventListener('dispose', () => { topDownDisposed = true })
  backend.textures.get('global_m_positions').topDownTarget = topDown

  backend.uploadMeshData('m', new Float32Array(16), new Float32Array(16), new Float32Array(16), 2, 2, 4)
  assert.ok(dataDisposed, 'replaced dataTexture was disposed by _uploadMeshTexture')
  assert.ok(topDownDisposed, 'replaced topDownTarget was disposed by _uploadMeshTexture')
})

test('createTexture overwriting a caller-owned setExternalTexture record does not dispose the caller texture', () => {
  const { renderer } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)

  const callerTex = new THREE.Texture()
  let callerDisposed = false
  callerTex.addEventListener('dispose', () => { callerDisposed = true })
  backend.setExternalTexture('caller_tex', callerTex, 4, 4)

  backend.createTexture('caller_tex', { width: 4, height: 4, format: 'rgba8' })
  assert.ok(!callerDisposed, 'caller-owned external texture must not be disposed')
})
