import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Regression (2.x): a feedback node's persistent self-texture is keyed by its `_id`, not by the
// position of its chain in the program. Inserting an unrelated output chain on its own line
// above the feedback step must not renumber (and so reset) the texture it samples each frame.
// Boots the shipped export-kit engine the same way as test/inline-volume.test.mjs.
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
  for (const [ns, eff] of [['synth', 'noise'], ['filter', 'feedback']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

async function compile (chain) {
  const core = await boot()
  const graph = core.compileGraph(`search synth, filter\n${chain}\nrender(o0)`)
  return graph
}

const HERO = 'id_hero@filter.feedback__selfTex'
const SIDE = 'id_side@filter.feedback__selfTex'
const colorWrites = graph => graph.passes.filter(pass => pass.outputs?.color).map(pass => pass.outputs.color)

// A feedback node compiles to two passes: the sampler that reads its persistent texture
// (`inputs.selfTex`) and the copy that writes that same texture back (`outputs.fragColor`).
const feedbackPasses = (graph, key) => ({
  sample: graph.passes.find(pass => pass.inputs?.selfTex === key),
  copy: graph.passes.find(pass => pass.effectFunc === 'feedback' && pass.outputs?.fragColor === key)
})

test('feedback keeps both of its passes keyed by _id when an earlier output chain is inserted', { skip }, async () => {
  // Same feedback chain, once alone and once below an unrelated `noise().write(o1)` chain that
  // sits on its own line (newline, not another link on the feedback chain).
  const plain = await compile('noise().feedback(_id: "hero").write(o0)')
  const shifted = await compile('noise().write(o1)\nnoise().feedback(_id: "hero").write(o0)')

  for (const [name, graph] of [['plain', plain], ['shifted', shifted]]) {
    const { sample, copy } = feedbackPasses(graph, HERO)
    assert.ok(sample, `${name}: a pass samples the hero self-texture`)
    assert.ok(copy, `${name}: a feedback pass writes the hero self-texture`)
    assert.equal(sample.inputs.selfTex, HERO, `${name}: sample pass inputs.selfTex is the _id key`)
    // Second feedback pass: the copy that refreshes the persistent texture each frame.
    assert.equal(copy.outputs.fragColor, HERO, `${name}: second pass outputs.fragColor is the _id key`)
    assert.equal(graph.stepStateKeys[copy.nodeId.slice(5)].state._selfTex, HERO, `${name}: state key unchanged`)
  }

  // The inserted chain is a real, separately numbered write above the feedback output.
  assert.deepEqual(colorWrites(shifted), ['global_o1', 'global_o0'], 'inserted global_o1 write survives')
  assert.equal(shifted.renderSurface, 'o0', 'render still targets o0')
})

test('second feedback keeps its _id state key after a reorder and both remain distinct', { skip }, async () => {
  const graph = await compile('noise().write(o1)\nnoise().feedback(_id: "hero").write(o0)\nnoise().feedback(_id: "side").write(o2)')

  const hero = feedbackPasses(graph, HERO)
  const side = feedbackPasses(graph, SIDE)
  for (const [name, pair] of [['hero', hero], ['side', side]]) {
    assert.ok(pair.sample, `${name}: sampling pass found`)
    assert.ok(pair.copy, `${name}: copy pass found`)
    assert.equal(pair.sample.inputs.selfTex, pair.copy.outputs.fragColor, `${name}: both passes agree`)
  }
  assert.notEqual(hero.sample.inputs.selfTex, side.sample.inputs.selfTex, 'labels stay distinct')
  assert.notEqual(hero.copy.outputs.fragColor, side.copy.outputs.fragColor, 'copy outputs stay distinct')

  // The inserted chain is still present and first; both feedback writes follow it.
  const writes = colorWrites(graph)
  assert.equal(writes[0], 'global_o1', 'inserted global_o1 write is kept')
  assert.deepEqual(writes.slice(1), ['global_o0', 'global_o2'], 'feedback writes keep their surfaces')
})
