// Multi-output surface isolation and unused saved chain in the shipped 2.x core.
//
// Two contracts are pinned here, both driven through the real compileGraph and the
// shipped export-kit effect definitions:
//   1. o0..o7 are independent output surfaces: each write() blit targets exactly one
//      global_oN, every surface has its own producer texture, and a pass never writes
//      more than one global surface. Out-of-range references (o8+) stay L004.
//   2. A `let`-bound chain that is never used emits no passes, textures or allocations
//      and never retargets or clobbers a written output, wherever it sits in the program.

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { bootCore, registerEffectInstance, finalizeEnums } from '../src/effects/register-effect.js'

const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
if (!existsSync(CORE)) {
  throw new Error(`kit engine missing at ${CORE} — run \`bash vendor/fetch.sh\``)
}

// The shipped core touches browser globals at load time; stub the minimum.
globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || {
  define () {},
  get () {},
  whenDefined () { return Promise.resolve() },
}
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement () { return { style: {}, getContext () { return null }, appendChild () {}, setAttribute () {} } },
  createElementNS () { return { style: {} } },
  head: { appendChild () {} },
  body: { appendChild () {} },
}

let engine = null
async function boot () {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [['synth', 'noise'], ['filter', 'invert'], ['filter', 'wormhole']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

const SURFACE = /^global_o[0-7]$/
const program = (lines, render = 'o0') => ['search filter, synth', ...lines, `render(${render})`].join('\n')
const compile = async (lines, render) => {
  const graph = (await boot()).compileGraph(program(lines, render))
  assert.deepEqual(graph.diagnostics ?? [], [])
  return graph
}
const writersOf = (graph, name) => graph.passes.filter(p => Object.values(p.outputs || {}).includes(`global_${name}`))
const globalOutputs = graph =>
  graph.passes.flatMap(p => Object.values(p.outputs || {}).filter(t => SURFACE.test(t)))
// Pass topology without bookkeeping ids, for "emitted nothing extra" comparisons.
const shape = graph => ({
  render: graph.renderSurface,
  passes: graph.passes.map(p => [p.program, p.effectFunc ?? null, p.inputs, p.outputs]),
  textures: [...graph.textures.keys()],
})

test('every surface o0..o7 accepts a write and keeps its own producer buffer', async () => {
  const graph = await compile(Array.from({ length: 8 }, (_, i) => `noise().invert().write(o${i})`), 'o7')
  assert.equal(graph.renderSurface, 'o7')

  const producers = new Set()
  for (let i = 0; i < 8; i++) {
    const writers = writersOf(graph, `o${i}`)
    assert.equal(writers.length, 1, `o${i} has exactly one writer`)
    const [writer] = writers
    assert.deepEqual(Object.values(writer.outputs), [`global_o${i}`], `o${i} writer targets only its surface`)
    assert.deepEqual(writer.inputs.src, `node_${i * 3 + 1}_out`, `o${i} is fed by its own invert pass`)
    producers.add(writer.inputs.src)
  }
  assert.equal(producers.size, 8, 'each surface has a distinct producer texture')

  // Exactly eight output surfaces written, each once, and no pass fans out to several.
  const written = globalOutputs(graph)
  assert.deepEqual([...written].sort(), Array.from({ length: 8 }, (_, i) => `global_o${i}`))
  for (const pass of graph.passes) {
    const globals = Object.values(pass.outputs || {}).filter(t => SURFACE.test(t))
    assert.ok(globals.length <= 1, `${pass.id} writes several output surfaces`)
  }
})

test('writing one surface leaves the other seven without producers or writers', async () => {
  for (const target of ['o0', 'o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7']) {
    const graph = await compile([`noise().write(${target})`], target)
    assert.deepEqual(globalOutputs(graph), [`global_${target}`], `only ${target} is written`)
    assert.equal(writersOf(graph, target).length, 1)
    for (let i = 0; i < 8; i++) {
      if (`o${i}` === target) continue
      assert.equal(writersOf(graph, `o${i}`).length, 0, `o${i} untouched next to ${target}`)
    }
  }
})

test('re-writing one surface twice keeps both writes on that surface only', async () => {
  const graph = await compile(['noise().write(o3)', 'noise().invert().write(o3)'], 'o3')
  const writers = writersOf(graph, 'o3')
  assert.equal(writers.length, 2)
  assert.notEqual(writers[0].inputs.src, writers[1].inputs.src)
  assert.deepEqual(globalOutputs(graph), ['global_o3', 'global_o3'])
  assert.deepEqual(writers.map(w => w.outputs), [{ color: 'global_o3' }, { color: 'global_o3' }])
})

test('an unused saved chain emits nothing and leaves the written output untouched', async () => {
  const baseline = await compile(['noise().write(o0)'])
  const variants = {
    before: ['let a = noise().invert()', 'noise().write(o0)'],
    after: ['noise().write(o0)', 'let a = noise().invert()'],
    effectful: ['let a = noise().wormhole()', 'noise().write(o0)'],
    'after effectful': ['noise().write(o0)', 'let a = noise().wormhole()'],
    'reads a surface': ['noise().write(o1)', 'let a = read(o1).invert()', 'noise().write(o0)'],
  }
  for (const [label, lines] of Object.entries(variants)) {
    const graph = await compile(lines)
    if (label === 'reads a surface') {
      // The o1 write is a used sibling, and the unused chain reads it without adding
      // passes: o0 is still fed straight from its own noise pass.
      assert.deepEqual(globalOutputs(graph), ['global_o1', 'global_o0'])
      assert.deepEqual(writersOf(graph, 'o0').map(w => w.inputs.src), ['node_2_out'])
      assert.equal(graph.passes.length, 4)
      continue
    }
    assert.deepEqual(shape(graph), shape(baseline), `${label}: unused chain added no passes or textures`)
    assert.deepEqual([...graph.allocations], [...baseline.allocations], `${label}: no extra buffers allocated`)
  }
})

test('an unused saved chain cannot reorder or clobber sibling writes', async () => {
  const baseline = await compile(['noise().write(o0)', 'noise().write(o7)'])
  const graph = await compile(['noise().write(o0)', 'let a = noise().wormhole()', 'noise().write(o7)'])
  assert.deepEqual(shape(graph), shape(baseline))
  assert.deepEqual(globalOutputs(graph), ['global_o0', 'global_o7'])
  assert.ok(graph.passes.findIndex(p => p.id === 'node_1_write_blit') <
    graph.passes.findIndex(p => p.id === 'node_3_write_blit'), 'o0 is still written before o7')
  assert.deepEqual(writersOf(graph, 'o0').map(w => w.inputs.src), ['node_0_out'])
  assert.deepEqual(writersOf(graph, 'o7').map(w => w.inputs.src), ['node_2_out'])
})

test('an unused saved chain alone writes no surface and consumes no buffers', async () => {
  const graph = await compile(['let a = noise().wormhole()'])
  assert.deepEqual(graph.passes, [])
  assert.deepEqual(globalOutputs(graph), [])
  assert.deepEqual([...graph.textures.keys()], [])
  assert.deepEqual([...graph.allocations], [])
})

test('surface references outside o0..o7 stay rejected', async () => {
  const core = await boot()
  for (const source of [
    program(['noise().write(o8)']),
    program(['noise().write(o9)']),
    program(['noise().write(o0)'], 'o8'),
  ]) {
    assert.throws(() => core.compileGraph(source), err => {
      assert.equal(err.diagnostic?.code, 'L004', String(err.message))
      return true
    })
  }
})
