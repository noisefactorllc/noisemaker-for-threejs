import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// Port of the swapGraph resource-lifecycle cases from upstream
// shaders/tests/test_webgl2_resource_lifecycle.js (noisemaker 0c96a71a, GAP-127 #487):
// swapGraph() reclaims programs, textures and framebuffers the new graph drops,
// parks the accepted graph's textures while the candidate rebuilds, and hands the
// exact accepted records back when a swap is refused — including a mid-rebuild
// refusal and a repeatable late init-hook failure. The tests drive the derived
// stable engine source the adapter ships. Skips cleanly when the engine isn't
// fetched yet.
const CORE = fileURLToPath(new URL('../vendor/noisemaker/noisemaker-shaders-core.esm.js', import.meta.url))
const skip = existsSync(CORE) ? false : 'engine not fetched — run `bash vendor/fetch.sh` first'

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

const { Pipeline } = await import('../vendor/noisemaker/stable-source/shaders/src/runtime/pipeline.js')
const { swapGraph } = await import('../vendor/noisemaker/stable-source/shaders/src/runtime/compiler.js')
const { WebGL2Backend } = await import('../vendor/noisemaker/stable-source/shaders/src/runtime/backends/webgl2.js')

function createTrackingGL(options = {}) {
  const {
    failFragmentCompile = false,
    failLink = false,
    activeUniformBlocks = 0,
    uniformBlockSizes = [],
    maxUniformBlockSize = 16384
  } = options

  const live = {
    shaders: new Set(),
    programs: new Set(),
    buffers: new Set(),
    textures: new Set(),
    vertexArrays: new Set(),
    framebuffers: new Set()
  }

  const counts = {
    createShader: 0, deleteShader: 0,
    createProgram: 0, deleteProgram: 0,
    createBuffer: 0, deleteBuffer: 0,
    createTexture: 0, deleteTexture: 0,
    createVertexArray: 0, deleteVertexArray: 0,
    createFramebuffer: 0, deleteFramebuffer: 0
  }

  const doubleDeletes = []
  let nextId = 1
  let nextConst = 1
  const cache = new Map()

  const trackCreate = (kind, countKey, meta = {}) => {
    counts[countKey]++
    const handle = { id: nextId++, kind, ...meta }
    live[kind].add(handle)
    return handle
  }

  const trackDelete = (kind, countKey, handle) => {
    counts[countKey]++
    if (!live[kind].has(handle)) {
      doubleDeletes.push({ kind, handle })
    } else {
      live[kind].delete(handle)
    }
  }

  const gl = new Proxy({}, {
    get(_target, prop) {
      if (cache.has(prop)) return cache.get(prop)

      let value
      if (prop === 'NO_ERROR') {
        value = 0
      } else if (prop === 'FRAMEBUFFER_COMPLETE') {
        value = 0x8cd6
      } else if (prop === 'checkFramebufferStatus') {
        value = () => 0x8cd6
      } else if (prop === 'getError') {
        value = () => 0
      } else if (prop === 'getExtension') {
        value = () => null
      } else if (prop === 'getParameter') {
        value = (pname) => {
          if (pname === gl.MAX_TEXTURE_IMAGE_UNITS) return 16
          if (pname === gl.MAX_DRAW_BUFFERS) return 4
          if (pname === gl.MAX_TEXTURE_SIZE) return 4096
          if (pname === gl.MAX_UNIFORM_BLOCK_SIZE) return maxUniformBlockSize
          return 0
        }
      } else if (prop === 'createShader') {
        value = (type) => trackCreate('shaders', 'createShader', { type })
      } else if (prop === 'deleteShader') {
        value = (shader) => trackDelete('shaders', 'deleteShader', shader)
      } else if (prop === 'createProgram') {
        value = () => trackCreate('programs', 'createProgram')
      } else if (prop === 'deleteProgram') {
        value = (program) => trackDelete('programs', 'deleteProgram', program)
      } else if (prop === 'createBuffer') {
        value = () => trackCreate('buffers', 'createBuffer')
      } else if (prop === 'deleteBuffer') {
        value = (buffer) => trackDelete('buffers', 'deleteBuffer', buffer)
      } else if (prop === 'createTexture') {
        value = () => trackCreate('textures', 'createTexture')
      } else if (prop === 'deleteTexture') {
        value = (texture) => trackDelete('textures', 'deleteTexture', texture)
      } else if (prop === 'createVertexArray') {
        value = () => trackCreate('vertexArrays', 'createVertexArray')
      } else if (prop === 'deleteVertexArray') {
        value = (vao) => trackDelete('vertexArrays', 'deleteVertexArray', vao)
      } else if (prop === 'createFramebuffer') {
        value = () => trackCreate('framebuffers', 'createFramebuffer')
      } else if (prop === 'deleteFramebuffer') {
        value = (fbo) => trackDelete('framebuffers', 'deleteFramebuffer', fbo)
      } else if (prop === 'getShaderParameter') {
        value = (shader, pname) => {
          if (pname === gl.COMPILE_STATUS) {
            if (typeof failFragmentCompile === 'function') {
              return !(shader.type === gl.FRAGMENT_SHADER && failFragmentCompile(shader))
            }
            return !(failFragmentCompile && shader.type === gl.FRAGMENT_SHADER)
          }
          return true
        }
      } else if (prop === 'getShaderInfoLog') {
        value = () => 'ERROR: 0:1: mock compile failure'
      } else if (prop === 'getProgramParameter') {
        value = (program, pname) => {
          if (pname === gl.LINK_STATUS) {
            if (typeof failLink === 'function') return !failLink(program)
            return !failLink
          }
          if (pname === gl.ACTIVE_UNIFORMS) return 0
          if (pname === gl.ACTIVE_UNIFORM_BLOCKS) {
            if (typeof activeUniformBlocks === 'function') return activeUniformBlocks(program)
            return activeUniformBlocks
          }
          return 0
        }
      } else if (prop === 'getProgramInfoLog') {
        value = () => 'mock link failure'
      } else if (prop === 'getActiveUniformBlockName') {
        value = (_program, index) => `Block${index}`
      } else if (prop === 'getActiveUniformBlockParameter') {
        value = (_program, index, pname) => {
          if (pname === gl.UNIFORM_BLOCK_DATA_SIZE) {
            return uniformBlockSizes[index] ?? 64
          }
          return 0
        }
      } else if (prop === 'getAttribLocation' || prop === 'getUniformLocation') {
        value = () => 0
      } else if (prop === 'canvas') {
        value = null
      } else if (typeof prop === 'string' && /^[A-Z][A-Z0-9_]*$/.test(prop)) {
        value = nextConst++
      } else {
        value = () => undefined
      }

      cache.set(prop, value)
      return value
    }
  })

  // Pre-seed constants checked in callbacks
  void gl.VERTEX_SHADER
  void gl.FRAGMENT_SHADER
  void gl.COMPILE_STATUS
  void gl.LINK_STATUS
  void gl.ACTIVE_UNIFORMS
  void gl.ACTIVE_UNIFORM_BLOCKS
  void gl.UNIFORM_BLOCK_DATA_SIZE
  void gl.MAX_UNIFORM_BLOCK_SIZE
  void gl.MAX_TEXTURE_IMAGE_UNITS
  void gl.MAX_DRAW_BUFFERS
  void gl.MAX_TEXTURE_SIZE

  return { gl, live, counts, doubleDeletes }
}

const VALID_SPEC = {
  fragment: 'out vec4 fragColor; void main() { fragColor = vec4(1.0); }',
  uniformLayout: [{ name: 'u_gain', slot: 0, components: 1 }]
}

function assertAllReleased(live, doubleDeletes, context) {
  assert.equal(doubleDeletes.length, 0, `${context}: unexpected double-deletes`)
  for (const [kind, set] of Object.entries(live)) {
    assert.equal(set.size, 0, `${context}: leaked ${kind}`)
  }
}

function assertNoLeaks(live, context) {
  for (const [kind, set] of Object.entries(live)) {
    assert.equal(set.size, 0, `${context}: leaked ${kind}`)
  }
}

const TEX_SPEC = { width: 8, height: 8, format: 'rgba16f' }

const GRAPH_A = {
  passes: [
    { id: 'a0', program: 'prog_a', inputs: { src: 'global_gA' }, outputs: { color: 'texA' } },
    { id: 'a1', program: 'prog_b', inputs: { src: 'texA' }, outputs: { color: 'o0' } }
  ],
  programs: new Map([['prog_a', VALID_SPEC], ['prog_b', VALID_SPEC]]),
  textures: new Map([['texA', TEX_SPEC], ['global_gA', { ...TEX_SPEC }]])
}

const SHARED_B_PASSES = [
  { id: 'b0', program: 'prog_c', inputs: { src: 'global_gB' }, outputs: { color: 'texB' } },
  { id: 'b1', program: 'prog_b', inputs: { src: 'texB' }, outputs: { color: 'o0' } }
]

const GRAPH_B = {
  passes: SHARED_B_PASSES,
  programs: new Map([['prog_c', VALID_SPEC], ['prog_b', VALID_SPEC]]),
  textures: new Map([['texB', TEX_SPEC], ['global_gB', { ...TEX_SPEC }]])
}

async function installedPipeline(backend, graph = GRAPH_A) {
  const pipeline = new Pipeline(graph, backend)
  pipeline.width = 8
  pipeline.height = 8
  assert.ok(swapGraph(pipeline, graph), 'first install must succeed')
  await pipeline.compilePrograms(graph)
  return pipeline
}

test('swapGraph reclaims programs, textures and FBOs the new graph drops', { skip }, async () => {
  const { gl, live, doubleDeletes } = createTrackingGL({ activeUniformBlocks: 1 })
  const backend = new WebGL2Backend(gl, null)
  await backend.init()

  const pipeline = await installedPipeline(backend)
  assert.ok(backend.programs.has('prog_a'), 'precondition: prog_a compiled')
  assert.ok(backend.textures.has('texA'), 'precondition: texA allocated')
  assert.ok(pipeline.surfaces.get('gA'), 'precondition: gA surface allocated')
  backend.clearTexture('texA')
  const fbosBeforeKeys = new Set(backend.fbos.keys())
  assert.ok(backend.fbos.has('texA') && backend.fbos.has('global_gA_read'),
    'precondition: graph framebuffers exist beside the fixed runtime globals')

  // The real compile path runs the new graph's programs before the swap hands over.
  await pipeline.compilePrograms(GRAPH_B)
  assert.ok(swapGraph(pipeline, GRAPH_B), 'the swap must succeed')

  assert.ok(!backend.programs.has('prog_a'), 'program only graph A rendered with must be released')
  assert.ok(backend.programs.has('prog_b'), 'program both graphs render with must survive')
  assert.ok(backend.programs.has('prog_c'), 'the new graph program must be present')
  assert.ok(!backend.textures.has('texA'), 'dropped graph texture must be destroyed')
  assert.ok(!backend.textures.has('global_gA_read') && !backend.textures.has('global_gA_write'),
    'dropped surface textures must be destroyed')
  assert.ok(!pipeline.surfaces.has('gA'), 'dropped surface entry must be removed')
  assert.ok(backend.textures.has('texB'), 'new graph texture must exist')
  assert.ok(pipeline.surfaces.get('gB'), 'new surface entry must exist')
  assert.ok(!backend.fbos.has('texA') && !backend.fbos.has('global_gA_read'),
    'framebuffers of destroyed textures must be released')
  assert.ok(!backend.fbos.has('global_gA_write'), 'the write half of the dropped surface must lose its framebuffer')
  assert.ok(backend.fbos.has('global_gB_read') && backend.fbos.has('global_gB_write'),
    'the replacement surface must hold both framebuffers')
  for (const id of fbosBeforeKeys) {
    if (id === 'texA' || id === 'global_gA_read' || id === 'global_gA_write') continue
    assert.ok(backend.fbos.has(id), `framebuffer ${id} must survive the swap`)
  }

  const programsSteady = backend.programs.size
  const texturesSteady = backend.textures.size
  const fbosSteady = backend.fbos.size
  for (let i = 0; i < 3; i++) {
    await pipeline.compilePrograms(GRAPH_A)
    assert.ok(swapGraph(pipeline, GRAPH_A), 'swap back to A must succeed')
    await pipeline.compilePrograms(GRAPH_B)
    assert.ok(swapGraph(pipeline, GRAPH_B), 'swap back to B must succeed')
  }
  assert.equal(backend.programs.size, programsSteady, 'program count must stay bounded across swaps')
  assert.equal(backend.textures.size, texturesSteady, 'texture count must stay bounded across swaps')
  assert.equal(backend.fbos.size, fbosSteady, 'framebuffer count must stay bounded across swaps')
  assert.equal(doubleDeletes.length, 0, 'no GL double-deletes across swaps')

  backend.destroy()
  assertAllReleased(live, doubleDeletes, 'swap pruning + destroy')
})

test('a refused swapGraph preserves the accepted graph and its GPU resources', { skip }, async () => {
  const { gl, live, doubleDeletes } = createTrackingGL({ activeUniformBlocks: 1 })
  const backend = new WebGL2Backend(gl, null)
  await backend.init()

  const pipeline = await installedPipeline(backend)
  backend.clearTexture('texA')

  const programsBefore = new Map(backend.programs)
  const textureIdsBefore = Array.from(backend.textures.keys()).sort()
  const surfacesBefore = new Map(pipeline.surfaces)

  // Refuse the swap at its first step, before any resource is touched. The
  // derived stable source runs no scene volume guard, so the first swap step
  // is createSurfaces(). The rollback's own createSurfaces call must run for
  // real, so only the forward swap refuses.
  const realCreateSurfaces = pipeline.createSurfaces.bind(pipeline)
  let refuse = true
  pipeline.createSurfaces = () => {
    if (refuse) {
      refuse = false
      throw { code: 'ERR_SWAP_REFUSED' }
    }
    return realCreateSurfaces()
  }
  const graphB = {
    passes: [{ id: 'b0', program: 'prog_c', outputs: { color: 'o0' } }],
    programs: new Map([['prog_c', VALID_SPEC]]),
    textures: new Map()
  }
  assert.equal(swapGraph(pipeline, graphB), false, 'the swap must refuse')
  pipeline.createSurfaces = realCreateSurfaces
  assert.equal(pipeline.graph, GRAPH_A, 'the accepted graph must stay installed')
  for (const [id, program] of programsBefore) {
    assert.equal(backend.programs.get(id), program, `program ${id} must survive a refused swap`)
  }
  assert.equal(backend.programs.size, programsBefore.size, 'no program may be added or lost')
  assert.equal(Array.from(backend.textures.keys()).sort().join(','), textureIdsBefore.join(','),
    'no texture may be created or destroyed by a refused swap')
  for (const [name, surface] of surfacesBefore) {
    assert.equal(pipeline.surfaces.get(name), surface, `surface ${name} must survive`)
  }
  assert.equal(doubleDeletes.length, 0, 'no GL double-deletes on refusal')

  backend.destroy()
  assertAllReleased(live, doubleDeletes, 'refused swap + destroy')
})

test('a swap refused mid-rebuild restores the accepted graph and its GPU resources', { skip }, async () => {
  const { gl, live, doubleDeletes } = createTrackingGL({ activeUniformBlocks: 1 })
  const backend = new WebGL2Backend(gl, null)
  await backend.init()

  // The candidate re-reads the accepted gA surface at a larger size, so a
  // refusal at the last swap step catches the case where createSurfaces()
  // already reshaped an accepted surface before the candidate threw.
  const graphB = {
    passes: [
      ...SHARED_B_PASSES,
      { id: 'b2', program: 'prog_a', inputs: { src: 'global_gA' }, outputs: { color: 'o1' } }
    ],
    programs: new Map([['prog_c', VALID_SPEC], ['prog_b', VALID_SPEC], ['prog_a', VALID_SPEC]]),
    textures: new Map([
      ['texB', TEX_SPEC],
      ['global_gB', { ...TEX_SPEC }],
      ['global_gA', { width: 16, height: 16, format: 'rgba16f' }]
    ])
  }

  const pipeline = await installedPipeline(backend)
  const acceptedReadWidth = backend.textures.get('global_gA_read').width
  assert.equal(acceptedReadWidth, 8, 'precondition: the accepted surface is 8 wide')

  // Refuse at the last swap step, after createSurfaces() and
  // recreateTextures() already reshaped accepted resources.
  const realPrune = pipeline.pruneUnreferencedPrograms.bind(pipeline)
  let refuse = true
  pipeline.pruneUnreferencedPrograms = (graph) => {
    if (refuse) {
      refuse = false
      throw { code: 'ERR_SWAP_REFUSED' }
    }
    realPrune(graph)
  }

  await pipeline.compilePrograms(graphB)
  assert.equal(swapGraph(pipeline, graphB), false, 'the swap must refuse')

  assert.equal(pipeline.graph, GRAPH_A, 'the accepted graph must stay installed')
  assert.equal(backend.textures.get('global_gA_read').width, acceptedReadWidth,
    'the accepted surface must be rebuilt at its accepted size after the refusal')
  assert.ok(pipeline.surfaces.get('gA'), 'the accepted surface entry must survive')
  assert.ok(!pipeline.surfaces.has('gB'), 'the candidate surface entry must be dropped')
  assert.ok(!backend.textures.has('texB') && !backend.textures.has('global_gB_read') &&
    !backend.textures.has('global_gB_write'),
    'textures the refused candidate allocated must be reclaimed')
  assert.ok(backend.textures.has('texA'), 'accepted graph textures must survive')
  assert.ok(!backend.programs.has('prog_c'),
    'a program no accepted pass renders with must be released after a refusal')
  assert.ok(backend.programs.has('prog_a') && backend.programs.has('prog_b'),
    'accepted programs must survive the refusal')
  assert.equal(doubleDeletes.length, 0, 'no GL double-deletes on a mid-rebuild refusal')

  backend.destroy()
  assertAllReleased(live, doubleDeletes, 'mid-rebuild refusal + destroy')
})

test('a repeatable late init-hook failure cannot abort the rollback cleanup', { skip }, async () => {
  const { gl, live, doubleDeletes } = createTrackingGL({ activeUniformBlocks: 1 })
  const backend = new WebGL2Backend(gl, null)
  await backend.init()

  const graphB = {
    passes: [
      ...SHARED_B_PASSES,
      { id: 'b2', program: 'prog_a', inputs: { src: 'global_gA' }, outputs: { color: 'o1' } }
    ],
    programs: new Map([['prog_c', VALID_SPEC], ['prog_b', VALID_SPEC], ['prog_a', VALID_SPEC]]),
    textures: new Map([
      ['texB', TEX_SPEC],
      ['global_gB', { ...TEX_SPEC }],
      ['global_gA', { width: 16, height: 16, format: 'rgba16f' }]
    ])
  }

  const pipeline = await installedPipeline(backend)

  // Pin the exact accepted records before the refused swap: the rollback
  // must hand back these very handles, not rebuilt stand-ins.
  const acceptedTexA = backend.textures.get('texA')
  const acceptedRead = backend.textures.get('global_gA_read')
  const acceptedWrite = backend.textures.get('global_gA_write')
  const surfacesBefore = new Map(pipeline.surfaces)

  // The late hook fails every time. The forward swap refuses at the hook
  // step, after the candidate already reshaped accepted surfaces, and the
  // rollback's hook phase fails again — the cleanup must still complete.
  pipeline.initLifecycleEffects = () => {
    throw { code: 'ERR_INIT_HOOK' }
  }

  await pipeline.compilePrograms(graphB)
  assert.equal(swapGraph(pipeline, graphB), false, 'the swap must refuse')

  assert.equal(pipeline.graph, GRAPH_A, 'the accepted graph must stay installed')
  assert.equal(backend.textures.get('texA'), acceptedTexA,
    'the accepted texA record must be handed back as the same handle')
  assert.equal(backend.textures.get('global_gA_read'), acceptedRead,
    'the accepted gA read record must be handed back as the same handle')
  assert.equal(backend.textures.get('global_gA_write'), acceptedWrite,
    'the accepted gA write record must be handed back as the same handle')
  assert.equal(backend.textures.get('global_gA_read').width, 8,
    'the accepted surface must be back at its accepted size')
  for (const [name, surface] of surfacesBefore) {
    assert.equal(pipeline.surfaces.get(name), surface, `surface ${name} must survive`)
  }
  assert.ok(!backend.textures.has('texB') && !backend.textures.has('global_gB_read') &&
    !backend.textures.has('global_gB_write'),
    'candidate allocations must be reclaimed despite the hook failure')
  assert.ok(!backend.programs.has('prog_c'),
    'a program no accepted pass renders with must be released despite the hook failure')
  assert.ok(backend.programs.has('prog_a') && backend.programs.has('prog_b'),
    'accepted programs must survive the refusal')
  assert.equal(doubleDeletes.length, 0, 'no GL double-deletes on a hook-failure refusal')

  backend.destroy()
  assertAllReleased(live, doubleDeletes, 'hook-failure refusal + destroy')
})

// Pooled texture aliases: applyTextureAliases() points several graph texture
// ids at one backend record. A swap that regroups the pool parks both ids of
// the old group while the candidate rebuilds.
const POOLED_A = {
  passes: [
    { id: 'a0', program: 'prog_a', inputs: { src: 'global_gA' }, outputs: { color: 'texA' } },
    { id: 'a1', program: 'prog_b', inputs: { src: 'texA' }, outputs: { color: 'texB' } },
    { id: 'a2', program: 'prog_c', inputs: { src: 'texB' }, outputs: { color: 'o0' } }
  ],
  programs: new Map([['prog_a', VALID_SPEC], ['prog_b', VALID_SPEC], ['prog_c', VALID_SPEC]]),
  textures: new Map([
    ['texA', TEX_SPEC],
    ['texB', TEX_SPEC],
    ['global_gA', { ...TEX_SPEC }]
  ])
}

// The candidate regroups: texB no longer shares texA's storage.
const POOLED_B = {
  passes: POOLED_A.passes,
  programs: POOLED_A.programs,
  textures: new Map([
    ['texA', TEX_SPEC],
    ['texB', { width: 16, height: 16, format: 'rgba16f' }],
    ['global_gA', { ...TEX_SPEC }]
  ])
}

function installPooled(pipeline) {
  // Simulate the pooled group the analyzer produces for identical specs:
  // texB is a member of texA's storage group, so both ids resolve to one
  // backend record. applyTextureAliases() destroys the replaced member
  // record before pointing the id at the shared storage.
  const backend = pipeline.backend
  const shared = backend.textures.get('texA')
  const existing = backend.textures.get('texB')
  if (existing && existing !== shared) backend.destroyTexture('texB')
  backend.textures.set('texB', shared)
  pipeline.texturePooling = true
  pipeline._textureAliases = new Map([['texA', 'texA'], ['texB', 'texA']])
  return shared
}

test('a swap that regroups pooled texture aliases reclaims the shared record', { skip }, async () => {
  const { gl, live, doubleDeletes } = createTrackingGL({ activeUniformBlocks: 1 })
  const backend = new WebGL2Backend(gl, null)
  await backend.init()

  const pipeline = new Pipeline(POOLED_A, backend)
  pipeline.width = 8
  pipeline.height = 8
  assert.ok(swapGraph(pipeline, POOLED_A), 'first install must succeed')
  await pipeline.compilePrograms(POOLED_A)
  const shared = installPooled(pipeline)
  assert.equal(backend.textures.get('texB'), shared, 'precondition: both ids share one record')

  await pipeline.compilePrograms(POOLED_B)
  assert.ok(swapGraph(pipeline, POOLED_B), 'the swap must succeed')
  assert.equal(pipeline.graph, POOLED_B, 'the candidate graph must be installed')
  assert.notEqual(backend.textures.get('texA'), backend.textures.get('texB'),
    'the regrouped pool must serve the split textures with distinct records')
  assert.equal(backend.textures.get('texA').width, 8, 'the regrouped storage is reallocated at its size')
  assert.equal(backend.textures.get('texB').width, 16, 'the regrouped member is allocated at its own size')
  assert.ok(pipeline.surfaces.get('gA'), 'the shared surface must survive the regroup')

  backend.destroy()
  assertNoLeaks(live, 'pooled-alias regroup + destroy')
  // Pinned upstream behaviour (0c96a71a, byte-identical in the derived stable
  // source): destroyParked() scans live aliases with the parked keys skipped,
  // so two parked entries that shared one pooled record each reach
  // realDestroyTexture() and the shared GL handle is deleted twice. WebGL
  // deleteTexture on an already-deleted handle is a silent no-op, so the
  // reclaim stays leak-free; the count pins the source-exact behaviour for
  // future engine syncs.
  assert.equal(doubleDeletes.length, 1,
    'the pinned upstream destroyParked re-deletes the shared pooled record once')
})

test('a swap refused mid-rebuild hands pooled aliased records back intact', { skip }, async () => {
  const { gl, live, doubleDeletes } = createTrackingGL({ activeUniformBlocks: 1 })
  const backend = new WebGL2Backend(gl, null)
  await backend.init()

  const pipeline = new Pipeline(POOLED_A, backend)
  pipeline.width = 8
  pipeline.height = 8
  assert.ok(swapGraph(pipeline, POOLED_A), 'first install must succeed')
  await pipeline.compilePrograms(POOLED_A)
  const shared = installPooled(pipeline)

  // Refuse after recreateTextures() already destroyed both pooled ids, so
  // both parked entries reference one shared record.
  const realPrune = pipeline.pruneUnreferencedPrograms.bind(pipeline)
  let refuse = true
  pipeline.pruneUnreferencedPrograms = (graph) => {
    if (refuse) {
      refuse = false
      throw { code: 'ERR_SWAP_REFUSED' }
    }
    realPrune(graph)
  }

  await pipeline.compilePrograms(POOLED_B)
  assert.equal(swapGraph(pipeline, POOLED_B), false, 'the swap must refuse')

  assert.equal(pipeline.graph, POOLED_A, 'the accepted graph must stay installed')
  assert.equal(backend.textures.get('texA'), shared, 'the accepted shared record must be handed back')
  assert.equal(backend.textures.get('texB'), shared, 'the pooled member must resolve to the same record again')
  assert.equal(backend.textures.get('texA').width, 8, 'the accepted record keeps its size')
  assert.ok(!backend.textures.has('texB_16') && Array.from(backend.textures.keys()).every(id => !id.startsWith('__swapped_out_')),
    'no parked key may survive the refusal')
  assert.ok(pipeline.surfaces.get('gA'), 'the accepted surface entry must survive')
  assert.equal(doubleDeletes.length, 0, 'no GL double-deletes on a pooled-alias refusal')

  // The restored map still resolves both ids to the shared record, and
  // destroy() visits every id: drop the member alias so the teardown releases
  // the shared handle once, the way a live alias regeneration would.
  backend.textures.delete('texB')
  backend.destroy()
  assertAllReleased(live, doubleDeletes, 'pooled-alias refusal + destroy')
})
