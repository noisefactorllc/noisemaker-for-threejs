import assert from 'node:assert/strict'
import test from 'node:test'

// Offline: no renderer, no node_modules. Boot the vendored stable core and the
// effect descriptors, then read the color arguments out of the compiled graph.
globalThis.HTMLElement = class {}
globalThis.customElements = { define () {}, get () {}, whenDefined () { return Promise.resolve() } }
globalThis.window = globalThis
globalThis.document = {
  createElement () { return { style: {}, getContext () { return null }, appendChild () {}, setAttribute () {} } },
  createElementNS () { return { style: {} } },
  head: { appendChild () {} },
  body: { appendChild () {} },
}

const { bootCore, finalizeEnums, registerEffectInstance } = await import('../src/effects/register-effect.js')
const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
await bootCore(core)
const choices = {}
for (const [ns, eff] of [['synth', 'solid'], ['filter', 'grade']]) {
  const mod = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
  await registerEffectInstance(core, ns, eff, mod.default, choices)
}
await finalizeEnums(core, choices)

// Compile one statement and return the uniforms of the pass whose effect matches.
// Compiled passes key effects with a dot (`filter.grade`), so accept either form.
function uniformsOf (effectKey, statement) {
  const dotted = effectKey.replace('/', '.')
  const source = `search synth, filter\n${statement}\nrender(o0)`
  const graph = core.compileGraph(source)
  const pass = graph.passes.find((p) => p.effectKey === dotted || p.effectKey === effectKey ||
    p.program?.endsWith(`_${effectKey}`) || p.name === 'main' && p.effectFunc === effectKey.split('/')[1])
  assert.ok(pass, `no pass for ${effectKey} in ${statement}`)
  return pass.uniforms
}

const EXACT = [0.1234567891, 0.9876543211, 0.5555555555]
// Alpha must not sit on the 8-bit grid either: 0.6666666666666666 is exactly
// 170/255, i.e. already a legal 8-bit value, so the "unrounded" check could not
// distinguish a snapped value from a verbatim one. phi-1 has no such alias.
const ALPHA = 0.6180339887498949
const EXACT4 = [...EXACT, ALPHA]
// The 8-bit quantized neighbours these values must NOT be stored as.
const q8 = (v) => Math.round(v * 255) / 255

test('vec3(...) color argument keeps binary64 precision (no 8-bit rounding)', () => {
  const u = uniformsOf('synth/solid', `solid(color: vec3(${EXACT.join(', ')})).write(o0)`)
  assert.equal(u.color.length, 3)
  assert.deepEqual(Array.from(u.color), EXACT)
  for (const [i, v] of EXACT.entries()) {
    assert.notEqual(u.color[i], q8(v), `component ${i} was quantized to 8 bits`)
  }
})

test('vec4(...) color argument keeps all four components unrounded', () => {
  const u = uniformsOf('synth/solid', `solid(color: vec4(${EXACT4.join(', ')})).write(o0)`)
  assert.equal(u.color.length, 4)
  assert.deepEqual(Array.from(u.color), EXACT4)
  for (const [i, v] of EXACT4.entries()) {
    assert.notEqual(u.color[i], q8(v), `component ${i} was quantized to 8 bits`)
  }
})

test('vec3 param outside color type also keeps precision', () => {
  const u = uniformsOf('filter/grade', `solid().grade(shadowTint: vec3(${EXACT.join(', ')})).write(o0)`)
  assert.deepEqual(Array.from(u.shadowTint), EXACT)
})

test('hex colors still resolve exactly to their 8-bit values', () => {
  const six = uniformsOf('synth/solid', 'solid(color: #336699).write(o0)')
  assert.deepEqual(Array.from(six.color).slice(0, 3), [0x33 / 255, 0x66 / 255, 0x99 / 255])

  const eight = uniformsOf('synth/solid', 'solid(color: #336699cc).write(o0)')
  assert.deepEqual(Array.from(eight.color), [
    parseInt('33', 16) / 255, parseInt('66', 16) / 255, parseInt('99', 16) / 255, parseInt('cc', 16) / 255,
  ])

  const three = uniformsOf('synth/solid', 'solid(color: #39c).write(o0)')
  assert.deepEqual(Array.from(three.color).slice(0, 3), [0x33 / 255, 0x99 / 255, 0xcc / 255])
})

test('color values that do not survive an 8-bit grid are reported verbatim, not snapped', () => {
  const odd = [0.0019607843137254902, 0.5019607843137255, 0.75]
  const u = uniformsOf('synth/solid', `solid(color: vec3(${odd.join(', ')})).write(o0)`)
  assert.deepEqual(Array.from(u.color), odd)
})
