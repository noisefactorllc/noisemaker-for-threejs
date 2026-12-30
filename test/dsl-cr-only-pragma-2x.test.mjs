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
const crDoc = (...lines) => lines.join('\r')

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

// Boundary shapes of a CR-only document: one probe per line, every copy must agree.
// Both modules implement the same scan, so a fix applied to only one of them shows up
// here as a divergent answer rather than passing on whichever copy the test picked.
const CR_SHAPES = [
  // Label, DSL, expected pragma version (null = "no pragma").
  ['last line has no trailing CR', crDoc('search synth', 'shaders 1.0'), '1.0'],
  ['trailing CR after the pragma', crDoc('search synth', 'shaders 1.0', ''), '1.0'],
  ['blank lines around the directives', crDoc('', '', 'search synth', '', 'shaders 1.0'), '1.0'],
  ['tab between the keyword and version', crDoc('search synth', 'shaders\t1.0'), '1.0'],
  ['leading UTF-8 BOM before search', `\uFEFF${crDoc('search synth', 'shaders 1.0')}`, '1.0'],
  ['other directives interleaved', crDoc('search synth', 'seed 7', 'gamut srgb', 'migration 1.0', 'shaders 1.0'), '1.0'],
  ['CR block comment before the pragma', crDoc('search synth', '/* a', 'b */', 'shaders 1.0'), '1.0'],
  ['comment separator inside the directive', crDoc('search synth', 'shaders/*c*/1.0 ;'), '1.0'],
  ['patch precision', crDoc('search synth', 'shaders 1.0.353'), '1.0.353'],
  // Malformed / out-of-order CR documents must read as "no pragma", never throw.
  ['pragma before search', crDoc('shaders 1.0', 'search synth'), null],
  ['extra token after the version', crDoc('search synth', 'shaders 1.0 extra'), null],
  ['trailing dot', crDoc('search synth', 'shaders 1.'), null],
  ['leading-zero minor', crDoc('search synth', 'shaders 1.00'), null],
  ['bare keyword, no version', crDoc('search synth', 'shaders'), null],
  ['uppercase keyword', crDoc('SEARCH synth', 'shaders 1.0'), null],
  ['keyword prefix, not a word boundary', crDoc('searching synth', 'shaders 1.0'), null],
  ['unterminated block comment', crDoc('search synth', '/* unterminated', 'shaders 1.0'), null],
  ['search only, no pragma line', crDoc('search synth', 'noise().write(o0)'), null],
]

test('CR-only boundary and malformed documents resolve (or reject) identically in every copy', () => {
  for (const [label, dsl, expected] of CR_SHAPES) {
    for (const [name, mod] of Object.entries(MODULES)) {
      assert.equal(mod.extractShadersPragma(dsl), expected, `${name}: ${label}`)
    }
  }
})

test('a malformed CR-only pragma is not reported as a pragma by either copy', () => {
  for (const [name, mod] of Object.entries(MODULES)) {
    for (const version of ['9', '1.', 'latest', '1.0.0.0', '1.0-beta', 'v1.0']) {
      assert.equal(
        mod.extractShadersPragma(crDoc('search synth', `shaders ${version}`)),
        null,
        `${name}: shaders ${version}`
      )
    }
  }
})

// The scan trusts a vendored core's extractor for the text but validates the version
// itself: a malformed answer must degrade to "no pragma" instead of a bogus version.
test('a core-supplied malformed pragma degrades to null under CR-only input', () => {
  const coreWith = (answer) => ({ extractShadersPragma: () => answer })
  const dsl = crDoc('search synth', 'shaders 1.0')
  for (const [name, mod] of Object.entries(MODULES)) {
    for (const answer of ['9', '1.', 'latest', '', null, 1.0]) {
      assert.equal(mod.extractShadersPragma(dsl, coreWith(answer)), null, `${name}: ${String(answer)}`)
    }
    assert.equal(mod.extractShadersPragma(dsl, coreWith('1.0.353')), '1.0.353', `${name}: valid answer`)
  }
})

test('non-string input is rejected rather than coerced', () => {
  for (const [name, mod] of Object.entries(MODULES)) {
    for (const value of [undefined, null, 1, {}, [], Buffer.from(crDoc('search synth', 'shaders 1.0'))]) {
      assert.equal(mod.extractShadersPragma(value), null, `${name}: ${String(value)}`)
    }
  }
})

test('a CR-only pragma document compiles to a graph tagged with its version in every copy', async () => {
  for (const [name, mod] of Object.entries(MODULES)) {
    const graph = await mod.compileDslForHost(fakeCore(), doc('\r'), {
      legacyShadersProvider: {
        '*': { manifest: { 'synth/noise': { func: 'noise' } }, loadEffect: () => ({ instance: {} }) },
      },
    })
    assert.equal(graph.shaders, '1.0', name)
  }
})

test('a CR-only document without a pragma skips the 1.x edition path entirely', async () => {
  for (const [name, mod] of Object.entries(MODULES)) {
    const seen = []
    const graph = await mod.compileDslForHost(fakeCore(), crDoc('search synth', 'noise().write(o0)'), {
      loadEffectsForDsl: async (text) => seen.push(text),
    })
    assert.equal(seen.length, 1, `${name}: loadEffectsForDsl called once`)
    assert.ok(seen[0].includes('\r'), `${name}: CR-only text reaches the loader unchanged`)
    assert.equal(graph.shaders, undefined, `${name}: no shaders tag on the 2.x path`)
  }
})

test('CR-only pragma without an isolation-capable core fails closed', async () => {
  for (const [name, mod] of Object.entries(MODULES)) {
    await assert.rejects(
      mod.compileDslForHost({ compileGraph: () => ({}) }, doc('\r'), {
        legacyShadersProvider: { '*': { manifest: {}, loadEffect: () => ({ instance: {} }) } },
      }),
      /does not support isolated 1\.x editions/,
      name
    )
  }
})
