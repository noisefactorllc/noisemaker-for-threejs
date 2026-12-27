import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Regression (2.x, W14 contract 490dc2b9 / bc19d7c9): an element `_id` written inside a
// let-bound chain must key that element's persistent state by the label alone, so two
// distinct labels in one `let`-bound program never collapse onto one texture, and a label
// placed in a `let` value that is invoked more than once is S011 instead of silently
// sharing one id. Driven through the shipped export-kit core and definitions.
const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
if (!existsSync(CORE)) {
  throw new Error(`kit engine missing at ${CORE} — run \`bash vendor/fetch.sh\``)
}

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
  for (const [ns, eff] of [['synth', 'noise'], ['filter', 'feedback'], ['render', 'pointsEmit']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

const program = lines => ['search synth, points, render, filter', ...lines, 'render(o0)'].join('\n')
const graphOf = async lines => (await boot()).compileGraph(program(lines))
const diagsOf = async lines => (await boot()).compile(program(lines)).diagnostics ?? []

// State recorded for every step of one effect, in compile order.
const statesOf = (graph, op) => Object.values(graph.stepStateKeys)
  .filter(entry => entry.op === op)
  .map(entry => entry.state)

const FEEDBACK = 'id_hero@filter.feedback__selfTex'
const SIDE = 'id_side@filter.feedback__selfTex'
// pointsEmit routes its agent state through the element-id scope that pointsRender and the
// points/* effects read; the label, not the node index, is the whole key.
const AGENT_KEYS = ['global_xyz', 'global_vel', 'global_rgba'].map(surface => `${surface}_id_emit@render.pointsEmit`)

const feedbackPasses = (graph, key) => ({
  sample: graph.passes.find(pass => pass.inputs?.selfTex === key),
  copy: graph.passes.find(pass => pass.effectFunc === 'feedback' && pass.outputs?.fragColor === key),
})

test('feedback and pointsEmit labels inside one let-bound chain keep distinct _id keys', async () => {
  const graph = await graphOf([
    'let a = noise()',
    'a().feedback(_id: "hero").pointsEmit(_id: "emit").write(o0)',
  ])

  // Both labels are registered as elements, and each names only its own state.
  assert.deepEqual(Object.keys(graph.elementKeys).sort(), ['emit', 'hero'])
  assert.deepEqual(statesOf(graph, 'filter.feedback'), [{ _selfTex: FEEDBACK }])
  const [emitState] = statesOf(graph, 'render.pointsEmit')
  assert.equal(emitState.global_xyz, AGENT_KEYS[0])
  assert.equal(emitState.global_vel, AGENT_KEYS[1])
  assert.equal(emitState.global_rgba, AGENT_KEYS[2])

  // The feedback node's two passes both address the hero self-texture, and neither key
  // falls back to the node index.
  const { sample, copy } = feedbackPasses(graph, FEEDBACK)
  assert.ok(sample, 'a feedback pass samples id_hero@filter.feedback__selfTex')
  assert.ok(copy, 'a feedback pass writes id_hero@filter.feedback__selfTex')
  assert.equal(sample.nodeId, copy.nodeId, 'both feedback passes belong to one step')
  assert.ok(!FEEDBACK.includes('node_'), 'the feedback key is not index-derived')
  for (const key of AGENT_KEYS) assert.ok(!key.includes('node_'), `${key} is not index-derived`)

  // The emit node consumes the feedback output and writes the emit-labelled agent state.
  const emitPass = graph.passes.find(pass => pass.outputs?.outXYZ)
  assert.equal(emitPass.outputs.outXYZ, AGENT_KEYS[0])
  assert.equal(emitPass.inputs.inputTex, sample.outputs.fragColor, 'emit reads the feedback result')
  assert.notEqual(emitPass.nodeId, sample.nodeId, 'labelled elements remain separate steps')

  // The four keys are pairwise distinct, so no two labels share a texture.
  assert.equal(new Set([FEEDBACK, ...AGENT_KEYS]).size, 4)
  for (const key of AGENT_KEYS) assert.notEqual(key, FEEDBACK, `${key} never collides with the feedback key`)
})

test('two let-bound chains keep their own _id keys instead of collapsing onto one', async () => {
  const graph = await graphOf([
    'let a = noise()',
    'let b = noise()',
    'a().feedback(_id: "hero").write(o0)',
    'b().feedback(_id: "side").write(o2)',
  ])

  assert.deepEqual(Object.keys(graph.elementKeys).sort(), ['hero', 'side'])
  assert.deepEqual(statesOf(graph, 'filter.feedback'), [{ _selfTex: FEEDBACK }, { _selfTex: SIDE }])

  const hero = feedbackPasses(graph, FEEDBACK)
  const side = feedbackPasses(graph, SIDE)
  for (const [name, pair] of [['hero', hero], ['side', side]]) {
    assert.ok(pair.sample, `${name}: sampling pass found`)
    assert.ok(pair.copy, `${name}: copy pass found`)
    assert.equal(pair.sample.inputs.selfTex, pair.copy.outputs.fragColor, `${name}: both passes agree`)
  }
  assert.notEqual(hero.copy.nodeId, side.copy.nodeId, 'the two labelled chains are separate steps')
  assert.notEqual(hero.sample.inputs.selfTex, side.sample.inputs.selfTex, 'labels stay distinct')
  assert.notEqual(FEEDBACK, SIDE, 'the two labels never collide')

  // Each let-bound chain still reaches its own render surface.
  assert.deepEqual(
    graph.passes.filter(pass => pass.outputs?.color).map(pass => pass.outputs.color),
    ['global_o0', 'global_o2'],
  )
})

test('repeated invocation of a let-bound labelled feedback is rejected as S011', async () => {
  const lines = [
    'let f = feedback(_id: "hero")',
    'noise().f().write(o0)',
    'noise().f().write(o1)',
  ]
  const diagnostics = await diagsOf(lines)
  assert.deepEqual(diagnostics.map(d => d.code), ['S011'], JSON.stringify(diagnostics))
  assert.equal(diagnostics[0].severity, 'error')
  assert.equal(diagnostics[0].identifier, 'hero')
  assert.match(diagnostics[0].message, /used more than once/)

  await assert.rejects(graphOf(lines), err => {
    assert.equal(err.code, 'ERR_COMPILATION_FAILED')
    assert.deepEqual(err.diagnostics.map(d => d.code), ['S011'])
    assert.equal(err.diagnostics[0].identifier, 'hero')
    return true
  })

  // Control: the same declaration invoked once compiles and keys its state by the label.
  const single = await graphOf(['let f = feedback(_id: "hero")', 'noise().f().write(o0)'])
  assert.deepEqual(statesOf(single, 'filter.feedback'), [{ _selfTex: FEEDBACK }])
  assert.ok(feedbackPasses(single, FEEDBACK).copy, 'single use keeps id_hero@filter.feedback__selfTex')

  // Control: the same binding invoked twice with distinct use-site labels is legal — S011
  // comes from the one label in the let value, not from invoking a binding twice.
  const split = await graphOf([
    'let f = feedback()',
    'noise().f(_id: "hero").write(o0)',
    'noise().f(_id: "side").write(o1)',
  ])
  assert.deepEqual(statesOf(split, 'filter.feedback'), [{ _selfTex: FEEDBACK }, { _selfTex: SIDE }])
})

test('repeated invocation of a let-bound labelled pointsEmit is rejected as S011', async () => {
  const lines = [
    'let e = pointsEmit(_id: "emit")',
    'noise().e().write(o0)',
    'noise().e().write(o1)',
  ]
  const diagnostics = await diagsOf(lines)
  assert.deepEqual(diagnostics.map(d => d.code), ['S011'], JSON.stringify(diagnostics))
  assert.equal(diagnostics[0].severity, 'error')
  assert.equal(diagnostics[0].identifier, 'emit')
  await assert.rejects(graphOf(lines), err => err.code === 'ERR_COMPILATION_FAILED')

  // Control: one use compiles to the emit-labelled agent state.
  const single = await graphOf(['let e = pointsEmit(_id: "emit")', 'noise().e().write(o0)'])
  assert.deepEqual(statesOf(single, 'render.pointsEmit').map(state => state.global_xyz), [AGENT_KEYS[0]])

  // Control: the unlabelled binding may be invoked twice; its state falls back to the node
  // index and raises no S011, so the rejection above is attributable to the label alone.
  const unlabelled = ['let f = feedback()', 'noise().f().write(o0)', 'noise().f().write(o1)']
  assert.deepEqual(await diagsOf(unlabelled), [])
  const graph = await graphOf(unlabelled)
  assert.deepEqual(statesOf(graph, 'filter.feedback'), [
    { _selfTex: 'node_1__selfTex' },
    { _selfTex: 'node_4__selfTex' },
  ])
})
