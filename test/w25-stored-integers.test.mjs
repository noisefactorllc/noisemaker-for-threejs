import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { bootEngine } from '../vendor/engine.mjs'

// Port of the upstream W25 discrete-integer contract (noisemaker 74aae7c5..50d8877f:
// 4899bf91, 83edbad6, 70f83c89) onto the PUBLISHED engine bundle. An integer parameter
// authored as a function or a state value (frame, seed, ...) is evaluated each frame,
// rounded, clamped and then checked, while the authored value survives on the pass; a
// let-bound negative zero keeps its sign through validation (JSON writes -0 as 0, so
// the check must use Object.is). The adapter executes the served bundle verbatim, so
// the contract is pinned against the vendored bytes. Skips cleanly when the engine
// isn't fetched yet.
const CORE = fileURLToPath(new URL('../vendor/noisemaker/noisemaker-shaders-core.esm.js', import.meta.url))
const skip = existsSync(CORE) ? false : 'engine not fetched — run `bash vendor/fetch.sh` first'
const eng = skip ? null : await bootEngine()
const core = eng?.core
const { DISCRETE_INT_LIMIT } = skip
  ? { DISCRETE_INT_LIMIT: 2 ** 24 }
  : await import('../vendor/noisemaker/stable-source/shaders/src/lang/discrete-int.js')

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

test('a let-bound negative zero keeps its sign', { skip }, () => {
  const dsl = 'search synth\nlet g = -0\nsolid(alpha: g).write(o0)\nrender(o0)'
  const { compiled } = buildProgram(dsl)
  const arg = compiled.plans[0].chain[0].args.alpha
  assert.equal(arg._varRef, 'g')
  assert.equal(Object.is(arg.value, -0), true, 'JSON copy lost the negative zero sign')
  assert.match(core.unparse(compiled), /let g = -0\b/)
})
