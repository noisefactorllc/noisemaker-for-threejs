import assert from 'node:assert/strict'
import test from 'node:test'
import { installOfflineEngine } from './support/offline-engine.mjs'

// Resolve hooks must exist before `three` and the backend are imported; ESM hoists
// static imports above this call, so both are imported dynamically instead.
installOfflineEngine()

const THREE = await import('three')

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
    RGBA32F: 0x8814,
    RGBA16F: 0x881a,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    ACTIVE_UNIFORM_BLOCKS: 0x8a36,
    UNIFORM_BLOCK_DATA_SIZE: 0x8a40,
    UNIFORM_BUFFER: 0x8a11,
    DYNAMIC_DRAW: 0x88e8,
    DEPTH_BUFFER_BIT: 0x0100,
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
    getParameter() { return null },
    pixelStorei() {},
    texImage2D() {},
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
    depthMask() {},
    clear() {},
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

test('destroy() releases the backend fullscreen geometry and cached triangle geometries once', () => {
  const { renderer } = makeMockRenderer()
  let renders = 0
  renderer.render = () => { renders += 1 }
  const backend = new ThreeBackend(renderer)

  // The backend owns the fullscreen triangle from construction; it is the draw geometry
  // for every present. destroy() must free it, once.
  assert.ok(backend.geometry, 'the backend allocated its fullscreen geometry')
  const owned = backend.geometry

  // Drive the triangle-geometry cache through the public draw path at two counts.
  const pass = (count) => ({ id: 't', count, outputs: { color: 'o0' } })
  const material = new THREE.RawShaderMaterial()
  backend.executeTriangles(pass(3), { globalUniforms: {} }, material)
  backend.executeTriangles(pass(6), { globalUniforms: {} }, material)
  assert.ok(renders >= 2, 'the draw path rendered through the mocked renderer')
  assert.equal(backend._triGeoCache.size, 2, 'one cached geometry per vertex count')
  const cached = [...backend._triGeoCache.values()]
  assert.ok(!cached.includes(owned), 'the cached geometries are distinct from the owned one')

  // Count releases per geometry without depending on the stub's event plumbing.
  const released = new Map()
  for (const geo of [owned, ...cached]) {
    const original = geo.dispose.bind(geo)
    geo.dispose = () => { released.set(geo, (released.get(geo) || 0) + 1); original() }
  }

  backend.destroy()
  assert.equal(released.get(owned), 1, 'the owned fullscreen geometry was released once')
  for (const geo of cached) assert.equal(released.get(geo), 1, 'each cached geometry was released once')
  assert.equal(backend._triGeoCache.size, 0, 'the triangle cache is emptied')

  // A second destroy() re-notifies the owned geometry (a plain dispose dispatch, which
  // three tolerates) but must not release an already-cleared cache entry again: the
  // GL-level frees live in destroyTexture/releaseProgram, which the tests below pin.
  backend.destroy()
  assert.equal(released.get(owned), 2, 'the owned geometry is disposed again, never skipped silently')
  for (const geo of cached) assert.equal(released.get(geo), 1, 'a cleared cache is not re-released')
  assert.equal(backend._triGeoCache.size, 0)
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

test('releaseProgram deletes uniform block GL buffers once and leaves zero live buffers', async () => {
  const { renderer, glBuffers, deletedBuffers } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)

  await backend.compileProgram('noise', {
    glsl: 'void main() {}\n',
    uniformLayout: { seed: { slot: 0, components: 'x' } },
  })
  const prog = backend.programs.get('noise')
  backend.ensureUniformBlocks(prog, prog.material)
  assert.equal(glBuffers.length, 1, 'ensureUniformBlocks created one UBO')
  assert.equal(deletedBuffers.length, 0)

  backend.releaseProgram(prog)
  assert.equal(deletedBuffers.length, 1, 'releaseProgram deleted the UBO')
  assert.equal(deletedBuffers[0], glBuffers[0])
  assert.equal(glBuffers.length - deletedBuffers.length, 0, 'zero live GL buffers remain')

  // Repeated cleanup must not double-delete a handle.
  backend.releaseProgram(prog)
  backend.destroy()
  assert.equal(deletedBuffers.length, 1, 'repeated releaseProgram and destroy do not double-delete')
})

test('destroy() deletes uniform block GL buffers across repeated compile and destroy cycles', async () => {
  const { renderer, glBuffers, deletedBuffers } = makeMockRenderer()

  for (let i = 0; i < 5; i++) {
    const backend = new ThreeBackend(renderer)
    await backend.compileProgram(`noise_${i}`, {
      glsl: 'void main() {}\n',
      uniformLayout: { seed: { slot: 0, components: 'x' } },
    })
    const prog = backend.programs.get(`noise_${i}`)
    backend.ensureUniformBlocks(prog, prog.material)
    backend.destroy()
  }

  assert.equal(glBuffers.length, 5, 'five UBOs created across five cycles')
  assert.equal(deletedBuffers.length, 5, 'all five UBOs deleted across five cycles')
  assert.deepEqual(deletedBuffers, glBuffers)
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
    assert.equal(first.uniformBlocks, null)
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

test('setExternalTexture releases replaced backend-owned externalGL handles without disposing caller textures', () => {
  const { renderer, deletedTextures } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)
  try {
    backend.updateTextureFromSource('src_tex', { width: 4, height: 4 })
    const sourceHandle = backend.textures.get('src_tex').externalGL
    const callerTex1 = new THREE.Texture()
    let caller1Disposed = false
    callerTex1.addEventListener('dispose', () => { caller1Disposed = true })

    backend.setExternalTexture('src_tex', callerTex1, 4, 4)
    assert.ok(deletedTextures.includes(sourceHandle), 'setExternalTexture must delete externalGL from updateTextureFromSource')
    assert.equal(backend.textures.get('src_tex').externalGL, undefined)

    backend.uploadMeshData('m', new Float32Array(16), new Float32Array(16), new Float32Array(16), 2, 2, 4)
    const meshHandle = backend.textures.get('global_m_positions').externalGL
    const callerTex2 = new THREE.Texture()
    backend.setExternalTexture('global_m_positions', callerTex2, 2, 2)
    assert.ok(deletedTextures.includes(meshHandle), 'setExternalTexture must delete externalGL from uploadMeshData')
    assert.equal(backend.textures.get('global_m_positions').externalGL, undefined)

    // Replacing a caller-owned external texture must leave the previous caller texture undisposed.
    const callerTex3 = new THREE.Texture()
    backend.setExternalTexture('src_tex', callerTex3, 4, 4)
    assert.equal(caller1Disposed, false, 'caller-owned THREE.Texture must remain undisposed on replacement')
  } finally {
    backend.destroy()
  }
})

test('setUniform and packUniformsWithLayout decode 3-, 4-, 6-, and 8-digit hex colors accurately', () => {
  const { renderer } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)
  try {
    const material = { uniforms: {} }
    const sizes = { c3: 3, c6: 3, c4: 4, c8: 4, c8vec3: 3, cWhite: 4, cZero: 4 }
    const types = {}
    backend.setUniform(material, 'c3', '#f0a', sizes, types)
    backend.setUniform(material, 'c6', '#ff0000', sizes, types)
    backend.setUniform(material, 'c4', '#f008', sizes, types)
    backend.setUniform(material, 'c8', '#ff000080', sizes, types)
    backend.setUniform(material, 'c8vec3', '#ff000080', sizes, types)
    backend.setUniform(material, 'cWhite', '#ffffffff', sizes, types)
    backend.setUniform(material, 'cZero', '#00000000', sizes, types)

    assert.deepEqual(material.uniforms.c3.value, [1, 0, 0xaa / 255])
    assert.deepEqual(material.uniforms.c6.value, [1, 0, 0])
    assert.deepEqual(material.uniforms.c4.value, [1, 0, 0, 0x88 / 255])
    assert.deepEqual(material.uniforms.c8.value, [1, 0, 0, 128 / 255])
    assert.deepEqual(material.uniforms.c8vec3.value, [1, 0, 0])
    assert.deepEqual(material.uniforms.cWhite.value, [1, 1, 1, 1])
    assert.deepEqual(material.uniforms.cZero.value, [0, 0, 0, 0])

    // Verify std140 UBO packing also decodes 4- and 8-digit hex strings cleanly.
    const packed = backend.packUniformsWithLayout(
      { col8: '#ff000080', col4: '#f008' },
      [
        { name: 'col8', slot: 0, components: 'xyzw', type: 'vec4' },
        { name: 'col4', slot: 1, components: 'xyzw', type: 'vec4' },
      ],
      32,
    )
    const f32 = new Float32Array(packed.buffer, packed.byteOffset, 8)
    assert.deepEqual(Array.from(f32.subarray(0, 4)), [1, 0, 0, Math.fround(128 / 255)])
    assert.deepEqual(Array.from(f32.subarray(4, 8)), [1, 0, 0, Math.fround(0x88 / 255)])
  } finally {
    backend.destroy()
  }
})

test('executeTriangles maps pass.cullMode to Three.js material.side', () => {
  const { renderer } = makeMockRenderer()
  const observedSides = []
  renderer.render = (scene) => {
    observedSides.push(scene.children[0].material.side)
  }
  const backend = new ThreeBackend(renderer)
  try {
    const material = new THREE.ShaderMaterial()
    const state = { globalUniforms: {} }
    backend.executeTriangles({ count: 3, cullMode: 'none', outputs: {} }, state, material)
    backend.executeTriangles({ count: 3, cullMode: 'front', outputs: {} }, state, material)
    backend.executeTriangles({ count: 3, cullMode: 'back', outputs: {} }, state, material)
    backend.executeTriangles({ count: 3, outputs: {} }, state, material)

    assert.deepEqual(observedSides, [
      THREE.DoubleSide,
      THREE.BackSide,
      THREE.FrontSide,
      THREE.FrontSide,
    ])
  } finally {
    backend.destroy()
  }
})

test('destroy() releases each owned resource once and a repeat call frees nothing again', () => {
  const { renderer, renderbuffers, deletedRenderbuffers, deletedTextures } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)

  // One render target with an attached mesh-depth renderbuffer, one data texture, and
  // one backend-owned raw GL handle: every disposable kind destroy() must walk.
  const rt = backend.createTexture('all', { width: 4, height: 4, format: 'rgba16f' })
  renderer.properties.get(rt.target).__webglFramebuffer = {}
  backend.ensureMeshDepth(rt.target)
  const depthBuffer = renderbuffers.at(-1)
  let targetDisposals = 0
  rt.target.addEventListener('dispose', () => { targetDisposals += 1 })

  backend.uploadDataTexture('grid', new Float32Array(16), 2, 2)
  let dataDisposals = 0
  backend.textures.get('grid').dataTexture.addEventListener('dispose', () => { dataDisposals += 1 })

  backend.updateTextureFromSource('src', { width: 4, height: 4 })
  const ownedHandle = backend.textures.get('src').externalGL
  assert.ok(ownedHandle, 'updateTextureFromSource owns the raw GL texture')

  backend.destroy()
  assert.deepEqual(deletedRenderbuffers, [depthBuffer], 'depth renderbuffer deleted exactly once')
  assert.deepEqual(deletedTextures, [ownedHandle], 'owned handle deleted exactly once')
  assert.equal(targetDisposals, 1, 'target disposed exactly once')
  assert.equal(dataDisposals, 1, 'data texture disposed exactly once')
  assert.equal(backend.textures.size, 0, 'every id is released')
  assert.equal(backend._meshDepth?.size ?? 0, 0, 'the depth cache is emptied')

  // Pipeline cleanup can call destroy() twice (init failure, then a user dispose). The
  // GL-level releases must not repeat: a second delete is a double-free on the context.
  backend.destroy()
  assert.deepEqual(deletedRenderbuffers, [depthBuffer], 'repeat destroy does not re-delete the renderbuffer')
  assert.deepEqual(deletedTextures, [ownedHandle], 'repeat destroy does not re-delete the handle')
  assert.equal(targetDisposals, 1)
  assert.equal(dataDisposals, 1)
})

test('destroyTexture releases a record once and a repeat call for the freed id is a no-op', () => {
  const { renderer, renderbuffers, deletedRenderbuffers, deletedTextures } = makeMockRenderer()
  const backend = new ThreeBackend(renderer)

  const rt = backend.createTexture('all', { width: 4, height: 4, format: 'rgba16f' })
  renderer.properties.get(rt.target).__webglFramebuffer = {}
  backend.ensureMeshDepth(rt.target)
  const depthBuffer = renderbuffers.at(-1)
  let targetDisposals = 0
  rt.target.addEventListener('dispose', () => { targetDisposals += 1 })

  backend.updateTextureFromSource('src', { width: 4, height: 4 })
  const ownedHandle = backend.textures.get('src').externalGL

  backend.destroyTexture('all')
  backend.destroyTexture('all')
  assert.equal(targetDisposals, 1, 'target disposed once across two calls')
  assert.deepEqual(deletedRenderbuffers, [depthBuffer], 'depth renderbuffer deleted once')
  assert.equal(backend.textures.has('all'), false, 'the id is released')

  backend.destroyTexture('src')
  backend.destroyTexture('src')
  assert.deepEqual(deletedTextures, [ownedHandle], 'owned handle deleted once')

  // A later backend destroy() must not resurrect the freed records.
  backend.destroy()
  assert.equal(targetDisposals, 1)
  assert.deepEqual(deletedRenderbuffers, [depthBuffer])
  assert.deepEqual(deletedTextures, [ownedHandle])
})
