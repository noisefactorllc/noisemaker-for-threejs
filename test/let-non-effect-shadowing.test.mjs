import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Regression (2.x, let-resolution contract b7183c17): a `let` whose name collides with a
// catalog effect name is a *value* binding, so it must not shadow the effect in call
// position. `let noise = 0.5` followed by `noise()` still invokes synth/noise, at the
// chain head and after a dot, while the binding itself stays readable as an argument.
// The converse is also covered: an effect-bound `let` (`let t = blur(radiusX: 2)`) must
// resolve and expand to that effect both at the chain head and chained. Driven through
// the shipped export-kit core and definitions.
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
  const choices = {}
  for (const [ns, eff] of [['synth', 'noise'], ['synth', 'solid'], ['filter', 'blur']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

const program = lines => ['search synth, filter, render', ...lines, 'render(o0)'].join('\n')
const graphOf = async lines => (await boot()).compileGraph(program(lines))
const diagsOf = async lines => (await boot()).compile(program(lines)).diagnostics ?? []

// Effect passes in compile order, with the uniforms that identify which effect was expanded.
const sig = graph => graph.passes
  .filter(pass => pass.effectKey)
  .map(pass => ({
    key: pass.effectKey,
    func: pass.effectFunc,
    nodeId: pass.nodeId,
    radiusX: pass.uniforms?.radiusX ?? null,
    seed: pass.uniforms?.seed ?? null,
  }))

const alphaOf = graph => graph.passes.find(pass => pass.effectFunc === 'solid')?.uniforms?.alpha

test('numeric-value let `noise` does not shadow synth/noise at the chain head', async () => {
  const baseline = await graphOf(['noise().write(o0)'])
  const shadowed = await graphOf(['let noise = 0.5', 'noise().write(o0)'])

  assert.deepEqual(await diagsOf(['let noise = 0.5', 'noise().write(o0)']), [])
  // Non-vacuity: the baseline really is one synth/noise pass writing o0.
  assert.deepEqual(sig(baseline), [{ key: 'synth.noise', func: 'noise', nodeId: 'node_0', radiusX: null, seed: 1 }])
  assert.deepEqual(sig(shadowed), sig(baseline), 'the shadowing let does not change the expanded chain')

  // The binding is still a live value, not dropped: it reads back as an argument.
  const asArg = await graphOf(['let noise = 0.5', 'solid(alpha: noise).write(o0)'])
  assert.equal(alphaOf(asArg), 0.5)
})

test('numeric-value let `blur` does not shadow filter/blur after a dot', async () => {
  const baseline = await graphOf(['noise().blur(radiusX: 2).write(o0)'])
  const shadowed = await graphOf(['let blur = 0.25', 'noise().blur(radiusX: 2).write(o0)'])

  assert.deepEqual(await diagsOf(['let blur = 0.25', 'noise().blur(radiusX: 2).write(o0)']), [])
  // Non-vacuity: blur expands to its two passes at the requested radius.
  assert.deepEqual(sig(baseline).map(pass => [pass.key, pass.radiusX]), [
    ['synth.noise', null],
    ['filter.blur', 2],
    ['filter.blur', 2],
  ])
  assert.deepEqual(sig(shadowed), sig(baseline), 'the shadowing let does not change the expanded chain')

  const asArg = await graphOf(['let blur = 0.25', 'solid(alpha: blur).blur(radiusX: 2).write(o0)'])
  assert.equal(alphaOf(asArg), 0.25)
  assert.deepEqual(sig(asArg).filter(pass => pass.key === 'filter.blur').map(pass => pass.radiusX), [2, 2])
})

test('color and array value lets do not shadow catalog effects at head or after a dot', async () => {
  // Color binding named after filter/blur, then the effect invoked after a dot.
  const colorBaseline = await graphOf(['solid(color: #ff0080).blur(radiusX: 7).write(o0)'])
  const colorShadow = await graphOf(['let blur = #ff0080', 'solid(color: blur).blur(radiusX: 7).write(o0)'])
  assert.deepEqual(sig(colorShadow), sig(colorBaseline))
  assert.deepEqual(sig(colorShadow).filter(pass => pass.key === 'filter.blur').map(pass => pass.radiusX), [7, 7])
  assert.equal(colorBaseline.passes[0].uniforms.color.join(','), '1,0,0.5019607843137255,1')

  // Array binding named after synth/noise, at the chain head and chained.
  const headBaseline = await graphOf(['noise().write(o0)'])
  const headShadow = await graphOf(['let noise = [0.1, 0.2, 0.3]', 'noise().write(o0)'])
  assert.deepEqual(sig(headShadow), sig(headBaseline))
  assert.deepEqual(await diagsOf(['let noise = [0.1, 0.2, 0.3]', 'noise().write(o0)']), [])

  const chainedBaseline = await graphOf(['solid().noise().write(o0)'])
  const chainedShadow = await graphOf(['let noise = [0.1, 0.2, 0.3]', 'solid().noise().write(o0)'])
  assert.deepEqual(sig(chainedShadow), sig(chainedBaseline))
  assert.deepEqual(sig(chainedBaseline).map(pass => pass.key), ['synth.solid', 'synth.noise'])

  // The array binding is consumed as a color argument, so it is not dead code.
  const asArg = await graphOf(['let noise = [0.1, 0.2, 0.3]', 'solid(color: noise).write(o0)'])
  assert.deepEqual(asArg.passes[0].uniforms.color, [0.1, 0.2, 0.3])
})

test('oscillator-value let `blur` leaves filter/blur expansion untouched', async () => {
  const baseline = await graphOf(['noise().blur(radiusX: 2).write(o0)'])
  const shadowed = await graphOf(['let blur = osc(sine, 1, 4)', 'noise().blur(radiusX: 2).write(o0)'])
  assert.deepEqual(await diagsOf(['let blur = osc(sine, 1, 4)', 'noise().blur(radiusX: 2).write(o0)']), [])
  assert.deepEqual(sig(shadowed), sig(baseline))

  const asArg = await graphOf(['let blur = osc(sine, 1, 4)', 'solid(alpha: blur).write(o0)'])
  assert.equal(alphaOf(asArg)?.type, 'Oscillator')
})

test('effect-bound let resolves and expands at the chain head', async () => {
  const baseline = await graphOf(['noise(seed: 9).write(o0)'])
  const bound = await graphOf(['let g = noise(seed: 9)', 'g().write(o0)'])
  assert.deepEqual(await diagsOf(['let g = noise(seed: 9)', 'g().write(o0)']), [])
  assert.deepEqual(sig(baseline), [{ key: 'synth.noise', func: 'noise', nodeId: 'node_0', radiusX: null, seed: 9 }])
  assert.deepEqual(sig(bound), sig(baseline), 'the bound effect expands with its own arguments')

  // A filter cannot start a chain in this compiler, so the head slot is exercised with a
  // generator; the same bound filter is exercised after a dot in the next test.
  assert.deepEqual((await diagsOf(['blur(radiusX: 2).write(o0)'])).map(d => d.code), ['S005', 'S005'])
})

test('effect-bound let resolves and expands when chained', async () => {
  const baseline = await graphOf(['noise().blur(radiusX: 2).write(o0)'])
  const bound = await graphOf(['let t = blur(radiusX: 2)', 'noise().t().write(o0)'])
  assert.deepEqual(await diagsOf(['let t = blur(radiusX: 2)', 'noise().t().write(o0)']), [])
  assert.deepEqual(sig(bound), sig(baseline), 'the bound filter expands to the same two passes')
  assert.deepEqual(sig(bound).filter(pass => pass.key === 'filter.blur').map(pass => pass.radiusX), [2, 2])

  // Generator binding after a dot expands too.
  assert.deepEqual(
    sig(await graphOf(['let g = noise(seed: 9)', 'solid().g().write(o0)'])),
    sig(await graphOf(['solid().noise(seed: 9).write(o0)'])),
  )

  // Call-site arguments reach the bound effect, so the expansion is not a fixed inline copy.
  const overridden = await graphOf(['let t = blur(radiusX: 2)', 'noise().t(radiusX: 5).write(o0)'])
  assert.deepEqual(sig(overridden).filter(pass => pass.key === 'filter.blur').map(pass => pass.radiusX), [5, 5])
})

test('only catalog names are callable; a non-effect value binding stays S001', async () => {
  // Non-vacuity for the shadowing tests: a value let whose name is not a catalog effect
  // still fails in call position, so call position prefers the catalog effect rather than
  // erasing value bindings wholesale.
  const diags = await diagsOf(['let t = 0.5', 'noise().t().write(o0)'])
  assert.deepEqual(diags.map(d => d.code), ['S001'])
  assert.equal(diags[0].severity, 'error')
  await assert.rejects(graphOf(['let t = 0.5', 'noise().t().write(o0)']), err => err.code === 'ERR_COMPILATION_FAILED')
})
