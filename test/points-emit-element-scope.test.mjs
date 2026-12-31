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

// --- Edge cases: ids that collide with Object.prototype names must stay own, plain keys. ---

test('element ids named after Object.prototype members are keyed as own properties', async () => {
  // `elementKeys` is a plain object, so a label like `constructor` or `hasOwnProperty` is a
  // boundary case: it must be an OWN entry with the emitter's state, never the inherited
  // member and never a prototype mutation. `__proto__` stays rejected by the id grammar.
  for (const id of ['constructor', 'hasOwnProperty', 'toString', 'valueOf']) {
    const { graph } = await compile(`noise().pointsEmit(_id: "${id}").life().pointsRender().write(o0)`)
    const key = `id_${id}@render.pointsEmit`
    assert.equal(Object.getPrototypeOf(graph.elementKeys), Object.prototype, `${id}: plain object`)
    assert.deepEqual(Object.keys(graph.elementKeys), [id], `${id}: exactly one own key`)
    assert.equal(Object.hasOwn(graph.elementKeys, id), true, `${id}: own, not inherited`)
    assert.deepEqual(graph.elementKeys[id], {
      op: 'render.pointsEmit',
      key,
      state: {
        global_xyz: `global_xyz_${key}`,
        stateSize: `stateSize_${key}`,
        global_vel: `global_vel_${key}`,
        global_rgba: `global_rgba_${key}`,
      },
    }, `${id}: state is the emitter's, not a prototype member`)

    // Every reader of the agent state still names that same element-scoped surface.
    for (const pass of graph.passes) {
      if (pass.inputs.xyzTex) assert.equal(pass.inputs.xyzTex, `global_xyz_${key}`, `${id} ${pass.id} xyz`)
      if (pass.inputs.rgbaTex) assert.equal(pass.inputs.rgbaTex, `global_rgba_${key}`, `${id} ${pass.id} rgba`)
      if (pass.outputs.outXYZ) assert.equal(pass.outputs.outXYZ, `global_xyz_${key}`, `${id} ${pass.id} xyz writer`)
    }
  }

  // The prototype-poisoning spelling never reaches a scope; it fails as a malformed id.
  await assert.rejects(
    async () => compile('noise().pointsEmit(_id: "__proto__").pointsRender().write(o0)'),
    error => {
      assert.equal(error.code, 'ERR_COMPILATION_FAILED')
      assert.equal(error.diagnostics[0].code, 'S001')
      return true
    },
  )
})

// --- Edge cases: one graph, two labelled emitters, and the `@`-bearing id grammar. ---

test('two labelled emitters keep separate states and later readers bind the later one', async () => {
  const { graph } = await compile('noise().pointsEmit(_id: "a").pointsEmit(_id: "b").life().pointsRender().write(o0)')

  assert.deepEqual(Object.keys(graph.elementKeys).sort(), ['a', 'b'], 'each label is its own key')
  assert.notEqual(graph.elementKeys.a.key, graph.elementKeys.b.key)

  const emit = funcs(graph, 'pointsEmit')
  assert.equal(emit.length, 4, 'two emitters expand to two state-writing pairs')
  const writerA = emit.find(pass => pass.outputs.outXYZ === 'global_xyz_id_a@render.pointsEmit')
  const writerB = emit.find(pass => pass.outputs.outXYZ === 'global_xyz_id_b@render.pointsEmit')
  assert.ok(writerA && writerB, 'both agent states are written, neither overwrites the other')

  // Downstream readers take the label of the emitter that precedes them, not label `a`.
  for (const name of ['life', 'pointsRender']) {
    const readers = funcs(graph, name).filter(pass => pass.inputs.xyzTex)
    assert.ok(readers.length > 0, `${name} reads agent state`)
    for (const pass of readers) {
      assert.equal(pass.inputs.xyzTex, 'global_xyz_id_b@render.pointsEmit', `${name} ${pass.id}`)
      assert.equal(pass.inputs.rgbaTex, 'global_rgba_id_b@render.pointsEmit', `${name} ${pass.id}`)
    }
  }
})

// --- Edge case: a repeated label is refused, and the refusal is visible in the keys. ---

test('a repeated label keeps the first emitter key and leaves the later one node-scoped', async () => {
  // The core refuses a second `_id:` with S010 ("another element, compiled before this one,
  // keeps it"), but it keeps compiling: the later emitter falls back to node scope while
  // `elementKeys` still advertises the FIRST emitter's surfaces. Callers key live state off
  // `elementKeys`, so the mismatch must be pinned here — a duplicate label silently names
  // state the downstream readers do not advance.
  const warn = console.warn
  const warnings = []
  console.warn = (...args) => { warnings.push(args.join(' ')) }
  let graph
  try {
    graph = (await compile('noise().pointsEmit(_id: "e").pointsEmit(_id: "e").life().pointsRender().write(o0)')).graph
  } finally {
    console.warn = warn
  }

  assert.ok(warnings.some(line => line.includes('S010')), 'the duplicate label is reported, not silent')
  assert.deepEqual(Object.keys(graph.elementKeys), ['e'], 'one key, the first emitter wins')
  assert.equal(graph.elementKeys.e.key, 'id_e@render.pointsEmit')

  const emit = funcs(graph, 'pointsEmit')
  assert.equal(emit.length, 4, 'both emitters expand, so both write agent state')
  const writers = emit.filter(pass => pass.outputs.outXYZ).map(pass => pass.outputs.outXYZ)
  assert.deepEqual(writers, ['global_xyz_id_e@render.pointsEmit', 'global_xyz_node_2'],
    'the refused duplicate writes node-scoped state, not the labelled one')

  // Readers bind the emitter that precedes them — the refused one — so the advertised
  // element key no longer names the surface the pipeline advances.
  for (const name of ['life', 'pointsRender']) {
    const readers = funcs(graph, name).filter(pass => pass.inputs.xyzTex)
    assert.ok(readers.length > 0, `${name} reads agent state`)
    for (const pass of readers) {
      assert.equal(pass.inputs.xyzTex, 'global_xyz_node_2', `${name} ${pass.id} follows the refused emitter`)
      assert.notEqual(pass.inputs.xyzTex, graph.elementKeys.e.state.global_xyz, `${name} ${pass.id} diverges from the key`)
    }
  }
})

test('ids containing the scope separator or other non-grammar characters are rejected', async () => {
  // `id_<label>@<op>` is the element scope spelling: a label that carries `@` (or blanks,
  // dots, leading digits) could forge another element's scope, so the grammar rejects it.
  for (const id of ['a@b', 'a b', 'a.b', '0x10', 'a\tb']) {
    await assert.rejects(
      async () => compile(`noise().pointsEmit(_id: ${JSON.stringify(id)}).life().pointsRender().write(o0)`),
      error => {
        assert.equal(error.code, 'ERR_COMPILATION_FAILED', JSON.stringify(id))
        assert.equal(error.diagnostics[0].code, 'S001', JSON.stringify(id))
        return true
      },
    )
  }
})
