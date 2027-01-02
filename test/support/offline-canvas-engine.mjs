// test/support/offline-canvas-engine.mjs
//
// Offline boot for suites that drive NoisemakerCanvas end to end. A plain checkout has neither
// `three` (an npm peer dependency) nor vendor/noisemaker/ (git-ignored, fetched by
// vendor/fetch.sh), so a static import of src/integration/canvas.js dies with
// ERR_MODULE_NOT_FOUND before a single assertion runs. Both are supplied here instead:
//
//   * `three` -> an inert class surface. The suites inject their own renderer stub, so three is
//     only ever used as data types (material/render-target/geometry objects), never to draw.
//   * vendor/noisemaker/ -> the committed export-kit bundle, which is the same published engine
//     and carries every effect's GLSL inline.
//
// The mapping is applied in two places because the engine reaches its files two ways: static /
// dynamic `import()` (the core ESM and each effect mini-bundle) and `fetch()` (the effect
// manifest). A resolve hook alone would leave the manifest 404ing, and a fetch shim alone would
// leave every mini-bundle as ERR_MODULE_NOT_FOUND; compileGraph then sees no registered effect
// and a valid program fails with ERR_COMPILATION_FAILED.
import { readFileSync, existsSync } from 'node:fs'
import { findPackageJSON, registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const VENDOR = new URL('../../vendor/noisemaker/', import.meta.url)
const VENDOR_HREF = VENDOR.href
const KIT = new URL('../../export-kit/engine/', import.meta.url).href

// The fetch cache is git-ignored, so a plain checkout only has the committed kit. The
// cache marker is `stable-source-inputs.json`: vendor/fetch.sh writes it with the rest of
// the reviewed inputs. When it is present the cache is authoritative — every module is
// loaded from its real path, so a test that compares two engine locations really compares
// two files. Remapping is only a fallback for checkouts without the cache.
const CACHE = existsSync(fileURLToPath(new URL('stable-source-inputs.json', VENDOR)))

const ENGINE = CACHE ? VENDOR_HREF : KIT
const CORE = CACHE
  ? new URL('noisemaker-shaders-core.esm.js', ENGINE).href
  : new URL('noisemaker-shaders-core.esm.min.js', KIT).href

// vendor/noisemaker/noisemaker-shaders-core.esm.js -> export-kit/engine/....esm.min.js
function toKit (url) {
  if (!url.startsWith(VENDOR_HREF)) return url
  return KIT + url
    .slice(VENDOR_HREF.length)
    .replace(/^noisemaker-shaders-core\.esm\.js$/, 'noisemaker-shaders-core.esm.min.js')
}

// Only this checkout's own (missing) cache is redirected. A path that merely contains
// '/vendor/noisemaker/' — a fixture, a temp copy, an absolute URL of a real fetched file —
// is left alone, so two engine locations never collapse onto one module instance.
function mapsToKit (url) {
  return !CACHE && url.startsWith(VENDOR_HREF)
}

// `three` is an npm peer dependency and a zero-dependency checkout has no node_modules, so the
// integration sources cannot be imported at all. Substituting an inert class surface is a
// fallback for that case ONLY: when a real installation is resolvable from here, the hook must
// stay out of the way so the suites exercise the installed package instead of a stub.
//
// The presence probe must NOT go through the import resolver. The hook below implements the
// bare 'three' substitution, so after bootEngine() `import.meta.resolve('three')` answers with
// the stub URL: a resolver-based probe reports a phantom installation, and a test comparing two
// such probes only compares two stubbed answers. `findPackageJSON` walks node_modules on disk
// and never consults module hooks, so it reports the installation itself. (Node without that
// export cannot claim an installation — fail closed to the stub.)
export const THREE_PRESENT = (() => {
  try {
    return typeof findPackageJSON === 'function' &&
      Boolean(findPackageJSON('three', import.meta.url))
  } catch {
    return false
  }
})()

// The hook's whole decision, factored out so a test can pin it without booting the engine.
// Only the BARE 'three' specifier is ever substituted, and only when no installation resolves.
export function stubsThree (specifier, present = THREE_PRESENT) {
  return specifier === 'three' && !present
}

const THREE_STUB = `
export class Color { constructor () {} }
export class Vector2 { constructor (x = 0, y = 0) { this.x = x; this.y = y } }
export class Vector3 { constructor (x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z } }
export class Vector4 { constructor () {} }
export class Matrix4 { constructor () {} }
export class Quaternion { constructor () {} }
export class Euler { constructor () {} }
export class Box3 { constructor () {} }
export class Sphere { constructor (center = new Vector3(), radius = 0) { this.center = center; this.radius = radius } }
export class Object3D { constructor () { this.children = [] } add (object) { this.children.push(object) } remove () {} }
export class BufferAttribute {
  constructor (array, itemSize = 1) { this.array = array; this.itemSize = itemSize; this.count = Math.floor(array.length / itemSize) }
}
export class BufferGeometry {
  constructor () { this.attributes = {}; this.boundingSphere = null }
  setAttribute (name, attribute) { this.attributes[name] = attribute; return this }
  getAttribute (name) { return this.attributes[name] }
  setIndex () { return this }
  dispose () {}
}
export class PlaneGeometry extends BufferGeometry {}
export class Scene extends Object3D {}
export class Camera extends Object3D { updateMatrixWorld () {} }
export class Mesh extends Object3D {
  constructor (geometry, material) { super(); this.geometry = geometry; this.material = material; this.frustumCulled = true }
}
export class Points extends Mesh {}
export class Material { constructor (options) { Object.assign(this, options || {}) } dispose () {} }
export class ShaderMaterial extends Material {}
export class RawShaderMaterial extends Material {}
export class Texture {
  constructor () { this.mipmaps = []; this.colorSpace = ''; this.needsUpdate = false; this.generateMipmaps = true }
  dispose () {}
}
export class DataTexture extends Texture { constructor (data) { super(); this.image = { data } } }
export class WebGLRenderTarget extends Texture {
  constructor (width, height, options) {
    super(); this.width = width; this.height = height; this.options = options
    this.texture = new Texture(); this.textures = [this.texture]; this.depthBuffer = true; this.stencilBuffer = false
  }
  setSize (width, height) { this.width = width; this.height = height }
}
export class WebGLRenderer {
  constructor () { this.properties = { get: () => ({}) }; this.autoClear = true }
  setPixelRatio () {}
  setSize () {}
  setRenderTarget () {}
  getRenderTarget () { return null }
  getContext () { return null }
  dispose () {}
}
export const ColorManagement = { enabled: true }
export const GLSL3 = '300 es'
export const AddEquation = 100
export const CustomBlending = 1
export const NoBlending = 0
export const ZeroFactor = 200
export const OneFactor = 201
export const SrcColorFactor = 202
export const OneMinusSrcColorFactor = 203
export const SrcAlphaFactor = 204
export const OneMinusSrcAlphaFactor = 205
export const DstAlphaFactor = 206
export const OneMinusDstAlphaFactor = 207
export const DstColorFactor = 208
export const OneMinusDstColorFactor = 209
export const FrontSide = 0
export const BackSide = 1
export const DoubleSide = 2
export const LessDepth = 3
export const NearestFilter = 1003
export const LinearFilter = 1006
export const LinearMipmapLinearFilter = 1008
export const ClampToEdgeWrapping = 1001
export const RGBAFormat = 1023
export const NoColorSpace = ''
export const SRGBColorSpace = 'srgb'
export const LinearSRGBColorSpace = 'srgb-linear'
export const HalfFloatType = 1016
export const FloatType = 1015
export const UnsignedByteType = 1009
`

const stub = (source) => 'data:text/javascript,' + encodeURIComponent(source)

// The engine bundle registers custom elements while its module body evaluates.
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

if (!existsSync(fileURLToPath(CORE))) {
  throw new Error(`committed export-kit engine missing at ${CORE}`)
}

let _booted = null

/**
 * Install the resolve hook and the fetch shim, then evaluate the engine and register every
 * export-kit effect mini-bundle, exactly as vendor/engine.mjs does for a fetched checkout.
 * Idempotent: the registry is process-global.
 */
export async function bootEngine () {
  if (_booted) return _booted

  globalThis.fetch = async (url) => {
    const target = String(url)
    const path = fileURLToPath(mapsToKit(target) ? toKit(target) : target)
    try {
      const data = readFileSync(path, 'utf8')
      return { ok: true, status: 200, json: async () => JSON.parse(data), text: async () => data }
    } catch {
      return { ok: false, status: 404, json: async () => null, text: async () => '' }
    }
  }

  registerHooks({
    resolve (specifier, context, nextResolve) {
      if (stubsThree(specifier)) return { url: stub(THREE_STUB), shortCircuit: true }
      // Relative specifiers ('../vendor/noisemaker/effects/synth/noise.js') must be resolved
      // against their importer before the mapping applies; absolute file URLs pass through
      // unless they point at this checkout's own missing cache.
      if (specifier.includes('/vendor/noisemaker/')) {
        const absolute = new URL(specifier, context.parentURL).href
        if (mapsToKit(absolute)) return { url: toKit(absolute), shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })

  const core = await import(CORE)
  const { bootCore, registerEffectInstance, finalizeEnums } = await import(
    '../../src/effects/register-effect.js'
  )
  await bootCore(core)

  const manifestBase = new URL('effects/', ENGINE)
  const manifest = JSON.parse(
    readFileSync(fileURLToPath(new URL('manifest.json', manifestBase)), 'utf8'),
  )
  const allChoices = {}
  for (const id of Object.keys(manifest)) {
    const [ns, eff] = id.split('/')
    let mod
    try {
      mod = await import(new URL(`${ns}/${eff}.js`, manifestBase).href)
    } catch (err) {
      process.stderr.write(`[offline-engine] skip ${id}: ${err?.message || err}\n`)
      continue
    }
    await registerEffectInstance(core, ns, eff, mod.default, allChoices)
  }
  await finalizeEnums(core, allChoices)

  _booted = { core, ...core }
  return _booted
}

// Exported so a test can prove a module URL it imports is NOT redirected by the hook
// above instead of trusting that a published/shipped comparison stays a real comparison.
export { KIT, CORE, CACHE, ENGINE, mapsToKit }
