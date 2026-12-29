// CR-only DSL line endings for the 2.x Three.js `shaders` pragma.
//
// DSL documents reach this layer from tools that emit a bare `\r` instead of `\n`.
// The pragma scan must treat CR, CRLF and LF identically, and the fallback `search`
// directive scan must stop at the end of its line instead of swallowing the rest of
// a CR-only document. Both production modules are imported directly (no stubs needed:
// neither imports `three`).
import test from 'node:test'
import assert from 'node:assert/strict'
import * as runtime from '../src/runtime/shaders-pragma.js'
import * as overlay from '../export-kit/overlay/shaders-pragma.js'

const EOLS = ['\n', '\r\n', '\r']
const PRAGMA = ['search synth', 'shaders 1.0', 'noise().write(o0)']
const doc = (eol) => PRAGMA.join(eol)

const MODULES = { runtime, 'export-kit': overlay }

test('every copy of extractShadersPragma resolves the pragma under LF, CRLF and CR', () => {
  for (const [name, mod] of Object.entries(MODULES)) {
    assert.equal(typeof mod.extractShadersPragma, 'function', `${name} exports extractShadersPragma`)
    for (const eol of EOLS) {
      assert.equal(mod.extractShadersPragma(doc(eol)), '1.0', `${name} ${JSON.stringify(eol)}`)
    }
  }
})

test('a CR-only document without a pragma is still rejected by both copies', () => {
  for (const [name, mod] of Object.entries(MODULES)) {
    assert.equal(mod.extractShadersPragma('search synth\rnoise().write(o0)'), null, name)
  }
})

// `collectReferencedEffectIds` (the fallback used when the core has no parser) is not
// exported, so it is exercised through `compileDslForHost` with a core that only
// supplies the edition hooks. A single-line `search` must yield the namespace "synth".
const fakeCore = () => ({
  createLegacyEdition(version, source) {
    return { version, source, manifest: null, loadedEffects: new Map(), loadingPromises: new Map() }
  },
  withLegacyEdition(edition, fn) {
    return fn()
  },
  registerLegacyEffectInEdition() {},
  compileGraph() {
    return {}
  },
})

async function loadedEffects(dsl) {
  const loaded = []
  const edition = await runtime.compileDslForHost(fakeCore(), dsl, {
    legacyShadersProvider: {
      '*': {
        manifest: { 'synth/noise': { func: 'noise' } },
        loadEffect: (effectId) => {
          loaded.push(effectId)
          return { instance: {} }
        },
      },
    },
  })
  return { loaded, edition }
}

test('CR-only search directive yields only its own namespace, so synth/noise loads', async () => {
  const { loaded } = await loadedEffects(doc('\r'))
  assert.deepEqual(loaded, ['synth/noise'])
})

test('the same search directive behaves identically under LF, CRLF and CR', async () => {
  for (const eol of EOLS) {
    const { loaded } = await loadedEffects(doc(eol))
    assert.deepEqual(loaded, ['synth/noise'], JSON.stringify(eol))
  }
})
