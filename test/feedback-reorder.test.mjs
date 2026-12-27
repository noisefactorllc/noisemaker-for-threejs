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
  for (const [ns, eff] of [['synth', 'noise'], ['filter', 'feedback'], ['filter', 'blur']]) {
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
// Unlabelled feedback state falls back to the node index, so its key follows the step number.
const unlabelled = nodeId => `${nodeId}__selfTex`
const selfTexState = (graph, nodeId) => graph.stepStateKeys[nodeId.slice(5)].state._selfTex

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

test('unlabelled feedback shifts by node index where labelled feedback stays pinned', { skip }, async () => {
  // Unlabelled feedback has no _id, so its self-texture key is derived from the step index and
  // does renumber when an earlier output chain is inserted. That is the baseline the labelled
  // key is measured against: same programs, only `_id: "hero"` differs.
  const plain = await compile('noise().feedback().write(o0)')
  const shifted = await compile('noise().write(o1)\nnoise().feedback().write(o0)')
  const plainLabelled = await compile('noise().feedback(_id: "hero").write(o0)')
  const shiftedLabelled = await compile('noise().write(o1)\nnoise().feedback(_id: "hero").write(o0)')

  // Baseline: unlabelled keys are the node index, before and after the insertion.
  const plainUn = feedbackPasses(plain, unlabelled('node_1'))
  assert.ok(plainUn.sample && plainUn.copy, 'plain: unlabelled passes keyed by node_1')
  assert.equal(selfTexState(plain, 'node_1'), unlabelled('node_1'), 'plain: state key is node_1__selfTex')
  const shiftedUn = feedbackPasses(shifted, unlabelled('node_3'))
  assert.ok(shiftedUn.sample && shiftedUn.copy, 'shifted: unlabelled passes keyed by node_3')
  assert.equal(selfTexState(shifted, 'node_3'), unlabelled('node_3'), 'shifted: state key is node_3__selfTex')
  assert.notEqual(unlabelled('node_1'), unlabelled('node_3'), 'unlabelled key moved with the node index')
  assert.equal(feedbackPasses(shifted, unlabelled('node_1')).sample, undefined,
    'the old unlabelled key is no longer used after the reorder')

  // Labelled key is identical in both programs and never equals the unlabelled keys.
  for (const [name, graph, nodeId] of [['plain', plainLabelled, 'node_1'], ['shifted', shiftedLabelled, 'node_3']]) {
    const labelled = feedbackPasses(graph, HERO)
    assert.ok(labelled.sample && labelled.copy, `${name}: labelled passes found`)
    assert.equal(selfTexState(graph, nodeId), HERO, `${name}: labelled state key stays id_hero`)
    assert.notEqual(HERO, unlabelled(nodeId), `${name}: labelled key does not fall back to the index`)
  }
  assert.equal(selfTexState(plainLabelled, 'node_1'), selfTexState(shiftedLabelled, 'node_3'),
    'the labelled state key text is unchanged across the insertion')
})

test('blur().write(o-blur) insertion leaves labelled feedback pinned and a second label independent', { skip }, async () => {
  const graph = await compile('noise().blur().write(o1)\nnoise().feedback(_id: "hero").write(o0)\nnoise().feedback(_id: "side").write(o2)')

  // The blur chain is a real inserted output between noise and the feedback chain.
  const blurWrites = colorWrites(graph)
  assert.equal(blurWrites[0], 'global_o1', 'inserted blur write survives on o1')
  assert.deepEqual(blurWrites.slice(1), ['global_o0', 'global_o2'], 'feedback writes keep o0 and o2')

  const heroPass = graph.passes.find(pass => pass.inputs?.selfTex === HERO)
  const sidePass = graph.passes.find(pass => pass.inputs?.selfTex === SIDE)
  assert.ok(heroPass && sidePass, 'both labelled self-textures are sampled')
  assert.notEqual(heroPass.nodeId, 'node_1', 'hero moved off its unshifted node index')
  assert.notEqual(heroPass.nodeId, sidePass.nodeId, 'hero and side are separate steps')
  assert.equal(selfTexState(graph, heroPass.nodeId), HERO, 'hero keeps id_hero after blur insertion')
  assert.equal(selfTexState(graph, sidePass.nodeId), SIDE, 'side keeps its own id_side key')
  assert.notEqual(HERO, SIDE, 'the two labels never collide')
  assert.notEqual(heroPass.inputs.selfTex, sidePass.inputs.selfTex, 'sampled textures stay distinct')
  // No unlabelled feedback is present, so no index-derived key may appear at all.
  for (const nodeId of [heroPass.nodeId, sidePass.nodeId]) {
    assert.notEqual(selfTexState(graph, nodeId), unlabelled(nodeId), `${nodeId}: no index fallback on a labelled node`)
  }
})

test('labelled, unlabelled and second-label feedback stay distinct across both insertions', { skip }, async () => {
  // One program shape, three feedback nodes: labelled hero, unlabelled (index-derived) and a
  // second label. Only the inserted leading chain differs, so any key change comes from the
  // reorder and nothing else.
  const tail = 'noise().feedback(_id: "hero").write(o0)\nnoise().feedback().write(o1)\nnoise().feedback(_id: "side").write(o2)'
  const cases = [
    ['plain', await compile(tail), ['global_o0', 'global_o1', 'global_o2'],
      [['node_1', HERO], ['node_4', unlabelled('node_4')], ['node_7', SIDE]]],
    ['noise-inserted', await compile(`noise().write(o3)\n${tail}`),
      ['global_o3', 'global_o0', 'global_o1', 'global_o2'],
      [['node_3', HERO], ['node_6', unlabelled('node_6')], ['node_9', SIDE]]],
    ['blur-inserted', await compile(`noise().blur().write(o3)\n${tail}`),
      ['global_o3', 'global_o0', 'global_o1', 'global_o2'],
      [['node_4', HERO], ['node_7', unlabelled('node_7')], ['node_10', SIDE]]]
  ]

  for (const [name, graph, order, pins] of cases) {
    assert.deepEqual(colorWrites(graph), order, `${name}: inserted write kept ahead of the feedback writes`)
    assert.equal(graph.renderSurface, 'o0', `${name}: render still targets o0`)
    const seen = new Set()
    for (const [nodeId, key] of pins) {
      assert.equal(selfTexState(graph, nodeId), key, `${name}: ${nodeId} state key`)
      const { sample, copy } = feedbackPasses(graph, key)
      assert.ok(sample && copy, `${name}: ${nodeId} has both feedback passes at ${key}`)
      assert.equal(graph.passes.indexOf(copy), graph.passes.indexOf(sample) + 1,
        `${name}: ${nodeId} sample and copy passes stay paired`)
      assert.ok(!seen.has(key), `${name}: ${key} is not shared with another feedback node`)
      seen.add(key)
    }
    // Only the unlabelled node may carry an index-derived key.
    assert.equal(pins[1][1], unlabelled(pins[1][0]), `${name}: unlabelled key is its own node index`)
    assert.notEqual(pins[0][1], unlabelled(pins[0][0]), `${name}: hero never falls back to its index`)
    assert.notEqual(pins[2][1], unlabelled(pins[2][0]), `${name}: side never falls back to its index`)
  }

  // The unlabelled key is the only one that moves; the two labels never move and never collide.
  const plainPins = cases[0][3]
  const noisePins = cases[1][3]
  const blurPins = cases[2][3]
  assert.equal(plainPins[0][1], noisePins[0][1], 'hero label pinned across noise insertion')
  assert.equal(plainPins[0][1], blurPins[0][1], 'hero label pinned across blur insertion')
  assert.equal(plainPins[2][1], noisePins[2][1], 'side label pinned across noise insertion')
  assert.equal(plainPins[2][1], blurPins[2][1], 'side label pinned across blur insertion')
  assert.notEqual(plainPins[1][1], noisePins[1][1], 'unlabelled key moved with the node index')
  assert.notEqual(plainPins[1][1], blurPins[1][1], 'unlabelled key moved past the blur insertion')
})
