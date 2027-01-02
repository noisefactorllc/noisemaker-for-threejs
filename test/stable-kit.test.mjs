import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { findPackageJSON } from 'node:module'
import { bootEngine, mapsToKit, stubsThree, CACHE, THREE_PRESENT } from './support/offline-canvas-engine.mjs'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// The reviewed engine inputs (vendor/noisemaker/) are a git-ignored fetch cache, exactly as
// vendor/engine.mjs documents; `bash vendor/fetch.sh` fills it. The shipped kit under
// export-kit/engine/ IS committed, so the invariants that only need it run on a plain
// checkout, and the ones that compare against the fetched inputs skip instead of crashing.
const fetched = existsSync(new URL('../vendor/noisemaker/stable-source-inputs.json', import.meta.url))
const needsFetched = fetched ? false : 'vendored engine missing — run `bash vendor/fetch.sh`'

test('the export kit delivers its reviewed stable engine with the engine checkbox', () => {
  const config = JSON.parse(readFileSync(new URL('../export-kit/kit.config.json', import.meta.url)))
  assert.equal(config.engineSource, 'kit')
  assert.ok(config.subtrees.some(tree => tree.from === 'export-kit/engine' && tree.to === 'engine'))
  assert.equal(config.gatedTopLevelDirs.engine, 'engine')
  assert.ok(config.engineBytesFrom.includes('engine/'))
  const template = readFileSync(new URL('../export-kit/kit/index.template.html', import.meta.url), 'utf8')
  assert.ok(template.includes('"./engine/noisemaker-shaders-core.esm.min.js"'))
  assert.ok(template.includes("const BUNDLE_PATH = './engine/effects'"))
})

test('the committed engine is reproducible and altered bundle bytes fail the gate', { skip: needsFetched }, async () => {
  // Imported here, not at module scope: the generator needs esbuild, which a bare checkout
  // without node_modules does not have. A top-level import would fail the whole file with
  // ERR_MODULE_NOT_FOUND before the skip above could apply.
  const { buildStableKit } = await import('../vendor/build-stable-kit.mjs')
  const built = await buildStableKit({ check: true })
  const metadata = JSON.parse(readFileSync(new URL('../export-kit/engine/deployment-meta.json', import.meta.url)))
  assert.equal(built.source, metadata.git_hash)
  assert.equal(built.stableSourceSha256, metadata.stable_source_sha256)
  const temporary = mkdtempSync(join(tmpdir(), 'stable-kit-test-'))
  const directory = join(temporary, 'engine')
  try {
    cpSync(new URL('../export-kit/engine/', import.meta.url), directory, { recursive: true })
    cpSync(new URL('../export-kit/overlay/', import.meta.url), join(temporary, 'overlay'), { recursive: true })
    writeFileSync(join(directory, 'noisemaker-shaders-core.esm.min.js'), 'export const broken = true\n')
    await assert.rejects(buildStableKit({ destination: directory, check: true }), /Stable kit output differs/)
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
})

// Boots the committed kit (not the fetch cache), so this runs on any checkout: the shipped
// bundle must still accept the stable element ids and reject the removed experimental
// surfaces that pre.27 dropped.
test('the shipped bundle retains stable element ids and excludes experimental surfaces', async () => {
  await bootEngine()
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const { default: noise } = await import('../export-kit/engine/effects/synth/noise.js')
  const choices = {}
  await registerEffectInstance(core, 'synth', 'noise', noise, choices)
  await finalizeEnums(core, choices)
  const source = 'search synth\nnoise(_id: "generator").write(o0)'
  assert.equal(core.compile(source).plans[0].chain[0].args._id, 'generator')
  assert.ok(core.compileGraph(source).passes.length)
  for (const source of ['noise(1, scaleX: 2).write(o0)', 'scene().write(o0)', 'let node = {x: 1}\nnoise().write(o0)']) {
    assert.throws(() => core.compileGraph('search synth\n' + source))
  }
  assert.ok(!('isScene' in core.CanvasRenderer.prototype))
})

// Registration must publish the namespace as an ordinary enumerable field. The mini-bundles that
// omit `namespace` (filter/feedback, filter/motionBlur, …) get it filled in at registration time,
// and because the export is a module singleton that write is visible to every later reader.
// Making the field non-enumerable would hide it from `{...effect}` and from JSON — a silent
// production change made only to keep a comparison quiet. Both readers must observe the exact
// same value and the same property attributes as a plain assignment. Runs without the fetch
// cache, so the invariant is pinned on a plain checkout too.
test('registering an effect publishes an enumerable namespace to spread and JSON', async () => {
  const core = (await bootEngine()).core
  const shipped = new URL('../export-kit/engine/effects/filter/feedback.js', import.meta.url)
  // The bare module is a singleton that `bootEngine()` has already registered, so it already
  // carries a namespace. A cache-busted specifier re-evaluates the same file into a fresh,
  // unregistered instance — the state a first-time consumer actually sees.
  const { default: effect } = await import(`${shipped.href}?unregistered-namespace-probe`)
  const serialize = value => JSON.parse(JSON.stringify(value))
  assert.equal('namespace' in effect, false, 'the shipped definition starts without a namespace')
  await registerEffectInstance(core, 'filter', 'feedback', effect, {})
  assert.equal(effect.namespace, 'filter', 'the engine can read the namespace')
  assert.equal({ ...effect }.namespace, 'filter', 'spread must carry the namespace')
  assert.equal(serialize(effect).namespace, 'filter', 'JSON must carry the namespace')
  // Same attributes as a plain assignment: enumerable, writable, configurable.
  const reference = {}
  reference.namespace = 'filter'
  const observed = Object.getOwnPropertyDescriptor(effect, 'namespace')
  assert.equal(observed.enumerable, true)
  assert.equal(observed.writable, true)
  assert.equal(observed.configurable, true)
  assert.equal(observed.enumerable, Object.getOwnPropertyDescriptor(reference, 'namespace').enumerable)
  // Registering again must not rewrite the value another effect instance already sees.
  await registerEffectInstance(core, 'filter', 'feedback', effect, {})
  assert.equal(serialize(effect).namespace, 'filter')
  assert.deepEqual(serialize(effect), { ...serialize(effect) }, 'JSON and spread agree on every field')
})

// A path that merely contains '/vendor/noisemaker/' is not this checkout's fetch cache, so the
// boot hook must not redirect it. The bug this pins: a substring match remapped every such
// URL — including a temp copy or an absolute URL of a real fetched file — onto the kit, which
// collapsed two engine locations into one module and made byte comparisons self-comparisons.
test('the boot hook redirects only this checkout\'s own cache, never another engine copy', () => {
  const here = new URL('../vendor/noisemaker/effects/synth/noise.js', import.meta.url).href
  assert.equal(mapsToKit(here), !CACHE, 'this checkout\'s cache is redirected only when absent')
  for (const foreign of [
    'file:///tmp/stable-kit-copy/vendor/noisemaker/effects/synth/noise.js',
    '/some/relative/vendor/noisemaker/effects/synth/noise.js',
    new URL('../export-kit/engine/effects/synth/noise.js', import.meta.url).href,
  ]) {
    assert.equal(mapsToKit(foreign), false, `${foreign} must load from its own path`)
  }
})

// The inert `three` surface exists only so the integration sources can be imported on a
// zero-dependency checkout. If a real installation is resolvable, the resolve hook must leave it
// alone — otherwise an installed package would be silently replaced by a stub and the integration
// suites would stop covering production three. Reports which mode this checkout is in, so a
// stubbed run is visible rather than mistaken for coverage of the real package.
test('the three stub is used only when no installation is resolvable', () => {
  // Probe the installation on disk, not the resolver: this file's own boot hook (and the
  // one `bootEngine()` already installed) resolve the bare 'three' specifier, so
  // `import.meta.resolve('three')` here always answers — with the stub URL. Comparing two
  // resolver probes therefore proves nothing; an installed package would look absent and a
  // stubbed run would look like coverage. `findPackageJSON` walks node_modules and never
  // consults module hooks, so it is the fact both sides must agree on.
  let installed = false
  try {
    installed = typeof findPackageJSON === 'function' &&
      Boolean(findPackageJSON('three', import.meta.url))
  } catch {
    installed = false
  }
  assert.equal(THREE_PRESENT, installed, 'the presence probe must match the on-disk installation')
  // Whatever the mode, the resolver now answers — and it answers with the inert stub, a
  // data: URL. That is exactly why the probe above may not be built on it.
  assert.ok(import.meta.resolve('three')?.startsWith('data:text/javascript,'),
    'the hook resolves the bare specifier, so a resolver probe cannot report an installation')
  // An installed package must never be substituted, and a relative/subpath specifier is not the
  // bare package name the hook owns.
  assert.equal(stubsThree('three', true), false, 'an installed three must not be stubbed')
  assert.equal(stubsThree('three', false), true, 'an absent three must be substituted offline')
  assert.equal(stubsThree('three/examples/jsm/controls/OrbitControls.js', false), false)
  assert.equal(stubsThree('./three.js', false), false)
  // Which mode this checkout is in, so a stubbed run is reported rather than mistaken for
  // coverage of a real three installation.
  assert.equal(
    stubsThree('three'),
    !installed,
    installed ? 'installed three is in use' : 'three absent: integration suites run on the inert stub'
  )
})

test('generated effect modules retain every published shader byte and descriptor value', { skip: needsFetched }, async () => {
  const manifest = JSON.parse(readFileSync(new URL('../export-kit/engine/effects/manifest.json', import.meta.url)))
  const ids = Object.keys(manifest)
  // Two artifacts are compared: the published mini-bundle in the fetch cache and the
  // generated module in the committed kit. This runs only when the cache exists, and the
  // boot shim then resolves file URLs one-to-one (it only redirects a *missing* cache),
  // so each id is first proven to name two existing, distinct files. That keeps a future
  // remap from turning the loop below into a self-comparison that can never fail.
  for (const id of ids) {
    const published = new URL(`../vendor/noisemaker/effects/${id}.js`, import.meta.url)
    const shipped = new URL(`../export-kit/engine/effects/${id}.js`, import.meta.url)
    // The loader hook redirects cache paths only while the cache is absent, so with it
    // present both URLs must pass through untouched: that is what makes the comparison
    // below real. Asserted per id rather than assumed, since a hook that remapped either
    // one would import the same module twice and compare it with itself.
    assert.equal(mapsToKit(published.href), false, `${id}: published must not be redirected`)
    assert.equal(mapsToKit(shipped.href), false, `${id}: shipped must not be redirected`)
    assert.notEqual(import.meta.resolve(published.href), import.meta.resolve(shipped.href),
      `${id} must not resolve published and shipped to one module`)
    assert.ok(existsSync(published) && existsSync(shipped), `${id} must exist in both artifacts`)
  }
  for (const id of ids) {
    const { default: published } = await import(new URL(`../vendor/noisemaker/effects/${id}.js`, import.meta.url).href)
    const { default: shipped } = await import(new URL(`../export-kit/engine/effects/${id}.js`, import.meta.url).href)
    assert.notEqual(shipped, published, `${id} loaded twice from one location`)
    assert.equal(typeof shipped, typeof published, id)
    assert.deepEqual(shipped.shaders, published.shaders, id)
    const descriptor = effect => JSON.parse(JSON.stringify(typeof effect === 'function' ? new effect() : effect))
    assert.deepEqual(descriptor(shipped), descriptor(published), id)
  }
})

// Export-kit shape invariant, checkable without the fetch cache: the shipped engine directory
// holds exactly the files the generator declares, every manifest entry resolves to a module,
// and each module still carries non-empty shader sources.
test('the shipped kit contains exactly the manifest effects and their shader sources', async () => {
  const engine = new URL('../export-kit/engine/', import.meta.url)
  const manifest = JSON.parse(readFileSync(new URL('effects/manifest.json', engine)))
  const ids = Object.keys(manifest).sort()
  const shipped = []
  for (const namespace of readdirSync(new URL('effects/', engine), { withFileTypes: true })) {
    if (namespace.isDirectory()) {
      for (const name of readdirSync(new URL(`effects/${namespace.name}/`, engine))) {
        shipped.push(`${namespace.name}/${name.replace(/\.js$/, '')}`)
      }
    }
  }
  assert.deepEqual(shipped.sort(), ids)
  // Derive the count from the manifest rather than pinning a literal: the assertion that
  // matters is "shipped == manifest", and a hard-coded 403 turns any legitimate effect
  // addition into a false failure. Still require a non-trivial, non-empty kit.
  assert.ok(ids.length > 0, 'the manifest must declare at least one effect')
  assert.equal(shipped.length, ids.length)
  const version = (await import(new URL('version.js', engine).href)).version
  const metadata = JSON.parse(readFileSync(new URL('deployment-meta.json', engine)))
  assert.equal(version, '2.0.0-pre.27')
  assert.equal(metadata.version, version)
  assert.match(metadata.git_hash, /^[0-9a-f]{40}$/)
  assert.match(metadata.stable_source_sha256, /^[0-9a-f]{64}$/)
  for (const id of ['synth/noise', 'synth/cell']) {
    const { default: effect } = await import(new URL(`effects/${id}.js`, engine).href)
    const shaders = effect?.shaders ?? new effect()?.shaders
    assert.ok(shaders && Object.keys(shaders).length > 0, id)
    // Shader entries are per-dialect sources ({ glsl, wgsl }); each published dialect
    // must survive minification with its bytes intact rather than collapsing to ''.
    for (const [key, dialects] of Object.entries(shaders)) {
      assert.ok(dialects && typeof dialects === 'object', `${id}.${key}`)
      assert.ok('glsl' in dialects, `${id}.${key} carries glsl`)
      for (const [dialect, source] of Object.entries(dialects)) {
        assert.equal(typeof source, 'string', `${id}.${key}.${dialect}`)
        assert.ok(source.length > 0, `${id}.${key}.${dialect} is empty`)
      }
    }
  }
})
