import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// The published core bundle touches DOM globals at module-evaluation time (it defines
// custom elements), so they must exist before anything imports it.
globalThis.HTMLElement = class {}
globalThis.customElements = { define () {}, get () {}, whenDefined () { return Promise.resolve() } }
globalThis.window = globalThis
globalThis.document = {
  createElement () { return { style: {}, getContext () { return null }, appendChild () {}, setAttribute () {} } },
  createElementNS () { return { style: {} } },
  head: { appendChild () {} },
  body: { appendChild () {} },
}

// Surface-target validation parity with the noisemaker 2.x expander.
//
// Two layers are covered:
//   1. the real expander (published core bundle) — feedback/global surface names that
//      collide with Object.prototype members or are malformed must not throw uncaught
//      errors, must not misbind one surface onto another, and must leave o0..o7 and the
//      named surfaces (xyz/vel/rgba/mesh/none) intact;
//   2. the ThreeBackend surface lookups — `table[name]` also walks the prototype chain,
//      so a global surface named `toString`/`constructor`/`kind` used to resolve to an
//      inherited function instead of its texture. Every lookup must be own-only.
//
// `three` and the engine bundle are not installed in a plain checkout, so both resolve to
// in-memory stubs; the modules under test are the shipped source, unmodified.
const THREE_STUB = `
const mk = () => new Proxy(function () {}, {
  get: (t, p) => (p === 'enabled' ? false : (t[p] ??= mk())),
  set: (t, p, v) => { t[p] = v; return true },
  apply: () => mk(),
  construct: () => mk(),
})
const THREE = mk()
export default THREE
export const ColorManagement = THREE.ColorManagement
export class WebGLRenderTarget {
  constructor (width, height, options) { this.width = width; this.height = height; this.options = options; this.texture = {} }
  dispose () {}
}
export class Color { constructor (c) { this.c = c } copy (o) { this.c = o.c; return this } set (c) { this.c = c; return this } }
`

const ENGINE_STUB = `
export class Backend { constructor () { this.textures = new Map(); this.capabilities = {} } }
export class FrameExportQueue {}
export class WebGL2Backend { constructor () { this.textures = new Map() } }
`

registerHooks({
  resolve (specifier, context, nextResolve) {
    if (specifier === 'three') return { url: 'data:text/javascript,' + encodeURIComponent(THREE_STUB), shortCircuit: true }
    if (specifier.endsWith('/engine-browser.js')) return { url: 'data:text/javascript,' + encodeURIComponent(ENGINE_STUB), shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const { ThreeBackend } = await import('../src/backend/three-backend.js')

const CORE_URL = new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url).href
const REGISTER_URL = new URL('../src/effects/register-effect.js', import.meta.url).href

// Names that resolve through Object.prototype on an ordinary ({}) surface table, plus a
// malformed one; none of them may alias a real surface.
const PROTO_NAMES = ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__', 'prototype']
const MALFORMED_NAMES = ['o8', 'o9', 'o-1', 'vol9', '']

function freshBackend (ids) {
  const backend = Object.create(ThreeBackend.prototype)
  backend.textures = new Map()
  for (const id of ids) backend.textures.set(id, { target: `RT_${id}`, texture: `TEX_${id}` })
  return backend
}

test('own-surface lookups ignore inherited Object.prototype members', () => {
  const backend = freshBackend(['global_toString', 'global_constructor', 'global_kind', 'global_o0'])
  // No own entry in the surface tables: the lookup must report "absent", not a prototype member.
  for (const name of ['toString', 'constructor', 'valueOf', 'hasOwnProperty']) {
    assert.equal(backend.resolveInputTexture(`global_${name}_missing`, { surfaces: {} }), null, `input ${name}`)
    assert.equal(backend.resolveMeshTexInfo(`global_${name}_missing`, { surfaces: {} }), null, `mesh ${name}`)
  }
  // A table whose prototype carries the key must not be honoured either.
  const polluted = Object.create({ toString: 'global_o0', kind: 'global_o0' })
  assert.equal(backend.resolveOutputInfo('global_toString', { writeSurfaces: polluted }).target, 'RT_global_toString')
  assert.equal(backend.resolveOutputTarget({ outputs: { color: 'global_kind' } }, { writeSurfaces: polluted }), 'RT_global_kind')
})

test('surface named after a prototype member still binds its own texture', () => {
  const ids = ['global_o0', 'global_toString', 'global_constructor', 'global_kind', 'global_valueOf']
  const backend = freshBackend(ids)
  for (const id of ids) {
    const name = id.slice('global_'.length)
    const state = { surfaces: {}, writeSurfaces: {} }
    assert.equal(backend.resolveOutputInfo(id, state)?.target, `RT_${id}`, `output info ${name}`)
    assert.equal(backend.resolveOutputTarget({ outputs: { color: id } }, state), `RT_${id}`, `output target ${name}`)
    assert.equal(backend.resolveInputTexture(id, state), `TEX_${id}`, `input ${name}`)
  }
})

test('own surface table entries still remap and o0..o7 stay intact', () => {
  const backend = freshBackend(['global_o0', 'global_o7', 'global_toString'])
  const writeSurfaces = { o0: 'global_o7', toString: 'global_o0' }
  assert.equal(backend.resolveOutputInfo('global_o0', { writeSurfaces })?.target, 'RT_global_o7')
  // An own key wins over the prototype chain, so this remap is honoured, not shadowed.
  assert.equal(backend.resolveOutputInfo('global_toString', { writeSurfaces })?.target, 'RT_global_o0')
  const plain = { writeSurfaces: {} }
  for (let i = 0; i < 8; i++) {
    assert.equal(backend.resolveOutputInfo(`global_o${i}`, plain)?.target ?? null, i === 0 || i === 7 ? `RT_global_o${i}` : null)
  }
})

test('expander: named surfaces and o0..o7 resolve to themselves', async () => {
  const core = await import(CORE_URL)
  const expand = expander(core)
  for (const name of ['o0', 'o3', 'o7', 'xyz0', 'vel0', 'rgba0', 'mesh0', 'none']) {
    const result = await expand('synth.noise', { kind: 'output', name })
    assert.deepEqual(result.errors, [], `${name} errors`)
    assert.equal(result.renderSurface, name, `${name} render surface`)
    assert.ok(surfaceNames(result).includes(`global_${name}`), `${name} global pass`)
  }
})

test('expander: prototype-member and malformed targets never throw or misbind', async () => {
  const core = await import(CORE_URL)
  const expand = expander(core)
  const protoToString = Object.getOwnPropertyDescriptor(Object.prototype, 'toString').value
  for (const name of [...PROTO_NAMES, ...MALFORMED_NAMES]) {
    for (const kind of ['output', 'feedback']) {
      let result
      await assert.doesNotReject(async () => { result = await expand('synth.noise', { kind, name }) }, `${kind} write(${JSON.stringify(name)})`)
      assert.ok(Array.isArray(result.errors), `${kind} ${name} diagnostics`)
      assert.ok(!/^o[0-7]$/.test(String(result.renderSurface ?? '')), `${kind} ${JSON.stringify(name)} must not alias a valid o0..o7 slot`)
      const surfaces = surfaceNames(result)
      const valid = ['global_o0', 'global_o1', 'global_o2', 'global_o3', 'global_o4', 'global_o5', 'global_o6', 'global_o7']
        .filter((s) => s !== `global_${name}`)
      for (const s of valid) assert.ok(!surfaces.includes(s), `${kind} ${JSON.stringify(name)} must not write ${s}`)
    }
  }
  // Expanding these names must not touch Object.prototype itself.
  assert.equal(Object.getOwnPropertyDescriptor(Object.prototype, 'toString').value, protoToString)
  assert.equal(Object.prototype.kind, undefined)
  assert.equal(Object.hasOwn(Object.prototype, 'global_toString'), false)
})

test('expander: feedback surfaces are per-step, not shared through the target name', async () => {
  const core = await import(CORE_URL)
  const expand = expander(core)
  // A chain that actually samples a selfTex (the feedback path) — the selfTex allocation is
  // keyed by step, so two chains writing to different names must not share one resource.
  const chain = () => [
    { temp: 0, op: 'synth.noise', args: {} },
    { temp: 1, op: 'filter.feedback', args: {}, from: 0 },
  ]
  const a = await expand(chain(), { kind: 'feedback', name: 'o0' })
  const b = await expand(chain(), { kind: 'feedback', name: 'toString' })
  assert.deepEqual(a.errors, [])
  assert.deepEqual(b.errors, [])
  const specA = Object.keys(a.textureSpecs ?? {})
  const specB = Object.keys(b.textureSpecs ?? {})
  const selfA = specA.filter((k) => /_selfTex$/.test(k))
  const selfB = specB.filter((k) => /_selfTex$/.test(k))
  assert.ok(selfA.length > 0 && selfB.length > 0, 'feedback allocates a selfTex spec')
  assert.deepEqual(selfA, selfB, 'selfTex allocation is keyed by step, not by target name')
  assert.deepEqual(surfaceNames(a), ['node_0_out', 'node_1_out', 'node_1__selfTex', 'global_o0'])
  assert.deepEqual(surfaceNames(b), ['node_0_out', 'node_1_out', 'node_1__selfTex', 'global_toString'])
  // The prototype-member target lands only on its own global surface.
  assert.ok(!surfaceNames(b).some((s) => s === 'global_o0'))
})

test('expander: DSL write() rejects a prototype-member target at compile time', async () => {
  const core = await import(CORE_URL)
  expander(core)
  for (const bad of ['toString', 'constructor', 'o8']) {
    assert.throws(() => core.compile(`search synth\nnoise().write(${bad})`), /surface reference|out of range/i, `write(${bad})`)
  }
  assert.doesNotThrow(() => core.compile('search synth\nnoise().write(o7)'))
})

// --- helpers ---------------------------------------------------------------------------
// One boot of the published bundle plus the two catalog effects the expander needs; returns
// a function that expands a single-step plan writing to `{ kind, name }`.
function expander (core) {
  if (!expander.ready) {
    expander.ready = (async () => {
      const { bootCore, registerEffectInstance, finalizeEnums } = await import(REGISTER_URL)
      await bootCore(core)
      const choices = {}
      for (const [ns, name] of [['synth', 'noise'], ['filter', 'feedback']]) {
        const mod = await import(new URL(`../export-kit/engine/effects/${ns}/${name}.js`, import.meta.url).href)
        await registerEffectInstance(core, ns, name, mod.default, choices)
      }
      await finalizeEnums(core, choices)
    })()
  }
  let pending = expander.ready
  return async (body, write) => {
    await pending
    const chain = typeof body === 'string' ? [{ temp: 0, op: body, args: {} }] : body
    return core.expand({
      plans: [{ chain, write }],
      diagnostics: [],
      render: null,
    })
  }
}

function surfaceNames (result) {
  return (result.passes ?? []).flatMap((pass) => Object.values(pass.outputs ?? {}))
}
