import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Regression (2.x): `_skip: true` on an inline starter must behave exactly like omitting the
// starter — the prior live input/domain stays bound, with no transition pass and no new state.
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
  for (const [ns, eff] of [
    ['synth', 'noise'], ['synth', 'solid'], ['synth3d', 'noise3d'],
    ['mixer', 'blendMode'], ['render', 'render3d'],
  ]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

const NS = 'search synth, synth3d, mixer, render'
async function compile (chain) {
  const core = await boot()
  return core.compileGraph(`${NS}\n${chain}\nrender(o0)`)
}

const ids = value => JSON.parse(JSON.stringify(value).replace(/node_\d+/g, 'node_X'))
// `_skip: false` is re-emitted as a literal when the chain is serialized and re-parsed, so the
// explicit-flag controls are compared with that literal stripped.
const withoutSkipFlag = value => JSON.parse(JSON.stringify(value).replace(/,"_skip":false/g, ''))
const shape = graph => graph.passes.map(pass => ({
  func: pass.effectFunc ?? null,
  program: (pass.program || '').replace(/^node_\d+_/, ''),
  inputs: ids(pass.inputs),
  outputs: ids(pass.outputs),
  uniforms: pass.uniforms,
}))

test('a skipped inline noise3d leaves noise() as the live input', { skip }, async () => {
  const graph = await compile('noise().noise3d(volumeSize: x16, _skip: true).write(o0)')
  assert.equal(graph.renderSurface, 'o0')

  // No noise3d pass, no volume allocation, no state slot for the skipped step.
  assert.deepEqual(graph.passes.filter(p => p.effectFunc === 'noise3d'), [])
  assert.equal(graph.textures.has('node_1_volumeCache'), false)
  assert.equal(graph.passes.filter(p => p.effectFunc === 'noise').length, 1)
  assert.deepEqual(Object.keys(graph.stepStateKeys), ['0'], 'the skipped step leaves no state slot')
  assert.deepEqual(graph.passes.filter(p => '_skip' in p.uniforms), [],
    'the skip flag is consumed, not re-emitted as a pass or a transition')

  // The terminal blit still reads noise(), i.e. the prior live input survives untouched.
  const blit = graph.passes.at(-1)
  assert.equal(blit.program, 'blit')
  assert.deepEqual(blit.inputs, { src: 'node_0_out' })
  assert.deepEqual(blit.outputs, { color: 'global_o0' })

  // Omission control: dropping the starter entirely must compile to the same program.
  const control = await compile('noise().write(o0)')
  assert.deepEqual(shape(graph), shape(control), 'a skipped starter leaves the graph untouched')
  assert.equal(graph.programs[graph.passes.at(-1).program].glsl,
    control.programs[control.passes.at(-1).program].glsl)

  // _skip: false is an ordinary starter, not an omission.
  const explicit = await compile('noise().noise3d(volumeSize: x16, _skip: false).write(o0)')
  assert.equal(explicit.passes.filter(p => p.effectFunc === 'noise3d').length, 1)
  assert.deepEqual(withoutSkipFlag(shape(explicit)), shape(await compile('noise().noise3d(volumeSize: x16).write(o0)')))
})

test('a skipped solid starter keeps the inline volume bound to render3d', { skip }, async () => {
  const graph = await compile('noise3d(volumeSize: x16).solid(_skip: true).render3d().write(o0)')
  assert.equal(graph.renderSurface, 'o0')

  assert.deepEqual(graph.passes.filter(p => p.effectFunc === 'solid'), [], 'skipped starter emits no pass')
  assert.equal(graph.textures.has('node_1_out'), false, 'no screen surface is allocated')
  assert.deepEqual(Object.keys(graph.stepStateKeys), ['0', '2'], 'the skipped step leaves no state slot')
  assert.deepEqual(graph.passes.filter(p => '_skip' in (p.uniforms || {})), [],
    'the skip flag is consumed, not re-emitted as a pass or a transition')

  const noise = graph.passes.filter(p => p.effectFunc === 'noise3d')
  assert.equal(noise.length, 1)
  assert.equal(noise[0].outputs.color, 'node_0_volumeCache')
  assert.deepEqual(noise[0].uniforms.volumeSize, 16)

  const render = graph.passes.filter(p => p.effectFunc === 'render3d')[0]
  assert.equal(render.inputs.volumeCache, 'node_0_volumeCache', 'the inline volume stays bound')
  assert.equal(render.uniforms.volumeSize, 16)
  assert.equal(render.uniforms.volumeSize_chain_0, 16)
  assert.equal(render.inheritsVolumeSize, true)

  // Omission control: the same chain with the skipped starter removed.
  const control = await compile('noise3d(volumeSize: x16).render3d().write(o0)')
  assert.deepEqual(shape(graph), shape(control), 'a skipped starter leaves the graph untouched')

  // _skip: false is an ordinary replacement: solid runs and breaks the volume chain.
  const explicit = await compile('noise3d(volumeSize: x16).solid(color: #00ff00, _skip: false).render3d().write(o0)')
  const solid = explicit.passes.filter(p => p.effectFunc === 'solid')
  assert.equal(solid.length, 1)
  assert.deepEqual(solid[0].inputs, {})
  const explicitRender = explicit.passes.filter(p => p.effectFunc === 'render3d')[0]
  assert.equal(explicitRender.inputs.volumeCache, 'inputTex3d')
  assert.notEqual(explicitRender.inputs.volumeCache, 'node_0_volumeCache')

  // Ordinary replacement control (starter kept without _skip) compiles the same way, apart from
  // the round-tripped `_skip: false` literal the graph serializer now carries.
  const ordinary = await compile('noise3d(volumeSize: x16).solid(color: #00ff00).render3d().write(o0)')
  assert.deepEqual(withoutSkipFlag(shape(explicit)), shape(ordinary))
})
