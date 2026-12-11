import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { bootCore, registerEffectInstance, finalizeEnums } from '../src/effects/register-effect.js'
import { deriveRoute, legacySource, routeOf, routing } from '../parity/fixture-routing.mjs'
import { checkRefusal } from '../parity/refusal-check.mjs'
import { bootEngine } from '../vendor/engine.mjs'

// The engine boot installs the DOM shim that the reference bundle needs.
await bootEngine()
const reference = await import('../vendor/noisemaker/noisemaker-shaders-reference.esm.js')
const manifest = JSON.parse(readFileSync(new URL('../vendor/noisemaker/effects/manifest.json', import.meta.url)))
await bootCore(reference)
const choices = {}
for (const id of Object.keys(manifest)) {
  const [namespace, name] = id.split('/')
  const { default: instance } = await import(new URL(`../vendor/noisemaker/effects/${id}.js`, import.meta.url))
  await registerEffectInstance(reference, namespace, name, instance, choices)
}
await finalizeEnums(reference, choices)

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

test('the recorded routes are the routes the reference engine gives each fixture at the pin', () => {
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

test('a legacy-edition candidate runs the migrate() output of its original', () => {
  assert.ok(routing.legacyEdition.cases.length > 0)
  for (const name of routing.legacyEdition.cases) {
    const migrated = reference.migrate(sourceOf(name))
    assert.ok(migrated.report.some(entry => entry.kind === 'pragma' && entry.version === '1'), name)
    assert.equal(legacySource(sourceOf(name)), migrated.source, name)
  }
  assert.throws(() => legacySource('noise().write(o0)\nrender(o0)'), /search directive/)
})

test('the port refuses each refused fixture as the reference does, and a different refusal fails', async () => {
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
