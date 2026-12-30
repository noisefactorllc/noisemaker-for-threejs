import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Saved-call regressions (2.x): `let` may bind a bare effect name (an alias) and a call result,
// and a later `let` of the same name rebinds it. Two distinct rules are pinned here. `let d = a()`
// fixes its target on its own line: a later `let a` does not retarget `d()`. `let d = c`, where `c`
// is itself a saved call, re-expands on *its* line, so a rebind placed before it decides the
// target (chain captured, `let a = perlin` next, `let d = c` -> perlin 43) and one placed after it
// is out of reach (the chain capture survives, S001). The same rebind order also explains the
// header case: a chain captured then rebound to `noise()` draws 60, rebound to a bare `noise`
// draws 32. A chain is not itself callable, so `a()` after `let a = noise().noise()` stays S001.
// Driven through the real compileGraph and the shipped export-kit definitions; no stand-in
// effects and no `three` import.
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
  await bootCore(core)
  // Two effects in one namespace, so a saved call that retargets its binding can be told apart
  // from one that keeps it: the effect key changes, not just the seed.
  const choices = {}
  for (const [ns, eff] of [['synth', 'noise'], ['synth', 'perlin']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

// `search synth` / `seed 7` / <statements> / `render(o0)`, exactly as shipped.
async function compile (statements) {
  const core = await boot()
  const graph = core.compileGraph([
    'search synth',
    'seed 7',
    ...statements,
    'render(o0)',
  ].join('\n'))
  assert.deepEqual(graph.diagnostics ?? [], [])
  assert.equal(graph.renderSurface, 'o0')
  return graph
}

const noiseSeeds = graph =>
  graph.passes.filter(pass => pass.effectFunc === 'noise').map(pass => pass.uniforms.seed)

const noisePasses = graph => graph.passes.filter(pass => pass.effectFunc === 'noise')

const effectPasses = graph => graph.passes.filter(pass => pass.effectKey)

// Each write, as [effect key of the source pass, destination surface], in emission order. The
// source is resolved through the graph's own outputs, so no node-name literals are asserted here.
const keyedWrites = graph => {
  const keyByOutput = new Map()
  for (const pass of effectPasses(graph)) keyByOutput.set(pass.outputs.fragColor, pass.effectKey)
  return graph.passes
    .filter(pass => pass.inputs?.src)
    .map(pass => [keyByOutput.get(pass.inputs.src), pass.outputs.color])
}

const writeBlits = graph => graph.passes
  .filter(pass => pass.inputs?.src)
  .map(pass => [pass.inputs.src, pass.outputs.color])

test('a bare alias is callable through a saved call: `let a = noise`, `let d = a()`, `d()` seeds 50', async () => {
  const graph = await compile([
    'let a = noise',
    'let d = a()',
    'd().write(o0)',
  ])

  const noise = graph.passes.filter(pass => pass.effectFunc === 'noise')
  assert.equal(noise.length, 1, 'the alias resolves to exactly one synth.noise pass')
  assert.equal(noise[0].effectKey, 'synth.noise')
  assert.deepEqual(noiseSeeds(graph), [50], 'the aliased call draws the alias-site seed')
  assert.deepEqual(noise[0].outputs, { fragColor: 'node_0_out' })

  // The saved call reached the render surface through d(), not as a dangling chain.
  const write = graph.passes.find(pass => pass.inputs.src === 'node_0_out')
  assert.equal(write?.outputs.color, 'global_o0')
})

test('`let d = c` re-evaluates the call captured in `c` using the new `a`: rebinding to `noise()` draws 60', async () => {
  const graph = await compile([
    'let a = noise().noise()',
    'let c = a()',
    'let a = noise()',
    'let d = c',
    'd().write(o0)',
  ])

  assert.deepEqual(noiseSeeds(graph), [60], 'd = c re-evaluates the saved call using the new a')
  const noise = graph.passes.find(pass => pass.effectFunc === 'noise')
  assert.equal(noise.effectKey, 'synth.noise')
  assert.deepEqual(noise.outputs, { fragColor: 'node_0_out' })

  const write = graph.passes.find(pass => pass.inputs.src === 'node_0_out')
  assert.equal(write?.outputs.color, 'global_o0')
})

test('a chain is still not callable: `let a = noise().noise()` then `a()` stays S001', async () => {
  const core = await boot()

  assert.throws(() => core.compileGraph([
    'search synth',
    'seed 7',
    'let a = noise().noise()',
    'a()',
    'render(o0)',
  ].join('\n')), err => {
    assert.equal(err.code, 'ERR_COMPILATION_FAILED')
    assert.ok(err.diagnostics.some(d => d.code === 'S001' && d.identifier === 'a'),
      JSON.stringify(err.diagnostics))
    assert.ok(err.diagnostics.some(d => d.message === 'Chain must have explicit write() or write3d() target'),
      JSON.stringify(err.diagnostics))
    return true
  })

  // Even with a write target the call is unknown as an effect, never replayed as a saved chain.
  assert.throws(() => core.compileGraph([
    'search synth',
    'seed 7',
    'let a = noise().noise()',
    'a().write(o0)',
    'render(o0)',
  ].join('\n')), err => {
    assert.equal(err.code, 'ERR_COMPILATION_FAILED')
    assert.ok(err.diagnostics.some(d => d.code === 'S001' && d.message === "Unknown effect: 'a'"),
      JSON.stringify(err.diagnostics))
    return true
  })
})

test('a saved call binds its own effect key: invoking one alias twice yields two synth.noise passes', async () => {
  const graph = await compile([
    'let a = noise',
    'let d = a()',
    'let e = a()',
    'd().write(o0)',
    'e().write(o1)',
  ])

  const noise = noisePasses(graph)
  assert.equal(noise.length, 2, 'one synth.noise pass per saved-call invocation')
  assert.deepEqual(noise.map(pass => pass.effectKey), ['synth.noise', 'synth.noise'],
    'each invocation resolves the alias to the qualified key, not the bare alias name')
  assert.deepEqual(noise.map(pass => pass.effectNamespace), ['synth', 'synth'])
  assert.deepEqual(noise.map(pass => pass.effectFunc), ['noise', 'noise'])

  // Distinct nodes and distinct uniform records: the second call is not a copy of the first.
  const ids = noise.map(pass => pass.id)
  assert.equal(new Set(ids).size, 2, 'each invocation is emitted at its own node')
  assert.notEqual(noise[0].uniforms, noise[1].uniforms,
    'each saved-call invocation owns its uniform record')
  assert.deepEqual(keyedWrites(graph), [['synth.noise', 'global_o0'], ['synth.noise', 'global_o1']])
  assert.deepEqual(writeBlits(graph).map(([, surface]) => surface), ['global_o0', 'global_o1'],
    'the two writes land on different surfaces in statement order')
})

test('saved-call seed isolation: a repeated invocation repeats its seed and a shadowing chain is inert', async () => {
  // Both invocations draw at the alias site: [50, 50] is the documented saved-call seed.
  const repeated = await compile([
    'let a = noise',
    'let d = a()',
    'd().write(o0)',
    'd().write(o1)',
  ])
  assert.deepEqual(noiseSeeds(repeated), [50, 50],
    'the first invocation draws 50 and the second repeats it rather than drawing 78')
  assert.deepEqual(keyedWrites(repeated), [['synth.noise', 'global_o0'], ['synth.noise', 'global_o1']])

  // A later shadowing `let` must not leak its key into an existing saved call.
  const shadowed = await compile([
    'let a = noise',
    'let d = a()',
    'let a = noise().noise()',
    'd().write(o0)',
  ])
  assert.equal(noisePasses(shadowed).length, 1, 'the chain rebinding is not materialised by d()')
  assert.deepEqual(noisePasses(shadowed).map(pass => pass.effectKey), ['synth.noise'],
    'd() keeps the key captured when the alias was a bare effect name')
  assert.deepEqual(keyedWrites(shadowed), [['synth.noise', 'global_o0']])
})

test('a saved call keeps the target fixed on its own line: a later `let` does not retarget `d()`', async () => {
  // Control: the same source with no rebinding line at all.
  const control = await compile([
    'let a = noise',
    'let d = a()',
    'd().write(o0)',
  ])

  // `let a = perlin` appears after `d = a()` and before the write. If the write re-read `a`, this
  // would draw synth.perlin (seed 87/62); a target fixed at `d = a()` stays synth.noise.
  const retargetAttempt = await compile([
    'let a = noise',
    'let d = a()',
    'let a = perlin',
    'd().write(o0)',
  ])

  assert.deepEqual(noisePasses(retargetAttempt).map(pass => pass.effectKey), ['synth.noise'],
    'the rebinding after `d = a()` does not reach the saved call')
  assert.deepEqual(effectPasses(retargetAttempt).map(pass => pass.effectKey), ['synth.noise'],
    'no synth.perlin pass is materialised by d()')
  assert.deepEqual(noiseSeeds(retargetAttempt), noiseSeeds(control),
    'the rebinding leaves every uniform untouched')
  assert.deepEqual(keyedWrites(retargetAttempt), [['synth.noise', 'global_o0']])
  assert.equal(JSON.stringify(retargetAttempt.passes), JSON.stringify(control.passes),
    'an unread rebinding is invisible to the compiled graph')
})

test('a saved call of a saved call re-expands on its own line, so rebind order decides its target', async () => {
  // `c` captures a chain. `let d = c` re-expands that capture on its own line, so a rebind placed
  // before it is seen (seed 60) and one placed after it is not (still 60), while dropping the
  // capture entirely leaves nothing callable (S001). A capture-time snapshot would fail the first
  // pair, since the snapshot would keep the chain and stay S001 in both.
  const reboundBefore = await compile([
    'let a = noise().noise()',
    'let c = a()',
    'let a = noise()',
    'let d = c',
    'd().write(o0)',
  ])
  assert.deepEqual(noiseSeeds(reboundBefore), [60],
    'the rebound `noise()` supplies the call, so the draw is 60 and not the chain default')

  const reboundAfter = await compile([
    'let a = noise().noise()',
    'let c = a()',
    'let a = noise()',
    'let d = c',
    'let a = perlin',
    'd().write(o0)',
  ])
  assert.deepEqual(noiseSeeds(reboundAfter), noiseSeeds(reboundBefore),
    'a rebind after `let d = c` cannot retroactively change the resolved call')
  assert.deepEqual(effectPasses(reboundAfter).map(pass => pass.effectKey), ['synth.noise'])

  // Retargeting to a different effect is visible as a different key, not just a different seed.
  const differentEffect = await compile([
    'let a = noise().noise()',
    'let c = a()',
    'let a = perlin',
    'let d = c',
    'd().write(o0)',
  ])
  assert.deepEqual(effectPasses(differentEffect).map(pass => pass.effectKey), ['synth.perlin'],
    'the binding in force at `let d = c` names the effect that runs')

  // Without the capture line the alias names a chain, which no write can invoke.
  await assert.rejects(async () => compile([
    'let a = noise().noise()',
    'let c = a()',
    'let d = c',
    'd().write(o0)',
  ]), err => {
    assert.equal(err.code, 'ERR_COMPILATION_FAILED')
    assert.ok(err.diagnostics.some(d => d.code === 'S001' && d.identifier === 'd'),
      JSON.stringify(err.diagnostics))
    return true
  })
})

test('an unused saved call emits nothing: binding `d = a()` alone adds no pass', async () => {
  const graph = await compile([
    'let a = noise',
    'let d = a()',
  ])

  assert.deepEqual(graph.passes, [], 'binding is lazy — no pass until the saved call is invoked')
  assert.deepEqual(graph.diagnostics ?? [], [])
  assert.equal(graph.renderSurface, 'o0')
})

test('kit compilation stays deterministic across repeated runs of the same saved-call source', async () => {
  const statements = [
    'let a = noise',
    'let d = a()',
    'let e = a()',
    'd().write(o0)',
    'e().write(o1)',
  ]
  const first = await compile(statements)
  const second = await compile(statements)

  assert.deepEqual(noiseSeeds(first), noiseSeeds(second))
  assert.deepEqual(noiseSeeds(first), [50, 78])
  assert.deepEqual(first.passes.map(pass => pass.id), second.passes.map(pass => pass.id))
  assert.equal(JSON.stringify(first.passes), JSON.stringify(second.passes),
    'pass emission is byte-identical run to run')
  assert.notEqual(first.passes[0].uniforms, first.passes[2].uniforms)
})
