import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Regression (2.x): filter/lighting exposes a NAMED height surface. `heightTex: read(o1)` must
// bind the lighting pass's `heightMap` sampler to that surface while `inputTex` keeps the upstream
// chain texture, so the two inputs switch independently. `o2` is used as the alternative surface
// and an omitted `heightTex` is the control (it falls back to `inputTex`). Drives the shipped
// export-kit engine, booted the same way as test/seed-held.test.mjs.
const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
const skip = existsSync(CORE) ? false : 'kit engine missing — run `bash vendor/fetch.sh`'

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || {
  define() {},
  get() {},
  whenDefined() { return Promise.resolve() },
}
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } },
  head: { appendChild() {} },
  body: { appendChild() {} },
}

let engine = null
async function boot () {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [['synth', 'noise'], ['filter', 'lighting']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

const lightingPass = (graph) => {
  const passes = graph.passes.filter(pass => pass.effectFunc === 'lighting')
  assert.equal(passes.length, 1, 'exactly one lighting pass')
  return passes[0]
}

test('lighting binds a named height surface to heightMap and keeps inputTex separate', { skip }, async () => {
  const core = await boot()
  const graph = core.compileGraph([
    'search synth, filter',
    'noise().write(o1)',
    'noise().lighting(heightTex: read(o1)).write(o0)',
    'render(o0)',
  ].join('\n'))
  assert.equal(graph.renderSurface, 'o0')

  assert.deepEqual(
    graph.passes.map(pass => pass.effectFunc || pass.program),
    ['noise', 'blit', 'noise', 'lighting', 'blit'],
    'synth, write to o1, synth, lighting, write to o0'
  )
  assert.deepEqual(graph.passes[1].outputs, { color: 'global_o1' })

  const pass = lightingPass(graph)
  assert.equal(pass.inputs.heightMap, 'global_o1', 'heightMap reads the named surface o1')
  assert.equal(pass.inputs.inputTex, 'node_2_out', 'inputTex still reads the lighting chain input')
  assert.notEqual(pass.inputs.heightMap, pass.inputs.inputTex, 'the two inputs are distinct')

  const glsl = graph.programs[pass.program].glsl
  assert.match(glsl, /uniform\s+sampler2D\s+heightMap\s*;/)
  assert.match(glsl, /uniform\s+sampler2D\s+inputTex\s*;/)
})

test('omitted heightTex falls back to inputTex, o2 binds instead of o1', { skip }, async () => {
  const core = await boot()

  const omitted = lightingPass(core.compileGraph([
    'search synth, filter',
    'noise().lighting().write(o0)',
    'render(o0)',
  ].join('\n')))
  assert.equal(omitted.inputs.heightMap, omitted.inputs.inputTex, 'control: default height is the chain input')

  const named = lightingPass(core.compileGraph([
    'search synth, filter',
    'noise().write(o2)',
    'noise().lighting(heightTex: read(o2)).write(o0)',
    'render(o0)',
  ].join('\n')))
  assert.equal(named.inputs.heightMap, 'global_o2', 'heightMap follows the named surface o2')
  assert.equal(named.inputs.inputTex, 'node_2_out', 'inputTex is unaffected by the height surface')
})

// Boundary: a forward reference (o1 is written by a later step) still binds as a surface
// id instead of resolving to the chain input, and a second lighting pass that omits
// heightTex falls back to its own input — not to the previous pass's named surface.
test('a forward-referenced height surface binds as an id, and a later pass keeps its own default', { skip }, async () => {
  const core = await boot()

  const forward = lightingPass(core.compileGraph([
    'search synth, filter',
    'noise().lighting(heightTex: read(o1)).write(o0)',
    'noise().write(o1)',
    'render(o0)',
  ].join('\n')))
  assert.equal(forward.inputs.heightMap, 'global_o1', 'the later-written surface still binds by id')
  assert.equal(forward.inputs.inputTex, 'node_0_out')

  const graph = core.compileGraph([
    'search synth, filter',
    'noise().write(o1)',
    'noise().lighting(heightTex: read(o1)).lighting().write(o0)',
    'render(o0)',
  ].join('\n'))
  const passes = graph.passes.filter(pass => pass.effectFunc === 'lighting')
  assert.equal(passes.length, 2)
  assert.equal(passes[0].inputs.heightMap, 'global_o1')
  assert.equal(passes[1].inputs.heightMap, passes[1].inputs.inputTex, 'the second pass re-defaults')
  assert.equal(passes[1].inputs.heightMap, passes[0].outputs.fragColor, 'default is its own chain input')
  assert.notEqual(passes[1].inputs.heightMap, passes[0].inputs.heightMap, 'the named surface is not sticky')
})
