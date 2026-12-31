import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Regression (2.x): a starter effect appended inline after a 3D source replaces the volume.
// `noise3d(...).solid(...)` must keep solid a plain 2D pass — its colour comes from the solid
// uniform, it samples no volume, and the terminal blit reads solid's own screen surface rather
// than the noise3d volume cache. Unlike test/compile-graph.test.mjs (vendor CDN bundle) this
// drives the shipped export-kit engine, booted the same way as
// test/points-emit-element-scope.test.mjs.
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
  for (const [ns, eff] of [['synth3d', 'noise3d'], ['synth', 'solid'], ['render', 'render3d']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

async function compile (chain) {
  const core = await boot()
  const graph = core.compileGraph(`search synth, synth3d, render\n${chain}\nrender(o0)`)
  return { graph }
}

const funcs = (graph, name) => graph.passes.filter(pass => pass.effectFunc === name)

test('a solid starter replaces the inline volume after noise3d', { skip }, async () => {
  const { graph } = await compile('noise3d(volumeSize: x16).solid(color: #00ff00).write(o0)')
  assert.equal(graph.renderSurface, 'o0')

  // The 3D source still allocates its volume, but nothing downstream samples it.
  const noise = funcs(graph, 'noise3d')
  assert.equal(noise.length, 1, 'noise3d compiles to one precompute pass')
  assert.equal(noise[0].outputs.color, 'node_0_volumeCache')
  assert.equal(noise[0].outputs.geoOut, 'node_0_geoBuffer')
  assert.deepEqual(noise[0].uniforms.volumeSize, 16)

  // solid is a standalone 2D pass: no volume/texture inputs at all.
  const solid = funcs(graph, 'solid')
  assert.equal(solid.length, 1)
  const pass = solid[0]
  assert.equal(pass.nodeId, 'node_1')
  assert.deepEqual(pass.inputs, {}, 'solid must not attach the noise3d volume')
  assert.deepEqual(pass.outputs, { color: 'node_1_out' })
  assert.deepEqual(pass.uniforms.color, [0, 1, 0, 1], 'colour comes from the DSL literal #00ff00')
  assert.equal(pass.uniforms.alpha, 1)

  // Its shader is the constant-colour 2D program, not a volume raymarch.
  const program = graph.programs[pass.program]
  assert.ok(program, 'solid program is emitted')
  const glsl = program.glsl || program.fragment
  assert.match(glsl, /void\s+main\s*\(/)
  assert.match(glsl, /fragColor\s*=\s*vec4\(color \* alpha, alpha\)/)
  assert.deepEqual(Object.keys(program.defines || {}), [], 'no volume defines on the starter')

  // The volume is a 3D cache spec; solid's output is a screen-sized 2D surface.
  assert.equal(graph.textures.get('node_0_volumeCache').format, 'rgba16f')
  assert.deepEqual(graph.textures.get('node_1_out').width, 'screen')
  assert.deepEqual(graph.textures.get('node_1_out').height, 'screen')

  // Output comes from solid's surface, straight to o0.
  const blit = graph.passes.at(-1)
  assert.equal(blit.program, 'blit')
  assert.deepEqual(blit.inputs, { src: 'node_1_out' })
  assert.deepEqual(blit.outputs, { color: 'global_o0' })
})

test('the solid step after noise3d retains no volume state', { skip }, async () => {
  const { graph } = await compile('noise3d(volumeSize: x16).solid(color: #00ff00).write(o0)')
  assert.equal(graph.stepStateKeys['1'].op, 'synth.solid')
  assert.deepEqual(graph.stepStateKeys['1'].state, {}, 'solid carries no volume state')
  assert.deepEqual(graph.stepStateKeys['0'].state.volumeCache, 'node_0_volumeCache')
})

test('render3d after a solid starter reads its default volume, not the inline noise3d one', { skip }, async () => {
  const { graph } = await compile('noise3d(volumeSize: x16).solid(color: #00ff00).render3d().write(o0)')
  assert.equal(graph.renderSurface, 'o0')

  const solid = funcs(graph, 'solid')
  assert.equal(solid.length, 1)
  assert.deepEqual(solid[0].inputs, {}, 'solid still breaks the volume chain')

  const render = funcs(graph, 'render3d')
  assert.equal(render.length, 1)
  const pass = render[0]
  assert.equal(pass.nodeId, 'node_2')
  // solid emitted no volume, so render3d falls back to its own default sampler.
  assert.equal(pass.inputs.volumeCache, 'inputTex3d')
  assert.notEqual(pass.inputs.volumeCache, 'node_0_volumeCache')
  assert.equal(pass.uniforms.volumeSize, 64, 'render3d keeps its default 64 outside the chain')

  // Control: the ordinary chain does inherit the upstream volume and its x16 size.
  const { graph: direct } = await compile('noise3d(volumeSize: x16).render3d().write(o0)')
  const directPass = funcs(direct, 'render3d')[0]
  assert.equal(directPass.inputs.volumeCache, 'node_0_volumeCache')
  assert.equal(directPass.uniforms.volumeSize, 16, 'volumeSize is inherited from noise3d(x16)')
})

// Positive counterpart to the case above: the skipped solid is not executed, so the volume
// stays bound and the whole graph is the plain noise3d -> render3d chain.
test('a skipped solid preserves the volume bound to render3d', { skip }, async () => {
  const { graph } = await compile('noise3d(volumeSize: x16).solid(_skip: true).render3d().write(o0)')
  assert.equal(graph.renderSurface, 'o0')

  // The skipped starter emits no pass at all — nothing to execute for solid.
  assert.deepEqual(funcs(graph, 'solid'), [], 'a skipped solid compiles to no pass')
  assert.equal(graph.textures.has('node_1_out'), false, 'no screen surface is allocated for the skipped solid')
  assert.deepEqual(Object.keys(graph.stepStateKeys), ['0', '2'], 'the skipped step leaves no state slot')

  // The volume cache from noise3d is still live and still feeds render3d.
  const noise = funcs(graph, 'noise3d')
  assert.equal(noise.length, 1)
  assert.equal(noise[0].outputs.color, 'node_0_volumeCache')
  assert.deepEqual(noise[0].uniforms.volumeSize, 16)
  assert.equal(graph.textures.get('node_0_volumeCache').format, 'rgba16f')

  const render = funcs(graph, 'render3d')
  assert.equal(render.length, 1)
  const pass = render[0]
  assert.equal(pass.nodeId, 'node_2')
  assert.equal(pass.inputs.volumeCache, 'node_0_volumeCache', 'the inline volume stays bound')
  assert.equal(pass.uniforms.volumeSize, 16)
  assert.equal(pass.uniforms.volumeSize_chain_0, 16)
  assert.equal(pass.inheritsVolumeSize, true)

  // Control: the same chain with the solid pass removed entirely.
  const { graph: control } = await compile('noise3d(volumeSize: x16).render3d().write(o0)')
  assert.deepEqual(funcs(control, 'solid'), [])
  const controlPass = funcs(control, 'render3d')[0]
  assert.equal(controlPass.nodeId, 'node_1')
  assert.equal(controlPass.inputs.volumeCache, 'node_0_volumeCache')
  assert.equal(controlPass.uniforms.volumeSize, 16)

  // Apart from node ids and step numbering the two graphs are the same program sequence.
  const ids = v => JSON.parse(JSON.stringify(v).replace(/node_\d+/g, 'node_X'))
  const shape = g => g.passes.map(p => ({
    func: p.effectFunc,
    program: (p.program || '').replace(/^node_\d+_/, ''),
    inputs: ids(p.inputs),
    outputs: ids(p.outputs),
    uniforms: p.uniforms,
  }))
  assert.deepEqual(shape(graph), shape(control), 'a skipped solid leaves the graph untouched')
  assert.equal(graph.programs[pass.program].glsl, control.programs[controlPass.program].glsl)

  const blit = graph.passes.at(-1)
  assert.equal(blit.program, 'blit')
  assert.deepEqual(blit.inputs, { src: 'node_2_out' })
  assert.deepEqual(blit.outputs, { color: 'global_o0' })
})

// Boundary: two 3D sources in one chain. render3d must inherit the *nearest* upstream
// volume (the last noise3d), not the first one, and each source keeps its own size.
test('render3d after two noise3d sources inherits the nearest volume', { skip }, async () => {
  const { graph } = await compile('noise3d(volumeSize: x16).noise3d(volumeSize: x32).render3d().write(o0)')

  const noise = funcs(graph, 'noise3d')
  assert.equal(noise.length, 2)
  assert.equal(noise[0].outputs.color, 'node_0_volumeCache')
  assert.equal(noise[1].outputs.color, 'node_1_volumeCache')
  assert.deepEqual(noise.map(pass => pass.uniforms.volumeSize), [16, 32], 'each source keeps its own size')

  const render = funcs(graph, 'render3d')
  assert.equal(render.length, 1)
  assert.equal(render[0].inputs.volumeCache, 'node_1_volumeCache', 'nearest volume, not the first')
  assert.equal(render[0].uniforms.volumeSize, 32, 'size follows the bound volume')
  assert.equal(render[0].inheritsVolumeSize, true)
})
