import assert from 'node:assert/strict'
import test from 'node:test'

const modPath = '../src/runtime/shaders-pragma.js'

test('shaders-pragma module parses all three 1.x precisions and resolves CDN/host sources', async () => {
  const {
    parseShadersPragma,
    extractShadersPragma,
    resolveShadersPragmaSource,
  } = await import(modPath)

  assert.deepEqual(parseShadersPragma('1'), { version: '1', precision: 'major', pathSegment: '/1/' })
  assert.deepEqual(parseShadersPragma('1.0'), { version: '1.0', precision: 'minor', pathSegment: '/1.0/' })
  assert.deepEqual(parseShadersPragma('1.0.353'), { version: '1.0.353', precision: 'patch', pathSegment: '/1.0.353/' })

  for (const bad of ['0', '2', '1.01', '1.0.0.1', '1.a', '']) {
    assert.throws(() => parseShadersPragma(bad), /shaders pragma/i, bad)
  }

  assert.equal(extractShadersPragma('search synth\nshaders 1\nnoise().write(o0)'), '1')
  assert.equal(extractShadersPragma('search synth\nshaders 1.0\nnoise().write(o0)'), '1.0')
  assert.equal(extractShadersPragma('search synth\nshaders 1.0.353;\nnoise().write(o0)'), '1.0.353')
  assert.equal(extractShadersPragma('shaders 1\nsearch synth\nnoise().write(o0)'), null)
  assert.equal(extractShadersPragma('search synth\nnoise().write(o0)'), null)
  assert.equal(extractShadersPragma('// comment\nsearch synth\n// shaders 1\nnoise().write(o0)'), null)

  const offlineOverlay = await import('../export-kit/overlay/shaders-pragma.js')
  assert.equal(offlineOverlay.DEFAULT_SHADERS_CDN_ORIGIN, null)
  assert.throws(() => offlineOverlay.resolveShadersPragmaSource('1.0'), /offline export kit/i)

  const cdn = resolveShadersPragmaSource('1.0.353')
  assert.equal(cdn.manifestUrl, 'https://shaders.noisedeck.app/1.0.353/effects/manifest.json')
  assert.equal(cdn.effectBundleUrl('synth', 'noise'), 'https://shaders.noisedeck.app/1.0.353/effects/synth/noise.js')

  const customOrigin = resolveShadersPragmaSource('1.0', { legacyShadersOrigin: 'https://cdn.example/' })
  assert.equal(customOrigin.manifestUrl, 'https://cdn.example/1.0/effects/manifest.json')

  const hostUrl = resolveShadersPragmaSource('1', { legacyShadersProvider: { '1': 'https://local.example/v1/' } })
  assert.equal(hostUrl.kind, 'host-url')
  assert.equal(hostUrl.manifestUrl, 'https://local.example/v1/effects/manifest.json')
})

test('compileDslForHost compiles 1, 1.0, and 1.0.353 in isolated editions without mutating 2.x globals', async () => {
  const { compileDslForHost } = await import(modPath)
  const v2Effects = new Map([['synth/noise', { id: 'v2-noise' }]])
  const loadedByEdition = []
  let activeEdition = null

  const mockCore = {
    stdEnums: {},
    extractShadersPragma(dsl) {
      const m = /^\s*shaders\s+(1(?:\.(?:0|[1-9][0-9]*)){0,2})\s*$/m.exec(dsl)
      return m ? m[1] : null
    },
    createLegacyEdition(version, source) {
      return {
        version,
        source,
        manifest: null,
        manifestPromise: null,
        loadedEffects: new Map(),
        loadingPromises: new Map(),
        registered: [],
      }
    },
    registerLegacyManifestStarterOps(edition) {
      edition.startersRegistered = true
    },
    registerLegacyEffectInEdition(edition, effect) {
      edition.registered.push(`${effect.namespace}/${effect.name}`)
      loadedByEdition.push({ version: edition.version, id: `${effect.namespace}/${effect.name}` })
    },
    withLegacyEdition(edition, fn) {
      const prev = activeEdition
      activeEdition = edition
      try {
        return fn()
      } finally {
        activeEdition = prev
      }
    },
    compileGraph(dsl) {
      return {
        dsl,
        shaders: activeEdition ? activeEdition.version : undefined,
        editionEffects: activeEdition ? [...activeEdition.registered] : [...v2Effects.keys()],
        passes: [],
      }
    },
  }

  const provider = (version) => ({
    manifest: { 'synth/noise': { starter: true }, 'filter/blur': { starter: false } },
    async loadEffect(effectId) {
      return { func: effectId.split('/')[1], version, shaders: { main: { glsl: 'void main(){}' } } }
    },
  })

  const legacyEditions = new Map()
  let v2LoaderCalls = 0
  const loadV2 = async () => { v2LoaderCalls++ }

  for (const version of ['1', '1.0', '1.0.353']) {
    const graph = await compileDslForHost(
      mockCore,
      `search synth, filter\nshaders ${version}\nnoise().blur().write(o0)`,
      { loadEffectsForDsl: loadV2, legacyShadersProvider: provider, legacyEditions },
    )
    assert.equal(graph.shaders, version)
    assert.deepEqual(graph.editionEffects.sort(), ['filter/blur', 'synth/noise'])
  }

  assert.equal(v2LoaderCalls, 0, 'legacy pragma programs must not load into 2.x globals')
  assert.equal(v2Effects.get('synth/noise').id, 'v2-noise', '2.x registry must stay untouched')
  assert.equal(loadedByEdition.length, 6)

  // Ordinary 2.x program uses the normal 2.x loader and does not enter legacy edition
  const v2Graph = await compileDslForHost(
    mockCore,
    'search synth\nnoise().write(o0)',
    { loadEffectsForDsl: loadV2, legacyShadersProvider: provider, legacyEditions },
  )
  assert.equal(v2Graph.shaders, undefined)
  assert.equal(v2LoaderCalls, 1)
})

test('compileDslForHost fails closed when core lacks isolated 1.x edition support', async () => {
  const { compileDslForHost } = await import(modPath)
  const legacyCore = {
    compileGraph() { throw new Error('must not compile 1.x pragma without isolated edition') },
  }
  await assert.rejects(
    () => compileDslForHost(legacyCore, 'search synth\nshaders 1.0\nnoise().write(o0)', { loadEffectsForDsl: async () => {} }),
    /shaders 1\.0.*isolated 1\.x/i,
  )
})
