import { test } from 'node:test'
import assert from 'node:assert'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { bootEngine } from '../vendor/engine.mjs'
import { routeOf } from '../parity/fixture-routing.mjs'

// Every corpus fixture must compile with the REFERENCE engine, so the corpus gate compares
// renders instead of excusing compile failures. A shared program that calls user.* effects
// carries their published Portable definitions in a <code>.effects.json sidecar; this test
// registers them through the reference engine's own CanvasRenderer.registerPortableEffect (the
// path the apps use for a shared program) and compiles the DSL. Skips cleanly when the engine
// isn't fetched yet.
const CORE = fileURLToPath(new URL('../vendor/noisemaker/noisemaker-shaders-core.esm.js', import.meta.url))
const skip = existsSync(CORE) ? false : 'engine not fetched — run `bash vendor/fetch.sh` first'
const corpusDir = fileURLToPath(new URL('../parity/corpus/', import.meta.url))
const fixtures = readdirSync(corpusDir).filter((f) => f.endsWith('.dsl')).sort().map((f) => basename(f, '.dsl'))

function sidecar (name) {
  const path = join(corpusDir, `${name}.effects.json`)
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, 'utf8'))
}

test('the corpus keeps its 88 fixtures', () => {
  assert.equal(fixtures.length, 88)
})

test('every effects sidecar belongs to a fixture and holds published user effects', () => {
  for (const file of readdirSync(corpusDir).filter((f) => f.endsWith('.effects.json'))) {
    const name = file.replace(/\.effects\.json$/, '')
    assert.ok(fixtures.includes(name), `${file} has no ${name}.dsl`)
    const data = sidecar(name)
    assert.match(data.source, /^https:\/\/sharing\.noisedeck\.app\/api\/composition\/[A-Za-z0-9_-]+$/, `${file} source`)
    assert.ok(Array.isArray(data.effects) && data.effects.length > 0, `${file} effects`)
    for (const effect of data.effects) assert.equal(effect.namespace, 'user', `${file} ${effect.name} namespace`)
  }
})

// A published Portable definition is called through its `func` name, so a sidecar
// whose func drifts from its name (or whose params stop being an array) would
// register an effect the fixture never reaches — the compile test would still
// pass because the call simply fails to resolve to the definition.
test('every sidecar effect is addressable and is actually called by its own fixture', () => {
  const dirs = ['corpus', 'programs']
  for (const dir of dirs) {
    const base = new URL(`../parity/${dir}/`, import.meta.url)
    for (const file of readdirSync(base).filter((f) => f.endsWith('.effects.json'))) {
      const name = file.replace(/\.effects\.json$/, '')
      const data = JSON.parse(readFileSync(new URL(file, base), 'utf8'))
      const source = readFileSync(new URL(`${name}.dsl`, base), 'utf8')
      for (const effect of data.effects) {
        assert.equal(effect.func, effect.name, `${file} ${effect.name} func`)
        assert.ok(!('params' in effect) || Array.isArray(effect.params), `${file} ${effect.name} params`)
        assert.ok(source.includes(`${effect.name}(`), `${file} never calls ${effect.name}`)
      }
    }
  }
})

// The manifest is the corpus index the parity sweep renders; a code without a
// .dsl (or a .dsl missing from the index) silently drops a fixture from a sweep
// that reports success over what is left.
test('the corpus manifest indexes exactly the fixtures on disk', () => {
  const manifest = JSON.parse(readFileSync(new URL('../parity/corpus/manifest.json', import.meta.url), 'utf8'))
  assert.ok(Array.isArray(manifest), 'manifest is a list')
  const codes = manifest.map((entry) => entry.code)
  assert.equal(new Set(codes).size, codes.length, 'a code appears twice')
  for (const entry of manifest) {
    assert.equal(entry.file, `${entry.code}.dsl`, `${entry.code} file`)
    assert.ok(typeof entry.title === 'string' && entry.title.trim() !== '', `${entry.code} title`)
    assert.ok(fixtures.includes(entry.code), `${entry.code} has no .dsl`)
  }
  assert.deepEqual([...codes].sort(), [...fixtures].sort(), 'manifest and disk disagree')
})

// The fixtures are copied to the archive verbatim and compiled by a validator
// that treats a lone CR as a line break, so a mixed or CR-only line ending would
// change how the program tokenises without changing the bytes a reviewer diffs.
// Trailing-newline style is deliberately not asserted: parity/programs ends every
// fixture with one and parity/corpus mostly does not, and the compiler accepts
// both, so pinning either would freeze an accident.
test('every fixture is LF-only with search on its first line', () => {
  for (const dir of ['corpus', 'programs']) {
    const base = new URL(`../parity/${dir}/`, import.meta.url)
    for (const file of readdirSync(base).filter((f) => f.endsWith('.dsl'))) {
      const bytes = readFileSync(new URL(file, base))
      assert.ok(!bytes.includes(13), `${dir}/${file} has a CR`)
      assert.ok(bytes.toString('utf8').startsWith('search '), `${dir}/${file} does not open with search`)
    }
  }
})

test('every corpus fixture compiles with the reference engine', { skip }, async () => {
  const { core, compileGraph } = await bootEngine()
  const reference = new core.CanvasRenderer({})
  const registered = new Map()
  const failures = []
  for (const name of fixtures) {
    // Routed fixtures (parity/fixture-routing.mjs): an excluded-experimental case
    // renders nothing, and a migrated case compiles its migrate() output.
    const { lane } = routeOf(name)
    if (lane === 'excluded') continue
    try {
      for (const effect of sidecar(name)?.effects || []) {
        const func = effect.func ?? effect.name
        if (registered.has(func)) {
          // The registry is realm-global: one definition per user effect name.
          assert.ok(isDeepStrictEqual(registered.get(func), effect), `${name}: conflicting user.${func} definition`)
          continue
        }
        await reference.registerPortableEffect(effect)
        registered.set(func, effect)
      }
      const source = readFileSync(join(corpusDir, `${name}.dsl`), 'utf8')
      const graph = compileGraph(lane === 'migrated' ? core.migrate(source).source : source)
      assert.ok(Array.isArray(graph.passes) && graph.passes.length > 0, `${name}: no passes`)
    } catch (error) {
      const first = error?.diagnostics?.[0]
      failures.push(`${name}: ${first ? `${first.code} ${first.message}` : String(error?.message || error).slice(0, 160)}`)
    }
  }
  assert.deepEqual(failures, [], `${failures.length} corpus fixtures fail to compile with the reference engine`)
})
