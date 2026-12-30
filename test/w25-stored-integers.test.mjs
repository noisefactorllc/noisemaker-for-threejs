import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { bootEngine } from '../vendor/engine.mjs'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Port of the upstream W25 discrete-integer contract (noisemaker 74aae7c5..50d8877f:
// 4899bf91, 83edbad6, 70f83c89) onto the PUBLISHED engine bundle. An integer parameter
// authored as a function or a state value (frame, seed, ...) is evaluated each frame,
// rounded, clamped and then checked, while the authored value survives on the pass; a
// let-bound negative zero keeps its sign through validation (JSON writes -0 as 0, so
// the check must use Object.is). The adapter executes the served bundle verbatim, so
// the contract is pinned against the vendored bytes. Skips cleanly when the engine
// isn't fetched yet.
const CORE = fileURLToPath(new URL('../vendor/noisemaker/noisemaker-shaders-core.esm.js', import.meta.url))
const KIT_CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
const KIT_MANIFEST = new URL('../export-kit/engine/effects/manifest.json', import.meta.url)
const kitReady = existsSync(KIT_CORE) && existsSync(fileURLToPath(KIT_MANIFEST))

// Engine selection mirrors test/param-aliases.test.mjs: the fetched bundle wins when present,
// otherwise the committed export-kit engine (the same reviewed stable source) carries the legs.
// Without this the whole W25 contract skipped in an offline checkout, so the invariants below
// were never actually executed there.
function installDomShim () {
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
}

const kit = kitReady
  ? await (async () => {
      installDomShim()
      const bundle = await import(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url).href)
      await bootCore(bundle)
      const choices = {}
      const manifest = JSON.parse(readFileSync(KIT_MANIFEST, 'utf8'))
      for (const id of Object.keys(manifest)) {
        const [ns, eff] = id.split('/')
        const { default: instance } = await import(new URL(`../export-kit/engine/effects/${ns}/${eff}.js`, import.meta.url).href)
        await registerEffectInstance(bundle, ns, eff, instance, choices)
      }
      await finalizeEnums(bundle, choices)
      return bundle
    })()
  : null

const fetched = existsSync(CORE)
const eng = fetched ? await bootEngine() : null
const core = eng?.core ?? kit
const skip = core ? false : 'engine not fetched — run `bash vendor/fetch.sh` first'
// stable-source ships only with the fetched cache; the limit is pinned by
// test/three-resources-guards-2x.test.mjs as well, so the literal is the same contract.
const { DISCRETE_INT_LIMIT } = fetched
  ? await import('../vendor/noisemaker/stable-source/shaders/src/lang/discrete-int.js')
  : { DISCRETE_INT_LIMIT: 2 ** 24 }

function buildProgram (dsl) {
  const compiled = core.compile(dsl)
  assert.deepEqual(compiled.diagnostics, [], JSON.stringify(compiled.diagnostics))
  const graph = core.expand(compiled)
  const pipeline = new core.Pipeline(graph, null)
  return { compiled, graph, pipeline }
}

for (const [expression, first, next] of [
  ['frame', 3, 10],
  ['() => frame + 0.5', 4, 10],
  ['seed', 5, 5],
  ['() => seed + 1', 6, 6],
]) {
  test(`stored integer ${expression} resolves with the authored state`, { skip }, () => {
    const dsl = `search synth, filter\nseed 5\nsolid().seamless(repeat: ${expression}).write(o0)\nrender(o0)`
    const { graph, pipeline } = buildProgram(dsl)
    pipeline.globalUniforms.frame = 3
    const pass = graph.passes.find(pass => pass.effectFunc === 'seamless')
    const authored = pass.uniforms.repeat

    const host = new core.CanvasRenderer()
    host._currentDsl = dsl
    host._pipeline = pipeline
    const state = new core.ProgramState({ renderer: host })
    state.fromDsl(dsl)
    host.applyStepParameterValues(state.getAllStepValues())

    assert.equal(pipeline.resolvePassUniforms(pass, 0).uniforms.repeat, first)
    pipeline.globalUniforms.frame = DISCRETE_INT_LIMIT
    assert.equal(pipeline.resolvePassUniforms(pass, 0).uniforms.repeat, next)
    assert.equal(pass.uniforms.repeat, authored)
    assert.throws(() => host.applyStepParameterValues({
      [`step_${pass.stepIndex}`]: { repeat: DISCRETE_INT_LIMIT },
    }), RangeError)
  })
}

// The limit is a magnitude: -LIMIT is rejected exactly like +LIMIT, and a value that only
// reaches LIMIT *after* rounding (LIMIT - 0.5 rounds half toward +Infinity) is rejected too.
// Both rejections must leave the authored value in place.
for (const rejected of [DISCRETE_INT_LIMIT, -DISCRETE_INT_LIMIT, DISCRETE_INT_LIMIT - 0.5]) {
  test(`step value ${rejected} is refused without disturbing the authored integer`, { skip }, () => {
    const dsl = 'search synth, filter\nseed 5\nsolid().seamless(repeat: frame).write(o0)\nrender(o0)'
    const { graph, pipeline } = buildProgram(dsl)
    pipeline.globalUniforms.frame = 3
    const pass = graph.passes.find(pass => pass.effectFunc === 'seamless')
    const authored = pass.uniforms.repeat

    const host = new core.CanvasRenderer()
    host._currentDsl = dsl
    host._pipeline = pipeline
    const state = new core.ProgramState({ renderer: host })
    state.fromDsl(dsl)
    host.applyStepParameterValues(state.getAllStepValues())
    assert.equal(pass.uniforms.repeat, authored)

    assert.throws(() => host.applyStepParameterValues({
      [`step_${pass.stepIndex}`]: { repeat: rejected },
    }), RangeError)
    assert.equal(pass.uniforms.repeat, authored)
  })
}

test('a let-bound negative zero keeps its sign', { skip }, () => {
  const dsl = 'search synth\nlet g = -0\nsolid(alpha: g).write(o0)\nrender(o0)'
  const { compiled } = buildProgram(dsl)
  const arg = compiled.plans[0].chain[0].args.alpha
  assert.equal(arg._varRef, 'g')
  assert.equal(Object.is(arg.value, -0), true, 'JSON copy lost the negative zero sign')
  assert.match(core.unparse(compiled), /let g = -0\b/)
})
