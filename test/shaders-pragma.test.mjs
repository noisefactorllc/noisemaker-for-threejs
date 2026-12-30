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

test('compileDslForHost strips a leading BOM before the 1.x effect-intake scan', async () => {
  const { compileDslForHost } = await import(modPath)
  const BOM = '\uFEFF'
  const body = 'search synth\nshaders 1.0\nnoise().write(o0)'
  // A core whose lexer rejects U+FEFF exactly like the vendored 1.x lexer does, and
  // whose edition scan reads the source it is handed. The BOM must never reach `lex`.
  const seenByLex = []
  const makeCore = () => ({
    createLegacyEdition(version, source) {
      return { version, source, manifest: null, loadedEffects: new Map(), loadingPromises: new Map() }
    },
    withLegacyEdition(edition, fn) { return fn() },
    registerLegacyEffectInEdition() {},
    parse(text) { return { namespace: { searchOrder: ['synth'] }, body: text } },
    lex(text) {
      if (text.charCodeAt(0) === 0xFEFF) throw new Error('Unexpected character U+FEFF at line 1 col 1')
      seenByLex.push(text)
      return text
    },
    compileGraph(text) { return { dsl: text } },
  })
  const provider = { manifest: { 'synth/noise': {} }, loadEffect: () => ({ instance: {} }) }

  for (const dsl of [body, BOM + body]) {
    seenByLex.length = 0
    const graph = await compileDslForHost(makeCore(), dsl, { legacyShadersProvider: provider })
    assert.equal(graph.shaders, '1.0', JSON.stringify(dsl.slice(0, 1)))
    assert.equal(graph.dsl, body, 'compiled body is BOM-free')
    for (const text of seenByLex) assert.notEqual(text.charCodeAt(0), 0xFEFF)
  }
})

test('a bare provider descriptor resolves as a host provider, never the CDN', async () => {
  const { resolveShadersPragmaSource } = await import(modPath)
  // Unkeyed descriptor (the shape a host builds inline) and a bare base URL string.
  const descriptor = { manifest: { 'synth/noise': {} }, loadEffect: () => ({ instance: {} }) }
  const direct = resolveShadersPragmaSource('1.0', { legacyShadersProvider: descriptor })
  assert.equal(direct.kind, 'host-provider')
  assert.equal(direct.baseUrl, null)
  assert.equal(direct.manifestUrl, null)
  assert.equal(direct.loadEffect, descriptor.loadEffect)

  const asString = resolveShadersPragmaSource('1.0', { legacyShadersProvider: ' https://local.example/v1/ ' })
  assert.equal(asString.kind, 'host-url')
  assert.equal(asString.baseUrl, 'https://local.example/v1')
  assert.equal(asString.manifestUrl, 'https://local.example/v1/effects/manifest.json')

  // Version-keyed maps still win over the unkeyed descriptor, and the empty string
  // stays "no provider" so an explicit CDN origin remains reachable.
  const keyed = resolveShadersPragmaSource('1.0', {
    legacyShadersProvider: { '1.0': { baseUrl: 'https://keyed.example' } },
  })
  assert.equal(keyed.baseUrl, 'https://keyed.example')
  assert.equal(
    resolveShadersPragmaSource('1', { legacyShadersProvider: '', legacyShadersOrigin: 'https://cdn.example' }).kind,
    'cdn',
  )
})

test('extractShadersPragma validates the core extractor answer against the grammar', async () => {
  // Both shipped copies delegate to `core.extractShadersPragma` when the vendored core
  // provides it, so a malformed answer must be rejected by BOTH: the overlay used to
  // return it verbatim, so `shaders 9` reached source resolution and the graph tag.
  for (const specifier of BOTH) {
    const { extractShadersPragma } = await import(specifier)
    const withCore = (answer) => extractShadersPragma('search synth\nshaders 1.0', { extractShadersPragma: () => answer })
    assert.equal(withCore('1.0'), '1.0', specifier)
    assert.equal(withCore('1'), '1', specifier)
    assert.equal(withCore('1.0.353'), '1.0.353', specifier)
    for (const bad of ['9', '1.', 'latest', '1.0.0.0', '']) {
      assert.equal(withCore(bad), null, `${specifier}: core answer ${JSON.stringify(bad)}`)
    }
    assert.equal(withCore(undefined), null, specifier)
    assert.equal(withCore(null), null, specifier)
    assert.equal(withCore(1), null, `${specifier}: non-string answer`)
    // A hostile core must not tag the graph with a version outside the grammar.
    const graph = await (await import(specifier)).compileDslForHost(
      { extractShadersPragma: () => '9', compileGraph: (text) => ({ dsl: text }) },
      'search synth\nshaders 9\nnoise().write(o0)',
    )
    assert.equal(graph.shaders, undefined, `${specifier}: no bogus shaders tag`)
  }
})

test('parseShadersPragma names a missing version instead of printing undefined', async () => {
  for (const specifier of BOTH) {
    const { parseShadersPragma } = await import(specifier)
    assert.equal(parseShadersPragma('1.0').precision, 'minor', specifier)
    assert.deepEqual(parseShadersPragma('1.0.353').pathSegment, '/1.0.353/', specifier)
    for (const missing of [undefined, null]) {
      // The overlay used to print the string 'null'/'undefined' as if it were a version.
      assert.throws(
        () => parseShadersPragma(missing),
        /Missing shaders pragma version/,
        `${specifier}: ${String(missing)}`,
      )
    }
    assert.throws(() => parseShadersPragma('1.'), /Invalid shaders pragma version '1\.'/, specifier)
    assert.throws(() => parseShadersPragma(42), /Invalid shaders pragma version '42'/, specifier)
  }
})

test('a block comment in the pragma line separates tokens in both copies', async () => {
  // The stripped line is matched with the pragma grammar, so the separator the comment
  // leaves behind must never splice a version into a different valid one, or leave a
  // mangled fragment behind. Both runtime copies must answer identically.
  for (const specifier of BOTH) {
    const { extractShadersPragma } = await import(specifier)
    const pragma = (line) => extractShadersPragma(`search synth\n${line}\nnoise().write(o0)`)
    assert.equal(pragma('shaders/*c*/1.0'), '1.0', specifier)
    assert.equal(pragma('shaders 1.0/*c*/'), '1.0', specifier)
    assert.equal(pragma('shaders 1.0 /*c*/ ;'), '1.0', specifier)
    // A comment splitting the version yields no version at all (never '1.' or '10').
    for (const split of ['shaders 1/*c*/0', 'shaders 1/*c*/.0', 'shaders 1.0/*c*/353']) {
      assert.equal(pragma(split), null, `${specifier}: ${JSON.stringify(split)}`)
    }
    // A commented-out pragma stays invisible: the effect scan must not see a version.
    assert.equal(pragma('/* shaders 1.0 */'), null, specifier)
    assert.equal(extractShadersPragma('search synth\n// shaders 1.0\nnoise().write(o0)'), null, specifier)
  }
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

// --- host-supplied URL normalization -------------------------------------------
// Both runtime copies build manifest/bundle URLs by string concatenation, so a
// padded option would embed whitespace ('  https://x/  /1.0/...'), and a blank one
// used to produce '/effects/manifest.json' — a page-relative URL that fetch would
// happily resolve against the document origin instead of failing closed.

const BOTH = ['../src/runtime/shaders-pragma.js', '../export-kit/overlay/shaders-pragma.js']

test('a padded or blank origin never reaches the resolved URLs', async () => {
  for (const specifier of BOTH) {
    const { resolveShadersPragmaSource } = await import(specifier)
    const padded = resolveShadersPragmaSource('1.0', { legacyShadersOrigin: '  https://cdn.example/  ' })
    assert.equal(padded.baseUrl, 'https://cdn.example/1.0', specifier)
    assert.equal(padded.manifestUrl, 'https://cdn.example/1.0/effects/manifest.json', specifier)
    assert.equal(padded.effectBundleUrl('synth', 'noise'), 'https://cdn.example/1.0/effects/synth/noise.js', specifier)
    assert.ok(!padded.manifestUrl.includes(' '), `${specifier}: no whitespace in the URL`)
    // A blank or non-string origin cannot name a location: it must be ignored, not
    // turned into a leading-slash path. The runtime then falls back to its CDN
    // origin; the offline overlay has none, so it fails closed instead of crashing
    // on `.replace`.
    if (specifier.includes('overlay')) {
      for (const origin of ['   ', 42]) {
        assert.throws(
          () => resolveShadersPragmaSource('1.0', { legacyShadersOrigin: origin }),
          /offline export kit/i,
          `${specifier}: origin ${JSON.stringify(origin)}`,
        )
      }
    } else {
      for (const origin of ['   ', 42]) {
        const blank = resolveShadersPragmaSource('1.0', { legacyShadersOrigin: origin })
        assert.equal(blank.kind, 'cdn', `${specifier}: origin ${JSON.stringify(origin)}`)
        assert.equal(
          blank.manifestUrl, 'https://shaders.noisedeck.app/1.0/effects/manifest.json',
          `${specifier}: no page-relative manifest`,
        )
      }
    }
  }
})

test('a blank provider base URL yields no URL instead of a page-relative one', async () => {
  for (const specifier of BOTH) {
    const { resolveShadersPragmaSource } = await import(specifier)
    const blank = resolveShadersPragmaSource('1.0', { legacyShadersProvider: { baseUrl: '   ' } })
    assert.equal(blank.kind, 'host-provider', specifier)
    assert.equal(blank.baseUrl, null, specifier)
    assert.equal(blank.manifestUrl, null, specifier)
    assert.equal(blank.effectBundleUrl, null, specifier)
    const padded = resolveShadersPragmaSource('1.0', { legacyShadersProvider: { baseUrl: '  https://q/api/  ' } })
    assert.equal(padded.manifestUrl, 'https://q/api/effects/manifest.json', specifier)
  }
})

test('both copies accept a provider descriptor that names only a manifest URL', async () => {
  // The offline overlay has a null CDN origin, so dropping this descriptor left a
  // host that HAD supplied a provider refused with 'without a local provider'.
  for (const specifier of BOTH) {
    const { resolveShadersPragmaSource } = await import(specifier)
    for (const provider of [
      { manifestUrl: 'https://x/m.json' },
      { manifest: { 'synth/noise': {} } },
      { loadEffect: async () => ({}) },
    ]) {
      const resolved = resolveShadersPragmaSource('1.0', { legacyShadersProvider: provider })
      assert.equal(resolved.kind, 'host-provider', `${specifier}: ${Object.keys(provider)[0]}`)
    }
    const urlOnly = resolveShadersPragmaSource('1.0', { legacyShadersProvider: { manifestUrl: '  https://x/m.json  ' } })
    assert.equal(urlOnly.manifestUrl, 'https://x/m.json', `${specifier}: trimmed manifest URL`)
    // An object that names nothing stays refused in the overlay (no CDN to fall back on).
    if (specifier.includes('overlay')) {
      assert.throws(
        () => resolveShadersPragmaSource('1.0', { legacyShadersProvider: { unrelated: 1 } }),
        /offline export kit/i,
      )
    }
  }
})
