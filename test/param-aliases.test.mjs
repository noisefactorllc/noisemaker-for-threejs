import { test } from 'node:test'
import assert from 'node:assert'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { bootEngine } from '../vendor/engine.mjs'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Port of the fieldTex leg of upstream shaders/tests/test_param_aliases.js
// (noisemaker 27a2b58..d0ed94ae). Upstream restores `fieldTex` as a deprecated alias for
// `heightTex` on points/flow, points/physarum and points/dla, warned with S007 until
// 2028-06-01. The adapter executes the served bundle verbatim; the bundle registers the alias
// through CanvasRenderer.registerEffectWithRuntime, so the loader must route built-in instances
// carrying alias metadata through it.
//
// Engine selection. The derived published core is cached under vendor/noisemaker/ (gitignored)
// and needs a network fetch, so it is preferred when present and the committed export-kit
// engine — the same reviewed stable source, built by vendor/build-stable-kit.mjs — is used
// otherwise. Either way the leg exercises the shipped bundle bytes, and the suite never skips
// for a missing fetch.
const CORE = fileURLToPath(new URL('../vendor/noisemaker/noisemaker-shaders-core.esm.js', import.meta.url))
const KIT_CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
const KIT_MANIFEST = new URL('../export-kit/engine/effects/manifest.json', import.meta.url)
const kitSkip = existsSync(KIT_CORE) && existsSync(fileURLToPath(KIT_MANIFEST))
  ? false
  : 'committed kit engine missing from export-kit/engine'

// Minimal DOM shim: both bundles declare a custom element at module scope.
function installDomShim () {
  globalThis.HTMLElement = globalThis.HTMLElement || class {}
  globalThis.customElements = globalThis.customElements || {
    define () {},
    get () {},
    whenDefined () { return Promise.resolve() },
  }
  globalThis.window = globalThis.window || globalThis
  globalThis.document = globalThis.document || {
    createElement () { return { style: {}, getContext () { return null }, appendChild () {}, setAttribute () {} } },
    createElementNS () { return { style: {} } },
    head: { appendChild () {} },
    body: { appendChild () {} },
  }
}

// The kit engine carries the full built-in catalog, so the fieldTex legs and the synthetic
// points fixtures below can share one boot.
const kitCore = kitSkip ? null : await (async () => {
  installDomShim()
  const bundle = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(bundle)
  const choices = {}
  const manifest = JSON.parse(readFileSync(KIT_MANIFEST, 'utf8'))
  for (const id of Object.keys(manifest)) {
    const [ns, eff] = id.split('/')
    const { default: instance } = await import(new URL(`../export-kit/engine/effects/${ns}/${eff}.js`, import.meta.url).href)
    await registerEffectInstance(bundle, ns, eff, instance, choices)
  }
  await finalizeEnums(bundle, choices)
  return bundle
})()

const eng = existsSync(CORE) ? await bootEngine() : null
const core = eng?.core ?? kitCore
const skip = kitSkip

const DSL = (eff, param) =>
  `search synth, points\nnoise().write(o1)\nnoise().${eff}(${param}: read(o1)).write(o0)\nrender(o0)`

for (const effect of ['flow', 'dla', 'physarum']) {
  test(`${effect} accepts fieldTex as a deprecated alias for heightTex until 2028-06-01`, { skip }, () => {
    const aliased = core.compile(DSL(effect, 'fieldTex'))
    assert.ok(!aliased.diagnostics.some(d => d.severity === 'error'), JSON.stringify(aliased.diagnostics))
    const warning = aliased.diagnostics.find(d => d.code === 'S007')
    assert.match(warning?.message || '',
      /param 'fieldTex' is deprecated, use 'heightTex' instead\. Aliases will be removed on 2028-06-01\./)
    const canonical = core.compile(DSL(effect, 'heightTex'))
    assert.ok(!canonical.diagnostics.some(d => d.code === 'S007'), JSON.stringify(canonical.diagnostics))
    const aliasedStep = aliased.plans.flatMap(p => p.chain).find(s => s.op === `points.${effect}`)
    const canonicalStep = canonical.plans.flatMap(p => p.chain).find(s => s.op === `points.${effect}`)
    assert.deepEqual(aliasedStep.args.heightTex, canonicalStep.args.heightTex)
    assert.ok(!('fieldTex' in aliasedStep.args))
  })
}

test('an unregistered alias still fails validation like the bundle', { skip }, () => {
  // The alias registry only maps fieldTex -> heightTex; an unrelated retired name must
  // stay unknown so the portable retirement contract holds for built-ins too.
  const retired = core.compile(DSL('flow', 'notAParam'))
  assert.ok(retired.diagnostics.some(d => d.code === 'S001' && d.message.includes("Unknown argument 'notAParam'")),
    JSON.stringify(retired.diagnostics))
})

// ---------------------------------------------------------------------------
// S008 (deprecated effect) and duplicate-target alias legs.
//
// These register synthetic `points` effects instead of relying on a built-in that happens to
// carry `hidden` + `deprecatedBy` or two aliases aimed at one canonical name. `points` is used
// because the DSL's `search` directive accepts a fixed namespace list, so a made-up namespace
// would fail at lex/parse time (P004) before any semantic diagnostic could be observed.
//
// Every fixture gets its OWN effect name. That is the only reason the fixtures register at all:
// re-registering an existing name is accepted by the bundle, but the registry is append-only, so
// two fixtures sharing a name silently share one alias table and the observations below would
// describe the wrong effect. Fresh names keep each case independent.
//
// Registry semantics pinned here (read off the bundle's param-alias resolver):
//   - an alias key present in the call is renamed onto its canonical target ONLY when the
//     canonical key is absent; the alias key is then dropped and S007 is pushed.
//   - every alias key in the table fires its own S007, including aliases that lost the rename.

// One float global keeps every fixture's shape identical to a real points effect.
const synthetic = (kit, func, extra) => new kit.Effect({
  namespace: 'points',
  func,
  globals: { scale: { type: 'float', default: 1 } },
  passes: [{ name: 'main', program: 'main', inputs: {}, outputs: { fragColor: 'outputTex' } }],
  ...extra,
})

async function registerSynthetic (func, extra) {
  await registerEffectInstance(kitCore, 'points', func, synthetic(kitCore, func, extra), {})
}

const POINTS_DSL = call => `search points\nseed 1\n${call}.write(o0)\nrender(o0)`
const codes = compiled => compiled.diagnostics.map(d => d.code)
const warnText = (compiled, code) => compiled.diagnostics.find(d => d.code === code)?.message || ''
const stepOf = (compiled, op) => compiled.plans.flatMap(p => p.chain).find(s => s.op === op)

const S008_TEXT = /^effect 'deprecationProbe' is deprecated, use 'noise' instead\.$/
const S007_TEXT = alias =>
  new RegExp(`^param '${alias}' is deprecated, use 'scale' instead\\. Aliases will be removed on 2028-06-01\\.$`)

if (!kitSkip) {
  await registerSynthetic('deprecationProbe', { hidden: true, deprecatedBy: 'noise' })
  await registerSynthetic('deprecatedByOnlyProbe', { deprecatedBy: 'noise' })
  await registerSynthetic('duplicateTargetProbe', { paramAliases: { oldScale: 'scale', legacyScale: 'scale' } })
  await registerSynthetic('canonicalProbe', { paramAliases: { oldScale: 'scale' } })
  await finalizeEnums(kitCore, {})
}

test('an effect marked hidden and deprecatedBy warns S008 when called', { skip: kitSkip }, () => {
  const compiled = kitCore.compile(POINTS_DSL('deprecationProbe()'))
  const warning = compiled.diagnostics.find(d => d.code === 'S008')
  assert.equal(warning?.severity, 'warning')
  assert.match(warnText(compiled, 'S008'), S008_TEXT)
  assert.equal(warning?.identifier, 'deprecationProbe')
  assert.deepEqual(codes(compiled).filter(c => c !== 'S008'), [])
})

test('deprecatedBy without hidden does not warn S008', { skip: kitSkip }, () => {
  // The bundle gates effect-deprecation warnings on BOTH flags; a half-marked effect must stay
  // silent rather than emit a warning the effect metadata does not support.
  const compiled = kitCore.compile(POINTS_DSL('deprecatedByOnlyProbe()'))
  assert.ok(!codes(compiled).includes('S008'), JSON.stringify(compiled.diagnostics))
  assert.deepEqual(codes(compiled), [])
})

test('two aliases aimed at one target each warn S007 and the first wins', { skip: kitSkip }, () => {
  const both = kitCore.compile(POINTS_DSL('duplicateTargetProbe(oldScale: 0.5, legacyScale: 0.75)'))
  const warnings = both.diagnostics.filter(d => d.code === 'S007').map(d => d.message)
  assert.equal(warnings.length, 2, JSON.stringify(both.diagnostics))
  assert.match(warnings[0], S007_TEXT('oldScale'))
  assert.match(warnings[1], S007_TEXT('legacyScale'))
  const args = stepOf(both, 'points.duplicateTargetProbe').args
  assert.deepEqual(Object.keys(args), ['scale'])
  // Declaration order decides: the first alias to claim the canonical key wins and the later
  // alias is dropped (its value never reaches the step).
  assert.equal(args.scale, 0.5)
})

test('one of two aliases alone still reaches the canonical target', { skip: kitSkip }, () => {
  const only = kitCore.compile(POINTS_DSL('duplicateTargetProbe(legacyScale: 0.75)'))
  assert.deepEqual(codes(only), ['S007'])
  assert.match(warnText(only, 'S007'), S007_TEXT('legacyScale'))
  assert.equal(stepOf(only, 'points.duplicateTargetProbe').args.scale, 0.75)
})

test('the canonical name is warning-free and wins over a supplied alias', { skip: kitSkip }, () => {
  const canonical = kitCore.compile(POINTS_DSL('canonicalProbe(scale: 0.9)'))
  assert.deepEqual(codes(canonical), [])
  assert.equal(stepOf(canonical, 'points.canonicalProbe').args.scale, 0.9)

  // Call order does not matter: an alias alongside the canonical name warns but cannot override it.
  for (const call of ['canonicalProbe(oldScale: 0.25, scale: 0.9)', 'canonicalProbe(scale: 0.9, oldScale: 0.25)']) {
    const compiled = kitCore.compile(POINTS_DSL(call))
    assert.deepEqual(codes(compiled), ['S007'], call)
    const args = stepOf(compiled, 'points.canonicalProbe').args
    assert.deepEqual(Object.keys(args), ['scale'], call)
    assert.equal(args.scale, 0.9, call)
  }
})
