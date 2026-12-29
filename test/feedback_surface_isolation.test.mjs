// Feedback self-read and cross-surface write/read isolation in the shipped 2.x core.
//
// Two contracts, both driven through `core.compileGraph` and the shipped export-kit
// effect definitions, then fixed up by the adapter's allocation plan
// (src/runtime/allocate-resources.js) exactly as `compileDslForHost` does:
//
//   1. Feedback self-reads. A chain that reads its own o0 before writing o0 must
//      compile to two distinct textures and two distinct physical slots: the live
//      input the feedback pass samples and the persistent selfTex it also samples
//      must never be pooled together. This was a real aliasing bug: the core's
//      free list released `node_0_out` at the very pass that samples it, then
//      handed `phys_0` to `id_q@filter.feedback__selfTex`.
//   2. Cross-surface isolation. Reading o0 for feedback does not retarget, clobber
//      or alias o1's producer buffer or any compiler-generated intermediate
//      surface; each written output keeps exactly one writer and one producer slot.

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { bootCore, registerEffectInstance, finalizeEnums } from '../src/effects/register-effect.js'
import { applyAllocationPlan, analyzeLiveness, poolingCompatible } from '../src/runtime/allocate-resources.js'
import { compileDslForHost } from '../src/runtime/shaders-pragma.js'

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
  for (const [ns, eff] of [['synth', 'noise'], ['filter', 'feedback'], ['filter', 'invert'], ['filter', 'blur']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

const program = (lines, render = 'o0') => ['search filter, synth', ...lines, `render(${render})`].join('\n')

const compile = async (lines, render) => {
  const graph = (await boot()).compileGraph(program(lines, render))
  assert.deepEqual(graph.diagnostics ?? [], [], 'program compiles without diagnostics')
  assert.ok(graph.passes.length > 0, 'graph has passes')
  assert.ok(graph.allocations instanceof Map, 'graph has an allocation map')
  assert.ok(graph.textures instanceof Map, 'graph has a texture table')
  // The adapter's post-compile fix-up, applied to every 2.x graph it returns.
  applyAllocationPlan(graph)
  return graph
}

const SURFACE = /^global_o[0-7]$/
const readNames = (p) => Object.values(p.inputs || {}).filter((v) => typeof v === 'string')
const writeNames = (p) => Object.values(p.outputs || {}).filter((v) => typeof v === 'string')
const isState = (name) => name.includes('feedback__selfTex')
const slotOf = (graph, name) => graph.allocations.get(name)
const writersOf = (graph, name) => graph.passes.filter((p) => writeNames(p).includes(`global_${name}`))

// Every physical-slot conflict a single draw can exhibit:
//   live-through — pass i writes a slot held by a texture whose lifetime strictly
//                  spans i (the producer is still sampled afterwards);
//   read-write   — pass i writes and reads two different textures on one slot;
//   input-input  — pass i samples two distinct textures on one slot, so one
//                  sampler operand is silently read twice (the feedback case).
const hazards = (graph) => {
  const range = analyzeLiveness(graph.passes)
  const found = []
  graph.passes.forEach((p, i) => {
    const ins = readNames(p)
    const outs = writeNames(p)

    for (const out of outs) {
      const slot = slotOf(graph, out)
      if (!slot) continue
      for (const [other, r] of range) {
        if (other === out || outs.includes(other)) continue
        if (slotOf(graph, other) !== slot) continue
        if (r.start < i && r.end > i) found.push({ kind: 'live-through', pass: i, slot, a: out, b: other })
      }
      for (const input of ins) {
        if (input === out || outs.includes(input)) continue
        if (slotOf(graph, input) === slot) found.push({ kind: 'read-write', pass: i, slot, a: out, b: input })
      }
    }

    for (let x = 0; x < ins.length; x++) {
      for (let y = x + 1; y < ins.length; y++) {
        const slot = slotOf(graph, ins[x])
        if (!slot || ins[x] === ins[y] || slot !== slotOf(graph, ins[y])) continue
        found.push({ kind: 'input-input', pass: i, slot, a: ins[x], b: ins[y] })
      }
    }

    assert.equal(new Set(outs).size, outs.length, `pass ${i} writes each texture once`)
    assert.equal(new Set(ins).size, ins.length, `pass ${i} samples each texture once`)
  })
  return found
}

const feedbackPass = (graph) => {
  const pass = graph.passes.find((p) => readNames(p).some(isState))
  assert.ok(pass, 'graph contains a feedback pass sampling its persistent state')
  return pass
}

test('feedback self-read samples input and state on distinct physical slots', async () => {
  const graph = await compile(['noise().feedback(_id:"q").write(o0)'])
  const pass = feedbackPass(graph)

  const input = pass.inputs.inputTex
  const state = pass.inputs.selfTex
  assert.equal(input, 'node_0_out', 'feedback pass samples the live noise producer')
  assert.equal(state, 'id_q@filter.feedback__selfTex', 'feedback pass samples its own persistent state')
  assert.notEqual(input, state, 'live input and persistent state are distinct textures')

  // Non-vacuous: both textures exist in the table and both are allocated.
  assert.ok(graph.textures.has(input), `${input} is a declared texture`)
  assert.ok(graph.textures.has(state), `${state} is a declared texture`)
  assert.ok(slotOf(graph, input), `${input} has a physical slot`)
  assert.ok(slotOf(graph, state), `${state} has a physical slot`)

  // The regression: both used to land on phys_0 while this pass read both.
  assert.notEqual(slotOf(graph, input), slotOf(graph, state),
    'feedback input and persistent selfTex must not share a physical slot')

  assert.deepEqual(hazards(graph), [], 'no aliasing hazard anywhere in the graph')
})

test('the core alone still aliases the feedback input with its state (contrast)', async () => {
  // Guards the test above against passing because nothing reads either texture:
  // the raw core allocation, before the adapter fix-up, has the aliasing pair.
  const graph = (await boot()).compileGraph(program(['noise().feedback(_id:"q").write(o0)']))
  const pass = feedbackPass(graph)
  const input = pass.inputs.inputTex
  const state = pass.inputs.selfTex
  assert.equal(graph.allocations.get(input), 'phys_0', 'core pools the input at phys_0')
  assert.equal(graph.allocations.get(state), 'phys_0', 'core pools the state at phys_0 too')
  assert.ok(hazards(graph).some((h) => h.kind === 'input-input' && h.pass === graph.passes.indexOf(pass)),
    'hazards() detects the core input-input collision')
})

test('a feedback write to o0 leaves o1 and named intermediates unaliased', async () => {
  const graph = await compile([
    'noise().feedback(_id:"q").write(o0)',
    'noise().invert().write(o1)'
  ])
  const pass = feedbackPass(graph)

  assert.deepEqual(Object.values(pass.outputs), ['node_1_out'], 'feedback pass writes its own chain texture')
  const o1Writer = writersOf(graph, 'o1')
  assert.equal(o1Writer.length, 1, 'o1 has exactly one writer')
  assert.equal(o1Writer[0].outputs.color, 'global_o1', 'o1 writer targets only global_o1')
  const o1Producer = o1Writer[0].inputs.src
  assert.notEqual(o1Producer, pass.inputs.inputTex, 'o1 producer is not the feedback input')
  assert.notEqual(o1Producer, pass.inputs.selfTex, 'o1 producer is not the feedback state')

  // o1's producer must not share the slot of either texture the feedback pass samples.
  for (const sampled of [pass.inputs.inputTex, pass.inputs.selfTex]) {
    assert.notEqual(slotOf(graph, o1Producer), slotOf(graph, sampled),
      `${o1Producer} must not alias ${sampled}`)
  }
  assert.deepEqual(hazards(graph), [], 'no aliasing hazard across surfaces')
})

test('feedback on o0 never retargets or clobbers the output surfaces', async () => {
  const lines = [
    'noise().feedback(_id:"q").write(o0)',
    'noise().write(o1)',
    'noise().invert().write(o2)'
  ]
  const graph = await compile(lines)

  assert.deepEqual(
    graph.passes.flatMap((p) => writeNames(p).filter((n) => SURFACE.test(n))).sort(),
    ['global_o0', 'global_o1', 'global_o2'],
    'each written surface has exactly one blit'
  )
  for (const surface of ['o0', 'o1', 'o2']) {
    const writers = writersOf(graph, surface)
    assert.equal(writers.length, 1, `${surface} is written once`)
    assert.deepEqual(Object.values(writers[0].outputs), [`global_${surface}`],
      `${surface} writer targets only its own surface`)
  }

  // The feedback pass writes only its chain texture; it never writes a global.
  const pass = feedbackPass(graph)
  assert.equal(writeNames(pass).filter((n) => n.startsWith('global')).length, 0,
    'feedback pass writes no global surface')

  // Every global surface is outside the pool, so no sampled texture can alias it.
  for (const p of graph.passes) {
    for (const name of [...readNames(p), ...writeNames(p)]) {
      if (!SURFACE.test(name)) continue
      assert.equal(slotOf(graph, name), undefined, `${name} is not pooled`)
    }
  }
  assert.deepEqual(hazards(graph), [], 'no aliasing hazard across surfaces')
})

test('a self-reading feedback chain differs from a write(o1) chain in its state wiring', async () => {
  const selfChain = await compile(['noise().feedback(_id:"q").write(o0)'])
  const siblingChain = await compile(['noise().feedback(_id:"q").write(o0)', 'noise().write(o1)'])
  const selfPass = feedbackPass(selfChain)
  const siblingPass = feedbackPass(siblingChain)

  // Same feedback node in both programs: reading o0 for feedback does not
  // rewire the feedback pass to the output surface.
  assert.equal(siblingPass.inputs.inputTex, selfPass.inputs.inputTex)
  assert.equal(siblingPass.inputs.selfTex, selfPass.inputs.selfTex)
  assert.notEqual(siblingPass.inputs.inputTex, siblingPass.inputs.selfTex,
    'input and state stay distinct when another surface is written alongside')

  // Adding the sibling write adds a pass and does not steal the feedback slots.
  assert.ok(siblingChain.passes.length > selfChain.passes.length, 'sibling write adds a pass')
  assert.deepEqual(hazards(siblingChain), [], 'no aliasing hazard with a sibling output')
})

test('distinct intermediates share a slot only once the earlier one is dead', async () => {
  const graph = await compile([
    'let a = noise()',
    'let b = noise()',
    'a().invert().write(o0)',
    'b().invert().write(o1)'
  ])
  const producers = graph.passes.filter((p) => p.effectFunc === 'invert').map((p) => p.outputs.fragColor)
  assert.equal(producers.length, 2, 'both invert chains emit a producer pass')
  assert.equal(new Set(producers).size, 2, 'the two intermediates are distinct textures')
  // Their lifetimes are disjoint (each dies at its own blit), so sharing a slot
  // here is correct pooling, not aliasing — and hazards() must agree.
  assert.equal(slotOf(graph, producers[0]), slotOf(graph, producers[1]),
    'dead intermediates may reuse one slot')
  assert.deepEqual(hazards(graph), [], 'no aliasing hazard between intermediates')
  // Both blits still target their own surface.
  assert.deepEqual(writersOf(graph, 'o0').map((p) => p.inputs.src), [producers[0]])
  assert.deepEqual(writersOf(graph, 'o1').map((p) => p.inputs.src), [producers[1]])
})

test('read(o0) self-read: the read consumes the o0 surface, then write(o0) copies the read', async () => {
  // `read(o0) ... write(o0)` — the same-surface round trip. The read must be
  // materialised from the written surface (not from the producer's intermediate,
  // which would race the first write) and must run after that first write.
  const graph = await compile(['noise().write(o0)', 'read(o0).invert().write(o0)'])

  const producer = graph.passes.find((p) => p.effectFunc === 'noise')
  const reader = graph.passes.find((p) => p.effectFunc === 'invert')
  assert.ok(producer && reader, 'the noise producer and the invert reader both exist')

  const o0Writers = writersOf(graph, 'o0')
  assert.equal(o0Writers.length, 2, 'each chain that writes o0 contributes one blit')
  const [first, second] = o0Writers
  assert.equal(first.inputs.src, producer.outputs.fragColor, 'the first blit copies the noise producer')
  assert.ok(graph.passes.indexOf(first) < graph.passes.indexOf(reader),
    'the read runs after the o0 write it consumes')

  assert.equal(reader.inputs.inputTex, 'global_o0', 'the read samples the o0 surface itself')
  assert.equal(second.inputs.src, reader.outputs.fragColor, 'the second o0 write copies the reader output')
  assert.equal(second.outputs.color, 'global_o0', 'the second blit targets only o0')

  // Distinct textures, and the surface itself stays out of the pool.
  assert.notEqual(reader.outputs.fragColor, producer.outputs.fragColor, 'the reader owns its own texture')
  assert.notEqual(second.inputs.src, first.inputs.src, 'the two o0 writes copy different textures')
  assert.equal(slotOf(graph, 'global_o0'), undefined, 'the o0 surface is never pooled')
  assert.ok(slotOf(graph, reader.outputs.fragColor), 'the reader output is allocated')

  assert.deepEqual(hazards(graph), [], 'no aliasing hazard in the self-read graph')
})

test('read(o0) then write(o1): o0 is the only sampled source and o1 the only target', async () => {
  // `read(o0) ... write(o1)` — cross-surface. Reading o0 must not steal o1's
  // producer slot, retarget o1's blit, or leave o1 pointing at the o0 surface.
  const graph = await compile(['noise().write(o0)', 'read(o0).invert().write(o1)'], 'o1')

  const producer = graph.passes.find((p) => p.effectFunc === 'noise')
  const reader = graph.passes.find((p) => p.effectFunc === 'invert')
  assert.ok(producer && reader, 'the noise producer and the invert reader both exist')

  const o0Writers = writersOf(graph, 'o0')
  const o1Writers = writersOf(graph, 'o1')
  assert.equal(o0Writers.length, 1, 'o0 is written exactly once')
  assert.equal(o1Writers.length, 1, 'o1 is written exactly once')
  assert.equal(o0Writers[0].inputs.src, producer.outputs.fragColor, "o0's blit copies the producer")
  assert.equal(reader.inputs.inputTex, 'global_o0', 'the read samples the o0 surface')
  assert.equal(o1Writers[0].inputs.src, reader.outputs.fragColor, "o1's blit copies the reader, not the producer")
  assert.deepEqual(writeNames(o1Writers[0]), ['global_o1'], "o1's writer touches only o1")

  // The reader's source and target are different surfaces and different textures.
  assert.notEqual(o1Writers[0].inputs.src, producer.outputs.fragColor, 'the reader output is a new texture')
  assert.notEqual(o1Writers[0].inputs.src, reader.inputs.inputTex, 'o1 copies a texture, not the o0 surface')
  assert.equal(slotOf(graph, 'global_o1'), undefined, 'the o1 surface is never pooled')
  // The producer is dead once o0 is blitted, so it may share the reader's slot:
  // that is correct pooling, and the hazard sweep is what must stay silent.
  const range = analyzeLiveness(graph.passes)
  const producerRange = range.get(producer.outputs.fragColor)
  const readerRange = range.get(reader.outputs.fragColor)
  assert.ok(producerRange.end < readerRange.start,
    'the producer dies before the reader runs, so slot reuse is legal')

  assert.deepEqual(hazards(graph), [], 'no aliasing hazard across surfaces')
})

test('hazards() detects each aliasing shape, so the graph sweeps above are not vacuous', () => {
  // A hand-built allocation that aliases on purpose: the sweeps above assert an
  // empty result, which only means something if the sweep can report non-empty.
  const graph = {
    allocations: new Map([['a', 'phys_0'], ['b', 'phys_0'], ['c', 'phys_0'], ['e', 'phys_1']]),
    passes: [
      { effectFunc: 'gen', inputs: {}, outputs: { fragColor: 'a' } },
      { effectFunc: 'readA', inputs: { src: 'a' }, outputs: { fragColor: 'c' } }, // read-write
      { effectFunc: 'genB', inputs: {}, outputs: { fragColor: 'b' } }, // live-through
      { effectFunc: 'readA2', inputs: { src: 'a' }, outputs: { fragColor: 'e' } }, // keeps a live
      { effectFunc: 'both', inputs: { x: 'a', y: 'b' }, outputs: { fragColor: 'e' } } // input-input
    ]
  }
  const kinds = new Set(hazards(graph).map((h) => h.kind))
  assert.ok(kinds.has('read-write'), 'read-write aliasing is reported')
  assert.ok(kinds.has('live-through'), 'live-through aliasing is reported')
  assert.ok(kinds.has('input-input'), 'input-input aliasing is reported')
})

test('compileDslForHost returns graphs whose allocations survive the feedback hazard sweep', async () => {
  // The production wiring: `src/engine-browser.js` compiles through
  // compileDslForHost, which must hand back an already de-aliased allocation
  // plan. Without it the raw core graph hazards, so both directions are pinned.
  const core = await boot()
  const dsl = program(['noise().feedback(_id:"q").write(o0)'])
  const host = await compileDslForHost(core, dsl, { loadEffectsForDsl: async () => {} })
  assert.ok(host.allocations instanceof Map, 'host graph has an allocation map')
  const pass = feedbackPass(host)
  assert.ok(host.passes.some((p) => p === pass), 'host graph carries the feedback pass')
  assert.notEqual(slotOf(host, pass.inputs.inputTex), slotOf(host, pass.inputs.selfTex),
    'compileDslForHost separates the live input from the persistent state')
  assert.deepEqual(hazards(host), [], 'compileDslForHost output has no aliasing hazard')

  // Contrast: the same program straight from the core still aliases, proving the
  // assertion above is not vacuous.
  const raw = core.compileGraph(dsl)
  assert.notEqual(hazards(raw).length, 0, 'the unfixed core graph still hazards')
})

test('poolingCompatible rejects every lifetime class before the shared-reference shortcut', async () => {
  const graph = await compile(['noise().feedback(_id:"q").write(o0)'])
  const state = [...graph.textures.keys()].find(isState)
  const base = { ...graph.textures.get(state) }

  // The same object reference is the shortcut case: the lifetime guard must run
  // first, or a persistent texture would pool with itself.
  for (const flag of ['persistent', 'mipmaps', 'is3D']) {
    const spec = { ...base, [flag]: true }
    assert.equal(poolingCompatible(spec, spec), false, `a shared ${flag} spec cannot pool with itself`)
    assert.equal(poolingCompatible(spec, { ...spec }), false, `two equal ${flag} specs cannot pool`)
    assert.equal(poolingCompatible(spec, { ...base }), false, `a ${flag} spec cannot pool with a transient one`)
    assert.equal(poolingCompatible({ ...base }, spec), false, `pooling is symmetric for ${flag}`)
  }

  // Contrast: the same spec with no lifetime class still pools, so the rejections
  // above are caused by the flag and not by a size/format/usage mismatch.
  assert.equal(poolingCompatible(base, base), true, 'the bare spec pools with itself')
  assert.equal(poolingCompatible(base, { ...base }), true, 'two equal bare specs pool')
})
