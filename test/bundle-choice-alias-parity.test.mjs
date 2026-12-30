import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, registerEffectInstance, finalizeEnums } from '../src/effects/register-effect.js'

// Offline twins of test/bundle-reserved-choice-names.test.mjs and test/bundle-uniform-aliases.test.mjs.
// Those two files run against vendor/noisemaker/ (fetched bundle) and skip entirely when it is absent,
// so their invariants can regress unnoticed. This file drives the SAME shipped export-kit core and
// definitions (no `three`, no network, no DOM) and pins the two boundaries they leave open:
//   1. choice-name precedence must not leak: `geometry: seed` is the choice (4) while `scale: seed`,
//      which has no such choice, stays the `seed` state function.
//   2. an aliased uniform write must not reach a SIBLING pass of the same effect that has no alias.
const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
if (!existsSync(CORE)) {
  throw new Error(`kit engine missing at ${CORE} — run \`bash vendor/fetch.sh\``)
}

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || {
  define () {}, get () {}, whenDefined () { return Promise.resolve() },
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
  const manifest = JSON.parse(await readFile(new URL('../export-kit/engine/effects/manifest.json', import.meta.url), 'utf8'))
  const choices = {}
  for (const id of Object.keys(manifest)) {
    const [ns, name] = id.split('/')
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${name}.js`)
    await registerEffectInstance(core, ns, name, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

const stepArgs = (compiled, op) => compiled.plans.flatMap(plan => plan.chain).find(step => step.op === op).args

test('a choice named `seed` does not capture a parameter that has no such choice', async () => {
  const core = await boot()
  const geometryChoice = core.getEffect('synth.sacredGeometry').globals.geometry.choices.seed
  assert.equal(typeof geometryChoice, 'number', 'the fixture still ships a `seed` geometry choice')

  const both = core.compile('search synth\nsacredGeometry(geometry: seed, scale: seed).write(o0)\nrender(o0)')
  assert.deepEqual(both.diagnostics, [], 'neither argument is a diagnostic')
  const args = stepArgs(both, 'synth.sacredGeometry')

  assert.equal(args.geometry, geometryChoice, '`geometry: seed` selects the choice, not the state value')
  assert.notEqual(args.geometry, 8, 'and not the `search synth` seed value')
  // The resolved scale keeps its own envelope ({ fn, min, max }) around the `seed` identifier.
  assert.equal(typeof args.scale, 'object', '`scale: seed`, with no `seed` choice, stays the state value')
  assert.deepEqual(Object.keys(args.scale).sort(), ['_ast', 'fn', 'max', 'min'], 'scale is a state reference, not a plain number')
  assert.equal(args.scale._ast?.name, 'seed', 'and it still names the state value')

  const roundTrip = core.compile(core.unparse(both, {}, {}))
  const again = stepArgs(roundTrip, 'synth.sacredGeometry')
  assert.equal(again.geometry, geometryChoice, 'the unparser writes the choice by bare name')
  assert.equal(typeof again.scale, 'object', 'and keeps the state reference for the other parameter')
  assert.equal(again.scale._ast?.name, 'seed')
})

test('applyStepParameterValues does not write an aliased uniform onto a sibling pass', async () => {
  const core = await boot()
  const dsl = ['search points, synth, render', 'noise().pointsEmit().pointsRender().write(o0)', 'render(o0)'].join('\n')
  const graph = core.compileGraph(dsl)
  assert.deepEqual(graph.diagnostics ?? [], [])

  const aliased = graph.passes.filter(pass => pass.effectKey === 'render.pointsEmit' && 'layoutMode' in pass.uniforms)
  const plain = graph.passes.filter(pass => pass.effectKey === 'render.pointsEmit' && !('layoutMode' in pass.uniforms))
  assert.equal(aliased.length, 1, 'exactly one expanded pass carries the alias')
  assert.deepEqual(aliased[0].uniformAliases, { layoutMode: 'layout' }, 'the expander records the renamed uniform')
  assert.ok(plain.length >= 1, 'a sibling pass of the same effect exists without the alias')

  const renderer = Object.create(core.CanvasRenderer.prototype)
  renderer._pipeline = { graph, markEdit () {}, checkAsyncRegen () {} }
  renderer._sceneVolumeSizeRefused = () => false
  renderer.convertParameterForUniform = value => value
  // The entry keys on `step_<stepIndex>`, which both passes of node_1 share.
  renderer.applyStepParameterValues({ [`step_${aliased[0].stepIndex}`]: { layout: 3 } })

  assert.equal(aliased[0].uniforms.layout, 3, 'the canonical uniform receives the value')
  assert.equal(aliased[0].uniforms.layoutMode, 3, 'and the rename carries it to the aliased slot')
  for (const pass of plain) {
    assert.equal(pass.uniforms.layout, 3, `${pass.id} sibling is written through its canonical name`)
    assert.equal('layoutMode' in pass.uniforms, false, `${pass.id} sibling never gains the alias`)
  }
})
