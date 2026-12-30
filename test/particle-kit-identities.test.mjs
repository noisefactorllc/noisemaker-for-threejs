import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

// Particle ownership regression (2.x): the emit writes, the life pass reads back, and every
// pointsRender reader must all name the same xyz/velocity/rgba identities — element-scoped when
// pointsEmit is labelled with `_id`, node-scoped when it is not. Drives the shipped export-kit
// definitions through the real compileGraph; no stand-in effects and no `three` import.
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
  const { bootCore, finalizeEnums, registerEffectInstance } = await import('../src/effects/register-effect.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [
    ['synth', 'noise'],
    ['render', 'pointsEmit'],
    ['points', 'life'],
    ['render', 'pointsRender'],
  ]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

// `search synth, points, render` / `seed 7` / <chain> / `render(o0)`, exactly as shipped.
async function compile (chain) {
  const core = await boot()
  const graph = core.compileGraph([
    'search synth, points, render',
    'seed 7',
    chain,
    'render(o0)',
  ].join('\n'))
  assert.deepEqual(graph.diagnostics ?? [], [])
  assert.equal(graph.renderSurface, 'o0')
  return graph
}

const one = (graph, effectFunc, name) => {
  const found = graph.passes.filter(pass => pass.effectFunc === effectFunc && pass.name === name)
  assert.equal(found.length, 1, `exactly one ${effectFunc}/${name} pass`)
  return found[0]
}

// Shared assertions: emit owns the state, life reads it back unchanged, pointsRender reads it.
function assertOwnership (graph, xyz, vel, rgba, label) {
  const emit = one(graph, 'pointsEmit', 'init')
  // The labelled/unlabelled emit writes the three state surfaces...
  assert.deepEqual(emit.outputs, { outXYZ: xyz, outVel: vel, outRGBA: rgba }, `${label} emit writes`)
  // ...and reads them back for its accumulator, so read identity == write identity.
  assert.equal(emit.inputs.xyzTex, xyz, `${label} emit reads xyz`)
  assert.equal(emit.inputs.velTex, vel, `${label} emit reads vel`)
  assert.equal(emit.inputs.rgbaTex, rgba, `${label} emit reads rgba`)
  assert.equal(emit.inputs.inputTex, 'node_0_out', `${label} emit consumes the noise producer`)
  assert.match(graph.programs[emit.program].glsl, /xyzTex/, `${label} emit shader samples xyzTex`)
  assert.match(graph.programs[emit.program].glsl, /velTex/, `${label} emit shader samples velTex`)

  // points/life agent pass reads exactly those outputs and republishes them untouched.
  const life = one(graph, 'life', 'agent')
  assert.equal(life.inputs.xyzTex, emit.outputs.outXYZ, `${label} life reads emit xyz`)
  assert.equal(life.inputs.velTex, emit.outputs.outVel, `${label} life reads emit vel`)
  assert.equal(life.inputs.rgbaTex, emit.outputs.outRGBA, `${label} life reads emit rgba`)
  assert.equal(life.outputs.outXYZ, emit.outputs.outXYZ, `${label} life republishes xyz`)
  assert.equal(life.outputs.outVel, emit.outputs.outVel, `${label} life republishes vel`)
  assert.equal(life.outputs.outRGBA, emit.outputs.outRGBA, `${label} life republishes rgba`)
  assert.match(graph.programs[life.program].glsl, /velTex/, `${label} life shader samples velTex`)

  // Every pointsRender pass that touches position also reads the same rgba, unrewritten.
  const readers = graph.passes.filter(pass => pass.effectFunc === 'pointsRender' && pass.inputs.xyzTex)
  assert.equal(readers.length, 3, `${label} pointsRender xyz readers`)
  for (const pass of readers) {
    assert.equal(pass.inputs.xyzTex, emit.outputs.outXYZ, `${label} pointsRender ${pass.name} xyz`)
    assert.equal(pass.inputs.rgbaTex, emit.outputs.outRGBA, `${label} pointsRender ${pass.name} rgba`)
  }
  assert.deepEqual(
    readers.map(pass => pass.name),
    ['deposit_0', 'deposit_1', 'deposit_2'],
    `${label} pointsRender deposit passes`,
  )

  // Nothing else in the graph invents a rival position/velocity producer or reader.
  for (const pass of graph.passes) {
    if (pass.inputs.xyzTex) assert.equal(pass.inputs.xyzTex, xyz, `${label} ${pass.id} xyz producer`)
    if (pass.inputs.velTex) assert.equal(pass.inputs.velTex, vel, `${label} ${pass.id} vel producer`)
    if (pass.outputs.outXYZ) assert.equal(pass.outputs.outXYZ, xyz, `${label} ${pass.id} xyz writer`)
    if (pass.outputs.outVel) assert.equal(pass.outputs.outVel, vel, `${label} ${pass.id} vel writer`)
    if (pass.outputs.outRGBA) assert.equal(pass.outputs.outRGBA, rgba, `${label} ${pass.id} rgba writer`)
  }
}

test('labelled pointsEmit: life and pointsRender read the emit\'s element-scoped xyz/vel/rgba', async () => {
  const graph = await compile('noise().pointsEmit(_id: "emit").life().pointsRender().write(o0)')
  const key = 'id_emit@render.pointsEmit'
  const xyz = `global_xyz_${key}`
  const vel = `global_vel_${key}`
  const rgba = `global_rgba_${key}`

  assert.equal(graph.elementKeys.emit.key, key)
  assert.deepEqual(graph.elementKeys.emit.state, {
    global_xyz: xyz,
    stateSize: `stateSize_${key}`,
    global_vel: vel,
    global_rgba: rgba,
  })

  assertOwnership(graph, xyz, vel, rgba, 'labelled')

  // The synth producer is separate from the state scope.
  assert.deepEqual(one(graph, 'noise', 'render').outputs, { fragColor: 'node_0_out' })
})

test('unlabelled pointsEmit: life and pointsRender read the same node-scoped xyz/vel/rgba', async () => {
  const graph = await compile('noise().pointsEmit().life().pointsRender().write(o0)')
  assert.equal(graph.elementKeys, undefined, 'no element scope without a label')
  assertOwnership(graph, 'global_xyz_node_1', 'global_vel_node_1', 'global_rgba_node_1', 'unlabelled')
})

// --- Edge cases: identity preservation at the boundaries of the element scope. ---

// Every distinct xyz identity some pass writes (emit and life both republish their own surface).
const stateIdentities = graph => [...new Set(graph.passes
  .filter(pass => pass.outputs && pass.outputs.outXYZ)
  .map(pass => pass.outputs.outXYZ))]

test('two labelled pointsEmit elements in one chain keep separate identities, nearest wins', async () => {
  const graph = await compile('noise().pointsEmit(_id: "a").life().pointsEmit(_id: "b").life().pointsRender().write(o0)')
  const a = 'id_a@render.pointsEmit'
  const b = 'id_b@render.pointsEmit'

  assert.deepEqual(Object.keys(graph.elementKeys).sort(), ['a', 'b'])
  assert.equal(graph.elementKeys.a.state.global_xyz, `global_xyz_${a}`)
  assert.equal(graph.elementKeys.a.state.global_vel, `global_vel_${a}`)
  assert.equal(graph.elementKeys.b.state.global_xyz, `global_xyz_${b}`)
  assert.equal(graph.elementKeys.b.state.global_vel, `global_vel_${b}`)
  assert.notEqual(graph.elementKeys.a.state.global_xyz, graph.elementKeys.b.state.global_xyz)
  assert.notEqual(graph.elementKeys.a.state.global_vel, graph.elementKeys.b.state.global_vel)
  assert.notEqual(graph.elementKeys.a.state.global_rgba, graph.elementKeys.b.state.global_rgba)

  // Each emit's read identity equals its own write identity, so neither steals the other's state.
  const emits = graph.passes.filter(pass => pass.effectFunc === 'pointsEmit' && pass.outputs.outXYZ)
  assert.equal(emits.length, 2, 'two state-owning emit passes')
  for (const pass of emits) {
    assert.equal(pass.inputs.xyzTex, pass.outputs.outXYZ)
    assert.equal(pass.inputs.velTex, pass.outputs.outVel)
    assert.equal(pass.inputs.rgbaTex, pass.outputs.outRGBA)
  }

  // The first life drives element a; the second life and every deposit reader drive element b.
  const lives = graph.passes.filter(pass => pass.effectFunc === 'life' && pass.name === 'agent')
  assert.equal(lives.length, 2, 'two life agent passes')
  assert.equal(lives[0].outputs.outXYZ, `global_xyz_${a}`)
  assert.equal(lives[1].outputs.outXYZ, `global_xyz_${b}`)
  for (const pass of graph.passes.filter(pass => pass.effectFunc === 'pointsRender' && pass.inputs.xyzTex)) {
    assert.equal(pass.inputs.xyzTex, `global_xyz_${b}`, `pointsRender ${pass.name} reads the live emitter`)
    assert.equal(pass.inputs.rgbaTex, `global_rgba_${b}`, `pointsRender ${pass.name} rgba`)
  }
  assert.deepEqual(stateIdentities(graph), [`global_xyz_${a}`, `global_xyz_${b}`], 'exactly two xyz producers')
})

test('a labelled pointsRender scopes only its trail surface, never the agent state', async () => {
  const graph = await compile('noise().pointsEmit(_id: "e").life().pointsRender(_id: "r").write(o0)')
  const agent = 'id_e@render.pointsEmit'
  const trail = 'global_points_trail_id_r@render.pointsRender'

  assert.deepEqual(Object.keys(graph.elementKeys).sort(), ['e', 'r'])
  assert.deepEqual(graph.elementKeys.r, {
    op: 'render.pointsRender',
    key: 'id_r@render.pointsRender',
    state: { global_points_trail: trail },
  })
  // The render label must not leak into the emitter's state scope.
  for (const value of Object.values(graph.elementKeys.r.state)) {
    assert.ok(!value.includes(agent), `${value} must not take the emitter scope`)
  }

  const render = graph.passes.filter(pass => pass.effectFunc === 'pointsRender')
  const deposits = render.filter(pass => pass.inputs.xyzTex)
  assert.equal(deposits.length, 3)
  for (const pass of deposits) assert.equal(pass.inputs.xyzTex, `global_xyz_${agent}`)
  // Every pass that names the trail names the labelled trail.
  const trails = render.flatMap(pass => Object.values(pass.inputs).filter(v => typeof v === 'string' && v.includes('points_trail')))
  assert.ok(trails.length >= 2, 'trail surface is referenced')
  for (const value of trails) assert.equal(value, trail)
})

test('element ids are case sensitive and preserved verbatim at the length boundary', async () => {
  const lower = await compile('noise().pointsEmit(_id: "emit").life().pointsRender().write(o0)')
  const upper = await compile('noise().pointsEmit(_id: "Emit").life().pointsRender().write(o0)')
  assert.equal(lower.elementKeys.emit.key, 'id_emit@render.pointsEmit')
  assert.equal(upper.elementKeys.Emit.key, 'id_Emit@render.pointsEmit')
  assert.deepEqual(Object.keys(lower.elementKeys), ['emit'])
  assert.deepEqual(Object.keys(upper.elementKeys), ['Emit'])

  // 62 characters: longest id exercised end to end, never truncated or re-encoded.
  const long = `A_${'b'.repeat(60)}`
  assert.equal(long.length, 62)
  const graph = await compile(`noise().pointsEmit(_id: "${long}").life().pointsRender().write(o0)`)
  const key = `id_${long}@render.pointsEmit`
  assert.deepEqual(Object.keys(graph.elementKeys), [long])
  assert.equal(graph.elementKeys[long].key, key)
  assertOwnership(graph, `global_xyz_${key}`, `global_vel_${key}`, `global_rgba_${key}`, 'long-id')
})

test('malformed element ids are rejected instead of silently scoped', async () => {
  const core = await boot()
  for (const id of ['', '_x', '1a', 'a b', 'a-b', 'a.b']) {
    assert.throws(
      () => core.compileGraph(
        ['search synth, points, render', `noise().pointsEmit(_id: "${id}").pointsRender().write(o0)`, 'render(o0)'].join('\n'),
      ),
      error => {
        assert.equal(error.code, 'ERR_COMPILATION_FAILED', `${JSON.stringify(id)} code`)
        const [first] = error.diagnostics
        assert.equal(first.code, 'S001', `${JSON.stringify(id)} diagnostic code`)
        assert.equal(first.severity, 'error')
        assert.match(first.message, /^_id: takes a string literal/, `${JSON.stringify(id)} message`)
        if (id !== '') assert.equal(first.identifier, id, `${JSON.stringify(id)} is echoed verbatim`)
        return true
      },
      `${JSON.stringify(id)} must not compile`,
    )
  }
})

test('a duplicate _id keeps one emitter identity for every reader', async () => {
  const graph = await compile('noise().pointsEmit(_id: "s").life(_id: "s").pointsRender().write(o0)')
  const key = 'id_s@render.pointsEmit'

  // Only the first claimant owns a key entry; the colliding element must not fork the state.
  assert.deepEqual(Object.keys(graph.elementKeys), ['s'])
  const readers = graph.passes.filter(pass => pass.inputs.xyzTex)
  assert.ok(readers.length >= 5, 'emit, life and the three deposits all read xyz')
  for (const pass of readers) {
    assert.equal(pass.inputs.xyzTex, `global_xyz_${key}`, `${pass.effectFunc}/${pass.name} xyz`)
    assert.equal(pass.inputs.rgbaTex, `global_rgba_${key}`, `${pass.effectFunc}/${pass.name} rgba`)
  }
  // Life's private state stays chain scoped even when life shares the emitter's label.
  const life = one(graph, 'life', 'agent')
  assert.equal(life.inputs.dataTex, 'global_life_data_chain_0')
  assert.equal(life.outputs.outData, 'global_life_data_chain_0')
})

test('an emitter placed after life keeps the two state scopes disjoint', async () => {
  const graph = await compile('noise().life().pointsEmit().pointsRender().write(o0)')
  const life = one(graph, 'life', 'agent')
  const emit = one(graph, 'pointsEmit', 'init')

  assert.equal(graph.elementKeys, undefined, 'no label, no element scope')
  // Life initialises its own chain-scoped state before any emit exists...
  assert.equal(life.inputs.xyzTex, 'global_xyz_chain_0')
  assert.equal(life.outputs.outXYZ, 'global_xyz_chain_0')
  // ...and the later emit owns a node-scoped state the deposits read.
  assert.equal(emit.outputs.outXYZ, 'global_xyz_node_2')
  assert.equal(emit.inputs.xyzTex, emit.outputs.outXYZ)
  assert.notEqual(emit.outputs.outXYZ, life.outputs.outXYZ)
  for (const pass of graph.passes.filter(p => p.effectFunc === 'pointsRender' && p.inputs.xyzTex)) {
    assert.equal(pass.inputs.xyzTex, emit.outputs.outXYZ, `${pass.name} reads the emitter, not life`)
  }
})

test('pointsRender without an emitter still names one consistent xyz/rgba surface', async () => {
  const graph = await compile('noise().pointsRender().write(o0)')
  assert.equal(graph.elementKeys, undefined)
  assert.equal(graph.passes.filter(pass => pass.outputs && pass.outputs.outXYZ).length, 0, 'no state producer')
  const readers = graph.passes.filter(pass => pass.effectFunc === 'pointsRender' && pass.inputs.xyzTex)
  assert.equal(readers.length, 3, 'pointsRender xyz readers')
  for (const pass of readers) {
    assert.equal(pass.inputs.xyzTex, 'global_xyz_chain_0', `${pass.name} xyz`)
    assert.equal(pass.inputs.rgbaTex, 'global_rgba_chain_0', `${pass.name} rgba`)
  }
})

test('compiling an unlabelled graph after a labelled one leaks no element scope', async () => {
  const labelled = await compile('noise().pointsEmit(_id: "leak").life().pointsRender().write(o0)')
  assert.deepEqual(Object.keys(labelled.elementKeys), ['leak'])
  const plain = await compile('noise().pointsEmit().life().pointsRender().write(o0)')
  assert.equal(plain.elementKeys, undefined, 'no element scope without a label')
  const leaked = plain.passes.flatMap(pass => [
    ...Object.values(pass.inputs || {}),
    ...Object.values(pass.outputs || {}),
  ]).filter(value => typeof value === 'string' && value.includes('id_leak'))
  assert.deepEqual(leaked, [], 'no state surface carries the previous compile\'s label')
  assertOwnership(plain, 'global_xyz_node_1', 'global_vel_node_1', 'global_rgba_node_1', 'unlabelled')
})
