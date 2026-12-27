import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Regression (2.x): an omitted argument on perlin() must bind the scale/octaves defaults that the
// CURRENT catalog definition of synth.perlin declares — the definition the harness registers from
// export-kit/engine/effects/synth/perlin.js — not a literal carried over from an earlier
// definition. Every expectation here is derived from that definition at run time, so a catalog
// bump (e.g. the kit moving past 2.0.0-pre.47) moves the expectations with it and only a lost
// binding fails. No catalog default is pinned as a constant. Drives the shipped export-kit engine,
// booted the same way as test/seed-held.test.mjs.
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

let engine = null
let definition = null
let parts = null
async function boot () {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  parts = {}
  for (const [ns, eff] of [['synth', 'perlin'], ['synth', 'noise'], ['mixer', 'blendMode']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    parts[eff] = instance
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  definition = parts.perlin
  engine = core
  return engine
}

// The registered definition, not the core, is the source of truth for "current catalog default".
const defaults = () => ({
  scale: definition.globals.scale.default,
  octaves: definition.globals.octaves.default,
})

const perlinPasses = graph => graph.passes.filter(pass => pass.effectFunc === 'perlin')

function compile (src) {
  const graph = engine.compileGraph(['search synth, mixer', src, 'render(o0)'].join('\n'))
  return graph
}

function controls (src) {
  const [pass] = perlinPasses(compile(src))
  assert.ok(pass, `expected a perlin pass for: ${src}`)
  return { scale: pass.uniforms.scale, octaves: pass.uniforms.octaves, pass }
}

test('bare perlin() reads the active scale/octaves defaults of the catalog definition', { skip }, async () => {
  await boot()
  const d = defaults()
  const omitted = controls('perlin().write(o0)')

  assert.equal(omitted.pass.nodeId, 'node_0')
  assert.deepEqual(omitted.pass.outputs, { color: 'node_0_out' })
  assert.equal(omitted.scale, d.scale)
  assert.equal(omitted.octaves, d.octaves)

  // Catalog defaults and the compiled pair agree: forwarding the definition's own values is
  // exactly omission, and the emitted uniforms carry both controls.
  const forwarded = controls(`perlin(scale: ${d.scale}, octaves: ${d.octaves}).write(o0)`)
  assert.deepEqual({ scale: forwarded.scale, octaves: forwarded.octaves }, { scale: d.scale, octaves: d.octaves })
  assert.deepEqual(
    { scale: forwarded.scale, octaves: forwarded.octaves },
    { scale: omitted.scale, octaves: omitted.octaves },
  )
  assert.equal('scale' in omitted.pass.uniforms, true)
  assert.equal('octaves' in omitted.pass.uniforms, true)
})

test('explicit 75/2 and explicit 25/1 are distinct controls; report which equals omission', { skip }, async () => {
  await boot()
  const d = defaults()
  const omitted = controls('perlin().write(o0)')
  const omittedPair = { scale: omitted.scale, octaves: omitted.octaves }

  // Each explicit pair is emitted verbatim, unaffected by the catalog default.
  const seen = [[75, 2], [25, 1]].map(([scale, octaves]) => {
    const got = controls(`perlin(scale: ${scale}, octaves: ${octaves}).write(o0)`)
    assert.deepEqual({ scale: got.scale, octaves: got.octaves }, { scale, octaves })
    return { scale, octaves }
  })

  // The two explicit pairs never collapse onto one another.
  assert.notDeepEqual(seen[0], seen[1])

  // Exactly one of them can equal omission — the one that happens to be the catalog default.
  const equals = seen.filter(pair => pair.scale === omittedPair.scale && pair.octaves === omittedPair.octaves)
  const isDefault = d.scale === omittedPair.scale && d.octaves === omittedPair.octaves
  assert.equal(equals.length, isDefault ? 1 : 0, 'omission equals at most the catalog-default pair')
  for (const pair of seen) {
    const same = equals.includes(pair)
    assert.equal(
      same,
      pair.scale === d.scale && pair.octaves === d.octaves,
      `${pair.scale}/${pair.octaves} equals omission iff it is the catalog default`,
    )
  }
})

test('an explicit pair does not leak into a following bare perlin()', { skip }, async () => {
  await boot()
  const d = defaults()
  const graph = compile([
    'perlin(scale: 75, octaves: 2).write(o0)',
    'perlin().write(o1)',
  ].join('\n'))
  const passes = perlinPasses(graph)
  assert.equal(passes.length, 2)
  assert.deepEqual([passes[0].uniforms.scale, passes[0].uniforms.octaves], [75, 2])
  assert.deepEqual(
    [passes[1].uniforms.scale, passes[1].uniforms.octaves],
    [d.scale, d.octaves],
    'the second, bare call re-reads the definition defaults',
  )
  assert.notEqual(passes[0].nodeId, passes[1].nodeId)
})

test('omitted defaults survive a transform without bleeding into the mixer pass', { skip }, async () => {
  await boot()
  const d = defaults()
  const graph = compile('perlin().blendMode(blendTex: noise(), mode: phoenix).write(o0)')
  const [pass] = perlinPasses(graph)
  assert.equal(pass.uniforms.scale, d.scale)
  assert.equal(pass.uniforms.octaves, d.octaves)
  assert.equal(pass.uniforms.warpScale, definition.globals.warpScale.default)

  const source = graph.passes.find(p => p.effectFunc === 'noise')
  assert.ok(source, 'the blendTex argument still emits its noise source')
  const blend = graph.passes.find(p => p.effectFunc === 'blendMode')
  assert.ok(blend, 'the transformed chain still emits the mixer pass')
  assert.deepEqual(blend.inputs, { inputTex: pass.outputs.color, tex: source.outputs.fragColor ?? source.outputs.color })
  // The mixer inherits its noise controls from the noise source, not from the perlin input.
  for (const key of ['seed', 'scale', 'octaves']) {
    assert.equal(blend.uniforms[key], source.uniforms[key], `blendMode.${key} comes from the noise source`)
  }
  assert.equal(typeof blend.uniforms.mode, 'number')
})

test('a catalog default update reaches omission (no stale literal survives registration)', { skip }, async () => {
  await boot()
  const original = defaults()
  const before = controls('perlin().write(o0)')
  const next = {
    scale: original.scale === 60 ? 61 : 60,
    octaves: original.octaves === 3 ? 4 : 3,
  }
  const choices = {}
  try {
    definition.globals.scale.default = next.scale
    definition.globals.octaves.default = next.octaves
    for (const [ns, eff] of [['synth', 'perlin'], ['synth', 'noise'], ['mixer', 'blendMode']]) {
      await registerEffectInstance(engine, ns, eff, parts[eff], choices)
    }
    await finalizeEnums(engine, choices)
    // The definition object the harness registers now reports the new defaults, and the compiled
    // omission follows it — a future catalog bump cannot keep serving the previous pair.
    assert.deepEqual(defaults(), next)
    const after = controls('perlin().write(o0)')
    assert.deepEqual({ scale: after.scale, octaves: after.octaves }, next)
    assert.notDeepEqual({ scale: after.scale, octaves: after.octaves }, { scale: before.scale, octaves: before.octaves })
  } finally {
    definition.globals.scale.default = original.scale
    definition.globals.octaves.default = original.octaves
    const reset = {}
    for (const [ns, eff] of [['synth', 'perlin'], ['synth', 'noise'], ['mixer', 'blendMode']]) {
      await registerEffectInstance(engine, ns, eff, parts[eff], reset)
    }
    await finalizeEnums(engine, reset)
  }
  assert.deepEqual(defaults(), original)
  const restored = controls('perlin().write(o0)')
  assert.deepEqual({ scale: restored.scale, octaves: restored.octaves }, original)
})
