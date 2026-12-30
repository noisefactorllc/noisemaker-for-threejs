import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'
import { compileDslForHost } from '../src/runtime/shaders-pragma.js'

// Regression (2.x, pre.27): a per-element `_seed:` option must survive the compiler
// boundary into the expanded pass graph, overriding only that element's own draw. The
// program goes through `compileDslForHost` — the same boundary NoisemakerPass/Canvas use —
// over the shipped export-kit engine booted the same way as test/seed-copy.test.mjs.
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

const EFFECTS = [['synth', 'noise'], ['synth', 'shape'], ['mixer', 'blendMode']]

let engine = null
async function boot () {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  const loaded = new Set()
  const load = async (id) => {
    if (loaded.has(id)) return
    const [ns, eff] = id.split('/')
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
    loaded.add(id)
  }
  for (const [ns, eff] of EFFECTS) await load(`${ns}/${eff}`)
  await finalizeEnums(core, choices)
  // The adapter boundary registers only what the program references, like engine-browser.js.
  const loadEffectsForDsl = async (dsl) => {
    for (const [ns, eff] of EFFECTS) {
      if (new RegExp(`\\b${eff}\\s*\\(`).test(dsl)) await load(`${ns}/${eff}`)
    }
  }
  engine = { core, loadEffectsForDsl }
  return engine
}

async function compile (...lines) {
  const { core, loadEffectsForDsl } = await boot()
  return compileDslForHost(core, ['search synth, mixer', 'seed 7', ...lines, 'render(o0)'].join('\n'), {
    loadEffectsForDsl,
  })
}

const passes = (graph, name = 'noise') => graph.passes.filter(pass => pass.effectFunc === name)
const seeds = (graph, name = 'noise') => passes(graph, name).map(pass => pass.uniforms.seed)

test('an element _seed overrides only its own draw', { skip }, async () => {
  // Seed 7 draws 8 for a lone noise.
  assert.deepEqual(seeds(await compile('noise().write(o0)')), [8])

  // _seed 9 replaces that draw with 92 — it is applied, not appended.
  assert.deepEqual(seeds(await compile('noise(_seed: 9).write(o0)')), [92])

  // A chained noise is a second element: it still draws 22 after the seeded 92.
  assert.deepEqual(seeds(await compile('noise(_seed: 9).noise().write(o0)')), [92, 22])

  // Octaves consume no extra draws, so the outer seed stays 92.
  assert.deepEqual(seeds(await compile('noise(_seed: 9, octaves: 3).write(o0)')), [92])

  // An explicit `seed:` argument wins over `_seed`.
  assert.deepEqual(seeds(await compile('noise(seed: 5, _seed: 9).write(o0)')), [5])
})

test('a seeded inline blend texture keeps the chain seed', { skip }, async () => {
  const graph = await compile('noise().blendMode(blendTex: noise(_seed: 9)).write(o0)')
  assert.deepEqual(seeds(graph), [8, 92], 'chain noise 8, seeded inline texture 92')

  const chain = passes(graph)[0]
  const texture = passes(graph)[1]
  assert.equal(chain.nodeId, 'node_0')
  assert.equal(texture.nodeId, 'node_1')

  const blend = passes(graph, 'blendMode')
  assert.equal(blend.length, 1)
  // Real pass arguments: both probe the produced textures, not a re-drawn seed.
  assert.deepEqual(blend[0].inputs, { inputTex: 'node_0_out', tex: 'node_1_out' })
  assert.equal(chain.outputs.fragColor, blend[0].inputs.inputTex)
  assert.equal(texture.outputs.fragColor, blend[0].inputs.tex)

  // The write blit consumes the mixer output, so the seeded draw reaches o0.
  const blit = graph.passes[graph.passes.length - 1]
  assert.equal(blit.program, 'blit')
  assert.equal(blit.inputs.src, blend[0].outputs.fragColor)
  assert.equal(blit.outputs.color, 'global_o0')
})

test('_seed outside 0..4294967295 is refused with S012', { skip }, async () => {
  for (const bad of ['-1', '1.5']) {
    await assert.rejects(
      () => compile(`noise(_seed: ${bad}).write(o0)`),
      error => {
        assert.equal(error.code, 'ERR_COMPILATION_FAILED')
        const [diagnostic] = error.diagnostics
        assert.equal(diagnostic.code, 'S012')
        assert.match(diagnostic.message, /_seed must be a whole number/)
        return true
      },
      `_seed: ${bad} must be refused`,
    )
  }
})

// Assertion helper for the boundary tests: the whole program must fail to compile
// with exactly one S012 error diagnostic naming the whole-number contract.
async function assertS012 (lines, label) {
  await assert.rejects(
    () => compile(...lines),
    error => {
      assert.equal(error.code, 'ERR_COMPILATION_FAILED', label)
      assert.equal(error.diagnostics.length, 1, label)
      assert.equal(error.diagnostics[0].code, 'S012', label)
      assert.equal(error.diagnostics[0].severity, 'error', label)
      assert.match(error.diagnostics[0].message, /_seed must be a whole number from 0 to 4294967295/, label)
      return true
    },
    label,
  )
}

test('the uint32 boundary is inclusive at both ends', { skip }, async () => {
  // Upper bound 4294967295 is a legal literal and reaches the pass graph intact.
  assert.deepEqual(seeds(await compile('noise(_seed: 4294967295).write(o0)')), [17])
  // One below it is a different draw, so the boundary is not collapsed/aliased.
  assert.deepEqual(seeds(await compile('noise(_seed: 4294967294).write(o0)')), [14])
  // The low end: 0 is accepted, and -0 normalises to the same draw as 0.
  assert.deepEqual(seeds(await compile('noise(_seed: 0).write(o0)')), [86])
  assert.deepEqual(seeds(await compile('noise(_seed: -0).write(o0)')), [86])
})

test('_seed just past the uint32 boundary (or with a fraction) is refused', { skip }, async () => {
  for (const bad of ['4294967296', '4294967295.5', '4294967296.5', '-4294967295']) {
    await assertS012([`noise(_seed: ${bad}).write(o0)`], `_seed: ${bad}`)
  }
})

test('boundary checks apply to every element of a chain, not just the first', { skip }, async () => {
  // A later chained element is validated the same way; the error is not swallowed
  // by the earlier, valid draw.
  await assertS012(['noise().noise(_seed: 1.5).write(o0)'], 'second element, fraction')
  await assertS012(['noise().noise().noise(_seed: 4294967296).write(o0)'], 'third element, over max')
  await assertS012(['shape(_seed: -1).write(o0)'], 'shape element, negative')
  // The same element is fine at 9 in the middle of a chain.
  assert.deepEqual(seeds(await compile('noise().noise(_seed: 9).noise().write(o0)')), [8, 92, 61])
})

test('_seed is per element: siblings are not deduplicated', { skip }, async () => {
  // Two independent elements given the same literal draw the same seed twice —
  // inheritance must not turn the literal into a re-draw per sibling.
  assert.deepEqual(seeds(await compile('noise(_seed: 9).write(o0)\nnoise(_seed: 9).write(o1)')), [92, 92])
  // Different literals stay different, and only the unseeded sibling draws.
  assert.deepEqual(seeds(await compile('noise(_seed: 9).write(o0)\nnoise(_seed: 0).write(o1)')), [92, 86])
  assert.deepEqual(seeds(await compile('noise(_seed: 0).write(o0)\nnoise().write(o1)')), [86, 22])
})

test('an explicit seed: argument wins over _seed in either argument order', { skip }, async () => {
  assert.deepEqual(seeds(await compile('noise(seed: 5, _seed: 9).write(o0)')), [5])
  assert.deepEqual(seeds(await compile('noise(_seed: 9, seed: 5).write(o0)')), [5])
  assert.deepEqual(seeds(await compile('noise(seed: 5).write(o0)')), [5])
  // The losing _seed is still validated: a bad one is refused even though seed: wins.
  await assertS012(['noise(_seed: 1.5, seed: 5).write(o0)'], 'bad _seed next to seed:')
})

test('a let-bound seeded element keeps its seed across reuses and can be overridden', { skip }, async () => {
  const reused = await compile('let a = noise(_seed: 9)', 'a().write(o0)', 'a().write(o1)')
  assert.deepEqual(seeds(reused), [92, 92], 'both uses expand the declaration seed')
  // Re-expanding the same program is stable, and the host seed directive does not
  // change an explicit _seed.
  assert.deepEqual(seeds(await compile('let a = noise(_seed: 9)', 'a().write(o0)', 'a().write(o1)')), [92, 92])
  // An argument on the use site replaces the declaration seed.
  assert.deepEqual(seeds(await compile('let a = noise(_seed: 9)', 'a(_seed: 3).write(o0)')), [93])
})

test('use() applies _seed to the part draw but a part-local _seed wins', { skip }, async () => {
  assert.deepEqual(seeds(await compile('part p { noise() }', 'use(p).write(o0)')), [24])
  assert.deepEqual(seeds(await compile('part p { noise() }', 'use(p, _seed: 9).write(o0)')), [79])
  assert.deepEqual(seeds(await compile('part p { noise() }', 'use(p, _seed: 0).write(o0)')), [45])
  // Each use is independent, so two uses carry their own seeds.
  assert.deepEqual(
    seeds(await compile('part p { noise() }', 'use(p, _seed: 9).write(o0)', 'use(p, _seed: 24).write(o1)')),
    [79, 57],
  )
  // The part's own literal is not overridden by the use-site option.
  assert.deepEqual(seeds(await compile('part p { noise(_seed: 9) }', 'use(p, _seed: 3).write(o0)')), [92])
  assert.deepEqual(seeds(await compile('part p { noise(_seed: 9) }', 'use(p).write(o0)')), [92])
  // Out-of-range use-site values follow the same S012 contract.
  for (const bad of ['-1', '4294967296', '1.5', 'true', 'null']) {
    await assertS012(['part p { noise() }', `use(p, _seed: ${bad}).write(o0)`], `use _seed: ${bad}`)
  }
})

test('_seed is not limited to noise: shape honours the same boundary', { skip }, async () => {
  assert.deepEqual(seeds(await compile('shape().write(o0)'), 'shape'), [33])
  assert.deepEqual(seeds(await compile('shape(_seed: 9).write(o0)'), 'shape'), [19])
  assert.deepEqual(seeds(await compile('shape(_seed: 0).write(o0)'), 'shape'), [80])
  await assertS012(['shape(_seed: 4294967296).write(o0)'], 'shape over max')
  assert.deepEqual(seeds(await compile('shape().noise(_seed: 9).write(o0)')), [92])
})
