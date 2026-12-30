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

// A label must survive more than one insertion, not just a single leading chain: the key is
// text compared across compiles, so a second insertion (itself multi-node) must not move it.
test('a label survives two stacked insertions and never falls back to the index', { skip }, async () => {
  const plain = await compile('noise().feedback(_id: "hero").write(o0)')
  const stacked = await compile('noise().write(o1)\nnoise().blur().write(o2)\nnoise().feedback(_id: "hero").write(o0)')

  assert.deepEqual(colorWrites(stacked), ['global_o1', 'global_o2', 'global_o0'], 'both insertions keep their surfaces ahead of o0')
  assert.equal(stacked.renderSurface, 'o0', 'render still targets o0')

  const before = feedbackPasses(plain, HERO)
  const after = feedbackPasses(stacked, HERO)
  assert.ok(before.sample && before.copy, 'unshifted: both passes keyed by id_hero')
  assert.ok(after.sample && after.copy, 'stacked: both passes still keyed by id_hero')
  assert.equal(after.sample.inputs.selfTex, before.sample.inputs.selfTex, 'the sampled key is identical to the unshifted program')
  assert.equal(after.copy.outputs.fragColor, before.copy.outputs.fragColor, 'the copy target is identical to the unshifted program')
  assert.equal(selfTexState(stacked, after.sample.nodeId), HERO, 'state key still id_hero after two insertions')
  // The step moved, so the pin cannot be explained by the node index standing still.
  assert.notEqual(after.sample.nodeId, before.sample.nodeId, 'the feedback step really moved down the chain')
  assert.notEqual(HERO, unlabelled(after.sample.nodeId), 'no index fallback on the labelled node')
})

// The _id grammar is a string literal of letters, digits and '_' starting with a letter. Anything
// else is a compile error, never a silently index-derived key: a typo must not quietly disable
// pinning.
test('malformed _id spellings are rejected and never fall back to an index key', { skip }, async () => {
  const bad = ['""', '"1hero"', '"_hero"', '"a.b"', '3', '"hero-side"', '"hero "', 'true']
  for (const spelling of bad) {
    await assert.rejects(
      () => compile(`noise().feedback(_id: ${spelling}).write(o0)`),
      err => {
        assert.equal(err.code, 'ERR_COMPILATION_FAILED', `${spelling}: rejected as a compilation failure`)
        assert.ok(err.diagnostics.some(d => d.code === 'S001' && d.severity === 'error'),
          `${spelling}: S001 names the _id grammar`)
        return true
      },
      `${spelling} must not compile`
    )
  }

  // Upper boundary of the same grammar: capitals, inner digits and doubled underscores are legal.
  for (const spelling of ['Hero2_X', 'a__b']) {
    const graph = await compile(`noise().feedback(_id: "${spelling}").write(o0)`)
    assert.equal(selfTexState(graph, feedbackPasses(graph, `id_${spelling}@filter.feedback__selfTex`).sample.nodeId),
      `id_${spelling}@filter.feedback__selfTex`, `${spelling}: a legal identifier keeps its own key`)
  }
})

// `_id: "node_3"` is a legal identifier and is also the shape of an index-derived key, so the two
// must stay textually distinct or the labelled node would adopt the unlabelled node's texture.
test('an _id spelled like an index key does not collide with that index', { skip }, async () => {
  const graph = await compile('noise().write(o1)\nnoise().feedback().write(o2)\nnoise().feedback(_id: "node_3").write(o0)')

  const indexKeyed = unlabelled('node_3')
  const labelled = 'id_node_3@filter.feedback__selfTex'
  assert.notEqual(indexKeyed, labelled, 'the two keys differ as text')
  assert.ok(graph.passes.some(pass => pass.inputs?.selfTex === indexKeyed), 'the unlabelled step keeps node_3__selfTex')
  assert.ok(graph.passes.some(pass => pass.inputs?.selfTex === labelled), 'the labelled step keeps id_node_3@filter.feedback__selfTex')
  // Pair each sampling pass with the state of its own step, so this never depends on a node index.
  const samplers = graph.passes.filter(pass => pass.inputs?.selfTex)
  assert.equal(samplers.length, 2, 'exactly one sampling pass per feedback node')
  for (const pass of samplers) {
    assert.equal(selfTexState(graph, pass.nodeId), pass.inputs.selfTex, `${pass.nodeId}: state key matches its sampled texture`)
  }
})

// A duplicate label is a warning, not an error: compilation succeeds, the first claimant keeps the
// label, and every later claimant falls back to its own index so no two nodes share a texture.
test('a duplicate _id warns, keeps the first claimer and never shares a texture', { skip }, async () => {
  const warnings = []
  const realWarn = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  let graph
  try {
    graph = await compile('noise().feedback(_id: "hero").write(o0)\nnoise().feedback(_id: "hero").write(o1)\nnoise().feedback(_id: "hero").write(o2)')
  } finally {
    console.warn = realWarn
  }

  const s010 = warnings.filter(line => line.includes('S010'))
  assert.ok(s010.length >= 1, `the duplicate _id is reported as S010 (saw ${s010.length})`)
  assert.deepEqual(Object.keys(graph.elementKeys), ['hero'], 'only one element carries the label')

  const steps = Object.entries(graph.stepStateKeys).filter(([, entry]) => entry.op === 'filter.feedback')
  assert.equal(steps.length, 3, 'all three feedback steps exist')
  const keys = steps.map(([node]) => selfTexState(graph, `node_${node}`))
  assert.equal(new Set(keys).size, keys.length, 'no two feedback steps share a self-texture')
  assert.equal(keys.filter(key => key === HERO).length, 1, 'exactly one step holds id_hero')
  const fallbacks = steps.filter(([node]) => selfTexState(graph, `node_${node}`) === unlabelled(`node_${node}`))
  assert.equal(fallbacks.length, 2, 'the two displaced steps keep their own index key')
  assert.deepEqual(colorWrites(graph), ['global_o0', 'global_o1', 'global_o2'], 'every write still lands')
})

// Behaviour recorded rather than endorsed: the _id guard's uniqueness scope is the label text
// within one compiled block, while the runtime key namespace is (label, effect). A blur label and
// a feedback label with the same text therefore warn S010 and the feedback step loses its pin,
// even though `id_hero@filter.blur__blurTemp` and `id_hero@filter.feedback__selfTex` are distinct
// keys that could coexist. Pinned so a future scope change is a deliberate, visible decision.
test('a label shared across two effects warns and displaces the later element', { skip }, async () => {
  const warnings = []
  const realWarn = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  let graph
  try {
    graph = await compile('noise().blur(_id: "hero").write(o1)\nnoise().feedback(_id: "hero").write(o0)')
  } finally {
    console.warn = realWarn
  }

  assert.ok(warnings.some(line => line.includes('S010')), 'the shared label across effects is reported as S010')
  assert.deepEqual(Object.keys(graph.elementKeys), ['hero'], 'only the first element keeps the label')
  assert.equal(graph.elementKeys.hero.key, 'id_hero@filter.blur', 'the blur element won the label')

  // The visible consequence, and the invariant that still holds: the feedback step falls back to
  // its own index key, so it can never alias the blur element's state.
  const [node] = Object.entries(graph.stepStateKeys)
    .filter(([, entry]) => entry.op === 'filter.feedback' && entry.state?._selfTex)
    .map(([key]) => key)
  assert.equal(selfTexState(graph, `node_${node}`), unlabelled(`node_${node}`), 'the feedback step keeps its own index key')
  assert.notEqual(selfTexState(graph, `node_${node}`), 'id_hero@filter.feedback__selfTex',
    'the displaced step does not adopt the label the blur element won')
})
