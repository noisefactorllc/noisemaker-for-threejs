import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, registerEffectInstance, finalizeEnums } from '../src/effects/register-effect.js'

// Offline parity for stable 2.x validator diagnostics S004 ("Cannot assign null or undefined")
// and S003 ("Variable used before assignment"). Runs against the pinned, committed export-kit
// bundle exactly as shipped: nothing here rebuilds, patches or re-vendors it.
const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
const skip = existsSync(CORE) ? false : 'pinned export-kit engine missing'

// The bundle declares a UI custom element at module scope; these stubs only let it evaluate
// under Node (same shim vendor/engine.mjs uses for the fetched copy).
globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || { define () {}, get () {}, whenDefined () { return Promise.resolve() } }
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement () { return { style: {}, getContext () { return null }, appendChild () {}, setAttribute () {} } },
  createElementNS () { return { style: {} } },
  head: { appendChild () {} }, body: { appendChild () {} }
}

const core = skip ? null : await import(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url).href)
if (core) {
  await bootCore(core)
  const { default: noise } = await import('../export-kit/engine/effects/synth/noise.js')
  const choices = {}
  await registerEffectInstance(core, 'synth', 'noise', noise, choices)
  await finalizeEnums(core, choices)
}

const compile = source => core.compile(source)
const codes = result => result.diagnostics.map(diagnostic => diagnostic.code)
const find = (result, code) => result.diagnostics.filter(diagnostic => diagnostic.code === code)

// `let x = null` and `let x = undefined` must be rejected at the binding site.
for (const literal of ['null', 'undefined']) {
  test(`S004 rejects let bound to literal ${literal}`, { skip }, () => {
    const result = compile(`search synth\nlet x = ${literal}\nnoise().write(o0)`)
    const hits = find(result, 'S004')
    assert.equal(hits.length, 1, `expected exactly one S004 for ${literal}`)
    assert.equal(hits[0].severity, 'error')
    assert.match(hits[0].message, /^Cannot assign null or undefined/)
    assert.equal(hits[0].identifier, 'x')
  })
}

// Stable 2.x attributes S004 to the binding through `identifier` only: the pinned
// bundle emits no `location` on S004 (S003, by contrast, carries the read site).
test('S004 identifies the binding and carries no location on this pin', { skip }, () => {
  const result = compile('search synth\nlet x = null\nnoise().write(o0)')
  const hit = find(result, 'S004')[0]
  assert.equal(hit.identifier, 'x')
  assert.equal(hit.location, undefined)
})

// S004 is raised at the binding with the identifier; the binding does not enter
// scope, so each later read of it is additionally an S003.
test('S004 binding does not bind a symbol, so later reads are S003 too', { skip }, () => {
  const result = compile('search synth\nlet x = null\nnoise(speed: x).write(o0)')
  assert.deepEqual(codes(result), ['S004', 'S003'])
  const s004 = find(result, 'S004')[0]
  assert.equal(s004.severity, 'error')
  assert.match(s004.message, /Cannot assign null or undefined/)
  assert.equal(s004.identifier, 'x')
  const s003 = find(result, 'S003')[0]
  assert.equal(s003.identifier, 'x')
})

// `q` is deliberately not a built-in state name (time, frame, mouse, resolution, seed, a):
// reusing a state name here would suppress the downstream S003 and make the control vacuous.
test('S004 fires where a null literal arrives through another let', { skip }, () => {
  const result = compile('search synth\nlet q = null\nlet b = q\nnoise().write(o0)')
  assert.deepEqual(codes(result), ['S004', 'S003'])
  assert.equal(find(result, 'S004')[0].identifier, 'q')
  assert.equal(find(result, 'S003')[0].identifier, 'q')
})

// S003 controls: reading a binding before its let is reached.
test('S003 flags a variable read before its let is reached', { skip }, () => {
  const result = compile('search synth\nnoise(speed: later).write(o0)\nlet later = 0.5')
  const hits = find(result, 'S003')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].severity, 'error')
  assert.match(hits[0].message, /Variable used before assignment/)
  assert.equal(hits[0].identifier, 'later')
})

test('S003 fires once per reading use site, each with its own location', { skip }, () => {
  const result = compile('search synth\nnoise(speed: later).write(o0)\nnoise(speed: later).write(o1)\nlet later = 0.5')
  const hits = find(result, 'S003')
  assert.equal(hits.length, 2)
  assert.deepEqual(hits.map(hit => hit.location), [
    { line: 2, column: 14 },
    { line: 3, column: 14 }
  ])
})

// Built-in state names stay readable and never cascade into S003.
test('S003 does not fire for built-in state names used as let initializers', { skip }, () => {
  for (const name of ['time', 'a', 'seed']) {
    const result = compile(`search synth\nlet alias = ${name}\nnoise(speed: alias).write(o0)`)
    assert.deepEqual(codes(result), [], `state name ${name}`)
  }
})

test('S003 diagnostic carries the location of the reading use site', { skip }, () => {
  const result = compile('search synth\nnoise(speed: later).write(o0)\nlet later = 0.5')
  const hit = find(result, 'S003')[0]
  assert.ok(hit.location, 'expected a location on the S003 diagnostic')
  assert.equal(hit.location.line, 2)
  assert.equal(hit.location.column, 14)
})

test('S003 flags a forward read inside another let initializer', { skip }, () => {
  const result = compile('search synth\nlet a = later\nlet later = 0.5\nnoise().write(o0)')
  assert.deepEqual(codes(result), ['S003'])
  assert.equal(find(result, 'S003')[0].identifier, 'later')
})

test('S003 flags an identifier that is never declared', { skip }, () => {
  const result = compile('search synth\nlet x = zz\nnoise().write(o0)')
  assert.deepEqual(codes(result), ['S003'])
  assert.equal(find(result, 'S003')[0].identifier, 'zz')
})

// Valid let-binding controls: the same shapes must stay clean.
test('valid let bindings compile with no S004 or S003', { skip }, () => {
  const programs = [
    'search synth\nlet x = 0.5\nnoise(speed: x).write(o0)',
    'search synth\nlet a = 0.25\nlet b = a\nnoise(speed: b).write(o0)',
    'search synth\nlet later = 0.5\nnoise(speed: later).write(o0)'
  ]
  for (const program of programs) {
    const result = compile(program)
    assert.deepEqual(codes(result), [], program)
    assert.ok(result.plans.length > 0, 'expected a compiled plan')
  }
})
