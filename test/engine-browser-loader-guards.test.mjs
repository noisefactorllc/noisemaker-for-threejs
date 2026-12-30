// Edge-case coverage for the browser engine loader (src/engine-browser.js): the effects
// manifest fetch/parse path, the id rows handed to loadEffects, and the public loadEffects
// input. The published engine bundle is git-ignored and absent in a plain checkout, so it
// resolves to an in-memory stub via registerHooks; the loader source is exercised unmodified.
//
// The stub's extractEffectNamesFromDsl reads its answer straight from the DSL text (a JSON
// array of descriptor rows), which lets each case drive arbitrary manifest-independent ids
// and record the manifest the loader passed in. Each test imports a fresh copy of the loader
// (distinct query string) so the module-level manifest cache cannot leak between cases.
// Effect mini-bundles are never present, so a well-formed id always ends as a logged import
// failure — that log is what proves an id reached import().
import { test, after } from 'node:test'
import assert from 'node:assert/strict'

const CORE_STUB = `export const calls = []
export class Backend {}
export class FrameExportQueue {}
export class Pipeline {}
export class WebGL2Backend {}
export function compileGraph () {}
export function createPipeline () {}
export function extractEffectNamesFromDsl (dsl, manifest) {
  calls.push({ dsl, manifest })
  return JSON.parse(dsl)
}
`

// Static imports are hoisted above hook registration, so every dynamic import of the loader
// below is what the hook actually intercepts.
const { registerHooks } = await import('node:module')
registerHooks({
  resolve (specifier, context, nextResolve) {
    if (specifier.endsWith('noisemaker-shaders-core.esm.js')) {
      return { url: 'data:text/javascript,' + encodeURIComponent(CORE_STUB), shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

const realFetch = globalThis.fetch
const realError = console.error
const SRC = new URL('../src/engine-browser.js', import.meta.url).href
let seq = 0

// Install a fetch stub that answers from `responses` in order (an Error is thrown) and returns
// the fresh loader module plus the counters a case asserts on.
async function freshLoader (responses) {
  const fetches = []
  globalThis.fetch = async (input) => {
    fetches.push(String(input))
    const next = responses[Math.min(fetches.length - 1, responses.length - 1)]
    if (next instanceof Error) throw next
    return { ok: next.ok, status: next.status, text: async () => next.text }
  }
  const logs = []
  console.error = (...args) => logs.push(args.join(' '))
  // The hook sends this specifier to the stub; the URL is only a stable module key.
  const core = await import('../vendor/noisemaker/noisemaker-shaders-core.esm.js')
  const base = core.calls.length // the stub module is cached, so keep only this case's rows
  const mod = await import(`${SRC}?case=${++seq}`)
  return { ...mod, fetches, logs, get calls () { return core.calls.slice(base) } }
}

after(() => {
  globalThis.fetch = realFetch
  console.error = realError
})

const MANIFEST_URL = /manifest\.json$/

test('a non-2xx manifest response aborts with the status and URL', async () => {
  const loader = await freshLoader([{ ok: false, status: 503, text: '' }])
  await assert.rejects(loader.loadEffectsForDsl('[]'),
    (err) => err instanceof Error && /effects manifest fetch failed: 503/.test(err.message))
  assert.match(loader.fetches[0], MANIFEST_URL)
  assert.equal(loader.calls.length, 0, 'nothing is harvested from a manifest that was never read')
})

test('a rejected fetch names the manifest URL instead of a bare "fetch failed"', async () => {
  const loader = await freshLoader([new Error('ECONNREFUSED 127.0.0.1:8080')])
  await assert.rejects(loader.loadEffectsForDsl('[]'),
    (err) => err instanceof Error &&
      /effects manifest fetch failed/.test(err.message) &&
      err.message.includes(loader.fetches[0]) &&
      err.message.includes('ECONNREFUSED'))
  assert.equal(loader.calls.length, 0)
})

test('a manifest that is not a JSON object is rejected instead of refetching forever', async () => {
  const loader = await freshLoader([{ ok: true, status: 200, text: 'null' }])
  await assert.rejects(loader.loadEffectsForDsl('[]'),
    (err) => err instanceof Error && /manifest is not a JSON object/.test(err.message))
  assert.equal(loader.calls.length, 0)
})

test('an array manifest is rejected, not cached as an object', async () => {
  const loader = await freshLoader([{ ok: true, status: 200, text: '[]' }])
  await assert.rejects(loader.loadEffectsForDsl('[]'),
    (err) => err instanceof Error && /manifest is not a JSON object/.test(err.message))
  assert.equal(loader.calls.length, 0)
})

test('unparseable manifest text names the URL instead of a bare SyntaxError', async () => {
  const loader = await freshLoader([{ ok: true, status: 200, text: '<html>Not Found</html>' }])
  await assert.rejects(loader.loadEffectsForDsl('[]'),
    (err) => err instanceof Error &&
      !(err instanceof SyntaxError) &&
      /manifest is not valid JSON/.test(err.message) &&
      err.message.includes(loader.fetches[0]))
})

test('a parsed manifest is cached and handed to later lookups unchanged', async () => {
  const loader = await freshLoader([
    { ok: true, status: 200, text: '{"synth":{"solid":1}}' },
    { ok: true, status: 200, text: '<html>Not Found</html>' },
  ])
  await loader.loadEffectsForDsl('[]')
  await loader.loadEffectsForDsl('[]')
  assert.equal(loader.fetches.length, 1, 'a parsed manifest is cached')
  assert.deepEqual(loader.calls.at(-1).manifest, { synth: { solid: 1 } })
})

test('malformed id rows are skipped so their siblings still load', async () => {
  const loader = await freshLoader([{ ok: true, status: 200, text: '{}' }])
  await loader.loadEffectsForDsl(JSON.stringify([null, {}, { effectId: 42 }, { effectId: 'missing/solid' }]))
  const failures = loader.logs.filter((line) => /failed to load effect/.test(line))
  assert.equal(failures.length, 1, 'only the well-formed id reaches an import')
  assert.match(failures[0], /missing\/solid/)
  assert.doesNotMatch(loader.logs.join('\n'), /split|not iterable|undefined/,
    'a row without a usable id must not surface a property-access or iteration error')
})

test('loadEffects rejects a non-array instead of failing on an opaque iterator error', async () => {
  const loader = await freshLoader([{ ok: true, status: 200, text: '{}' }])
  await assert.rejects(loader.loadEffects(undefined),
    (err) => err instanceof TypeError && /array of effect ids/.test(err.message))
})

test('loadEffects skips empty and non-string ids but keeps iterating the rest', async () => {
  const loader = await freshLoader([{ ok: true, status: 200, text: '{}' }])
  await loader.loadEffects(['synth/solid', '', 42, null, undefined, {}])
  const failures = loader.logs.filter((line) => /failed to load effect/.test(line))
  assert.equal(failures.length, 1, 'a malformed id never reaches import()')
  assert.match(failures[0], /synth\/solid/)
})

test('ids load once and a failed import is retried on the next call', async () => {
  const loader = await freshLoader([{ ok: true, status: 200, text: '{}' }])
  const ids = JSON.stringify([{ effectId: 'synth/solid' }])
  await loader.loadEffectsForDsl(ids)
  await loader.loadEffectsForDsl(ids)
  assert.equal(loader.fetches.length, 1)
  assert.equal(loader.logs.filter((line) => /synth\/solid/.test(line)).length, 2,
    'a module that failed to import is not marked loaded')
})
