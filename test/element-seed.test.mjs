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
