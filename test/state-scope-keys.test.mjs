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
const { NoisemakerCanvas } = await import('../src/integration/canvas.js')
const { NoisemakerTexture } = await import('../src/integration/texture.js')
const { NoisemakerPass } = await import('../src/integration/pass.js')

function makeMockRenderer() {
  const propsMap = new WeakMap()
  const gl = {
    getParameter() { return 0 },
    getError() { return 0 },
    deleteTexture() {},
    deleteBuffer() {},
    deleteRenderbuffer() {},
  }
  return {
    autoClear: false,
    getContext() { return gl },
    properties: {
      get(obj) {
        let p = propsMap.get(obj)
        if (!p) { p = {}; propsMap.set(obj, p) }
        return p
      },
    },
    compile() {},
    setRenderTarget() {},
    setClearColor() {},
    clear() {},
    render() {},
    resetState() {},
    dispose() {},
  }
}

test('resolveInputTexture and resolveMeshTexInfo strip both _chain_N and _id_<identity>@<op> suffixes', () => {
  const backend = new ThreeBackend(makeMockRenderer())
  const meshTex = new THREE.Texture()
  backend.textures.set('global_mesh0_positions', { texture: meshTex, width: 16, height: 8, external: true })

  // Legacy chain-scoped lookup still works
  assert.equal(backend.resolveInputTexture('global_mesh0_positions_chain_0', {}), meshTex)
  assert.equal(backend.resolveMeshTexInfo('global_mesh0_positions_chain_0', {})?.width, 16)

  // Element-id scoped lookup (with `/`, `'`, `@`, `.` characters) falls back to unscoped upload
  const scopedId = "global_mesh0_positions_id_part/hero'1@render.meshLoader"
  assert.equal(backend.resolveInputTexture(scopedId, {}), meshTex)
  assert.equal(backend.resolveMeshTexInfo(scopedId, {})?.width, 16)

  // Scoped state textures with coincidental prefixes remain isolated when registered explicitly
  const ownTex = new THREE.Texture()
  backend.textures.set('global_state_id_ca2d@synth.cellularAutomata', { texture: ownTex, width: 64, height: 64 })
  assert.equal(backend.resolveInputTexture('global_state_id_ca2d@synth.cellularAutomata', {}), ownTex)
  assert.equal(backend.resolveInputTexture('global_state_id_ca3d@synth3d.cellularAutomata3d', {}), null)
})

test('ThreeBackend.moveTexture moves external media records and updates mediaTopDown for _id_ keys', () => {
  const backend = new ThreeBackend(makeMockRenderer())
  const srcTex = new THREE.Texture()

  backend.setExternalTexture('imageTex_step_0', srcTex, 32, 24)
  assert.equal(backend.textures.get('imageTex_step_0')?.mediaTopDown, true)

  const idKey = 'id_hero@synth.media_imageTex'
  assert.equal(backend.moveTexture('imageTex_step_0', idKey), true)
  assert.equal(backend.textures.has('imageTex_step_0'), false)
  assert.equal(backend.textures.get(idKey)?.texture, srcTex)
  assert.equal(backend.textures.get(idKey)?.mediaTopDown, true)

  // Direct setExternalTexture on an _id_-keyed media input also marks mediaTopDown
  const srcTex2 = new THREE.Texture()
  const idKey2 = "id_part/cam'1@synth.media_imageTex"
  backend.setExternalTexture(idKey2, srcTex2, 64, 48)
  assert.equal(backend.textures.get(idKey2)?.mediaTopDown, true)

  // Moving to a non-media key clears mediaTopDown and returns false on missing/same key
  assert.equal(backend.moveTexture(idKey, 'customTex'), true)
  assert.equal(backend.textures.get('customTex')?.mediaTopDown, false)
  assert.equal(backend.moveTexture('missingKey', 'otherKey'), false)
  assert.equal(backend.moveTexture('customTex', 'customTex'), false)
})

test('resolvePointCount resolves scoped global_xyz textures stored in backend.textures', () => {
  const backend = new ThreeBackend(makeMockRenderer())
  const scopedXyz = 'global_xyz_id_emit@render.pointsEmit'
  backend.textures.set(scopedXyz, { texture: new THREE.Texture(), width: 32, height: 16 })

  const count = backend.resolvePointCount(
    { count: 'input', inputs: { xyzTex: scopedXyz } },
    { surfaces: {}, screenWidth: 256, screenHeight: 256 },
  )
  assert.equal(count, 32 * 16)
})

test('NoisemakerPass.detectSourceIds detects both _step_N and _id_-keyed media inputs and graph.mediaSteps', () => {
  const graph = {
    mediaSteps: [
      { stepIndex: 0, textureId: 'id_hero@synth.media_imageTex' },
    ],
    passes: [
      { inputs: { tex: 'imageTex_step_2', other: 'o0' } },
      { inputs: { tex: "id_part/sub'1@synth.media_imageTex" } },
    ],
  }
  const ids = NoisemakerPass.detectSourceIds(graph)
  assert.deepEqual(ids.sort(), [
    'id_hero@synth.media_imageTex',
    "id_part/sub'1@synth.media_imageTex",
    'imageTex_step_2',
  ])
})

test('NoisemakerCanvas, NoisemakerTexture, and NoisemakerPass expose keyOf, stateKeysOf, and moveState', () => {
  const movedCalls = []
  const fakePipeline = {
    graph: {
      elementKeys: {
        hero: {
          op: 'synth.cellularAutomata',
          key: 'id_hero@synth.cellularAutomata',
          state: { global_state: 'global_state_id_hero@synth.cellularAutomata' },
        },
      },
      stepStateKeys: {
        0: {
          op: 'synth.cellularAutomata',
          state: { global_state: 'global_state_id_hero@synth.cellularAutomata' },
        },
      },
    },
    moveState(fromKey, toKey) {
      movedCalls.push([fromKey, toKey])
      return true
    },
  }

  for (const HostClass of [NoisemakerCanvas, NoisemakerTexture, NoisemakerPass]) {
    const host = Object.create(HostClass.prototype)
    host.pipeline = null
    assert.equal(host.keyOf('hero', 'global_state'), null)
    assert.equal(host.stateKeysOf(0), null)
    assert.equal(host.moveState('a', 'b'), false)

    host.pipeline = fakePipeline
    assert.equal(host.keyOf('hero', 'global_state'), 'global_state_id_hero@synth.cellularAutomata')
    assert.equal(host.keyOf('hero', 'missing'), null)
    assert.equal(host.keyOf('unknown', 'global_state'), null)
    assert.deepEqual(host.stateKeysOf(0), { global_state: 'global_state_id_hero@synth.cellularAutomata' })
    assert.equal(host.stateKeysOf(9), null)
    assert.equal(host.moveState('fromKey', 'toKey'), true)
  }
  assert.equal(movedCalls.length, 3)
})
