import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Shipped-catalog particle binding regression (2.x, W14 490dc2b9 / 78a67e27): the real
// export-kit effects, registered through the real registerEffectInstance and compiled by the
// kit compiler, must bind one agent state through the whole chain — the labelled emit keeps
// `global_xyz_id_emit@render.pointsEmit` / `global_vel_id_emit@render.pointsEmit` across the
// life modifier into every pointsRender deposit, the same program without `_id` keeps the
// node-scoped `global_xyz_node_1` / `global_vel_node_1`, and trail + life state stay
// chain-scoped. test/particle-kit-identities.test.mjs and test/points-emit-element-scope.test.mjs
// already assert the emit/life/deposit input-output identities; this file adds the pieces they
// do not cover: the stepStateKeys ownership metadata, the deposit program defines and vertex
// texelFetch reads, the chain-scoped trail/life surfaces, and the labelled-vs-unlabelled
// binding-map equivalence. No mocks, no stand-in effects, no `three` import.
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
async function boot() {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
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
async function compile(chain) {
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

const stepFor = (graph, op) => {
  const found = Object.values(graph.stepStateKeys).filter(step => step.op === op)
  assert.equal(found.length, 1, `exactly one ${op} step in stepStateKeys`)
  return found[0]
}

// The state surfaces must be read exactly where they are written, and only there.
function assertCatalogIdentity(graph, xyz, vel, rgba, ownerKey) {
  const emit = one(graph, 'pointsEmit', 'init')
  assert.deepEqual(emit.outputs, { outXYZ: xyz, outVel: vel, outRGBA: rgba })
  assert.equal(emit.inputs.xyzTex, emit.outputs.outXYZ)
  assert.equal(emit.inputs.velTex, emit.outputs.outVel)
  assert.equal(emit.inputs.rgbaTex, emit.outputs.outRGBA)
  assert.equal(emit.inputs.inputTex, 'node_0_out')

  // Step ownership: life reads and republishes the emit step's surfaces, never fresh ones.
  const emitStep = stepFor(graph, 'render.pointsEmit')
  assert.equal(emitStep.state.global_xyz, xyz)
  assert.equal(emitStep.state.global_vel, vel)
  assert.equal(emitStep.state.global_rgba, rgba)

  const lifeStep = stepFor(graph, 'points.life')
  assert.deepEqual(Object.keys(lifeStep.shared).sort(), ['global_rgba', 'global_vel', 'global_xyz'])
  for (const [resource, key] of [['global_xyz', xyz], ['global_vel', vel], ['global_rgba', rgba]]) {
    const shared = lifeStep.shared[resource]
    assert.equal(shared.key, key, `life step shares ${resource}`)
    assert.equal(shared.ownerOp, 'render.pointsEmit')
    assert.equal(shared.ownerKey, ownerKey)
    assert.equal(shared.role, 'reader-writer')
  }

  const life = one(graph, 'life', 'agent')
  assert.equal(life.inputs.xyzTex, xyz)
  assert.equal(life.inputs.velTex, vel)
  assert.equal(life.inputs.rgbaTex, rgba)
  assert.equal(life.outputs.outXYZ, xyz)
  assert.equal(life.outputs.outVel, vel)
  assert.equal(life.outputs.outRGBA, rgba)

  // Every pointsRender deposit reads the same agent state, unrewritten.
  const deposits = graph.passes.filter(pass => pass.effectFunc === 'pointsRender' && /^deposit_/.test(pass.name))
  assert.deepEqual(deposits.map(pass => pass.name), ['deposit_0', 'deposit_1', 'deposit_2'])
  for (const pass of deposits) {
    assert.equal(pass.drawMode, 'points', `${pass.name} draws points`)
    assert.equal(pass.inputs.xyzTex, xyz, `${pass.name} xyz`)
    assert.equal(pass.inputs.rgbaTex, rgba, `${pass.name} rgba`)
    const program = graph.programs[pass.program]
    assert.match(program.vertex, /texelFetch\(xyzTex, ivec2\(x, y\), 0\)/, `${pass.name} samples xyz`)
    assert.match(program.vertex, /texelFetch\(rgbaTex, ivec2\(x, y\), 0\)/, `${pass.name} samples rgba`)
  }
  assert.deepEqual(
    deposits.map(pass => graph.programs[pass.program].defines.VIEW_MODE),
    [0, 1, 2],
    'deposits keep the three shipped view modes',
  )

  const renderStep = stepFor(graph, 'render.pointsRender')
  assert.deepEqual(Object.keys(renderStep.shared).sort(), ['global_rgba', 'global_xyz'])
  for (const [resource, key] of [['global_xyz', xyz], ['global_rgba', rgba]]) {
    const shared = renderStep.shared[resource]
    assert.equal(shared.key, key, `pointsRender step reads ${resource}`)
    assert.equal(shared.ownerKey, ownerKey)
    assert.equal(shared.role, 'reader')
  }

  // The trail and the life state are chain-scoped, never mistaken for agent state.
  for (const pass of graph.passes.filter(candidate => candidate.effectFunc === 'pointsRender')) {
    for (const name of Object.values(pass.outputs)) {
      assert.notEqual(name, xyz, `${pass.id} must not alias agent xyz`)
      assert.notEqual(name, vel, `${pass.id} must not alias agent vel`)
      assert.notEqual(name, rgba, `${pass.id} must not alias agent rgba`)
    }
  }
  const diffuse = one(graph, 'pointsRender', 'diffuse')
  assert.equal(diffuse.inputs.trailTex, 'global_points_trail_chain_0')
  assert.equal(diffuse.outputs.fragColor, 'global_points_trail_chain_0')
  const copy = one(graph, 'pointsRender', 'copy')
  assert.equal(copy.inputs.sourceTex, 'global_points_trail_chain_0')
  assert.equal(one(graph, 'pointsRender', 'blend').inputs.trailTex, 'global_points_trail_chain_0')
  assert.equal(renderStep.state.global_points_trail, 'global_points_trail_chain_0')
  assert.equal(life.outputs.outData, 'global_life_data_chain_0')
  assert.equal(lifeStep.state.global_life_data, 'global_life_data_chain_0')

  // The synth producer sits outside the state scope.
  assert.deepEqual(one(graph, 'noise', 'render').outputs, { fragColor: 'node_0_out' })
}

test('shipped catalog: labelled pointsEmit keeps element-scoped xyz/vel/rgba through life into pointsRender', async () => {
  const graph = await compile('noise().pointsEmit(_id: "emit").life().pointsRender().write(o0)')
  assert.deepEqual(graph.elementKeys, {
    emit: {
      op: 'render.pointsEmit',
      key: 'id_emit@render.pointsEmit',
      state: {
        global_xyz: 'global_xyz_id_emit@render.pointsEmit',
        stateSize: 'stateSize_id_emit@render.pointsEmit',
        global_vel: 'global_vel_id_emit@render.pointsEmit',
        global_rgba: 'global_rgba_id_emit@render.pointsEmit',
      },
    },
  })
  assertCatalogIdentity(
    graph,
    'global_xyz_id_emit@render.pointsEmit',
    'global_vel_id_emit@render.pointsEmit',
    'global_rgba_id_emit@render.pointsEmit',
    'id_emit@render.pointsEmit',
  )
})

test('shipped catalog: without the label the same program binds node-scoped surfaces and identical slots', async () => {
  const labelled = await compile('noise().pointsEmit(_id: "emit").life().pointsRender().write(o0)')
  const graph = await compile('noise().pointsEmit().life().pointsRender().write(o0)')
  assert.equal(graph.elementKeys, undefined)
  assertCatalogIdentity(graph, 'global_xyz_node_1', 'global_vel_node_1', 'global_rgba_node_1', null)

  // Dropping the label changes only the surface scope: same passes, same programs, same slots.
  assert.deepEqual(
    graph.passes.map(pass => `${pass.effectFunc}/${pass.name}`),
    labelled.passes.map(pass => `${pass.effectFunc}/${pass.name}`),
  )
  assert.deepEqual(Object.keys(graph.programs), Object.keys(labelled.programs))
  const nodeScope = value => (typeof value === 'string'
    ? value.replace(/id_emit@render\.pointsEmit/g, 'node_1')
    : value)
  const rebind = bindings => Object.fromEntries(
    Object.entries(bindings || {}).map(([slot, surface]) => [slot, nodeScope(surface)]),
  )
  assert.deepEqual(
    graph.passes.map(pass => [rebind(pass.inputs), rebind(pass.outputs)]),
    labelled.passes.map(pass => [rebind(pass.inputs), rebind(pass.outputs)]),
  )
})
