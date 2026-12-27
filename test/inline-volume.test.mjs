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

class RecordingBackend {
  textures = new Map()
  createTexture (id, spec) { this.textures.set(id, { ...spec }) }
  destroyTexture (id) { this.textures.delete(id) }
}

let engine = null
async function boot () {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [['synth3d', 'noise3d'], ['synth', 'solid']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

async function compile (chain) {
  const core = await boot()
  const graph = core.compileGraph(`search synth, synth3d\n${chain}\nrender(o0)`)
  const pipeline = new core.Pipeline(graph, new RecordingBackend())
  pipeline.width = 256
  pipeline.height = 256
  pipeline.createSurfaces()
  return { graph, pipeline }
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
  assert.ok(!/sampler3D/.test(glsl), 'solid GLSL must not declare a 3D sampler')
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

test('the repo pipeline allocates the solid surface and no volume on that step', { skip }, async () => {
  const { graph, pipeline } = await compile('noise3d(volumeSize: x16).solid(color: #00ff00).write(o0)')
  const allocated = [...pipeline.backend.textures.keys()]
  assert.ok(allocated.includes('global_o0_write'))
  assert.equal(graph.stepStateKeys['1'].op, 'synth.solid')
  assert.deepEqual(graph.stepStateKeys['1'].state, {}, 'solid carries no volume state')
  assert.deepEqual(graph.stepStateKeys['0'].state.volumeCache, 'node_0_volumeCache')
})
