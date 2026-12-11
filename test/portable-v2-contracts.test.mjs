import assert from 'node:assert/strict'
import test from 'node:test'
import { registerEffectInstance, registerPortableEffect } from '../src/effects/register-effect.js'

function makeMockCore(overrides = {}) {
  const effects = new Map()
  const ops = new Map()
  const starters = new Set()
  const enums = []
  class MockEffect {
    constructor(spec) {
      Object.assign(this, spec)
    }
  }
  return {
    effects,
    ops,
    starters,
    enums,
    Effect: MockEffect,
    registerEffect(key, inst) { effects.set(key, inst) },
    unregisterEffect(key) { effects.delete(key) },
    getEffect(key) { return effects.get(key) },
    registerOp(key, op) { ops.set(key, op) },
    registerStarterOps(list) { for (const name of list || []) starters.add(name) },
    mergeIntoEnums(obj) { enums.push(obj) },
    isValidIdentifier(name) { return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) },
    lex(src) { return src },
    parse(src) {
      const m = /^search user\n([a-zA-Z_][a-zA-Z0-9_]*)\(\)$/.exec(src)
      return m ? { plans: [{ chain: [{ type: 'Call', name: m[1] }] }] } : { plans: [] }
    },
    ...overrides,
  }
}

function portableV2(func, overrides = {}) {
  return {
    format: 'noisemaker-portable-effect',
    version: 2,
    namespace: 'user',
    name: func,
    func,
    globals: {
      seed: { type: 'int', default: 1, inheritsSeed: true },
      tex: { type: 'surface', default: 'none', unset: 'black', ui: { category: 'input', control: 'surface' } },
      mode: { type: 'int', default: 0, displayOrder: ['b', 'a'], choices: { a: 0, b: 1 } },
    },
    tiling: 'exact',
    samplingRadius: 0,
    loopLevel: 'exact',
    cooperatingGroups: [{ group: 'particle', role: 'owner', resources: { global_xyz: 'write' } }],
    includes: ['shared/hash.glsl'],
    passes: {
      main: { program: 'main', inputs: {}, outputs: { fragColor: 'outputTex' } },
    },
    shaders: {
      main: { glsl: '#version 300 es\nvoid main() {}' },
    },
    ...overrides,
  }
}

test('registerPortableEffect refuses unsupported Portable format and version fail-closed', async () => {
  const core = makeMockCore()
  await assert.rejects(
    () => registerPortableEffect(core, portableV2('futureV3', { version: 3 })),
    /Portable.*version/i,
  )
  assert.equal(core.getEffect('user.futureV3'), undefined)

  await assert.rejects(
    () => registerPortableEffect(core, portableV2('wrongFmt', { format: 'other-format', version: 2 })),
    /Portable.*format/i,
  )
  assert.equal(core.getEffect('user.wrongFmt'), undefined)

  await assert.rejects(
    () => registerPortableEffect(core, portableV2('legacyV1', { version: 1 })),
    /Portable.*version/i,
  )
  assert.equal(core.getEffect('user.legacyV1'), undefined)
})

test('registerPortableEffect accepts Portable v2 object-keyed passes and preserves definition metadata', async () => {
  const core = makeMockCore()
  const def = portableV2('portableV2Effect', { outputTex3d: 'volOut', outputGeo: 'geoOut' })
  const effect = await registerPortableEffect(core, def)

  assert.equal(core.getEffect('user.portableV2Effect'), effect.instance)
  assert.equal(Array.isArray(effect.instance.passes), true)
  assert.equal(effect.instance.passes[0].name, 'main')
  assert.equal(effect.instance.tiling, 'exact')
  assert.equal(effect.instance.samplingRadius, 0)
  assert.equal(effect.instance.loopLevel, 'exact')
  assert.deepEqual(effect.instance.cooperatingGroups, def.cooperatingGroups)
  assert.deepEqual(effect.instance.includes, ['shared/hash.glsl'])
  assert.equal(effect.instance.outputTex3d, 'volOut')
  assert.equal(effect.instance.outputGeo, 'geoOut')

  const op = core.ops.get('user.portableV2Effect')
  const seedArg = op.args.find((a) => a.name === 'seed')
  const texArg = op.args.find((a) => a.name === 'tex')
  const modeArg = op.args.find((a) => a.name === 'mode')
  assert.equal(seedArg.inheritsSeed, true)
  assert.equal(texArg.unset, 'black')
  assert.deepEqual(texArg.ui, { category: 'input', control: 'surface' })
  assert.deepEqual(modeArg.displayOrder, ['b', 'a'])

  // Authoritative overlap (scalar + expression samplingRadius), none + tilingReason, and loopLevel="noise"
  await registerPortableEffect(core, portableV2('overlapExprEffect', {
    tiling: 'overlap',
    samplingRadius: { max: [{ px: 4, renderScale: true }, { param: 'mode', scale: 1.5, min: 0, max: 16 }] },
    loopLevel: 'noise',
  }))
  assert.equal(core.getEffect('user.overlapExprEffect').tiling, 'overlap')

  const noneDef = portableV2('tilingNoneEffect', { tiling: 'none', tilingReason: 'reads frame history' })
  delete noneDef.samplingRadius
  await registerPortableEffect(core, noneDef)
  assert.equal(core.getEffect('user.tilingNoneEffect').tiling, 'none')

  // Fallback admission rejects invalid tiling / samplingRadius / tilingReason / loopLevel fail-closed
  for (const badOverride of [
    { tiling: 'supported' },
    { tiling: 'overlap', samplingRadius: undefined },
    { tiling: 'overlap', samplingRadius: 1, tilingReason: 'forbidden' },
    { tiling: 'overlap', samplingRadius: -1 },
    { tiling: 'overlap', samplingRadius: {} },
    { tiling: 'overlap', samplingRadius: { param: 'missing' } },
    { tiling: 'overlap', samplingRadius: { max: [] } },
    { tiling: 'exact', samplingRadius: 2 },
    { tiling: 'exact', tilingReason: 'forbidden' },
    { tiling: 'none', samplingRadius: undefined },
    { tiling: 'none', tilingReason: 'stateful', samplingRadius: 1 },
    { loopLevel: 'frame' },
  ]) {
    const badDef = portableV2('badTilingProbe', badOverride)
    if (badOverride.samplingRadius === undefined && 'samplingRadius' in badOverride) delete badDef.samplingRadius
    await assert.rejects(() => registerPortableEffect(core, badDef))
  }
})

test('registerEffectInstance honors explicit starter flag, object-keyed passes, full pipeline inputs, and parameter metadata', async () => {
  const core = makeMockCore()
  const allChoices = {}

  await registerEffectInstance(core, 'synth', 'metaGen', {
    func: 'metaGen',
    starter: true,
    globals: {
      seedOffset: { type: 'int', default: 1, inheritsSeed: true },
      overlay: { type: 'surface', default: 'none', unset: 'black', ui: { category: 'input', control: 'surface' } },
      mode: { type: 'int', default: 0, displayOrder: ['two', 'one'], choices: { one: 0, two: 1 } },
    },
    passes: [{ program: 'main', inputs: { src: 'inputTex' }, outputs: { color: 'outputTex' } }],
  }, allChoices)

  assert.equal(core.starters.has('synth.metaGen'), true)
  const op = core.ops.get('synth.metaGen')
  assert.equal(op.args.find((a) => a.name === 'seedOffset').inheritsSeed, true)
  assert.equal(op.args.find((a) => a.name === 'overlay').unset, 'black')
  assert.deepEqual(op.args.find((a) => a.name === 'overlay').ui, { category: 'input', control: 'surface' })
  assert.deepEqual(op.args.find((a) => a.name === 'mode').displayOrder, ['two', 'one'])

  // Object-keyed Portable v2 passes in registerEffectInstance classify starters without throwing
  await registerEffectInstance(core, 'synth', 'mapGen', {
    func: 'mapGen',
    globals: {},
    passes: { main: { program: 'main', inputs: { prev: 'selfTex' }, outputs: { color: 'outputTex' } } },
  }, allChoices)
  assert.equal(core.starters.has('synth.mapGen'), true)

  await registerEffectInstance(core, 'filter', 'mapFilter', {
    func: 'mapFilter',
    globals: {},
    passes: { main: { program: 'main', inputs: { g: 'inputGeo' }, outputs: { color: 'outputTex' } } },
  }, allChoices)
  assert.equal(core.starters.has('filter.mapFilter'), false)

  // A particle/geometry consumer without explicit starter must NOT be classified as a starter
  await registerEffectInstance(core, 'points', 'flowTest', {
    func: 'flowTest',
    globals: {},
    passes: [{ program: 'main', inputs: { xyz: 'inputXyz' }, outputs: { color: 'outputTex' } }],
  }, allChoices)
  assert.equal(core.starters.has('points.flowTest'), false)

  // A catalog effect's starter: false does not stop pass inference, as in upstream
  // CanvasRenderer (mixer/channelCombine reads only its surface parameters).
  await registerEffectInstance(core, 'filter', 'declaredNonStarter', {
    func: 'declaredNonStarter',
    starter: false,
    globals: {},
    passes: [{ program: 'main', inputs: {}, outputs: { color: 'outputTex' } }],
  }, allChoices)
  assert.equal(core.starters.has('filter.declaredNonStarter'), true)
  await registerEffectInstance(core, 'filter', 'declaredNonStarterWithInput', {
    func: 'declaredNonStarterWithInput',
    starter: false,
    globals: {},
    passes: [{ program: 'main', inputs: { src: 'inputTex' }, outputs: { color: 'outputTex' } }],
  }, allChoices)
  assert.equal(core.starters.has('filter.declaredNonStarterWithInput'), false)

  // Private feedback resources (selfTex, feedback) are not incoming pipeline inputs:
  // admitted Portable v2 feedback-only generators remain starters unless starter: false is explicit.
  for (const [idx, texRef] of ['selfTex', 'feedback'].entries()) {
    const genName = `fbGen${idx}`
    await registerPortableEffect(core, portableV2(genName, {
      passes: { main: { program: 'main', inputs: { s: texRef }, outputs: { fragColor: 'outputTex' } } },
    }))
    assert.equal(core.starters.has(`user.${genName}`), true)

    const nonStarterName = `fbNonStarter${idx}`
    await registerPortableEffect(core, portableV2(nonStarterName, {
      starter: false,
      passes: { main: { program: 'main', inputs: { s: texRef }, outputs: { fragColor: 'outputTex' } } },
    }))
    assert.equal(core.starters.has(`user.${nonStarterName}`), false)
  }
})
