import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { currentPrograms } from '../parity/current-programs.mjs'

test('current discovery excludes only retired effects absent from the manifest', () => {
  const names = ['bc', 'hs', 'colorspace', 'adjust', 'unknown', 'hs_variant']
  assert.deepEqual(currentPrograms(names, { 'filter/adjust': {} }, () => {}), ['adjust', 'unknown', 'hs_variant'])
})

test('non-retired names are kept whatever the manifest says', () => {
  const report = []
  for (const name of ['constructor', 'unknown']) {
    assert.deepEqual(currentPrograms([name], {}, message => report.push(message)), [name], name)
  }
  assert.deepEqual(report, [])
})

test('retirement keys on filter/<name> exactly, never a dotted or nested lookup', () => {
  // A manifest that carries the effect under any other key path must not
  // un-retire it: only `filter/<name>` is the current-engine catalog.
  const manifest = { effects: { bc: {} }, 'filter.bc': {}, bc: {} }
  assert.deepEqual(currentPrograms(['bc'], manifest, () => {}), [])
})

test('a manifest key with a non-renderable value still clears retirement', () => {
  assert.deepEqual(currentPrograms(['bc'], { 'filter/bc': {} }, () => {}), ['bc'])
})

test('retirement keys on filter/<name> as an own property, never an inherited one', () => {
  // Object.hasOwn is the guard: a prototype that carries `filter/bc` (or a
  // manifest built by inheriting from a catalog) must not un-retire the effect.
  const inherited = Object.create({ 'filter/bc': {}, 'filter/hs': {} })
  assert.deepEqual(currentPrograms(['bc', 'hs'], inherited, () => {}), [])
})

test('the default manifest is read only when the caller omits one', () => {
  const manifestUrl = new URL('../vendor/noisemaker/effects/manifest.json', import.meta.url)
  if (existsSync(manifestUrl)) {
    assert.deepEqual(currentPrograms(['bc', 'adjust']), ['adjust'])
  } else {
    // The vendored manifest is a submodule: without it, omission must attempt
    // the read (ENOENT) — the explicit-manifest call above must not.
    assert.throws(() => currentPrograms(['bc', 'adjust']), { code: 'ENOENT' })
  }
  assert.deepEqual(currentPrograms(['bc', 'adjust'], {}, () => {}), ['adjust'])
})

test('input order and duplicates survive retirement filtering', () => {
  const names = ['colorspace', 'adjust', 'adjust']
  assert.deepEqual(currentPrograms(names, {}, () => {}), ['adjust', 'adjust'])
  assert.deepEqual(names, ['colorspace', 'adjust', 'adjust'])
})

test('historical engines retain their supported fixtures', () => {
  const names = ['bc', 'hs', 'colorspace', 'adjust']
  const manifest = Object.fromEntries(names.map(name => [`filter/${name}`, {}]))
  assert.deepEqual(currentPrograms(names, manifest, () => {}), names)
})

test('retirement is reported without producing passing or skipped coverage', () => {
  const messages = []
  assert.deepEqual(currentPrograms(['bc', 'adjust'], {}, message => messages.push(message)), ['adjust'])
  assert.deepEqual(messages, ['[RETIRED] bc: filter/bc is absent from the current engine'])
})
