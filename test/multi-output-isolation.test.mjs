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

// --- boundary hardening -----------------------------------------------------
// The range rule is `^o[0-7]$`, so every near-miss lexeme below must be decided
// by which token it becomes, not by luck: o7 is the last OUTPUT_REF, o07/o00/o77
// are out-of-range OUTPUT_REFs (L004), and o8x/o7x stop being refs at all once a
// trailing identifier follows (P005 from the parser). Each rejection is paired
// with the same program at an in-range surface so the pass cannot come from a
// program that was never compiled.

const rejection = (core, source) => {
  let thrown = null
  try { core.compileGraph(source) } catch (err) { thrown = err }
  assert.ok(thrown, `expected a rejection for: ${source.replace(/\n/g, ' | ')}`)
  return thrown
}

test('padded numeric surface lexemes are out of range, not silently truncated', async () => {
  const core = await boot()
  for (const bad of ['o00', 'o07', 'o08', 'o77']) {
    const err = rejection(core, program([`noise().write(${bad})`]))
    const diag = err.diagnostic ?? err.diagnostics?.[0] ?? {}
    assert.equal(diag.code, 'L004', `${bad}: ${err.message}`)
    assert.ok(err.message.includes(`'${bad}' is out of range`), `${bad}: message names the lexeme, got ${err.message}`)
    assert.deepEqual(diag.location, { line: 2, column: 15 }, `${bad}: points at the offending lexeme`)
    // Contrast: the same slot at the range edge compiles and keeps the surface.
    const ok = core.compileGraph(program(['noise().write(o7)'], 'o7'))
    assert.equal(ok.renderSurface, 'o7')
    assert.deepEqual(globalOutputs(ok), ['global_o7'])
  }
  // o7 itself is the boundary that must still be an output ref.
  assert.deepEqual(globalOutputs(await compile(['noise().write(o7)'], 'o7')), ['global_o7'])
})

test('multi-digit surface refs stay OUTPUT_REFs and are range-checked, not truncated', async () => {
  const core = await boot()
  // A digit run is consumed whole, so the lexeme is an OUTPUT_REF and the range
  // check (not the parser) owns the verdict. o10/o71/o007 must never fall back to
  // o1/o7/o07 by keeping only the first digit.
  for (const bad of ['o10', 'o71', 'o007', 'o99']) {
    const err = rejection(core, program([`noise().write(${bad})`]))
    const diag = err.diagnostic ?? err.diagnostics?.[0] ?? {}
    assert.equal(diag.code, 'L004', `${bad}: ${err.message}`)
    assert.ok(err.message.includes(`'${bad}' is out of range`), `${bad}: message keeps the whole lexeme, got ${err.message}`)
    assert.deepEqual(diag.location, { line: 2, column: 15 }, `${bad}: points at the lexeme`)
  }
  // Contrast: one digit inside the range still compiles and writes its own surface.
  const ok = core.compileGraph(program(['noise().write(o1)'], 'o1'))
  assert.deepEqual(globalOutputs(ok), ['global_o1'])
})

test('a bare or non-lowercase surface word is not an OUTPUT_REF at all', async () => {
  const core = await boot()
  // No default surface may be implied by a bare `o`, and the ref is case sensitive:
  // these reach write() as ordinary identifiers and fail the argument contract.
  for (const bad of ['o', 'O7', 'o_7']) {
    const err = rejection(core, program([`noise().write(${bad})`]))
    const diag = err.diagnostic ?? err.diagnostics?.[0] ?? {}
    assert.equal(diag.code, 'P005', `${bad} must not become a surface ref, got ${diag.code}: ${err.message}`)
  }
  // Same slot with an explicit in-range ref is accepted, so the rejection is the
  // argument shape and not the surrounding program.
  assert.deepEqual(globalOutputs(await compile(['noise().write(o7)'], 'o7')), ['global_o7'])
})

test('inner whitespace splits the surface token instead of selecting a neighbour', async () => {
  const core = await boot()
  // `write( o7 )` trims padding, but `write(o 7)` must not become o7 or o.
  const err = rejection(core, program(['noise().write(o 7)']))
  assert.equal((err.diagnostic ?? {}).code, 'P005', String(err.message))
  const padded = core.compileGraph(program(['noise().write( o7 )'], 'o7'))
  assert.deepEqual(globalOutputs(padded), ['global_o7'], 'padding around the ref is still accepted')
  for (let i = 0; i < 8; i++) {
    if (i === 7) continue
    assert.equal(writersOf(padded, `o${i}`).length, 0, `o${i} untouched`)
  }
})

test('a trailing identifier turns a write target into a parser error, not a range error', async () => {
  const core = await boot()
  for (const bad of ['o7x', 'o8x', 'o9x']) {
    const err = rejection(core, program([`noise().write(${bad})`]))
    const diag = err.diagnostic ?? err.diagnostics?.[0] ?? {}
    assert.equal(diag.code, 'P005', `${bad} is not an OUTPUT_REF, got ${diag.code}: ${err.message}`)
    assert.ok(err.message.includes('explicit surface reference'), `${bad}: ${err.message}`)
  }
})

test('an out-of-range surface is rejected even in a dead let chain and inside control flow', async () => {
  const core = await boot()
  // The unused chain emits nothing at runtime, but the lexer still rejects o8:
  // dead-code elimination must not be a way to smuggle an invalid surface in.
  const dead = rejection(core, program(['noise().write(o0)', 'let a = read(o8)']))
  assert.equal(dead.diagnostic?.code, 'L004', String(dead.message))
  assert.deepEqual(dead.diagnostic.location, { line: 3, column: 14 })
  // Same statement with an in-range read changes nothing about the o0 write.
  const live = await compile(['noise().write(o0)', 'let a = read(o7)'])
  assert.deepEqual(globalOutputs(live), ['global_o0'])
  // Inside an `if` body the runtime refuses to expand control flow, but the
  // lexer's range check fires first, so the surface error is the one reported.
  const guarded = rejection(core, program(['if (true) { noise().write(o8) }', 'noise().write(o0)']))
  assert.equal(guarded.diagnostic?.code, 'L004', String(guarded.message))
  assert.equal(guarded.diagnostic.location.column, 27)
  // A surface word used as a plain expression is still range-checked, so the
  // rejection does not depend on it appearing inside write() or read().
  const bare = rejection(core, program(['noise().write(o0)', 'let a = o8']))
  assert.equal(bare.diagnostic?.code, 'L004', String(bare.message))
  assert.deepEqual(bare.diagnostic.location, { line: 3, column: 9 })
  // A dotted member ends the ref: `noise().o8` is not an OUTPUT_REF, so it never
  // reaches the range check and the parser rejects the chain first.
  const member = rejection(core, program(['noise().write(o0)', 'let a = noise().o8']))
  assert.equal(member.diagnostic?.code, 'P001', String(member.message))
})

test('write(none) consumes no output slot and leaves o0..o7 untouched', async () => {
  const graph = await compile(['noise().write(none)', 'noise().write(o0)'])
  assert.deepEqual(globalOutputs(graph), ['global_o0'], 'the none target is not an o-surface')
  for (let i = 0; i < 8; i++) {
    assert.equal(writersOf(graph, `o${i}`).length, i === 0 ? 1 : 0, `o${i} writer count`)
  }
  assert.deepEqual(writersOf(graph, 'o0').map(w => w.inputs.src), ['node_2_out'], 'o0 keeps its own producer')
  // Alone, write(none) writes no o-surface at all.
  const alone = await compile(['noise().write(none)'])
  assert.deepEqual(globalOutputs(alone), [])
  assert.deepEqual([...alone.textures.keys()], ['node_0_out'])
})

test('a render surface may be unwritten and stays empty', async () => {
  const graph = await compile(['noise().write(o0)'], 'o5')
  assert.equal(graph.renderSurface, 'o5')
  assert.deepEqual(globalOutputs(graph), ['global_o0'], 'rendering o5 does not create an o5 writer')
  assert.equal(writersOf(graph, 'o5').length, 0)
  const empty = await compile([], 'o3')
  assert.deepEqual(empty.passes, [])
  assert.deepEqual([...empty.textures.keys()], [])
})

test('surface whitespace and CRLF line endings do not change the compiled surfaces', async () => {
  const core = await boot()
  const baseline = shape(await compile(['noise().write(o7)'], 'o7'))
  for (const source of [
    program(['noise().write( o7 )'], 'o7'),
    'search filter, synth\r\nnoise().write(o7)\r\nrender(o7)',
    'search filter, synth\r\nnoise().write(o7)\r\nnoise().write(o0)\r\nrender(o7)',
  ]) {
    const graph = core.compileGraph(source)
    assert.equal(graph.renderSurface, 'o7', `render surface: ${JSON.stringify(source)}`)
    const expected = source.includes('write(o0)') ? ['global_o7', 'global_o0'] : ['global_o7']
    assert.deepEqual(globalOutputs(graph), expected, `written surfaces: ${JSON.stringify(source)}`)
    if (!source.includes('o0')) assert.deepEqual(shape(graph), baseline, `same topology: ${JSON.stringify(source)}`)
  }
})

test('repeated writes to one surface stay bounded and never fan out', async () => {
  const lines = Array.from({ length: 20 }, () => 'noise().write(o0)')
  const graph = await compile(lines)
  assert.equal(graph.passes.length, 40, 'one producer and one blit per write')
  for (const pass of graph.passes) {
    const globals = Object.values(pass.outputs || {}).filter(t => SURFACE.test(t))
    assert.ok(globals.length <= 1, `${pass.id} writes several output surfaces`)
    if (globals.length) assert.deepEqual(globals, ['global_o0'])
  }
  assert.deepEqual(globalOutputs(graph), Array(20).fill('global_o0'))
  assert.equal(writersOf(graph, 'o0').length, 20)
  for (let i = 1; i < 8; i++) assert.equal(writersOf(graph, `o${i}`).length, 0, `o${i} untouched`)
})
