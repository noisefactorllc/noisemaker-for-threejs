import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { bootCore, registerEffectInstance, finalizeEnums } from '../src/effects/register-effect.js'
import { deriveRoute, legacySource, routeOf, routing } from '../parity/fixture-routing.mjs'
import { checkRefusal } from '../parity/refusal-check.mjs'
import { bootEngine } from '../vendor/engine.mjs'

// vendor/noisemaker/ is gitignored and only exists after `bash vendor/fetch.sh`
// (a CDN download), so this file skips cleanly instead of throwing at module
// load in an offline checkout — the same guard test/corpus-fixtures.test.mjs and
// test/portable-registration.test.mjs use. Without it the whole file fails
// before a single test registers, and `node --test <files>` reports a failure
// rather than a skip.
const CORE = new URL('../vendor/noisemaker/noisemaker-shaders-core.esm.js', import.meta.url)
const skip = existsSync(CORE) ? false : 'engine not fetched — run `bash vendor/fetch.sh` first'

// The engine boot installs the DOM shim that the reference bundle needs.
let reference, manifest, choices
if (!skip) {
  await bootEngine()
  reference = await import('../vendor/noisemaker/noisemaker-shaders-reference.esm.js')
  manifest = JSON.parse(readFileSync(new URL('../vendor/noisemaker/effects/manifest.json', import.meta.url)))
  await bootCore(reference)
  choices = {}
  for (const id of Object.keys(manifest)) {
    const [namespace, name] = id.split('/')
    const { default: instance } = await import(new URL(`../vendor/noisemaker/effects/${id}.js`, import.meta.url))
    await registerEffectInstance(reference, namespace, name, instance, choices)
  }
  await finalizeEnums(reference, choices)
}

const fixtures = []
for (const directory of ['programs', 'corpus']) {
  const base = new URL(`../parity/${directory}/`, import.meta.url)
  for (const file of readdirSync(base).filter(file => file.endsWith('.dsl')).sort()) {
    const name = file.slice(0, -'.dsl'.length)
    fixtures.push({
      name,
      source: readFileSync(new URL(file, base), 'utf8'),
      // A program that calls user.* effects compiles only with its published
      // definitions, which the harness registers; it is never routed.
      userEffects: existsSync(new URL(`${name}.effects.json`, base)),
    })
  }
}
const sourceOf = name => fixtures.find(fixture => fixture.name === name).source

test('the recorded routes are the routes the reference engine gives each fixture at the pin', { skip }, () => {
  const derived = { legacyEdition: { version: routing.legacyEdition.version, cases: [] }, migrated: [], refusals: {}, excludedExperimental: {} }
  for (const { name, source, userEffects } of fixtures) {
    if (userEffects) {
      assert.equal(routeOf(name).lane, 'standard', name)
      continue
    }
    const route = deriveRoute(reference, source)
    if (route.lane === 'legacyEdition') derived.legacyEdition.cases.push(name)
    else if (route.lane === 'migrated') derived.migrated.push(name)
    else if (route.lane === 'excludedExperimental') derived.excludedExperimental[name] = route.reason
    else if (route.lane === 'refusals') derived.refusals[name] = route.outcome
  }
  assert.deepEqual(derived, routing)
})

test('a legacy-edition candidate runs the migrate() output of its original', { skip }, () => {
  assert.ok(routing.legacyEdition.cases.length > 0)
  for (const name of routing.legacyEdition.cases) {
    const migrated = reference.migrate(sourceOf(name))
    assert.ok(migrated.report.some(entry => entry.kind === 'pragma' && entry.version === '1'), name)
    assert.equal(legacySource(sourceOf(name)), migrated.source, name)
  }
  assert.throws(() => legacySource('noise().write(o0)\nrender(o0)'), /search directive/)
})

test('the port refuses each refused fixture as the reference does, and a different refusal fails', { skip }, async () => {
  assert.ok(Object.keys(routing.refusals).length > 0)
  for (const [name, expected] of Object.entries(routing.refusals)) {
    assert.deepEqual(await checkRefusal(name, sourceOf(name), expected), { name, ...expected })
    await assert.rejects(checkRefusal(name, sourceOf(name), { ...expected, codes: [...expected.codes, 'S001'] }), /candidate refusal/)
  }
  // A program that compiles is not a refusal.
  await assert.rejects(checkRefusal('noise', sourceOf('noise'), { revision: { from: 0, to: 9 }, report: [], codes: [] }), /refusal/)
})

test('each route names one lane, and only an unrouted fixture renders as it is', () => {
  const routed = [...routing.legacyEdition.cases, ...routing.migrated, ...Object.keys(routing.refusals), ...Object.keys(routing.excludedExperimental)]
  assert.equal(new Set(routed).size, routed.length)
  for (const name of routed) assert.ok(fixtures.some(fixture => fixture.name === name), name)
  assert.deepEqual(routeOf('mesh'), { lane: 'excluded', reason: routing.excludedExperimental.mesh })
  assert.deepEqual(routeOf('solid'), { lane: 'refusal', refusal: routing.refusals.solid })
  assert.deepEqual(routeOf('caustic'), { lane: 'legacy' })
  assert.deepEqual(routeOf('cellNoise'), { lane: 'migrated' })
  assert.deepEqual(routeOf('noise'), { lane: 'standard' })
})

// Offline invariants: no engine bundle is needed, so these never skip.
test('legacySource puts the pragma on the line after search under LF, CRLF and CR', () => {
  const body = ['caustic().write(o0)', 'render(o0)']
  for (const eol of ['\n', '\r\n', '\r']) {
    const source = ['search classicNoisedeck', ...body].join(eol) + eol
    const out = legacySource(source)
    const lines = out.split(/\r\n|\r|\n/)
    assert.equal(lines[0], 'search classicNoisedeck', JSON.stringify(eol))
    assert.equal(lines[1], 'shaders 1', JSON.stringify(eol))
    assert.deepEqual(lines.slice(2).filter(Boolean), body, JSON.stringify(eol))
  }
})

// migrate() picks the pragma *kind* per program: `shaders 1` when an effect from
// the classic namespace is called, `migration 10` otherwise. legacySource only
// serves the legacy lane, so it hardcodes `shaders 1`; the assertions below pin
// where that line lands, not which pragma the engine would choose.
test('legacySource leaves the directive after an indented or multi-namespace search', () => {
  assert.equal(legacySource('  search synth\nnoise()\n'), '  search synth\nshaders 1\nnoise()\n')
  // CR-only input: the search line's CR becomes LF (as migrate() emits for the
  // directive it inserts) and the remainder keeps its own CR, so the body's
  // first CR is left standing at the start of the next line. Normalising that
  // CR away here would drift from the engine the legacy lane is compared against.
  assert.equal(
    legacySource('search synth, classicNoisedeck\rnoise().splat()\r'),
    'search synth, classicNoisedeck\nshaders 1\n\rnoise().splat()\r'
  )
})

// Expected strings below are the exact migrate() output the reference engine
// produced for each input (probe against the pinned stable core), so the
// legacy lane's original and the candidate's pragma path agree byte for byte.
// That byte-for-byte agreement is asserted directly for the recorded cases
// below; a synthetic search line with no newline is not one of them (the engine
// emits `migration 10` there, since no classic effect is called).
test('legacySource places the pragma where migrate() does at line-break and EOF edges', () => {
  assert.equal(
    legacySource('search classicNoisedeck\ncaustic().write(o0)\nrender(o0)\n'),
    'search classicNoisedeck\nshaders 1\ncaustic().write(o0)\nrender(o0)\n'
  )
  assert.equal(
    legacySource('search classicNoisedeck\rcaustic().write(o0)\rrender(o0)\r'),
    'search classicNoisedeck\nshaders 1\n\rcaustic().write(o0)\rrender(o0)\r'
  )
  // No newline after the directive: the pragma still gets its own line rather
  // than being glued onto the search line.
  assert.equal(legacySource('search classicNoisedeck'), 'search classicNoisedeck\nshaders 1\n')
  // A blank line right after search is content, not a terminator to reuse.
  assert.equal(
    legacySource('search classicNoisedeck\n\ncaustic().write(o0)\n'),
    'search classicNoisedeck\nshaders 1\n\ncaustic().write(o0)\n'
  )
})

test('legacySource rejects source with no search directive instead of guessing', () => {
  for (const bad of ['noise().write(o0)\nrender(o0)\n', 'searched synth\nnoise()\n', '']) {
    assert.throws(() => legacySource(bad), /search directive/, JSON.stringify(bad))
  }
})

test('deriveRoute reads a camera directive whichever line break separates it', () => {
  // A stub core stands in for the pinned engine here: this is the line scan
  // alone, so it never skips in an engine-less checkout. A CR-only document
  // previously split on LF only, leaving the whole body one line, so the camera
  // statement went unseen and the fixture was classified as a refusal instead
  // of an experimental exclusion.
  const stub = {
    compileGraph () { throw new Error('refused at the pin') },
    migrate (source) { return { source, report: [], revision: { from: 0, to: 10 } } }
  }
  const camera = 'camera(pos: [0, 0, 2], target: [0, 0, 0])'
  for (const eol of ['\n', '\r\n', '\r']) {
    const source = ['search synth', camera, 'noise()'].join(eol) + eol
    assert.deepEqual(deriveRoute(stub, source), { lane: 'excludedExperimental', reason: camera }, JSON.stringify(eol))
  }
  // Only a line that starts with camera( is the directive; an indented or
  // mid-expression camera( stays on the compile path.
  const indented = ['search synth', `  ${camera}`, 'noise()'].join('\n') + '\n'
  assert.equal(deriveRoute(stub, indented).lane, 'refusals')
})

// legacySource is what parity/timeseries.mjs sends to the archive for every
// legacy case, so its output has to be the engine's own migrate() output. The
// committed export-kit core runs offline (the same bundle the sibling 2.x
// compiler tests boot), which makes the agreement checkable without the
// gitignored reference fetch — the recorded-engine test above needs that fetch
// and skips, this one does not. The core declares a custom element at module
// scope, so it needs the same minimal DOM shim vendor/engine.mjs installs.
function installDomShim () {
  globalThis.HTMLElement = globalThis.HTMLElement || class {}
  globalThis.customElements = globalThis.customElements || { define () {}, get () {}, whenDefined () { return Promise.resolve() } }
  globalThis.window = globalThis.window || globalThis
  globalThis.document = globalThis.document || {
    createElement () { return { style: {}, getContext () { return null }, appendChild () {}, setAttribute () {} } },
    createElementNS () { return { style: {} } },
    head: { appendChild () {} },
    body: { appendChild () {} }
  }
}

test('legacySource reproduces the committed core migrate() output for every legacy case', async () => {
  const corePath = new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url)
  if (!existsSync(corePath)) return
  installDomShim()
  const core = await import(corePath.href)
  await bootCore(core)
  assert.ok(routing.legacyEdition.cases.length > 0)
  for (const name of routing.legacyEdition.cases) {
    assert.equal(legacySource(sourceOf(name)), core.migrate(sourceOf(name)).source, name)
  }
})

test('the routing table is internally consistent without the engine', () => {
  const lanes = {
    legacyEdition: routing.legacyEdition.cases,
    migrated: routing.migrated,
    refusals: Object.keys(routing.refusals),
    excludedExperimental: Object.keys(routing.excludedExperimental)
  }
  const all = Object.values(lanes).flat()
  assert.equal(new Set(all).size, all.length, 'a fixture is routed to two lanes')
  for (const name of all) assert.ok(fixtures.some((fixture) => fixture.name === name), `${name} has no .dsl`)
  // A fixture with a <name>.effects.json sidecar calls user.* effects and only
  // compiles once the harness registers their definitions, so the recorded-route
  // test above expects it to come back 'standard'. A sidecar fixture named in a
  // lane would make that expectation and this table disagree.
  for (const name of all) assert.ok(!fixtures.find((f) => f.name === name).userEffects, `${name} is routed but has a sidecar`)
  for (const outcome of Object.values(routing.refusals)) {
    assert.ok(Array.isArray(outcome.codes) && outcome.codes.length > 0)
    assert.equal(typeof outcome.revision.from, 'number')
  }
  // legacySource always inserts the directive, while migrate() leaves an existing
  // one alone, so a legacy case that already carried `shaders`/`migration` would
  // get a second pragma from the candidate and a single one from the engine.
  for (const name of routing.legacyEdition.cases) {
    const { source } = fixtures.find((fixture) => fixture.name === name)
    assert.ok(!/^[ \t]*(?:shaders|migration)[ \t]+\d+[ \t]*$/m.test(source), `${name} already carries a pragma`)
  }
})
