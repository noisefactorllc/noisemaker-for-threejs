import { test } from 'node:test'
import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Port of upstream shaders/tests/test_uniform_aliases.mjs (noisemaker cb22a05e..e30f09e62704:
// bd773801, 71d805eb, 109c00ac) onto the PUBLISHED engine bundle. A pass can feed a renamed
// shader uniform from a global (pointsEmit: `uniforms: { layoutMode: "layout" }`); a live
// parameter change has to reach that shader uniform the way a recompile does. The adapter
// executes the served bundle verbatim, so the contract is pinned against the vendored bytes.
// Runs against the reproducible committed stable bundle under export-kit/engine/.

// Minimal DOM shim: the bundle declares a custom element at module scope.
globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || { define () {}, get () {}, whenDefined () { return Promise.resolve() } }
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement () { return { style: {}, getContext () { return null }, appendChild () {}, setAttribute () {} } },
  createElementNS () { return { style: {} } },
  head: { appendChild () {} },
  body: { appendChild () {} }
}

const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
await bootCore(core)
const choices = {}
const manifest = JSON.parse(readFileSync(new URL('../export-kit/engine/effects/manifest.json', import.meta.url), 'utf8'))
for (const id of Object.keys(manifest)) {
  const [ns, eff] = id.split('/')
  const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
  await registerEffectInstance(core, ns, eff, instance, choices)
}
await finalizeEnums(core, choices)

const eng = { compileGraph: core.compileGraph, core, getEffect: core.getEffect }

const DSL = 'search points, synth, render\nnoise().pointsEmit().pointsRender().write(o0)\nrender(o0)'

function build (source = DSL) {
  const graph = eng.compileGraph(source)
  assert.equal((graph.diagnostics || []).length, 0, JSON.stringify(graph.diagnostics || graph))
  const renderer = Object.create(core.CanvasRenderer.prototype)
  renderer._pipeline = { graph, broadcastChainScopedParam () {} }
  renderer._currentDsl = source
  // `applyParameterValues` reads `this._uniformBindings.size` before it syncs, so a renderer
  // built outside the lifecycle must carry the empty binding map that the constructor installs.
  renderer._uniformBindings = new Map()
  const init = graph.passes.find(p => p.effectKey === 'render.pointsEmit' && 'layoutMode' in (p.uniforms || {}))
  return { renderer, graph, init }
}

test('the expander records the renamed uniform on the pass', () => {
  const { init } = build()
  assert.ok(init, 'pointsEmit init pass with layoutMode')
  assert.deepEqual(init.uniformAliases, { layoutMode: 'layout' })
  assert.equal(init.uniforms.layoutMode, 0)
})

test('applyStepParameterValues writes the aliased shader uniform', () => {
  const { renderer, init } = build()
  renderer.applyStepParameterValues({ step_1: { layout: 3 } })
  assert.equal(init.uniforms.layout, 3)
  assert.equal(init.uniforms.layoutMode, 3)
})

test('applyParameterValues writes the aliased uniform on its own effect only', () => {
  const { renderer, graph, init } = build()
  // Upstream pins this with render/pointsRender; it only shares the `layout` global name
  // through a planted alias, so a write there must stay on pointsEmit's passes.
  const other = graph.passes.find(p => p.effectKey === 'render.pointsRender')
  other.uniformAliases = { otherLayout: 'layout' }
  other.uniforms.otherLayout = 0
  const effect = { namespace: 'render', instance: core.getEffect('render.pointsEmit') }
  renderer._uniformBindings = new Map()
  renderer.applyParameterValues(effect, { layout: 2 })
  assert.equal(init.uniforms.layoutMode, 2)
  assert.equal(other.uniforms.otherLayout, 0)
})

test('a ProgramState change writes the aliased shader uniform', () => {
  const { renderer, init } = build()
  const state = new core.ProgramState({ renderer })
  state.fromDsl(DSL)
  state.setValue('step_1', 'layout', 4)
  assert.equal(init.uniforms.layoutMode, 4)
})

// --- boundary and malformed-input regressions -------------------------------------------

test('a zero-valued write still reaches the aliased uniform', () => {
  const { renderer, init } = build()
  renderer.applyStepParameterValues({ step_1: { layout: 5 } })
  assert.equal(init.uniforms.layoutMode, 5)
  // 0 is falsy; it must not be treated as "no value supplied".
  renderer.applyStepParameterValues({ step_1: { layout: 0 } })
  assert.equal(init.uniforms.layout, 0)
  assert.equal(init.uniforms.layoutMode, 0)
})

test('malformed step payloads leave both the uniform and its alias untouched', () => {
  const { renderer, init } = build()
  renderer.applyStepParameterValues({ step_1: { layout: 6 } })
  const bad = [
    undefined, null, 0, 'step_1', [], {},
    { step_1: null }, { step_1: 0 }, { step_1: 'x' }, { step_1: [] },
    { step_1: {} }, { step_1: { _skip: true } },
    // the alias name is not a global, so it is not a writable parameter
    { step_1: { layoutMode: 2 } },
    // a live $-var reference defers to the automation path
    { step_1: { layout: { _varRef: true } } },
    // no pass carries this step index
    { step_9: { layout: 2 } }
  ]
  for (const payload of bad) {
    assert.doesNotThrow(() => renderer.applyStepParameterValues(payload), JSON.stringify(payload))
    assert.equal(init.uniforms.layout, 6, JSON.stringify(payload))
    assert.equal(init.uniforms.layoutMode, 6, JSON.stringify(payload))
  }
})

test('an out-of-range integer is rejected before either uniform is written', () => {
  const { renderer, init } = build()
  renderer.applyStepParameterValues({ step_1: { layout: 6 } })
  for (const value of [2 ** 24, -(2 ** 24), 'ring', 'abc', NaN, Infinity]) {
    assert.throws(
      () => renderer.applyStepParameterValues({ step_1: { layout: value } }),
      { name: 'RangeError', message: /Integer parameter must be a finite number/ },
      String(value)
    )
    assert.equal(init.uniforms.layout, 6, String(value))
    assert.equal(init.uniforms.layoutMode, 6, String(value))
  }
  // A valid write after the rejected ones still lands on both names.
  renderer.applyStepParameterValues({ step_1: { layout: 2 } })
  assert.equal(init.uniforms.layoutMode, 2)
})

test('applyParameterValues rejects an out-of-range value without writing', () => {
  const { renderer, init } = build()
  const effect = { namespace: 'render', instance: core.getEffect('render.pointsEmit') }
  renderer._uniformBindings = new Map()
  renderer.applyParameterValues(effect, { layout: 6 })
  assert.equal(init.uniforms.layoutMode, 6)
  for (const value of [2 ** 24, 'ring']) {
    assert.throws(() => renderer.applyParameterValues(effect, { layout: value }), RangeError)
    assert.equal(init.uniforms.layoutMode, 6, String(value))
  }
  // A descriptor with no usable instance is a no-op, not a throw.
  for (const effectArg of [null, {}, { instance: null }]) {
    assert.doesNotThrow(() => renderer.applyParameterValues(effectArg, { layout: 1 }))
  }
  assert.equal(init.uniforms.layoutMode, 6)
  // The namespace field is optional: a bare `{ instance }` still matches the
  // effect's own passes, so its write reaches the alias too.
  assert.doesNotThrow(() => renderer.applyParameterValues({ instance: core.getEffect('render.pointsEmit') }, { layout: 1 }))
  assert.equal(init.uniforms.layout, 1)
  assert.equal(init.uniforms.layoutMode, 1)
  // The rejected value on that bare-descriptor path also leaves both names alone.
  init.uniforms.layout = 6
  init.uniforms.layoutMode = 6
  assert.throws(() => renderer.applyParameterValues({ instance: core.getEffect('render.pointsEmit') }, { layout: 2 ** 24 }), RangeError)
  assert.equal(init.uniforms.layout, 6)
  assert.equal(init.uniforms.layoutMode, 6)
})

test('a malformed alias map never throws and never invents a uniform', () => {
  const shapes = [
    null, [], 'layout', 0,
    { layoutMode: 5 }, { layoutMode: '' }, { layoutMode: null },
    { layoutMode: 'notAUniform' },
    JSON.parse('{"__proto__": "layout"}'),
    JSON.parse('{"constructor": "layout"}')
  ]
  for (const aliases of shapes) {
    const { renderer, init } = build()
    init.uniformAliases = aliases
    delete init.uniforms.layoutMode
    assert.doesNotThrow(() => renderer.applyStepParameterValues({ step_1: { layout: 3 } }), JSON.stringify(aliases))
    // The canonical shader uniform is still written; only the alias is skipped.
    assert.equal(init.uniforms.layout, 3, JSON.stringify(aliases))
    assert.equal(Object.hasOwn(init.uniforms, 'layoutMode'), false, JSON.stringify(aliases))
    assert.equal(Object.hasOwn(Object.prototype, 'layout'), false)
  }
})

test('every alias pointing at the same global is written', () => {
  const { renderer, init } = build()
  init.uniformAliases = { layoutMode: 'layout', layoutAlias: 'layout' }
  renderer.applyStepParameterValues({ step_1: { layout: 2 } })
  assert.equal(init.uniforms.layout, 2)
  assert.equal(init.uniforms.layoutMode, 2)
  assert.equal(init.uniforms.layoutAlias, 2)
})

test('an aliased pass keeps its own copy when the same DSL carries it twice', () => {
  const source = 'search points, synth, render\nnoise().pointsEmit().pointsEmit().write(o0)\nrender(o0)'
  const { renderer, graph } = build(source)
  const emit = graph.passes.filter(p => p.effectKey === 'render.pointsEmit' && p.stepIndex === 1 && 'layoutMode' in (p.uniforms || {}))
  assert.equal(emit.length, 1, 'one aliased pointsEmit pass')
  const [first] = emit
  assert.deepEqual(first.uniformAliases, { layoutMode: 'layout' })
  // The sibling pass the expander emits for step 1 carries no alias map at all.
  const siblings = graph.passes.filter(p => p.effectKey === 'render.pointsEmit' && p.stepIndex === 1 && p !== first)
  assert.ok(siblings.length > 0, 'step 1 emits a sibling pass')
  for (const pass of siblings) assert.equal(pass.uniformAliases, undefined)
  // Step 2 carries its own aliased pass; a step-1 write must stay off it.
  const second = graph.passes.find(p => p.effectKey === 'render.pointsEmit' && p.stepIndex === 2 && 'layoutMode' in (p.uniforms || {}))
  assert.ok(second, 'step 2 emits an aliased pointsEmit pass')
  assert.deepEqual(second.uniformAliases, { layoutMode: 'layout' })
  renderer.applyStepParameterValues({ step_1: { layout: 2 } })
  assert.equal(first.uniforms.layoutMode, 2)
  assert.equal(second.uniforms.layoutMode, 0)
  assert.equal(second.uniforms.layout, 0)
  // Writing step 2 afterwards moves only its own copy.
  renderer.applyStepParameterValues({ step_2: { layout: 4 } })
  assert.equal(first.uniforms.layoutMode, 2)
  assert.equal(second.uniforms.layoutMode, 4)
  assert.equal(second.uniforms.layout, 4)
})

test('an alias that is not reachable in one hop is left alone', () => {
  const { renderer, init } = build()
  // The alias map is matched against the global name, not resolved transitively:
  // `b -> a` is not followed from `layout`, so only `a` (single hop) is written.
  init.uniformAliases = { a: 'layout', b: 'a' }
  init.uniforms.a = 0
  init.uniforms.b = 0
  renderer.applyStepParameterValues({ step_1: { layout: 3 } })
  assert.equal(init.uniforms.layout, 3)
  assert.equal(init.uniforms.a, 3)
  assert.equal(init.uniforms.b, 0)
  assert.equal(init.uniforms.layoutMode, 0)
})

test('a guard value at the integer boundary is accepted, the next step over is not', () => {
  const { renderer, init } = build()
  // |round(value)| < 2^24 is the documented bound; check both sides of it plus
  // the rounding behaviour that straddles it.
  renderer.applyStepParameterValues({ step_1: { layout: 16777215 } })
  assert.equal(init.uniforms.layoutMode, 16777215)
  renderer.applyStepParameterValues({ step_1: { layout: -16777215 } })
  assert.equal(init.uniforms.layoutMode, -16777215)
  assert.throws(() => renderer.applyStepParameterValues({ step_1: { layout: 16777215.6 } }), RangeError)
  assert.throws(() => renderer.applyStepParameterValues({ step_1: { layout: -16777215.6 } }), RangeError)
  // The failed writes leave the last good value on both names.
  assert.equal(init.uniforms.layout, -16777215)
  assert.equal(init.uniforms.layoutMode, -16777215)
})

test('integer coercion rounds halves and rejects non-numeric shapes', () => {
  const cases = [['3', 3], [' 7 ', 7], ['0x10', 16], [3.6, 4], [-0.5, 0], [0.5, 1], [true, 1]]
  for (const [value, expected] of cases) {
    const { renderer, init } = build()
    renderer.applyStepParameterValues({ step_1: { layout: value } })
    assert.equal(init.uniforms.layout, expected, String(value))
    assert.equal(init.uniforms.layoutMode, expected, String(value))
  }
  for (const value of ['', null, undefined, [], [3]]) {
    const { renderer, init } = build()
    assert.throws(() => renderer.applyStepParameterValues({ step_1: { layout: value } }), RangeError, String(value))
    assert.equal(init.uniforms.layout, 0, String(value))
    assert.equal(init.uniforms.layoutMode, 0, String(value))
  }
})

test('applyStepParameterValues is a no-op for absent, malformed or empty step payloads', () => {
  const { renderer, init } = build()
  for (const arg of [null, undefined, 0, 'step_1', [], { step_1: null }, { step_1: 5 }, { step_1: {} }, { step_9: { layout: 3 } }]) {
    assert.doesNotThrow(() => renderer.applyStepParameterValues(arg), String(arg))
    assert.equal(init.uniforms.layout, 0, String(arg))
    assert.equal(init.uniforms.layoutMode, 0, String(arg))
  }
  // `_skip` is a routing marker, not a parameter, so it must not be coerced.
  renderer.applyStepParameterValues({ step_1: { _skip: 1, layout: 5 } })
  assert.equal(init.uniforms.layoutMode, 5)
  assert.equal(Object.hasOwn(init.uniforms, '_skip'), false)
})

test('a pass whose alias map is valid but whose uniforms are missing is skipped', () => {
  const { renderer, graph, init } = build()
  const saved = init.uniforms
  init.uniforms = null
  assert.doesNotThrow(() => renderer.applyStepParameterValues({ step_1: { layout: 3 } }))
  init.uniforms = saved
  // Nothing was resurrected on the pass; a later write still works normally.
  assert.equal(init.uniforms.layoutMode, 0)
  renderer.applyStepParameterValues({ step_1: { layout: 3 } })
  assert.equal(init.uniforms.layoutMode, 3)
  assert.ok(graph.passes.includes(init))
})

// The effect match is `instance` identity, not the namespace string: a descriptor naming the
// right instance but the wrong namespace still writes that instance's own passes, and one that
// names an instance the pass does not belong to writes nothing. Both sides are pinned here so
// the "its own effect only" title above cannot pass on the alias-plant alone.
test('the effect match is by instance identity, so the namespace field is advisory', () => {
  const { renderer, init } = build()
  renderer._uniformBindings = new Map()
  renderer.applyParameterValues({ namespace: 'synth', instance: core.getEffect('render.pointsEmit') }, { layout: 2 })
  assert.equal(init.uniforms.layout, 2, 'the instance matches, so the write lands')
  assert.equal(init.uniforms.layoutMode, 2)
  // A descriptor for a pass this effect does not own is a no-op on both names.
  const other = build()
  other.renderer._uniformBindings = new Map()
  other.renderer.applyParameterValues({ namespace: 'render', instance: core.getEffect('render.pointsRender') }, { layout: 5 })
  assert.equal(other.init.uniforms.layoutMode, 0)
  assert.equal(other.init.uniforms.layout, 0)
})

// The `_varRef` deferral asserted for the step path above holds on the direct path too.
test('a live $-var reference defers on applyParameterValues as well', () => {
  const { renderer, init } = build()
  assert.doesNotThrow(() => renderer.applyParameterValues({ instance: core.getEffect('render.pointsEmit') }, { layout: { _varRef: true } }))
  assert.equal(init.uniforms.layout, 0)
  assert.equal(init.uniforms.layoutMode, 0)
})

// A *valid* alias map is the one case that may create the shader uniform when the pass's map
// lacks it — the opposite of the malformed-map rule that nothing is ever invented.
test('a valid alias creates the shader uniform when the pass map lacks it', () => {
  const { renderer, init } = build()
  delete init.uniforms.layoutMode
  renderer.applyStepParameterValues({ step_1: { layout: 3 } })
  assert.equal(init.uniforms.layout, 3)
  assert.equal(Object.hasOwn(init.uniforms, 'layoutMode'), true, 'the alias target is materialised')
  assert.equal(init.uniforms.layoutMode, 3)
})

// The step path's guard trips on the *rounded* value, so the frontier is a half step above the
// bound, not the bound itself: 16777215.4 rounds back inside and writes, 16777215.5 rounds up
// onto 2**24 and throws; -16777215.5 rounds to -16777215 (inside) while -16777215.6 rounds to
// -16777216 and throws. The direct path must reject the same frontier identically.
test('both write paths share the rounded half-step frontier of the integer guard', () => {
  for (const [value, expected] of [[16777215.4, 16777215], [-16777215.5, -16777215]]) {
    const step = build()
    step.renderer.applyStepParameterValues({ step_1: { layout: value } })
    assert.equal(step.init.uniforms.layout, expected, `step path: ${value} rounds inside`)
    assert.equal(step.init.uniforms.layoutMode, expected)
    const direct = build()
    direct.renderer.applyParameterValues({ instance: core.getEffect('render.pointsEmit') }, { layout: value })
    assert.equal(direct.init.uniforms.layout, expected, `direct path: ${value} rounds inside`)
    assert.equal(direct.init.uniforms.layoutMode, expected)
  }
  for (const value of [16777215.5, -16777215.6]) {
    const { renderer, init } = build()
    renderer.applyStepParameterValues({ step_1: { layout: 3 } })
    assert.throws(() => renderer.applyStepParameterValues({ step_1: { layout: value } }), RangeError, String(value))
    assert.equal(init.uniforms.layout, 3, `step path: ${value} leaves the last good value`)
    assert.equal(init.uniforms.layoutMode, 3, String(value))
    assert.throws(() => renderer.applyParameterValues({ instance: core.getEffect('render.pointsEmit') }, { layout: value }), RangeError, String(value))
    assert.equal(init.uniforms.layoutMode, 3, `direct path: ${String(value)}`)
  }
})

// Alias entries are read as *own* string properties: an inherited entry, an array, `false` and `0`
// are all non-aliases, so nothing is invented — the same rule as the malformed shapes above, on
// the values JSON cannot express.
test('only own string alias entries are honoured', () => {
  const shapes = [
    { layoutMode: 0 }, { layoutMode: false }, { layoutMode: ['layout'] },
    Object.create({ layoutMode: 'layout' })
  ]
  for (const aliases of shapes) {
    const { renderer, init } = build()
    init.uniformAliases = aliases
    delete init.uniforms.layoutMode
    assert.doesNotThrow(() => renderer.applyStepParameterValues({ step_1: { layout: 3 } }))
    assert.equal(init.uniforms.layout, 3, String(aliases.layoutMode))
    assert.equal(Object.hasOwn(init.uniforms, 'layoutMode'), false, `${String(aliases.layoutMode)} is not an alias`)
  }
})

test('the alias map read never mutates the shared effect definition', () => {
  const { renderer, init } = build()
  const effect = core.getEffect('render.pointsEmit')
  const before = JSON.stringify(effect.globals.layout)
  renderer.applyStepParameterValues({ step_1: { layout: 3 } })
  assert.equal(JSON.stringify(effect.globals.layout), before)
  assert.equal(effect.globals.layout.default, 0)
  assert.equal(effect.globals.layout.uniform, 'layout')
  // The pass-level alias map is the only place the rename is recorded.
  assert.deepEqual(init.uniformAliases, { layoutMode: 'layout' })
})
