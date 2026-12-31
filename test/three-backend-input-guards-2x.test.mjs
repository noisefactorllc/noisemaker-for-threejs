import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// Guards in src/backend/three-backend.js for malformed/absent pass input. `three` and the
// published engine bundle are absent offline, so both are replaced by minimal in-memory
// stubs; the backend source itself is unmodified and its own guards are what is asserted.
const THREE_STUB = `
export const UnsignedByteType = 1009
export const HalfFloatType = 1016
export const FloatType = 1015
export const RGBAFormat = 1023
export const NearestFilter = 1003
export const LinearFilter = 1006
export const LinearMipmapLinearFilter = 1008
export const ClampToEdgeWrapping = 1001
export const NoColorSpace = ''
export const NoBlending = 0
export const CustomBlending = 5
export const AddEquation = 100
export const ZeroFactor = 200
export const OneFactor = 201
export const SrcColorFactor = 202
export const OneMinusSrcColorFactor = 203
export const DstColorFactor = 204
export const OneMinusDstColorFactor = 205
export const SrcAlphaFactor = 206
export const OneMinusSrcAlphaFactor = 207
export const DstAlphaFactor = 208
export const OneMinusDstAlphaFactor = 209
export const GLSL3 = '300 es'
export const ColorManagement = { enabled: true }
export class Vector3 { constructor (x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z } }
export class Vector4 { constructor () { this.x = 0; this.y = 0; this.z = 0; this.w = 0 } set (x, y, z, w) { Object.assign(this, { x, y, z, w }); return this } }
export class Color { constructor () { this.r = 0; this.g = 0; this.b = 0 } }
export class Sphere { constructor (center, radius) { this.center = center; this.radius = radius } }
export class BufferAttribute { constructor (array, itemSize) { this.array = array; this.itemSize = itemSize } }
export class BufferGeometry {
  constructor () { this.attributes = {} }
  setAttribute (name, attribute) { this.attributes[name] = attribute }
}
export class Texture { constructor () { this.mipmaps = [] } }
export class DataTexture extends Texture { constructor () { super() } }
export class WebGLRenderTarget extends Texture {
  constructor (width, height) {
    super()
    this.width = width
    this.height = height
    this.texture = new Texture()
    this.texture.isTexture = true
    this.disposed = false
  }
  dispose () { this.disposed = true }
}
export class RawShaderMaterial { constructor (options = {}) { this.uniforms = options.uniforms || {}; Object.assign(this, options) } }
export class Mesh { constructor (geometry, material) { this.geometry = geometry; this.material = material } }
export class Points extends Mesh {}
export class Scene {
  constructor () { this.children = [] }
  add (child) { this.children.push(child) }
  clear () { this.children = [] }
}
export class Camera {}
`

const ENGINE_STUB = `
export class Backend {
  constructor () {
    this.textures = new Map()
    this.programs = new Map()
    this.capabilities = {}
  }
}
export class WebGL2Backend extends Backend {}
export class FrameExportQueue {}
`

registerHooks({
  resolve (specifier, context, nextResolve) {
    for (const [name, source] of [['three', THREE_STUB], ['/engine-browser.js', ENGINE_STUB]]) {
      if (specifier === name || specifier.endsWith(name)) {
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
      }
    }
    return nextResolve(specifier, context)
  },
})

const { ThreeBackend } = await import('../src/backend/three-backend.js')

function makeRenderer () {
  const gl = {
    getParameter () { return 0 },
    getError () { return 0 },
    deleteTexture () {},
    deleteBuffer () {},
    deleteRenderbuffer () {},
  }
  return {
    getContext () { return gl },
    properties: { get () { return {} } },
    getRenderTarget () { return null },
    setRenderTarget () {},
    getClearColor (target) { return target },
    getClearAlpha () { return 1 },
    setClearColor () {},
    clear () {},
    compile () {},
    render () {},
    resetState () {},
    dispose () {},
  }
}

function makeBackend () {
  return new ThreeBackend(makeRenderer())
}

test('createTexture falls back to 1x1 for a missing or non-object spec', () => {
  const backend = makeBackend()
  for (const spec of [undefined, null, 'surface', 42, true]) {
    const info = backend.createTexture(`tex_${String(spec)}`, spec)
    assert.deepEqual([info.width, info.height], [1, 1], `spec ${String(spec)}`)
    assert.deepEqual([info.target.width, info.target.height], [1, 1], `spec ${String(spec)}: target`)
    assert.equal(info.mipmaps, false)
    assert.equal(backend.textures.get(`tex_${String(spec)}`), info)
  }
  const reused = backend.createTexture('tex_null', { width: 8, height: 4 })
  assert.deepEqual([reused.width, reused.height], [8, 4], 'a valid spec after a bad one still sizes')
})

test('createTexture keeps sanitizing unusable dimensions on a supplied spec', () => {
  const backend = makeBackend()
  for (const spec of [{ width: 0, height: 0 }, { width: NaN, height: -8 }, { width: '64', height: 32 }]) {
    const info = backend.createTexture('guarded', spec)
    assert.ok(Number.isInteger(info.width) && info.width >= 1, JSON.stringify(spec))
    assert.ok(Number.isInteger(info.height) && info.height >= 1, JSON.stringify(spec))
  }
})

test('generateMipmaps ignores a non-array texture list instead of throwing', () => {
  const backend = makeBackend()
  for (const ids of [undefined, null, 'global_out', { 0: 'global_out' }, 7]) {
    assert.doesNotThrow(() => backend.generateMipmaps(ids), String(ids))
  }
  assert.doesNotThrow(() => backend.generateMipmaps([]))
})

test('surface lookups tolerate an absent state object', () => {
  const backend = makeBackend()
  assert.equal(backend.resolveInputTexture('global_missing', undefined), null)
  assert.equal(backend.resolveInputTexture('global_missing', {}), null)
  assert.equal(backend.resolveMeshTexInfo('global_missing', undefined), null)
  assert.equal(backend.resolveInputTexture('plain_missing', undefined), null)
})

test('resolveMeshTexInfo rejects non-string ids without throwing', () => {
  const backend = makeBackend()
  const meshTex = { texture: null, width: 16, height: 8 }
  backend.textures.set('global_mesh0_positions', meshTex)
  for (const id of [null, undefined, 42, {}, []]) {
    assert.equal(backend.resolveMeshTexInfo(id, {}), null, String(id))
  }
  assert.equal(backend.resolveMeshTexInfo('global_mesh0_positions', undefined), meshTex)
})

test('UBO packing of an absent uniform set writes zeros, not a throw', () => {
  const backend = makeBackend()
  const layout = [
    { name: 'width', slot: 0, components: 'x', type: 'float' },
    { name: 'resolution', slot: 0, components: 'yz', type: 'float' },
  ]
  for (const uniforms of [undefined, null]) {
    const bytes = backend.packUniformsWithLayout(uniforms, layout)
    assert.equal(bytes.length, 16, `layout bytes for ${uniforms}`)
    assert.deepEqual(Array.from(bytes), new Array(16).fill(0), `zeros for ${uniforms}`)
  }
  const byteLayout = [{ name: 'width', offset: 0, components: 1, type: 'float' }]
  for (const uniforms of [undefined, null]) {
    const bytes = backend.packUniformsWithByteLayout(uniforms, byteLayout)
    assert.equal(bytes.length, 16, `byte bytes for ${uniforms}`)
    assert.deepEqual(Array.from(bytes), new Array(16).fill(0), `byte zeros for ${uniforms}`)
  }
  // A real value still lands in the slot when uniforms are supplied: `width` aliases
  // resolution[0] and `resolution` fills y/z, so slot 0 reads [640, 640, 480, 0].
  const written = backend.packUniformsWithLayout({ resolution: [640, 480] }, layout)
  const view = new DataView(written.buffer, written.byteOffset, written.byteLength)
  assert.deepEqual(
    [view.getFloat32(0, true), view.getFloat32(4, true), view.getFloat32(8, true), view.getFloat32(12, true)],
    [640, 640, 480, 0]
  )
  // An explicit `width` wins over the resolution fallback, and resolution fills y/z alone.
  const fixed = backend.packUniformsWithLayout({ width: 640, resolution: [1, 480] }, layout)
  const fixedView = new DataView(fixed.buffer, fixed.byteOffset, fixed.byteLength)
  assert.deepEqual(
    [fixedView.getFloat32(0, true), fixedView.getFloat32(4, true), fixedView.getFloat32(8, true)],
    [640, 1, 480]
  )
})

test('output resolution tolerates an absent state object', () => {
  const backend = makeBackend()
  const info = backend.createTexture('global_out', { width: 4, height: 2 })
  assert.equal(backend.resolveOutputTarget({ outputs: { color: 'global_out' } }, undefined), info.target)
  assert.equal(backend.resolveOutputInfo('global_out', undefined), info)
  // A remap still wins when write surfaces are supplied.
  const remapped = backend.createTexture('global_alt', { width: 2, height: 2 })
  const state = { writeSurfaces: { out: 'global_alt' } }
  assert.equal(backend.resolveOutputTarget({ outputs: { color: 'global_out' } }, state), remapped.target)
  assert.equal(backend.resolveOutputInfo('global_out', state), remapped)
  // No output id at all resolves to "nothing" rather than throwing.
  assert.equal(backend.resolveOutputTarget({ outputs: {} }, undefined), null)
  assert.equal(backend.resolveOutputInfo(undefined, undefined), undefined)
})
