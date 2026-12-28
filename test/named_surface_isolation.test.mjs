// Named intermediate surface isolation and non-collision with the output surfaces, in the shipped
// 2.x core.
//
// The 2.x DSL has one writable surface namespace: output/intermediate surfaces o0..o7 (plus the
// non-output refs xyz*/vel*/rgba*/mesh*/none). There is no free-form identifier namespace, so
// `write(tex0)` is a parser error (P005) and `read(tex0)` is a semantic error (S001) instead of a
// silent alias onto an output surface; that is the non-collision property pinned here. Isolation of
// distinct named surfaces is pinned over the writable intermediates o1..o7, which is exactly what
// `write(<surface>)/read(<surface>)` resolves to: each write() blits to exactly one global_oN, a
// read() binds that same global_oN, and surfaces that are written but never read change nothing in
// the presented output pass.
//
// Every assertion runs against the real compileGraph of export-kit/engine and the shipped effect
// definitions; nothing here is skipped or stubbed.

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
  for (const [ns, eff] of [['synth', 'noise'], ['filter', 'invert']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

const program = (lines, render = 'o0') => ['search filter, synth', ...lines, `render(${render})`].join('\n')

// The core reports a refusal either by throwing or by returning a graph carrying diagnostics.
const diagnosticsOf = error => {
  if (Array.isArray(error?.diagnostics)) return error.diagnostics
  if (error?.diagnostic) return [error.diagnostic]
  return []
}

const compile = async (lines, render) => {
  const core = await boot()
  const source = program(lines, render)
  let graph
  try {
    graph = core.compileGraph(source)
  } catch (error) {
    const detail = diagnosticsOf(error).map(d => `${d.code}: ${d.message}`).join('; ') || String(error?.message ?? error)
    assert.fail(`compileGraph refused the program\n${source}\n${detail}`)
  }
  assert.deepEqual(graph.diagnostics ?? [], [], `diagnostics for\n${source}`)
  return graph
}

const rejects = async (lines, render, codes) => {
  const core = await boot()
  const source = program(lines, render)
  let found
  try {
    const graph = core.compileGraph(source)
    found = (graph?.diagnostics ?? []).map(d => d.code)
  } catch (error) {
    found = diagnosticsOf(error).map(d => d.code)
  }
  for (const code of codes) {
    assert.ok(found.includes(code), `expected ${code} for\n${source}\ngot ${JSON.stringify(found)}`)
  }
  return found
}

const SURFACE = /^global_o[0-7]$/
const written = graph => graph.passes.flatMap(p => Object.values(p.outputs || {}).filter(t => SURFACE.test(t)))
const writersOf = (graph, surface) => graph.passes.filter(p => Object.values(p.outputs || {}).includes(surface))
// Producer texture ids feeding one surface, walked backwards through the pass script.
const chainOf = (graph, surface) => {
  const chain = []
  let cursor = surface
  while (cursor) {
    const step = graph.passes.find(p => Object.values(p.outputs || {}).includes(cursor))
    if (!step) break
    if (step.outputs?.fragColor) chain.push(step.outputs.fragColor)
    cursor = Object.values(step.inputs || {}).find(r => typeof r === 'string' && r)
  }
  return chain
}

test('write(tex0)/write(tex1) are refused, so a named surface cannot alias an output', async () => {
  const codes0 = await rejects(['noise().write(tex0)'], 'o0', ['P005'])
  const codes1 = await rejects(['noise().write(tex1)'], 'o0', ['P005'])
  assert.equal(codes0[0], 'P005', 'write(tex0) is reported as a parser error')
  assert.equal(codes1[0], 'P005', 'write(tex1) is reported as a parser error')

  // read() of a named surface is a semantic refusal, not a silent read of an output surface.
  await rejects(['noise().write(o1)', 'read(tex0).invert().write(o2)'], 'o2', ['S001'])
  await rejects(['noise().write(o1)', 'read(tex1).invert().write(o2)'], 'o2', ['S001'])

  // Out-of-range output names stay refused and never land on o0..o7.
  await rejects(['noise().write(o8)'], 'o0', ['L004'])
  await rejects(['noise().write(o1)', 'read(o8).write(o0)'], 'o0', ['L004'])

  const graph = await compile(['noise().write(o0)'])
  assert.ok(![...graph.textures.keys()].some(t => /tex/i.test(t)), 'no tex* texture is allocated')
  assert.ok(!graph.passes.some(p => Object.values(p.outputs || {}).some(t => /^global_tex/.test(t))),
    'no pass targets a named tex surface')
  assert.deepEqual(written(graph), ['global_o0'], 'only the written output surface is produced')
})

test('distinct written surfaces keep distinct producers and targets', async () => {
  const graph = await compile([
    'noise().write(o1)',
    'noise().invert().write(o2)',
    'read(o2).write(o3)',
  ], 'o3')

  for (const surface of ['global_o1', 'global_o2', 'global_o3']) {
    assert.equal(writersOf(graph, surface).length, 1, `${surface} has exactly one producer blit`)
  }
  for (const pass of graph.passes) {
    const targets = Object.values(pass.outputs || {}).filter(t => SURFACE.test(t))
    assert.ok(targets.length <= 1, `${pass.id} writes ${targets.length} output surfaces at once`)
  }
  assert.deepEqual([...new Set(written(graph))].sort(), ['global_o1', 'global_o2', 'global_o3'],
    'only the three written surfaces are produced')

  // o2 and o3 are distinct surfaces even though o3 replays o2's chain: each blit fills only its
  // own surface, and the o3 blit resolves through the written o2 surface instead of re-running
  // o2's producer a second time into o3.
  const o1src = writersOf(graph, 'global_o1')[0].inputs.src
  const o2src = writersOf(graph, 'global_o2')[0].inputs.src
  const o3src = writersOf(graph, 'global_o3')[0].inputs.src
  assert.match(o1src, /_out$/, 'o1 is filled from its chain texture')
  assert.match(o2src, /_out$/, 'o2 is filled from its chain texture')
  assert.equal(o3src, 'global_o2', 'read(o2) resolves the written o2 surface')
  assert.notEqual(o1src, o2src, 'o1 and o2 fill from different producers')
  assert.equal(graph.passes.filter(p => p.outputs?.fragColor === o2src).length, 1,
    'o2\'s producer runs exactly once, so o3 reuses it instead of re-running it')
})

test('a cross-chain read resolves the surface that was written', async () => {
  const graph = await compile([
    'noise().write(o1)',
    'read(o1).invert().write(o2)',
  ], 'o2')

  const reader = graph.passes.find(p => p.program !== 'blit' && p.inputs?.inputTex === 'global_o1')
  assert.ok(reader, 'a pass samples global_o1')
  assert.deepEqual(Object.keys(reader.inputs), ['inputTex'], 'the reader has exactly one surface input')
  assert.match(reader.program, /_inv$/, 'the sampling pass is the invert of the second chain')
  assert.equal(writersOf(graph, 'global_o2')[0].inputs.src, reader.outputs.fragColor,
    'o2 is filled from the invert pass that sampled o1')
  assert.equal(writersOf(graph, 'global_o1').length, 1, 'o1 is produced exactly once')
  assert.equal(writersOf(graph, 'global_o2')[0].inputs.src, reader.outputs.fragColor,
    'o2 is fed by the reading chain')
  assert.notEqual(writersOf(graph, 'global_o2')[0].inputs.src, chainOf(graph, 'global_o1')[0],
    'the o2 chain never replays the o1 producer')
})

test('unused written surfaces do not corrupt the active output pass', async () => {
  const baseline = await compile(['noise().write(o0)'])
  const graph = await compile(['noise().write(o3)', 'noise().write(o0)'])

  const o0 = writersOf(graph, 'global_o0')
  const o3 = writersOf(graph, 'global_o3')
  assert.deepEqual([o0.length, o3.length], [1, 1], 'o0 and o3 each have exactly one producer blit')
  assert.notEqual(o0[0].id, o3[0].id, 'the two surfaces are filled by different blits')
  const o0chain = chainOf(graph, 'global_o0')
  const o3chain = chainOf(graph, 'global_o3')
  assert.deepEqual([o0chain.length, o3chain.length], [1, 1], 'each chain is a single pass')
  assert.notEqual(o0chain[0], o3chain[0], 'the output and the unused surface keep distinct producers')

  const producers = graph.passes.filter(p => p.outputs?.fragColor === o0chain[0])
  assert.equal(producers.length, 1, 'the o0 producer exists exactly once')
  assert.deepEqual(Object.keys(producers[0].inputs ?? {}), [], 'the o0 chain samples no surface at all')

  const baselineBlit = writersOf(baseline, 'global_o0')[0]
  assert.deepEqual(Object.keys(o0[0].inputs ?? {}), Object.keys(baselineBlit.inputs ?? {}),
    'the output blit input shape is unchanged by the unused write')
  assert.equal(graph.renderSurface, baseline.renderSurface, 'the presented surface is unchanged')
  assert.ok(!Object.values(o3[0].outputs).includes('global_o0'), 'the unused write never retargets o0')
  const unusedSrc = o3[0].inputs.src
  assert.match(unusedSrc, /_out$/, 'the unused surface is filled from its own chain texture')
  assert.notEqual(unusedSrc, o0chain[0], 'the unused surface has a producer of its own')
  const allocated = [...graph.textures.keys()].sort()
  assert.deepEqual(allocated, [o0chain[0], unusedSrc].sort(),
    'exactly the two chain producers are allocated')
  assert.equal(graph.textures.get(o0[0].inputs.src) === undefined, false,
    'the o0 blit still samples an allocated texture')
  assert.equal(o0[0].inputs.src, o0chain[0],
    'o0 is filled from its own chain producer, not from the unused surface')
})
