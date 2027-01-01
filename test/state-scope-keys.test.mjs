import assert from 'node:assert/strict'
import test from 'node:test'
import { installOfflineEngine } from './support/offline-engine.mjs'

// Resolve hooks must exist before `three` and the backend are imported; ESM hoists
// static imports above this call, so both are imported dynamically instead. A
// checkout with the real peer installed reports three: 'installed' and every
// assertion below then runs against the installed package.
const selection = installOfflineEngine()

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

test('the three under test is the one this checkout resolved, and textures stay distinguishable', () => {
  assert.ok(
    selection.three === 'installed' || selection.three === 'stub',
    `unexpected three selection: ${selection.three}`,
  )
  assert.ok(
    selection.engine === 'vendor' || selection.engine === 'export-kit',
    `unexpected engine selection: ${selection.engine}`,
  )

  // Whichever three resolved, every texture instance carries its own identity —
  // the backend keys state and media records by it, so a duplicated identity would
  // make two distinct state textures collapse before any key lookup happens.
  const first = new THREE.Texture()
  const second = new THREE.Texture()
  assert.equal(typeof first.uuid, 'string')
  assert.notEqual(first.uuid, second.uuid)

  if (selection.three === 'installed') {
    assert.equal(typeof THREE.REVISION, 'string', 'the installed peer reports its revision')
  } else {
    assert.equal(THREE.REVISION, undefined, 'the offline stand-in carries no revision')
  }
})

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

// --- scope keys from real compiles -------------------------------------------
// The keys above are hand-written records; these come from the shipped engine, so a
// compiler that collapsed two chains onto one key would show up here rather than
// only in the host accessors. The compile fixture is the committed export-kit bundle,
// which is present in every checkout; only the `three` peer varies with the
// installation, and the assertions below run identically against either.
const { bootCore, finalizeEnums, registerEffectInstance } = await import('../src/effects/register-effect.js')

let kit = null
async function bootKit() {
  if (kit) return kit
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [['synth', 'noise'], ['filter', 'feedback'], ['render', 'pointsEmit']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  kit = core
  return kit
}

const compileOf = async lines => (await bootKit()).compileGraph(
  ['search synth, filter, render', ...lines, 'render(o0)'].join('\n'),
)
// State of every compiled step of one effect, in compile order.
const selfTexOf = (graph, op) => Object.values(graph.stepStateKeys)
  .filter(entry => entry.op === op)
  .map(entry => entry.state._selfTex)
// Every compiled step of one effect as [stepIndex, state texture key].
const stepKeysOf = (graph, op) => Object.entries(graph.stepStateKeys)
  .filter(([, entry]) => entry.op === op)
  .map(([stepIndex, entry]) => [Number(stepIndex), entry.state._selfTex])

test('repeated and branched chains compile to distinct state keys, not one shared texture', async () => {
  const single = await compileOf(['noise().feedback().write(o0)'])
  assert.deepEqual(selfTexOf(single, 'filter.feedback'), ['node_1__selfTex'], 'one use, one key')

  // Two chains written out one after another: the second must not inherit the first.
  const repeated = await compileOf([
    'noise().feedback().write(o0)',
    'noise().feedback().write(o1)',
  ])
  const repeatedKeys = selfTexOf(repeated, 'filter.feedback')
  assert.equal(repeatedKeys.length, 2)
  assert.equal(new Set(repeatedKeys).size, 2, `repeated chains share a key: ${repeatedKeys}`)
  assert.notDeepEqual(repeatedKeys, selfTexOf(single, 'filter.feedback'), 'the repeat adds its own key')
  assert.equal(repeated.elementKeys, undefined, 'unlabelled chains register no element')
  // Each key is scoped to the step that owns it, so the two never alias.
  assert.deepEqual(stepKeysOf(repeated, 'filter.feedback'), [[1, 'node_1__selfTex'], [4, 'node_4__selfTex']])
  // Compiling the same program twice produces the same keys: the repeat is a stable
  // property of the program, not an artefact of a first compile leaking into a second.
  const repeatedAgain = await compileOf([
    'noise().feedback().write(o0)',
    'noise().feedback().write(o1)',
  ])
  assert.deepEqual(selfTexOf(repeatedAgain, 'filter.feedback'), repeatedKeys, 'same program, same keys')

  // Three branches off one let-bound binding: same prefix `node_`, distinct identities.
  const branched = await compileOf([
    'let a = noise()',
    'a().feedback().write(o0)',
    'a().feedback().write(o1)',
    'a().feedback().write(o2)',
  ])
  const branchKeys = selfTexOf(branched, 'filter.feedback')
  assert.equal(branchKeys.length, 3)
  assert.equal(new Set(branchKeys).size, 3, `branches share a key: ${branchKeys}`)
  for (const key of branchKeys) assert.match(key, /^node_\d+__selfTex$/, `${key} is index-scoped`)
  // All three share the `node_` prefix, so only the index separates them: assert the
  // index of each key is the index of the step that declares it.
  assert.deepEqual(
    stepKeysOf(branched, 'filter.feedback'),
    [[1, 'node_1__selfTex'], [4, 'node_4__selfTex'], [7, 'node_7__selfTex']],
  )
  assert.equal(branched.elementKeys, undefined, 'branching alone registers no element')
})

test('same-prefix _id labels stay distinct, and an unlabelled sibling still falls back to the node key', async () => {
  // `hero` is a prefix of `hero_two`, so a prefix-matching scope would collide them.
  const graph = await compileOf([
    'noise().feedback(_id: "hero").write(o0)',
    'noise().feedback(_id: "hero_two").write(o1)',
  ])
  const hero = 'id_hero@filter.feedback__selfTex'
  const heroTwo = 'id_hero_two@filter.feedback__selfTex'
  assert.ok(heroTwo.startsWith('id_hero'), 'the labels share a prefix')
  assert.deepEqual(selfTexOf(graph, 'filter.feedback'), [hero, heroTwo])
  assert.notEqual(hero, heroTwo)
  assert.deepEqual(Object.keys(graph.elementKeys).sort(), ['hero', 'hero_two'])
  assert.equal(graph.elementKeys.hero_two.key, 'id_hero_two@filter.feedback')
  assert.equal(graph.elementKeys.hero.state._selfTex, hero, 'the element record names its own texture')
  assert.equal(graph.elementKeys.hero_two.state._selfTex, heroTwo)

  // One labelled branch and one plain branch in the same program: the plain one keeps
  // the node fallback instead of borrowing the label's texture.
  const mixed = await compileOf([
    'let a = noise()',
    'a().feedback().write(o0)',
    'a().feedback(_id: "hero").write(o1)',
  ])
  const mixedKeys = selfTexOf(mixed, 'filter.feedback')
  assert.deepEqual(mixedKeys, ['node_1__selfTex', hero])
  assert.deepEqual(Object.keys(mixed.elementKeys), ['hero'])
  assert.equal(new Set(mixedKeys).size, 2, 'fallback and labelled keys never merge')
  assert.deepEqual(stepKeysOf(mixed, 'filter.feedback'), [[1, 'node_1__selfTex'], [4, hero]])
})

test('compiled keys resolve to distinct backend textures, including the scoped fallback', async () => {
  const backend = new ThreeBackend(makeMockRenderer())
  const graph = await compileOf([
    'noise().feedback(_id: "hero").write(o0)',
    'noise().feedback(_id: "hero_two").write(o1)',
  ])
  const keys = selfTexOf(graph, 'filter.feedback')
  const allocated = keys.map(key => {
    const texture = new THREE.Texture()
    backend.textures.set(key, { texture, width: 64, height: 64 })
    return texture
  })
  assert.equal(new Set(allocated).size, 2)

  // Each compiled key binds to its own texture, and no prefix match crosses labels.
  assert.equal(backend.resolveInputTexture(keys[0], {}), allocated[0])
  assert.equal(backend.resolveInputTexture(keys[1], {}), allocated[1])
  assert.notEqual(backend.resolveInputTexture(keys[0], {}), backend.resolveInputTexture(keys[1], {}))
  assert.equal(backend.resolveMeshTexInfo(keys[1], {}).texture, allocated[1])
  assert.equal(backend.resolveMeshTexInfo(keys[0], {}).width, 64)

  // Same-prefix labels: with only `hero` registered, `hero_two` must resolve to nothing
  // rather than to `hero`'s texture.
  const prefixProbe = new ThreeBackend(makeMockRenderer())
  const onlyHero = new THREE.Texture()
  prefixProbe.textures.set(keys[0], { texture: onlyHero, width: 64, height: 64 })
  assert.equal(prefixProbe.resolveInputTexture(keys[0], {}), onlyHero)
  assert.equal(prefixProbe.resolveInputTexture(keys[1], {}), null, 'a longer label must not match a shorter one')
  assert.equal(prefixProbe.resolveMeshTexInfo(keys[1], {}), null, 'and must not borrow its size either')

  // Branched chains: every compiled node key resolves, and they are pairwise distinct.
  const branched = await compileOf([
    'let a = noise()',
    'a().feedback().write(o0)',
    'a().feedback().write(o1)',
    'a().feedback().write(o2)',
  ])
  const branchKeys = selfTexOf(branched, 'filter.feedback')
  const branchTextures = branchKeys.map((key, i) => {
    const texture = new THREE.Texture()
    backend.textures.set(key, { texture, width: 32 + i, height: 32 })
    return texture
  })
  assert.deepEqual(branchKeys.map(key => backend.resolveInputTexture(key, {})), branchTextures)
  assert.equal(new Set(branchTextures).size, 3)
  // Sizes stay attached to their own key, so a collapsed scope would show as a wrong width.
  assert.deepEqual(
    branchKeys.map(key => backend.resolveMeshTexInfo(key, {}).width),
    [32, 33, 34],
  )

  // Fallback: a scoped id with no record of its own reaches the unscoped upload, while a
  // genuinely unknown global surface resolves to nothing.
  const uploaded = new THREE.Texture()
  backend.textures.set('global_xyz', { texture: uploaded, width: 8, height: 8 })
  assert.equal(backend.resolveInputTexture('global_xyz_id_hero@filter.feedback__selfTex', {}), uploaded)
  assert.equal(backend.resolveInputTexture('global_xyz_chain_3', {}), uploaded, 'chain suffix strips too')
  assert.equal(backend.resolveMeshTexInfo('global_xyz_chain_3', {})?.width, 8)
  assert.equal(backend.resolveInputTexture('global_absent_chain_3', {}), null)
  assert.equal(backend.resolveMeshTexInfo('global_absent_chain_3', {}), null)
  assert.equal(backend.resolveInputTexture('global_absent_id_hero@filter.feedback__selfTex', {}), null)
})
