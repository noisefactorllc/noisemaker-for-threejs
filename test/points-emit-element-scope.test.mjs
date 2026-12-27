import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Regression (2.x, 490dc2b9 / 78a67e27): a LABELLED pointsEmit node must route its agent state
// through the element-id scope (`id_emit@render.pointsEmit`) that pointsRender and the points/*
// effects read, while the unlabelled node keeps its node scope (`node_1`). Life's own state is
// never agent-scoped: it stays chain-scoped (`_chain_N`) because one life instance drives one
// state texture per chain. Unlike test/state-scope-keys.test.mjs (mock backend + hand-written
// keys), this drives the real registered effects through the kit compiler.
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
  for (const [ns, eff] of [['synth', 'noise'], ['render', 'pointsEmit'], ['points', 'life'], ['render', 'pointsRender']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

async function compile (chain) {
  const core = await boot()
  const graph = core.compileGraph(`search synth, points, render\n${chain}\nrender(o0)`)
  const pipeline = new core.Pipeline(graph, new RecordingBackend())
  pipeline.width = 256
  pipeline.height = 256
  pipeline.createSurfaces()
  return { graph, pipeline }
}

const AGENT = 'id_emit@render.pointsEmit'
const funcs = (graph, name) => graph.passes.filter(pass => pass.effectFunc === name)

test('labelled pointsEmit scopes agent state to its element id, not the node', { skip }, async () => {
  const { graph, pipeline } = await compile('noise().pointsEmit(_id: "emit").life().pointsRender().write(o0)')

  const emit = funcs(graph, 'pointsEmit')
  assert.equal(emit.length, 2, 'pointsEmit expands to a state-initialising pair')
  for (const pass of emit) {
    assert.equal(pass.nodeId, 'node_1')
    if (!pass.inputs.xyzTex) continue
    assert.equal(pass.inputs.xyzTex, `global_xyz_${AGENT}`)
    assert.equal(pass.inputs.velTex, `global_vel_${AGENT}`)
    assert.equal(pass.inputs.rgbaTex, `global_rgba_${AGENT}`)
  }
  const statePass = emit.find(pass => pass.outputs.outXYZ)
  assert.deepEqual(statePass.outputs, {
    outXYZ: `global_xyz_${AGENT}`,
    outVel: `global_vel_${AGENT}`,
    outRGBA: `global_rgba_${AGENT}`,
  })

  // The registered pointsRender and life passes read the same agent state the label names.
  const render = funcs(graph, 'pointsRender')
  assert.ok(render.length > 0)
  for (const pass of render) {
    if (pass.inputs.xyzTex) assert.equal(pass.inputs.xyzTex, `global_xyz_${AGENT}`)
    if (pass.inputs.rgbaTex) assert.equal(pass.inputs.rgbaTex, `global_rgba_${AGENT}`)
  }
  const life = funcs(graph, 'life')
  assert.ok(life.length > 0)
  for (const pass of life) {
    if (pass.inputs.xyzTex) assert.equal(pass.inputs.xyzTex, `global_xyz_${AGENT}`)
  }

  // Life keeps its own per-chain state — chain scope, never the agent label.
  const lifeState = [...new Set(life.flatMap(pass =>
    Object.values(pass.inputs).filter(tex => typeof tex === 'string' && tex.includes('life'))))]
  assert.ok(lifeState.length > 0, 'life must carry its own state textures')
  for (const tex of lifeState) {
    assert.match(tex, /_chain_0$/, `${tex} must stay chain-scoped`)
    assert.ok(!tex.includes(AGENT), `${tex} must not take the agent scope`)
  }

  // The pipeline allocates exactly the agent state the graph references, plus chain-scoped life data.
  const allocated = [...pipeline.backend.textures.keys()]
  for (const surface of ['global_xyz', 'global_vel', 'global_rgba']) {
    assert.ok(allocated.includes(`${surface}_${AGENT}_read`), `${surface} agent state must be allocated`)
  }
  assert.ok(!allocated.some(key => key.startsWith('global_xyz_chain_')), 'labelled agent state must not be chain-scoped')
  assert.ok(allocated.includes('global_life_data_chain_0_read'))
})

test('the same graph without _id keeps node-scoped agent state', { skip }, async () => {
  const { graph } = await compile('noise().pointsEmit().life().pointsRender().write(o0)')
  const statePass = funcs(graph, 'pointsEmit').find(pass => pass.outputs.outXYZ)
  assert.equal(statePass.nodeId, 'node_1')
  assert.deepEqual(statePass.outputs, {
    outXYZ: 'global_xyz_node_1',
    outVel: 'global_vel_node_1',
    outRGBA: 'global_rgba_node_1',
  })
  for (const key of Object.values(statePass.outputs)) assert.ok(!key.includes('_chain_'))
  assert.ok(!('emit' in (graph.elementKeys || {})), 'no element key without a label')
})
