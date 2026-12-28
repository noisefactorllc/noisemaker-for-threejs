// Regression: JavaScript Object.prototype members (__proto__, constructor, toString, valueOf,
// hasOwnProperty) used as DSL let bindings, effect names, surface names, `_id` labels or effect
// parameter names must never mutate a prototype, never surface Object.prototype members as valid
// bindings/effects, and never escape as an uncaught TypeError.
import test from 'node:test'
import assert from 'node:assert/strict'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

const CORE = new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url).href
const RESERVED = ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty']

globalThis.HTMLElement = class {}
globalThis.customElements = { define () {}, get () {}, whenDefined () { return Promise.resolve() } }
globalThis.window = globalThis
globalThis.document = {
  createElement () { return { style: {}, getContext () { return null }, appendChild () {}, setAttribute () {} } },
  createElementNS () { return { style: {} } },
  head: { appendChild () {} },
  body: { appendChild () {} },
}

const core = await import(CORE)
await bootCore(core)
const choices = {}
for (const [ns, name] of [['synth', 'noise'], ['synth', 'solid'], ['filter', 'blur'], ['filter', 'feedback']]) {
  const mod = await import(new URL(`../export-kit/engine/effects/${ns}/${name}.js`, import.meta.url).href)
  await registerEffectInstance(core, ns, name, mod.default, choices)
}
await finalizeEnums(core, choices)

const program = (lines) => ['search synth, filter, render', ...lines, 'render(o0)'].join('\n')
const compile = (lines) => core.compile(program(lines))
const step = (compiled, op) => compiled.plans.flatMap((plan) => plan.chain).find((s) => s.op === op)
const protoSnapshot = () => Object.getOwnPropertyNames(Object.prototype).sort().join(',')
const before = protoSnapshot()

test('prototype-key let bindings resolve to their bound value, not a prototype member', () => {
  for (const key of RESERVED) {
    const compiled = compile([`let ${key} = 0.5`, `solid(alpha: ${key}).write(o0)`])
    assert.deepEqual(compiled.diagnostics, [], `no diagnostics for ${key}`)
    assert.equal(step(compiled, 'synth.solid').args.alpha.value, 0.5, `bound value for ${key}`)
  }
})

test('a let binding shadowing an effect name binds the value without leaking into later programs', () => {
  const shadowed = compile(['let noise = 0.25', 'solid(alpha: noise).write(o0)'])
  assert.deepEqual(shadowed.diagnostics, [])
  assert.equal(step(shadowed, 'synth.solid').args.alpha.value, 0.25)
  assert.equal(step(shadowed, 'synth.noise'), undefined)
  const later = compile(['noise().write(o0)'])
  assert.deepEqual(later.diagnostics, [])
  assert.ok(step(later, 'synth.noise'), 'noise() is an effect again in a later program')
})

test('prototype-key effect names are clean unknown-effect diagnostics, never a throw', () => {
  for (const key of RESERVED) {
    const compiled = compile([`noise().${key}(seed: 3).write(o0)`])
    assert.deepEqual(compiled.diagnostics.map((d) => d.code), ['S001'], `${key} reported as S001`)
    assert.match(compiled.diagnostics[0].message, new RegExp(`Unknown effect: '${key}'`, 'g'), key)
    assert.ok(step(compiled, 'synth.noise'), 'the preceding effect still compiles')
    assert.equal(step(compiled, `synth.${key}`), undefined, `${key} never resolves to an op`)
  }
})

test('prototype-key surface names are rejected exactly like any other unknown surface', () => {
  assert.throws(() => compile(['noise().write(o999)']), { name: 'SyntaxError' })
  for (const surface of ['o__proto__', 'o_constructor', 'valueOf', 'o_toString']) {
    assert.throws(() => compile([`noise().write(${surface})`]), { name: 'SyntaxError' }, surface)
  }
  assert.equal({}.o999, undefined, 'no surface key leaked onto Object.prototype')
})

test('prototype-key `_id` labels become own keys holding real nodes, not prototype members', () => {
  for (const label of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
    const graph = core.compileGraph(program([`noise().blur(_id: "${label}").write(o0)`]))
    assert.ok(Object.hasOwn(graph.elementKeys, label), `${label} is an own key`)
    assert.equal(typeof graph.elementKeys[label], 'object', `${label} is a node, not a function`)
    assert.match(graph.elementKeys[label].key, new RegExp(`^id_${label}@filter\\.blur`), label)
  }
})

test('effect parameter names taken from JSON prototype keys never reach the enum trees', async () => {
  const globals = JSON.parse('{"__proto__":{"type":"float","default":0.5,"choices":{"a":1}},' +
    '"constructor":{"type":"float","default":2,"choices":{"b":2}},' +
    '"alpha":{"type":"float","default":1,"choices":{"low":0.1}}}')
  const collected = {}
  await registerEffectInstance(core, 'synth', 'protoProbe', { func: 'protoProbe', globals, passes: [] }, collected)
  await finalizeEnums(core, collected)
  assert.equal(Object.getPrototypeOf(collected.synth.protoProbe), null, 'choice store is null-prototype')
  assert.deepEqual(Object.keys(collected.synth.protoProbe), ['alpha'])
  assert.deepEqual(Object.keys(collected.synth.protoProbe.alpha), ['low'])
  const compiled = compile(['solid(alpha: 0.5).protoProbe(alpha: 0.5).write(o0)'])
  const args = step(compiled, 'synth.protoProbe').args
  assert.deepEqual(Object.keys(args), ['alpha'], 'prototype-key parameters are not bindable')
  assert.equal(args.alpha, 0.5)
  assert.equal(Object.hasOwn(Object.prototype, 'a'), false, 'choice name "a" never hijacks the prototype')
})

test('no Object.prototype mutation across the whole run', () => {
  assert.equal(protoSnapshot(), before)
  assert.equal(Object.keys(Object.prototype).length, 0)
  assert.equal(Object.getPrototypeOf({}), Object.prototype)
})

test('API lookups for prototype-key names stay undefined', () => {
  for (const key of [...RESERVED, 'prototype']) {
    assert.equal(core.getEffect(key), undefined, key)
  }
})
