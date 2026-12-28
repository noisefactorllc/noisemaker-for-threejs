// Seed semantics across the 2.x compile boundary.
//
// Pins four contracts of the shipped core, driven through `compileDslForHost` (the
// boundary NoisemakerPass/Canvas use) with the real export-kit effect definitions:
//   1. a program-level `seed N` reaches every effect in the program, and the Nth
//      ordinal draw of an effect is a function of (seed, effect, slot);
//   2. `_seed: K` overrides only its own draw: it is a pure function of K, so it is
//      slot-invariant and independent of the program seed;
//   3. adding, retuning or reordering a sibling draw never moves another sibling's
//      deterministic value (per-effect ordinal counters are isolated);
//   4. `_seed` never becomes a uniform: no pass carries the key, no sentinel value
//      reaches a uniform, and every emitted `seed` uniform is a plain int32-range
//      integer.
//
// `_seed` on a mixer (blendMode) is documented in its own test. A mixer declares no
// `seed` global of its own, so it reports the value of the chain input it consumes;
// its `_seed: K` instead seeds the mixed-in nested draw when that draw carries no pin.
// That mixer derivation is a distinct pure function of K: it is slot- and
// program-seed-invariant, but `blendMode(_seed: 5)` does not equal `noise(_seed: 5)`.

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'
import { compileDslForHost } from '../src/runtime/shaders-pragma.js'

const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
const skip = existsSync(CORE) ? false : 'kit engine missing — run `bash vendor/fetch.sh`'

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

const EFFECTS = [['synth', 'noise'], ['synth', 'perlin'], ['synth', 'cell'], ['mixer', 'blendMode'], ['filter', 'invert']]

let engine = null
async function boot () {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of EFFECTS) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

async function compile (seed, ...lines) {
  const core = await boot()
  const header = ['search synth, mixer, filter']
  if (seed !== null) header.push(`seed ${seed}`)
  return compileDslForHost(core, [...header, ...lines, 'render(o0)'].join('\n'), {
    loadEffectsForDsl: async () => {},
  })
}

const drawPasses = graph => graph.passes.filter(p => p.effectFunc && p.uniforms && 'seed' in p.uniforms)
const seeds = graph => drawPasses(graph).map(p => p.uniforms.seed)
const named = graph => drawPasses(graph).map(p => `${p.effectFunc}=${p.uniforms.seed}`)

test('program `seed N` seeds every effect and every ordinal draw', { skip }, async () => {
  assert.deepEqual(seeds(await compile(null, 'noise().write(o0)')), [1], 'no directive → effect default')
  assert.deepEqual(seeds(await compile(77, 'noise().write(o0)')), [98])
  assert.deepEqual(seeds(await compile(4, 'noise().write(o0)')), [99])
  assert.deepEqual(seeds(await compile(5, 'noise().write(o0)')), [84])
  assert.deepEqual(seeds(await compile(6, 'noise().write(o0)')), [72])
  assert.deepEqual(seeds(await compile(7, 'noise().write(o0)', 'noise().write(o1)')), [8, 22])
  assert.deepEqual(seeds(await compile(7, 'noise().write(o0)', 'noise().write(o1)', 'noise().write(o2)')), [8, 22, 61])
  assert.deepEqual(seeds(await compile(1, 'noise().write(o0)', 'noise().write(o1)')), [23, 76])
  assert.deepEqual(seeds(await compile(42, 'noise().write(o0)', 'noise().write(o1)')), [36, 71])
  // The directive is program-wide, not per-chain: a second effect family inherits it too.
  assert.deepEqual(named(await compile(7, 'noise().write(o0)', 'perlin().write(o1)')), ['noise=8', 'perlin=60'])
  // Different program seeds must produce different draws (not a constant fallback).
  assert.notDeepEqual(seeds(await compile(4, 'noise().write(o0)')), seeds(await compile(5, 'noise().write(o0)')))
  assert.notDeepEqual(seeds(await compile(77, 'noise().write(o0)')), seeds(await compile(4, 'noise().write(o0)')))
})

test('`_seed: K` is a pure function of K: slot-invariant and program-seed-invariant', { skip }, async () => {
  assert.deepEqual(seeds(await compile(7, 'noise(_seed: 4).write(o0)')), [79])
  assert.deepEqual(seeds(await compile(1, 'noise(_seed: 4).write(o0)')), [79])
  assert.deepEqual(seeds(await compile(42, 'noise(_seed: 4).write(o0)')), [79])
  assert.deepEqual(seeds(await compile(7, 'noise(_seed: 0).write(o0)')), [86], '0 is a real override, not "unset"')
  assert.deepEqual(seeds(await compile(7, 'noise(_seed: 6).write(o0)')), [96])
  assert.deepEqual(seeds(await compile(7, 'noise().write(o0)', 'noise(_seed: 4).write(o1)')), [8, 79], 'slot 2 gives the same 79')
  assert.deepEqual(seeds(await compile(7, 'cell(_seed: 6).write(o0)')), [73], 'override is per effect family')
  assert.deepEqual(seeds(await compile(7, 'perlin(_seed: 5).write(o0)')), [59], 'perlin pins independently of noise')
  // A duplicate key takes the last literal (61 is the plain pin for 5).
  assert.deepEqual(seeds(await compile(7, 'noise(_seed: 4, _seed: 5).write(o0)')), [61])
})

test('changing one sibling\'s `_seed` leaves the other siblings\' draws alone', { skip }, async () => {
  const base = ['noise().write(o0)', 'noise().write(o1)']
  const six = ['noise(_seed: 6).write(o0)', 'noise().write(o1)', 'noise().write(o2)']
  const nine = ['noise(_seed: 9).write(o0)', 'noise().write(o1)', 'noise().write(o2)']
  assert.deepEqual(seeds(await compile(7, ...base)), [8, 22])
  assert.deepEqual(seeds(await compile(7, ...six)), [96, 22, 61])
  assert.deepEqual(seeds(await compile(7, ...nine)), [92, 22, 61])
  // Retuning the head pin moves only the head draw; the unpinned tail is untouched.
  const head6 = seeds(await compile(7, ...six))
  const head9 = seeds(await compile(7, ...nine))
  assert.deepEqual(head6.slice(1), [22, 61])
  assert.deepEqual(head6.slice(1), head9.slice(1))
  assert.notEqual(head6[0], head9[0])
  // Pinning a tail draw leaves the unpinned head pair at 8,22.
  assert.deepEqual(seeds(await compile(7, 'noise().write(o0)', 'noise().write(o1)', 'noise(_seed: 6).write(o2)')), [8, 22, 96])
})

test('head-inserting a same-effect sibling shifts only later unpinned draws', { skip }, async () => {
  // An inserted pinned head occupies ordinal slot 1, so the unpinned pair keeps the
  // slot-2/slot-3 values 22,61 that it had with one preceding draw.
  const two = seeds(await compile(7, 'noise().write(o0)', 'noise().write(o1)'))
  assert.deepEqual(two, [8, 22])
  // The pin saturates slot 1 without consuming a value for the pair: compare against
  // the *one*-draw program, whose single unpinned draw holds the inherited 8.
  assert.deepEqual(seeds(await compile(7, 'noise().write(o0)')), [8])
  assert.deepEqual(seeds(await compile(7, 'noise(_seed: 4).write(o5)', 'noise().write(o0)', 'noise().write(o1)')),
    [79, 22, 61], 'the head pin is unchanged and the pair now draws slots 2 and 3')
  assert.deepEqual(seeds(await compile(7, 'noise(_seed: 4).write(o6)', 'noise().write(o0)')), [79, 22])
  assert.deepEqual(seeds(await compile(7, 'noise(_seed: 6).write(o5)', 'noise().write(o0)', 'noise().write(o1)')),
    [96, 22, 61])
  // An *unpinned* head insertion is a different case: it takes slot 1 for itself and
  // pushes the pair to slots 2 and 3, so the pair reads 22,61 — not the pair-only 8,22.
  assert.deepEqual(seeds(await compile(7, 'noise().write(o5)', 'noise().write(o0)', 'noise().write(o1)')),
    [8, 22, 61], 'unpinned head takes slot 1 and shifts the pair')
  // A pinned head is slot-invariant but still consumes slot 1, so the pair after it
  // lands on slots 2/3 under any program seed.
  assert.deepEqual(seeds(await compile(1, 'noise(_seed: 4).write(o5)', 'noise().write(o0)', 'noise().write(o1)')),
    [79, 76, 80], 'pin 4 is fixed; the shifted pair follows seed 1')
  assert.deepEqual(seeds(await compile(42, 'noise(_seed: 4).write(o5)', 'noise().write(o0)', 'noise().write(o1)')),
    [79, 71, 72], 'same pin, seed 42')
  // Appending an unpinned sibling is inert for the values already drawn.
  assert.deepEqual(seeds(await compile(7, 'noise().write(o0)', 'noise().write(o1)', 'noise().write(o2)')),
    [...two, 61])
  // Reordering written output slots does not renumber draws.
  assert.deepEqual(seeds(await compile(7, 'noise().write(o2)', 'noise().write(o0)', 'noise().write(o1)')), [8, 22, 61])
  // Tucking a pin after the pair rewrites nothing that came before it.
  assert.deepEqual(seeds(await compile(7, 'noise().write(o0)', 'noise().write(o1)', 'noise(_seed: 4).write(o5)')),
    [...two, 79])
  // The same head-insertion rule holds per effect family.
  assert.deepEqual(seeds(await compile(7, 'cell(_seed: 4).write(o5)', 'cell().write(o0)', 'cell().write(o1)')),
    [85, 97, 58])
  assert.deepEqual(seeds(await compile(7, 'perlin(_seed: 4).write(o5)', 'perlin().write(o0)', 'perlin().write(o1)')),
    [31, 77, 84])
})

test('sibling draws of another effect family do not move an effect\'s ordinals', { skip }, async () => {
  assert.deepEqual(named(await compile(7, 'noise().write(o0)', 'perlin().write(o1)', 'noise().write(o2)')),
    ['noise=8', 'perlin=60', 'noise=22'])
  assert.deepEqual(named(await compile(7, 'perlin().write(o1)', 'noise().write(o0)', 'perlin().write(o2)')),
    ['perlin=60', 'noise=8', 'perlin=77'])
  assert.deepEqual(named(await compile(7, 'perlin().write(o1)', 'perlin().write(o2)')), ['perlin=60', 'perlin=77'])
  // A filter sibling inherits the upstream draw seed but consumes no synth ordinal.
  assert.deepEqual(named(await compile(7, 'noise().write(o0)', 'noise().invert().write(o1)')), ['noise=8', 'noise=22', 'invert=22'])
  assert.deepEqual(named(await compile(7, 'noise().write(o0)', 'noise().invert(_seed: 5).write(o1)')), ['noise=8', 'noise=22', 'invert=22'])
})

test('mixer `_seed` seeds its mixed-in draw and moves no sibling', { skip }, async () => {
  // blendMode declares no `seed` global of its own: its pass reports the value of the
  // chain input it consumes. `_seed` on the mixer therefore seeds the nested draw that
  // has no pin of its own, and is a no-op when every input is already pinned.
  assert.deepEqual(named(await compile(7, 'noise().blendMode(blendTex: noise()).write(o0)')),
    ['noise=8', 'noise=93', 'blendMode=93'], 'baseline: nested draw takes the next slot')
  assert.deepEqual(named(await compile(7, 'noise().blendMode(blendTex: noise(), _seed: 5).write(o0)')),
    ['noise=8', 'noise=88', 'blendMode=88'], 'the mixer pin replaces the slot-2 draw')
  assert.deepEqual(named(await compile(7, 'noise().blendMode(blendTex: noise(), _seed: 9).write(o0)')),
    ['noise=8', 'noise=40', 'blendMode=40'], 'a different pin gives a different value')
  assert.deepEqual(named(await compile(7, 'noise().blendMode(_seed: 5).write(o0)')),
    ['noise=8', 'blendMode=8'], 'no nested draw → nothing to forward to')
  // An explicit pin on the nested draw wins over the mixer's `_seed`.
  assert.deepEqual(named(await compile(7, 'noise().blendMode(blendTex: noise(_seed: 5), _seed: 9).write(o0)')),
    ['noise=8', 'noise=61', 'blendMode=61'])
  assert.deepEqual(named(await compile(7, 'noise().blendMode(blendTex: noise(_seed: 5)).write(o0)')),
    ['noise=8', 'noise=61', 'blendMode=61'])
  assert.deepEqual(named(await compile(7, 'noise().blendMode(blendTex: perlin(_seed: 5)).write(o0)')),
    ['noise=8', 'perlin=59', 'blendMode=59'], 'forwarding is per effect family')
  // The mixer's derivation is its own pure function of K, not the synth pin: the same
  // K yields a different value on a mixer than on a synth draw of another family.
  assert.deepEqual(named(await compile(7, 'noise(_seed: 5).write(o0)')), ['noise=61'])
  assert.notEqual(named(await compile(7, 'noise().blendMode(blendTex: noise(), _seed: 5).write(o0)'))[1],
    'noise=61', 'mixer pin is not the synth pin')
  // Slot-invariant and program-seed-invariant, like a synth pin.
  const atSlot1 = named(await compile(7, 'noise().blendMode(blendTex: noise(), _seed: 4).write(o0)'))
  const atSlot3 = named(await compile(7, 'noise().write(o0)', 'noise().write(o1)',
    'noise().blendMode(blendTex: noise(), _seed: 4).write(o2)'))
  assert.deepEqual(atSlot1, ['noise=8', 'noise=10', 'blendMode=10'])
  assert.deepEqual(atSlot3.slice(-2), atSlot1.slice(-2), 'same pin value at slot 3')
  assert.deepEqual(named(await compile(1, 'noise().blendMode(blendTex: noise(), _seed: 4).write(o0)')).slice(-2),
    atSlot1.slice(-2), 'independent of the program seed')
  // Sibling isolation: the mixer pin moves neither unpinned sibling.
  const base = named(await compile(7, 'noise().write(o0)', 'noise().write(o1)',
    'noise().blendMode(blendTex: noise()).write(o2)'))
  const pinned = named(await compile(7, 'noise().write(o0)', 'noise().write(o1)',
    'noise().blendMode(blendTex: noise(), _seed: 5).write(o2)'))
  assert.deepEqual(base, ['noise=8', 'noise=22', 'noise=61', 'noise=93', 'blendMode=93'])
  assert.deepEqual(pinned, ['noise=8', 'noise=22', 'noise=61', 'noise=88', 'blendMode=88'])
  assert.deepEqual(pinned.slice(0, 3), base.slice(0, 3), 'siblings keep 8,22,61')
  assert.notEqual(pinned[3], base[3])
  // The mixer pass itself never carries the pin: blendMode has no `seed` uniformSpec,
  // so the value it reports is the forwarded chain seed, and `_seed` leaves no trace.
  for (const graph of [await compile(7, 'noise().blendMode(blendTex: noise(), _seed: 5).write(o0)'),
    await compile(7, 'noise().blendMode(blendTex: noise(), _seed: 4).write(o0)')]) {
    const mixer = graph.passes.find(p => p.effectFunc === 'blendMode')
    assert.ok(mixer, 'mixer pass present')
    assert.equal(Object.hasOwn(mixer, '_seed'), false, 'mixer pass has no _seed property')
    assert.equal(Object.hasOwn(mixer.uniformSpecs, 'seed'), false, 'mixer declares no seed uniform')
    assert.equal(Object.hasOwn(mixer.uniforms, 'seed'), true, 'mixer still reports the forwarded seed')
    assert.equal(mixer.uniforms.seed,
      graph.passes.filter(p => p.effectFunc === 'noise').at(-1).uniforms.seed,
      'mixer reports the nested draw it consumes, not the pin')
  }
})

test('compiles are repeatable', { skip }, async () => {
  const program = ['noise(_seed: 4).write(o0)', 'noise().write(o1)', 'noise().blendMode(blendTex: noise(_seed: 5)).write(o2)']
  const first = await compile(7, ...program)
  const second = await compile(7, ...program)
  assert.deepEqual(second.passes, first.passes)
  assert.deepEqual(named(second), named(first))
  assert.deepEqual(named(await compile(7, ...program)), named(first))
  // Seed 0 is distinct from "no seed" on repeat.
  const zero = await compile(0, 'noise().write(o0)', 'noise().write(o1)')
  const absent = await compile(null, 'noise().write(o0)', 'noise().write(o1)')
  assert.notDeepEqual(seeds(zero), seeds(absent))
  assert.deepEqual(seeds(await compile(0, 'noise().write(o0)', 'noise().write(o1)')), seeds(zero))
  // Independence, not just equality: a second compile hands back fresh objects, so
  // mutating one graph cannot move a later compile's deterministic draws.
  assert.notEqual(second.passes[1].uniforms, first.passes[1].uniforms, 'passes are not shared')
  assert.notEqual(second.programs, first.programs, 'programs are not shared')
  const before = named(await compile(7, ...program))
  first.passes[1].uniforms.seed = -1
  first.programs.blit.glsl = 'mutated'
  assert.deepEqual(named(await compile(7, ...program)), before, 'mutating a graph does not leak')
})

test('`_seed` never leaks into a pass uniform or a sentinel value', { skip }, async () => {
  const graph = await compile(7, 'noise().write(o0)',
    'noise().blendMode(blendTex: noise(_seed: 5)).write(o1)',
    'noise(_seed: 3735928559).invert().write(o2)')
  assert.deepEqual(named(graph), ['noise=8', 'noise=22', 'noise=61', 'blendMode=61', 'noise=46', 'invert=46'])

  // Walk every object the compiler hands the host, not just `passes`. `textures` and
  // `allocations` are empty for these programs, so the sweep must cover the whole
  // graph (which includes the populated `programs` and `stepStateKeys`) to be real.
  const offenders = []
  const seen = new Set()
  let visited = 0
  const containers = new Set()
  const walk = (node, path) => {
    if (node === null || typeof node !== 'object' || seen.has(node)) return
    seen.add(node)
    for (const [key, value] of Object.entries(node)) {
      const at = `${path}.${key}`
      visited += 1
      if (key.includes('_seed')) offenders.push(`key ${at}`)
      if (value === 3735928559 || value === -559038737) offenders.push(`literal ${at}`)
      if (value !== null && typeof value === 'object') containers.add(at)
      walk(value, at)
    }
  }
  walk(graph, 'graph')
  assert.deepEqual(offenders, [])
  // Prove the sweep is sensitive: the same walker finds a planted `_seed` key and the
  // sentinel literal, so a clean result is a real absence, not a blind detector.
  walk({ nested: [{ _seed: 5 }, 'x'], deep: { value: 3735928559 } }, 'probe')
  assert.ok(offenders.some(o => o.startsWith('key probe.nested.0._seed')), 'walker missed a planted _seed key')
  assert.ok(offenders.some(o => o.startsWith('literal probe.deep.value')), 'walker missed a planted sentinel')
  // Guard against a vacuous sweep: the walk really did descend into the graph and
  // reach the populated containers, not only the empty `textures`/`allocations`.
  assert.ok(visited > 400, `expected a deep graph walk, visited ${visited} properties`)
  assert.ok(containers.has('graph.programs'), 'walk did not reach graph.programs')
  assert.ok(containers.has('graph.stepStateKeys'), 'walk did not reach graph.stepStateKeys')
  // `textures` and `allocations` are legitimately empty for a pass-only program and
  // `shaders` is null, so those three cannot carry the sweep: say so explicitly and
  // anchor the anti-vacuity burden on containers that are actually populated.
  assert.equal(graph.shaders, null, 'no texture shaders to sweep in this program')
  assert.equal(Object.keys(graph.textures).length, 0, 'textures empty by construction')
  assert.equal(Object.keys(graph.allocations).length, 0, 'allocations empty by construction')
  assert.ok(visited > 500, `sweep must span the populated graph, visited ${visited}`)
  assert.ok(containers.has('graph.passes.0.uniforms'), 'walk did not reach a pass uniform bag')
  assert.ok(containers.has('graph.programs.blit'), 'walk did not reach the blit program')
  assert.ok(Object.keys(graph.programs).length > 0, 'no programs to sweep')
  assert.ok(Object.keys(graph.stepStateKeys).length > 0, 'no step states to sweep')
  const programText = Object.values(graph.programs).flatMap(p => Object.values(p).filter(v => typeof v === 'string'))
  assert.ok(programText.some(s => s.includes('nm_seed_u32')), 'walked graph really carries shader source')

  for (const pass of graph.passes) {
    assert.equal(Object.hasOwn(pass, '_seed'), false, `${pass.name} carries a _seed property`)
    assert.equal(Object.hasOwn(pass.uniforms || {}, '_seed'), false, `${pass.name} carries a _seed uniform`)
    for (const key of Object.keys(pass.uniforms || {})) {
      assert.equal(key.startsWith('_'), false, `${pass.name} emits private uniform ${key}`)
      const value = pass.uniforms[key]
      assert.notEqual(value, 3735928559, `${pass.name}.${key} took the pin literal`)
      assert.notEqual(value, -559038737, `${pass.name}.${key} took the pin literal as int32`)
    }
    if (pass.effectFunc === 'noise' && pass.uniforms && 'seed' in pass.uniforms) {
      assert.ok(Number.isInteger(pass.uniforms.seed), 'seed uniform is an integer')
      assert.ok(pass.uniforms.seed >= 0 && pass.uniforms.seed <= 4294967295, 'seed uniform is in range')
    }
  }

  // The only `_seed` left anywhere in emitted shader source is the static helper
  // `nm_seed_u32`; the pin literal must not reach a program.
  let shaderChars = 0
  let helperHits = 0
  for (const program of Object.values(graph.programs)) {
    for (const source of Object.values(program)) {
      if (typeof source !== 'string') continue
      shaderChars += source.length
      for (const line of source.split('\n')) {
        if (!line.includes('_seed')) continue
        helperHits += 1
        assert.ok(line.includes('nm_seed_u32'), `unexpected _seed in shader source: ${line.trim().slice(0, 80)}`)
        assert.equal(line.includes('3735928559'), false, 'pin literal reached shader source')
      }
    }
  }
  assert.ok(shaderChars > 10000, `expected real shader source, got ${shaderChars} chars`)
  assert.ok(helperHits > 0, 'expected the static helper to still be present')

  // Pinning changes no emitted program at all.
  const plain = await compile(7, 'noise().write(o0)')
  const pinned = await compile(7, 'noise(_seed: 3735928559).write(o0)')
  assert.deepEqual(pinned.programs, plain.programs)
  assert.equal(pinned.passes.length, plain.passes.length)
})

test('invalid `_seed` is still refused at the compile boundary', { skip }, async () => {
  for (const bad of ['-1', '4294967296', '4.5', '"4"', 'true']) {
    await assert.rejects(() => compile(7, `noise(_seed: ${bad}).write(o0)`), (err) => {
      assert.equal(err.code, 'ERR_COMPILATION_FAILED')
      assert.ok(err.diagnostics.some(d => d.code === 'S012'),
        `expected S012 for _seed: ${bad}, got ${err.diagnostics.map(d => d.code).join(',')}`)
      return true
    })
  }
  // `0x4` never reaches validation: the DSL lexer refuses the hex spelling.
  await assert.rejects(() => compile(7, 'noise(_seed: 0x4).write(o0)'), (err) => {
    assert.equal(err.name, 'SyntaxError')
    return true
  })
  // Whole-number spellings that are still exact integers are accepted and normalise.
  for (const ok of ['4.0', '+4']) {
    assert.deepEqual(seeds(await compile(7, `noise(_seed: ${ok}).write(o0)`)), [79], `_seed: ${ok}`)
  }
  // The program-level directive keeps its own ordering, uniqueness and range rules;
  // those fail in the DSL parser, so they surface as DslSyntaxError (name
  // 'SyntaxError', no `diagnostics` array), not as P011 diagnostics.
  const booted = await boot()
  for (const [why, header] of [
    ['late directive', ['search synth', 'noise().write(o0)', 'seed 2']],
    ['duplicate directive', ['search synth', 'seed 1', 'seed 2', 'noise().write(o0)']],
    ['out-of-range directive', ['search synth', 'seed 4294967296', 'noise().write(o0)']],
  ]) {
    await assert.rejects(
      () => compileDslForHost(booted, [...header, 'render(o0)'].join('\n'), { loadEffectsForDsl: async () => {} }),
      (err) => {
        assert.equal(err.name, 'SyntaxError', why)
        assert.deepEqual(err.diagnostics, undefined, why)
        return true
      })
  }
})
