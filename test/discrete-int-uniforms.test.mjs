import assert from 'node:assert/strict'
import test from 'node:test'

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

// src/backend/three-backend.js has two module-scope dependencies that are absent in a plain
// offline checkout: the `three` peer/dev package, and the git-ignored vendored engine bundle that
// src/engine-browser.js imports statically (`vendor/noisemaker/` is fetched by vendor/fetch.sh).
// Either one fails the whole file with ERR_MODULE_NOT_FOUND before a single test runs, even
// though every test here only exercises three-resources.js / ThreeBackend's pure uniform paths.
// Resolve the real modules when installed; otherwise map each to an inert in-memory stub, as
// test/pass-edge-cases.test.mjs does. Static imports are hoisted above hook registration, so the
// two backend modules stay dynamic imports below.
const THREE_STUB = `
export const ColorManagement = { enabled: true }
export const GLSL3 = '300 es'
export const HalfFloatType = 1016
export const FloatType = 1015
export const UnsignedByteType = 1009
export const RGBAFormat = 1023
export const NearestFilter = 1003
export const LinearFilter = 1006
export const LinearMipmapLinearFilter = 1008
export const ClampToEdgeWrapping = 1001
export const NoColorSpace = ''
export const NoBlending = 0
export const CustomBlending = 5
export const AddEquation = 100
export const OneFactor = 201
export const ZeroFactor = 200
export const SrcAlphaFactor = 204
export class Vector3 { constructor (x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z } }
export class Vector4 { constructor () {} }
export class Sphere { constructor (center, radius) { this.center = center; this.radius = radius } }
export class BufferAttribute { constructor (array, itemSize = 1) { this.array = array; this.itemSize = itemSize; this.count = array.length / itemSize } }
export class BufferGeometry {
  constructor () { this.attributes = {}; this.boundingSphere = null }
  setAttribute (name, attribute) { this.attributes[name] = attribute; return this }
  getAttribute (name) { return this.attributes[name] }
  dispose () {}
}
export class Scene { constructor () { this.children = [] } add (o) { this.children.push(o) } }
export class Camera { constructor () {} }
export class Mesh { constructor (geometry, material) { this.geometry = geometry; this.material = material } }
export class Texture { constructor () { this.uuid = 'texture-' + (Texture.count = (Texture.count || 0) + 1) } dispose () {} }
export class DataTexture extends Texture { constructor (data, w, h) { super(); this.image = { data, width: w, height: h } } }
export class RawShaderMaterial {
  constructor (options) { Object.assign(this, options || {}); this.uniforms = this.uniforms || {} }
  dispose () {}
}
export class WebGLRenderTarget {
  constructor (width, height) { this.width = width; this.height = height; this.texture = {} }
  setSize () {} dispose () {}
}
export class Color { constructor () {} }
export class WebGLRenderer { constructor (o) { this.canvas = o && o.canvas } getContext () { return {} } }
`

// engine-browser re-exports these; ThreeBackend only extends Backend and delegates two reference
// methods to WebGL2Backend.prototype, so the stub keeps the same shape without any GL.
const ENGINE_STUB = `
export class Backend {
  constructor (options = {}) {
    this.capabilities = {}
    this.programs = new Map()
    this.textures = new Map()
    Object.assign(this, options)
  }
  async init () {}
}
export class FrameExportQueue { constructor () {} }
export class WebGL2Backend extends Backend {}
export class Pipeline { constructor () {} }
export const createPipeline = () => null
export const compileGraph = () => ({})
export const extractEffectNamesFromDsl = () => []
export const core = {}
`

const dataUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`

await (async () => {
  const { createRequire, registerHooks } = await import('node:module')
  const { existsSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const require = createRequire(import.meta.url)
  const installed = (specifier) => {
    try { require.resolve(specifier); return true } catch { return false }
  }
  const threeUrl = installed('three') ? null : dataUrl(THREE_STUB)
  // The vendored engine is git-ignored; src/engine-browser.js imports it by relative path from
  // src/, so the hook matches that specifier wherever it is resolved from.
  const vendorCore = fileURLToPath(new URL('../vendor/noisemaker/noisemaker-shaders-core.esm.js', import.meta.url))
  const engineUrl = existsSync(vendorCore) ? null : dataUrl(ENGINE_STUB)
  registerHooks({
    resolve (specifier, context, nextResolve) {
      if (threeUrl && specifier === 'three') return { url: threeUrl, shortCircuit: true }
      if (engineUrl && specifier.endsWith('noisemaker-shaders-core.esm.js')) {
        return { url: engineUrl, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
})()

const resources = await import('../src/backend/three-resources.js')
const { ThreeBackend } = await import('../src/backend/three-backend.js')

function makeMockRenderer() {
  const propsMap = new WeakMap()
  const gl = {
    getParameter() { return 0 },
    getError() { return 0 },
  }
  return {
    autoClear: false,
    getContext() { return gl },
    properties: {
      get(obj) {
        let p = propsMap.get(obj)
        if (!p) { p = {}; propsMap.set(obj, p) }
        return p
      },
    },
    compile() {},
    setRenderTarget() {},
    setClearColor() {},
    clear() {},
    render() {},
    resetState() {},
  }
}

test('parseUniformTypes classifies GLSL int, uint, ivec, uvec, bool, and float uniforms', () => {
  assert.equal(typeof resources.parseUniformTypes, 'function')
  const src = [
    'uniform float amount;',
    'uniform highp int seed;',
    'uniform uint flags;',
    'uniform ivec2 grid;',
    'uniform uvec3 dims;',
    'uniform bool enabled;',
    'uniform vec4 tint;',
    'uniform int table[4];',
    'uniform sampler2D inputTex;',
  ].join('\n')
  assert.deepEqual(resources.parseUniformTypes(src), {
    amount: 'float',
    seed: 'int',
    flags: 'uint',
    grid: 'ivec2',
    dims: 'uvec3',
    enabled: 'bool',
    tint: 'vec4',
  })
})

test('ThreeBackend.setUniform rounds int/ivec/uint uniforms via Math.round without draw-time throws and passes float -0 through', async () => {
  const backend = new ThreeBackend(makeMockRenderer())
  const prog = await backend.compileProgram('int-prog', {
    glsl: [
      '#version 300 es',
      'precision highp float;',
      'precision highp int;',
      'uniform int seed;',
      'uniform int mode;',
      'uniform int frame;',
      'uniform ivec2 tile;',
      'uniform uint mask;',
      'uniform float gain;',
      'out vec4 fragColor;',
      'void main() { fragColor = vec4(float(seed + mode + frame), float(tile.x), float(mask), gain); }',
    ].join('\n'),
  })
  const { material, uniformSizes, uniformTypes } = prog

  backend.setUniform(material, 'seed', 2.5, uniformSizes, uniformTypes)
  assert.equal(material.uniforms.seed.value, 3)

  backend.setUniform(material, 'seed', -2.5, uniformSizes, uniformTypes)
  assert.equal(material.uniforms.seed.value, -2)

  backend.setUniform(material, 'seed', -0.4, uniformSizes, uniformTypes)
  assert.equal(Object.is(material.uniforms.seed.value, 0), true)

  backend.setUniform(material, 'seed', 16777215, uniformSizes, uniformTypes)
  assert.equal(material.uniforms.seed.value, 16777215)

  backend.setUniform(material, 'seed', -16777215, uniformSizes, uniformTypes)
  assert.equal(material.uniforms.seed.value, -16777215)

  backend.setUniform(material, 'frame', 16777216, uniformSizes, uniformTypes)
  assert.equal(material.uniforms.frame.value, 16777216)

  backend.setUniform(material, 'tile', [-2.5, 2.5], uniformSizes, uniformTypes)
  assert.deepEqual(material.uniforms.tile.value, [-2, 3])

  backend.setUniform(material, 'mask', 4.5, uniformSizes, uniformTypes)
  assert.equal(material.uniforms.mask.value, 5)

  // Legacy 1.x shaders pragma preserves WebIDL truncation when truncateInt is true.
  backend.setUniform(material, 'seed', 2.9, uniformSizes, uniformTypes, true)
  assert.equal(material.uniforms.seed.value, 2)

  // Float uniforms pass -0 through unchanged without rounding.
  backend.setUniform(material, 'gain', -0, uniformSizes, uniformTypes)
  assert.equal(Object.is(material.uniforms.gain.value, -0), true)
  backend.setUniform(material, 'gain', 2.5, uniformSizes, uniformTypes)
  assert.equal(material.uniforms.gain.value, 2.5)

  // bindMaterial derives legacy 1.x truncation from state.graph.shaders with legacyRound exception.
  const pass = {
    id: 'pass0',
    program: 'int-prog',
    uniforms: { seed: 2.9, mode: 2.9 },
    uniformSpecs: {
      seed: { type: 'int' },
      mode: { type: 'int', legacyRound: true },
    },
  }
  backend.bindMaterial(pass, { graph: {}, globalUniforms: { frame: 16777220 } })
  assert.equal(material.uniforms.seed.value, 3)
  assert.equal(material.uniforms.mode.value, 3)
  assert.equal(material.uniforms.frame.value, 16777220)

  backend.bindMaterial(pass, { graph: { shaders: '1.0' }, globalUniforms: { frame: 4.9 } })
  assert.equal(material.uniforms.seed.value, 2)
  assert.equal(material.uniforms.mode.value, 3)
  assert.equal(material.uniforms.frame.value, 4)
})

test('ThreeBackend.packUniformsWithLayout packs int/i32, uint/u32, and float slots without draw-time throws', () => {
  const backend = new ThreeBackend(makeMockRenderer())
  const layout = {
    count: { slot: 0, components: 'x', type: 'int' },
    negTie: { slot: 0, components: 'y', type: 'i32' },
    flags: { slot: 0, components: 'z', type: 'uint' },
    gain: { slot: 0, components: 'w', type: 'float' },
    pair: { slot: 1, components: 'xy', type: 'int' },
  }
  const bytes = backend.packUniformsWithLayout(
    { count: 2.5, negTie: -2.5, flags: 7.5, gain: -0, pair: [-0.4, 3.5] },
    layout,
  )
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  assert.equal(view.getInt32(0, true), 3)
  assert.equal(view.getInt32(4, true), -2)
  assert.equal(view.getUint32(8, true), 8)
  assert.equal(Object.is(view.getFloat32(12, true), -0), true)
  assert.equal(view.getInt32(16, true), 0)
  assert.equal(view.getInt32(20, true), 4)

  const large = backend.packUniformsWithLayout({ count: 16777216 }, layout)
  assert.equal(new DataView(large.buffer, large.byteOffset, large.byteLength).getInt32(0, true), 16777216)
})

test('coerceDiscreteInt rejects rounding across the 2^24 boundary and rounds ties half toward +Infinity', () => {
  assert.throws(
    () => resources.coerceDiscreteInt(16777215.5),
    (err) => {
      assert.ok(err instanceof RangeError)
      assert.ok(err.message.includes('rounds outside |value| < 2^24'))
      return true
    },
  )
  assert.equal(resources.coerceDiscreteInt(-16777215.5), -16777215)
  assert.equal(resources.coerceDiscreteInt(1.5), 2)
  assert.equal(resources.coerceDiscreteInt(-1.5), -1)
})

test('coerceDiscreteInt enforces the exact 2^24 boundary, unsigned sign, booleans and truncation', () => {
  // The limit is exclusive: exactly 2^24 is already outside |value| < 2^24, and so is -2^24.
  assert.throws(() => resources.coerceDiscreteInt(16777216), /must satisfy \|value\| < 2\^24/)
  assert.throws(() => resources.coerceDiscreteInt(-16777216), /must satisfy \|value\| < 2\^24/)
  // 2^24 - 0.5 rounds UP to 2^24, which only the post-rounding guard catches.
  assert.throws(() => resources.coerceDiscreteInt(16777215.5), /rounds outside/)
  // ...but truncation keeps it representable, so truncate mode must not throw here.
  assert.equal(resources.coerceDiscreteInt(16777215.5, { truncate: true }), 16777215)
  // Non-finite input is a TypeError (validator), never a RangeError.
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert.throws(() => resources.coerceDiscreteInt(bad), (err) => err instanceof TypeError)
  }
  // Non-numbers are a TypeError too: a string uniform value never silently becomes 0.
  assert.throws(() => resources.coerceDiscreteInt('3'), (err) => err instanceof TypeError)
  // Booleans are the one non-number accepted, and map to 0/1 before rounding.
  assert.equal(resources.coerceDiscreteInt(true), 1)
  assert.equal(resources.coerceDiscreteInt(false), 0)
  assert.equal(resources.coerceDiscreteInt(true, { unsigned: true }), 1)
  // Unsigned rejects a negative result (including -0.4, which rounds to canonical 0).
  assert.throws(() => resources.coerceDiscreteInt(-1, { unsigned: true }), /must be non-negative/)
  assert.equal(resources.coerceDiscreteInt(-0.4, { unsigned: true }), 0)
  assert.equal(resources.coerceDiscreteInt(-0, { unsigned: true }), 0)
  // Truncation is toward zero for both signs, unlike Math.round.
  assert.equal(resources.coerceDiscreteInt(-2.7, { truncate: true }), -2)
  assert.equal(resources.coerceDiscreteInt(-2.7), -3)
})

test('the uint path rejects small negatives at validation but wraps them through ToUint32 at upload', () => {
  // The validator is sign-strict even though the operand would round to canonical 0: unsigned
  // uniforms describe a shader-declared domain, so a negative there is a caller bug.
  assert.throws(() => resources.coerceDiscreteInt(-2.9, { unsigned: true, truncate: true }), /must be non-negative/)
  assert.throws(() => resources.coerceDiscreteInt(-16777215, { unsigned: true }), /must be non-negative/)
  assert.throws(() => resources.coerceDiscreteInt(-16777216, { unsigned: true }), /must satisfy \|value\| < 2\^24/)
  assert.equal(resources.coerceDiscreteInt(16777215, { unsigned: true }), 16777215)
  // The draw path has no such luxury — it must never throw — so it falls through to the
  // WebIDL uint conversion, which wraps a small negative to the top of the uint range.
  // Rounding and truncation disagree here: -2.9 rounds to -3, but truncates to -2.
  assert.equal(resources.roundDiscreteIntForUpload(-2.9, { unsigned: true }), 4294967293)
  assert.equal(resources.roundDiscreteIntForUpload(-2.9, { unsigned: true, truncate: true }), 4294967294)
  assert.equal(resources.roundDiscreteIntForUpload(-1, { unsigned: true }), 4294967295)
  // Truncation past the int range wraps too instead of raising or clamping.
  assert.equal(resources.roundDiscreteIntForUpload(3000000000, { truncate: true }), -1294967296)
  assert.equal(resources.roundDiscreteIntForUpload(-3000000000), -3000000000)
  assert.equal(resources.roundDiscreteIntForUpload(3000000000, { unsigned: true }), 3000000000)
})

test('ThreeBackend.setUniform rounds uvec components, broadcasts a uvec scalar, and packs a u32 slot', async () => {
  const backend = new ThreeBackend(makeMockRenderer())
  const prog = await backend.compileProgram('uvec-prog', {
    glsl: [
      '#version 300 es',
      'precision highp float;',
      'precision highp int;',
      'uniform uvec2 cell;',
      'uniform ivec3 grid;',
      'out vec4 fragColor;',
      'void main() { fragColor = vec4(float(cell.x), float(grid.x), 0.0, 1.0); }',
    ].join('\n'),
  })
  const { material, uniformSizes, uniformTypes } = prog
  assert.equal(uniformTypes.cell, 'uvec2')
  assert.equal(uniformSizes.cell, 2)

  // Each component is rounded on its own; a negative component of a uvec wraps, it does not
  // throw at draw time.
  backend.setUniform(material, 'cell', [-1, 2.5], uniformSizes, uniformTypes)
  assert.deepEqual(material.uniforms.cell.value, [4294967295, 3])
  // A bare scalar broadcasts to every component after rounding (3.5 -> 4, not 3).
  backend.setUniform(material, 'cell', 3.5, uniformSizes, uniformTypes)
  assert.deepEqual(material.uniforms.cell.value, [4, 4])
  // A signed ivec3 keeps sign symmetry and canonicalizes -0 to +0.
  backend.setUniform(material, 'grid', [-2.5, -0.4, 2.5], uniformSizes, uniformTypes)
  assert.deepEqual(material.uniforms.grid.value, [-2, 0, 3])
  assert.equal(Object.is(material.uniforms.grid.value[1], -0), false)

  // The std140 packer accepts the literal 'u32' spelling (not just 'uint') and wraps negatives.
  const layout = {
    flags: { slot: 0, components: 'x', type: 'u32' },
    count: { slot: 0, components: 'y', type: 'int' },
  }
  const bytes = backend.packUniformsWithLayout({ flags: -2.5, count: 16777216.4 }, layout)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  assert.equal(view.getUint32(0, true), 4294967294)
  assert.equal(view.getInt32(4, true), 16777216)
})

test('roundDiscreteIntForUpload never throws at draw time, including past 2^24 and non-finite values', () => {
  // Binder-level rounding is deliberately beyond the validator's range: the draw path must not
  // throw if an out-of-range value reaches it. 2^24 - 0.5 rounds up past the boundary.
  assert.equal(resources.roundDiscreteIntForUpload(16777215.5), 16777216)
  assert.equal(resources.roundDiscreteIntForUpload(3.5), 4)
  // Non-finite input propagates instead of raising.
  assert.equal(resources.roundDiscreteIntForUpload(Infinity), Infinity)
  assert.equal(Number.isNaN(resources.roundDiscreteIntForUpload(NaN)), true)
  // -0 always canonicalizes to +0 so a signed-zero never reaches the int upload path.
  assert.equal(Object.is(resources.roundDiscreteIntForUpload(-0), 0), true)
  assert.equal(Object.is(resources.roundDiscreteIntForUpload(-0.4), 0), true)
  // Unsigned wraps through ToUint32 rather than throwing on a negative value.
  assert.equal(resources.roundDiscreteIntForUpload(-2.5, { unsigned: true }), 4294967294)
  assert.equal(resources.roundDiscreteIntForUpload(4.5, { unsigned: true }), 5)
  // Booleans bypass rounding on both paths.
  assert.equal(resources.roundDiscreteIntForUpload(true), 1)
  assert.equal(resources.roundDiscreteIntForUpload(false, { unsigned: true }), 0)
})

test('coerceDiscreteInt reads rounding flags from own properties only', () => {
  // ownOption exists so an inherited truncate/unsigned cannot switch rounding. Until now
  // only the name-option path had coverage; the two rounding flags are the load-bearing
  // half (an inherited truncate silently turned 2.9 into 2 for every legacy pass).
  assert.equal(resources.coerceDiscreteInt(2.9, { __proto__: { truncate: true } }), 3)
  assert.equal(resources.coerceDiscreteInt(-2.9, { __proto__: { truncate: true } }), -3)
  assert.equal(resources.coerceDiscreteInt(-3, { __proto__: { unsigned: true } }), -3)
  // Object.create is the same prototype chain spelled without the literal syntax.
  assert.equal(resources.coerceDiscreteInt(2.9, Object.create({ truncate: true })), 3)
  // An own property is honoured, so the check above is not "truncate never applies".
  assert.equal(resources.coerceDiscreteInt(2.9, { truncate: true }), 2)
  // A non-object bag carries no options at all: null, undefined and a number all round.
  assert.equal(resources.coerceDiscreteInt(2.9, null), 3)
  assert.equal(resources.coerceDiscreteInt(2.9, undefined), 3)
  assert.equal(resources.coerceDiscreteInt(2.9, 7), 3)
  assert.equal(resources.roundDiscreteIntForUpload(2.9, null), 3)
  assert.equal(resources.roundDiscreteIntForUpload(-2.9, Object.create({ truncate: true })), -3)
})

test('uniformLabel keeps a falsy name silent and survives Symbol/array/toString-throwing names', () => {
  // uniformLabel is called only on the throw path and uses String(name), so a Symbol name (which
  // throws on template interpolation) must still produce the intended TypeError, not a
  // "cannot convert a Symbol" error that loses the diagnostic.
  const symMessage = (() => {
    try { resources.coerceDiscreteInt(NaN, { name: Symbol('seed') }) } catch (err) { return err.message }
    return null
  })()
  assert.equal(symMessage, 'Integer uniform "Symbol(seed)" must be a finite number')
  // An array name stringifies through the same path instead of being interpolated as [object].
  assert.equal(
    (() => {
      try { resources.coerceDiscreteInt(NaN, { name: ['a', 'b'] }) } catch (err) { return err.message }
      return null
    })(),
    'Integer uniform "a,b" must be a finite number',
  )
  // A falsy name (absent, null, '', 0) adds no quoted placeholder at all.
  assert.equal(
    (() => {
      try { resources.coerceDiscreteInt(NaN, { name: '' }) } catch (err) { return err.message }
      return null
    })(),
    'Integer uniform must be a finite number',
  )
  assert.equal(
    (() => {
      try { resources.coerceDiscreteInt(2 ** 24, { name: 0 }) } catch (err) { return err.message }
      return null
    })(),
    'Integer uniform must satisfy |value| < 2^24',
  )
  // The name is converted only when throwing: a name whose toString throws must not replace a
  // successful coercion, and must not mask the real RangeError message on the throw path.
  const hostile = { toString() { throw new Error('boom') } }
  assert.equal(resources.coerceDiscreteInt(2.5, { name: hostile }), 3)
  assert.throws(() => resources.coerceDiscreteInt(2 ** 24, { name: hostile }), /boom/)
})

test('coerceDiscreteInt reports a pre-range unsigned negative before the unsigned check', () => {
  // Ordering: the |value| < 2^24 guard runs before the unsigned sign check, so a large negative
  // unsigned value is a range error, not a sign error. Both are RangeErrors, so assert the text.
  assert.throws(() => resources.coerceDiscreteInt(-16777216, { unsigned: true }), /must satisfy \|value\| < 2\^24/)
  // Just inside the range it is the sign check that fires, and |value| < 2^24 stays accepted.
  assert.throws(() => resources.coerceDiscreteInt(-16777215, { unsigned: true }), /must be non-negative/)
  // -16777215.5 rounds to -16777215 (inside the range) and is then rejected by sign only.
  assert.throws(() => resources.coerceDiscreteInt(-16777215.5, { unsigned: true }), /must be non-negative/)
  // The same magnitude with truncation also stays inside and is a sign error.
  assert.throws(() => resources.coerceDiscreteInt(-16777215.9, { unsigned: true, truncate: true }), /must be non-negative/)
  // A name still appears in the truncation-mode range diagnostic.
  assert.throws(() => resources.coerceDiscreteInt(16777215.9, { name: 'legacy' }), /"legacy" rounds outside/)
})

test('ThreeBackend.setUniform maps bool to 0/1 by rounding and leaves non-bool types untouched', async () => {
  const backend = new ThreeBackend(makeMockRenderer())
  const prog = await backend.compileProgram('bool-prog', {
    glsl: [
      '#version 300 es',
      'precision highp float;',
      'uniform bool flag;',
      'uniform bvec2 pair;',
      'out vec4 fragColor;',
      'void main() { fragColor = vec4(1.0); }',
    ].join('\n'),
  })
  const { material, uniformSizes, uniformTypes } = prog
  assert.equal(uniformTypes.flag, 'bool')
  assert.equal(uniformTypes.pair, 'bvec2')
  // A number is rounded then truth-tested: 0.5 -> 1, 0.4 -> 0, matching Math.round semantics
  // rather than a JS truthiness test (which would make 0.4 true).
  for (const [input, expected] of [[0.5, 1], [0.4, 0], [2, 1], [-1, 1], [0, 0]]) {
    backend.setUniform(material, 'flag', input, uniformSizes, uniformTypes)
    assert.equal(material.uniforms.flag.value, expected, `bool ${input} -> ${expected}`)
  }
  backend.setUniform(material, 'flag', true, uniformSizes, uniformTypes)
  assert.equal(material.uniforms.flag.value, 1)
  backend.setUniform(material, 'flag', false, uniformSizes, uniformTypes)
  assert.equal(material.uniforms.flag.value, 0)
  // A non-number, non-boolean value is passed through rather than coerced to 0, so a caller bug
  // stays visible instead of silently disabling the branch.
  backend.setUniform(material, 'flag', 'x', uniformSizes, uniformTypes)
  assert.equal(material.uniforms.flag.value, 'x')
  // bvec components are not rounded (bvec has no int/float upload path) — they keep their values.
  backend.setUniform(material, 'pair', [true, false], uniformSizes, uniformTypes)
  assert.deepEqual(material.uniforms.pair.value, [true, false])
})

test('comma-separated uniform declarators keep their type and size together', () => {
  // GLSL allows `uniform int seed, frame;`. A single-declarator regex required `;`
  // directly after the first name, so the whole statement contributed no types — every
  // name stayed unclassified even though the sizes scan reported it. The two scans must
  // agree on every declarator, since a name with a size but no type bypasses rounding.
  const src = [
    'uniform int seed, frame;',
    'uniform highp uint mask, flags;',
    'uniform vec3 a, b[2];',
    'uniform ivec2 grid, tile;',
    'uniform float gain;',
  ].join('\n')
  assert.deepEqual(resources.parseUniformTypes(src), {
    seed: 'int',
    frame: 'int',
    mask: 'uint',
    flags: 'uint',
    a: 'vec3',
    grid: 'ivec2',
    tile: 'ivec2',
    gain: 'float',
  })
  // Arrays in the list are skipped on both scans; their siblings still survive.
  assert.deepEqual(resources.parseUniformSizes(src), {
    seed: 1,
    frame: 1,
    mask: 1,
    flags: 1,
    a: 3,
    grid: 2,
    tile: 2,
    gain: 1,
  })
  // Both maps expose exactly the same key set for a comma statement.
  assert.deepEqual(Object.keys(resources.parseUniformTypes('uniform int seed, frame;')), ['seed', 'frame'])
  assert.deepEqual(Object.keys(resources.parseUniformSizes('uniform int seed, frame;')), ['seed', 'frame'])
})

test('a comma declarator list may span lines and keep a precision qualifier', () => {
  // Newlines and the qualifier sit between the keyword and the list, not inside it, so a
  // sticky continuation off the first declarator still walks the whole list.
  const src = 'uniform highp ivec3\n  origin,\n  extent,\n  padding;'
  assert.deepEqual(resources.parseUniformTypes(src), { origin: 'ivec3', extent: 'ivec3', padding: 'ivec3' })
  assert.deepEqual(resources.parseUniformSizes(src), { origin: 3, extent: 3, padding: 3 })
  // A trailing comma is not a declarator: the statement is malformed, so it contributes
  // nothing rather than inventing a name from the next token.
  assert.deepEqual(resources.parseUniformTypes('uniform int a, ;'), {})
})

test('a rejected statement is dropped whole instead of contributing a bogus name', () => {
  // A UBO/struct head has no `;` after the brace list, and a truncated declaration has no
  // `;` at all: neither may publish a uniform. The scan resumes after the walked list, so
  // the real declaration that follows is still found.
  assert.deepEqual(resources.parseUniformTypes('uniform Block { vec4 c; } blk;'), {})
  assert.deepEqual(resources.parseUniformSizes('uniform Block { vec4 c; } blk;'), {})
  const truncated = 'uniform int a\nthen uniform int b;'
  assert.deepEqual(resources.parseUniformTypes(truncated), { b: 'int' })
  assert.deepEqual(resources.parseUniformSizes(truncated), { b: 1 })
})

test('comma-declared int/uint uniforms are rounded at draw time, not passed through', async () => {
  const backend = new ThreeBackend(makeMockRenderer())
  const prog = await backend.compileProgram('comma-prog', {
    glsl: [
      '#version 300 es',
      'precision highp float;',
      'precision highp int;',
      'uniform int seed, frame;',
      'uniform uint mask, flags;',
      'uniform float gain;',
      'out vec4 fragColor;',
      'void main() { fragColor = vec4(float(seed + frame), float(mask + flags), gain, 1.0); }',
    ].join('\n'),
  })
  const { material, uniformSizes, uniformTypes } = prog
  assert.equal(uniformTypes.frame, 'int')
  assert.equal(uniformTypes.flags, 'uint')
  // Every declarator of the statement rounds; an untyped one would keep 2.5 as-is.
  backend.setUniform(material, 'seed', 2.5, uniformSizes, uniformTypes)
  backend.setUniform(material, 'frame', 2.5, uniformSizes, uniformTypes)
  assert.equal(material.uniforms.seed.value, 3)
  assert.equal(material.uniforms.frame.value, 3)
  backend.setUniform(material, 'mask', -1, uniformSizes, uniformTypes)
  backend.setUniform(material, 'flags', 4.5, uniformSizes, uniformTypes)
  assert.equal(material.uniforms.mask.value, 4294967295)
  assert.equal(material.uniforms.flags.value, 5)
  // The float in the same program still passes through the comma-aware scan unchanged.
  backend.setUniform(material, 'gain', 2.5, uniformSizes, uniformTypes)
  assert.equal(material.uniforms.gain.value, 2.5)
})

test('coerceDiscreteInt canonicalizes the -0.5 tie and small-negative truncation to +0', () => {
  // Math.round(-0.5) is -0 and (-0.9 | 0) is -0: both must leave the coercion as +0 so a
  // signed zero never reaches the int/uint upload path, and unsigned must accept them
  // instead of reporting a negative value.
  assert.equal(Object.is(resources.coerceDiscreteInt(-0.5), 0), true)
  assert.equal(Object.is(resources.coerceDiscreteInt(-0.5, { unsigned: true }), 0), true)
  assert.equal(resources.coerceDiscreteInt(0.5), 1)
  assert.equal(Object.is(resources.coerceDiscreteInt(-0.9, { truncate: true }), 0), true)
  assert.equal(Object.is(resources.coerceDiscreteInt(-0.9, { truncate: true, unsigned: true }), 0), true)
  // The upload path agrees with the validator on the same inputs.
  assert.equal(Object.is(resources.roundDiscreteIntForUpload(-0.5), 0), true)
  assert.equal(Object.is(resources.roundDiscreteIntForUpload(-0.9, { truncate: true }), 0), true)
})
