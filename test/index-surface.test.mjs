import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// Public-surface coverage for src/index.js: the module is the package's import
// entry (bundlers and consumers resolve `noisemaker-for-threejs` to it), so a
// wrong re-export target or a dropped export breaks every consumer at import
// time. `three` and the published engine bundle are not installed in a plain
// Node checkout, so both resolve to in-memory stubs; the entry source is
// unmodified and every named export is checked against the module it must
// come from.
const THREE_STUB = `
export const ColorManagement = { enabled: true }
export const RGBAFormat = 1023
export const NearestFilter = 1003
export const LinearFilter = 1006
export const LinearMipmapLinearFilter = 1008
export const ClampToEdgeWrapping = 1001
export const LinearSRGBColorSpace = 'srgb-linear'
export const NoColorSpace = ''
export const UnsignedByteType = 1009
export const HalfFloatType = 1016
export const FloatType = 1015
export const GLSL3 = '300 es'
export const AddEquation = 100
export const BackSide = 1
export const FrontSide = 0
export const DoubleSide = 2
export const CustomBlending = 5
export const NoBlending = 0
export const LessDepth = 3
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
export class WebGLRenderTarget {
  constructor (width, height) { this.width = width; this.height = height; this.texture = {} }
  setSize () {}
  dispose () {}
}
export class BufferGeometry { constructor () { this.attributes = {} } setAttribute () {} dispose () {} }
export class BufferAttribute { constructor () {} }
export class Sphere { constructor () {} }
export class Vector3 { constructor () {} }
export class Vector4 { constructor () {} }
export class Scene { constructor () { this.children = [] } add (object) { this.children.push(object) } }
export class Camera { constructor () {} }
export class Mesh { constructor () {} }
export class Points extends Mesh {}
export class RawShaderMaterial { constructor (options) { Object.assign(this, options || {}) } dispose () {} }
export class Texture { constructor () { this.uuid = 'texture-' + (Texture.count = (Texture.count || 0) + 1) } }
export class DataTexture extends Texture {}
export class Color { constructor () {} }
export class WebGLRenderer {
  constructor (options) { this.canvas = options && options.canvas }
  getContext () { return {} }
  setPixelRatio () {}
  setSize () {}
  getRenderTarget () { return null }
  setRenderTarget () {}
  render () {}
  clear () {}
  setClearColor () {}
}
`

const ENGINE_STUB = `
export class Backend { constructor () { this.textures = new Map() } }
export class FrameExportQueue {}
export class WebGL2Backend {}
export class Pipeline { constructor () { this.backend = null } async init () {} }
export function compileGraph () {}
export function createPipeline () {}
export function extractEffectNamesFromDsl () { return [] }
export async function compileDsl () { throw new Error('stub: compileDsl is not exercised here') }
export function registerPortableEffectInstance () {}
export function bootCore () {}
export function registerEffectInstance () {}
export function finalizeEnums () {}
export function registerPortableEffect () {}
`

registerHooks({
  resolve (specifier, context, nextResolve) {
    if (specifier === 'three') return { url: 'data:text/javascript,' + encodeURIComponent(THREE_STUB), shortCircuit: true }
    if (specifier.endsWith('/engine-browser.js')) return { url: 'data:text/javascript,' + encodeURIComponent(ENGINE_STUB), shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const entry = await import('../src/index.js')
const { readFileSync, existsSync, lstatSync } = await import('node:fs')
const { fileURLToPath } = await import('node:url')
const INDEX_URL = new URL('../src/index.js', import.meta.url)
const SRC_DIR = fileURLToPath(new URL('../src/', import.meta.url))
const SOURCE = readFileSync(INDEX_URL, 'utf8')

// Every `export { A, B } from './x.js'` as { names, from }. A target that does
// not exist, a bare or extensionless specifier, or a name the target does not
// declare all break the package at import time, so they are read from source
// rather than inferred from the runtime namespace (which needs both `three`
// and the vendored engine stub-resolved to exist at all).
const RE_EXPORTS = [...SOURCE.matchAll(/^export\s*\{([^}]*)\}\s*from\s*'([^']+)'\s*$/gm)]
  .map(([, list, from]) => ({ names: list.split(',').map((name) => name.trim()).filter(Boolean), from }))

// The names a module declares: top-level class/function/const/let/var exports,
// destructured `export const { A, B } = x` (engine-browser.js re-exports its
// engine namespace that way — measured: a naive scan reports compileGraph as
// missing), and its own `export { ... }` lists.
function declaredNames (file) {
  const text = readFileSync(file, 'utf8')
  const names = new Set()
  for (const match of text.matchAll(/^export\s+(?:async\s+)?(?:class|function\*?|const|let|var)\s+([A-Za-z0-9_$]+)/gm)) names.add(match[1])
  for (const match of text.matchAll(/^export\s+(?:const|let|var)\s*\{([^}]*)\}\s*=/gm)) {
    for (const part of match[1].split(',')) {
      // `a` or `a: b` in a destructuring pattern; the bound (exported) name is
      // the target, `a: b` exports b as a.
      const alias = part.trim().split(':').pop()
      if (alias && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(alias.trim())) names.add(alias.trim())
    }
  }
  for (const match of text.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of match[1].split(',')) {
      const alias = part.trim().split(/\s+as\s+/).pop()
      if (alias) names.add(alias.trim())
    }
  }
  return names
}

test('entry exports the documented public surface and nothing else', () => {
  assert.deepEqual(
    Object.keys(entry).sort(),
    ['NoisemakerCanvas', 'NoisemakerPass', 'NoisemakerTexture', 'ThreeBackend', 'VERSION', 'compileGraph', 'createThreePipeline'],
  )
})

test('each named export is the same binding as its source module', async () => {
  const canvas = await import('../src/integration/canvas.js')
  const texture = await import('../src/integration/texture.js')
  const pass = await import('../src/integration/pass.js')
  const backend = await import('../src/backend/three-backend.js')
  const pipeline = await import('../src/runtime/create-three-pipeline.js')
  const engine = await import('../src/engine-browser.js')
  assert.equal(entry.NoisemakerCanvas, canvas.NoisemakerCanvas)
  assert.equal(entry.NoisemakerTexture, texture.NoisemakerTexture)
  assert.equal(entry.NoisemakerPass, pass.NoisemakerPass)
  assert.equal(entry.ThreeBackend, backend.ThreeBackend)
  assert.equal(entry.createThreePipeline, pipeline.createThreePipeline)
  assert.equal(entry.compileGraph, engine.compileGraph)
})

test('VERSION is a plain dotted release string', () => {
  assert.equal(typeof entry.VERSION, 'string')
  assert.match(entry.VERSION, /^\d+\.\d+\.\d+$/)
})

// package.json `version` is the release of record; an entry VERSION that drifts
// from it makes consumers report a version the published package does not have.
test('VERSION matches package.json', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(entry.VERSION, pkg.version)
})

// The entry is the package's import surface for browsers serving the repo
// root, so every target must be a real regular file below src/ with an
// explicit .js extension. `new URL(specifier)` alone accepts anything: measured,
// it accepts './integration/nope.js', a file that does not exist.
test('every re-export target is an existing regular .js file below src/', () => {
  assert.ok(RE_EXPORTS.length, 'no re-export lines parsed from src/index.js')
  for (const { from } of RE_EXPORTS) {
    assert.match(from, /^\.\.?(\/[^/]+)+\.js$/, `specifier must be relative with a .js extension: ${from}`)
    assert.ok(from.startsWith('./'), `specifier must stay below src/: ${from}`)
    const target = fileURLToPath(new URL(from, INDEX_URL))
    assert.ok(target.startsWith(SRC_DIR), `target escapes src/: ${from}`)
    assert.ok(existsSync(target), `re-export target does not exist: ${from}`)
    assert.ok(lstatSync(target).isFile(), `re-export target is not a regular file: ${from}`)
  }
})

// A rename inside a target module leaves the entry re-exporting a name that no
// longer exists; ES modules make that a link-time error for every consumer.
test('every re-exported name is declared by its target module', () => {
  for (const { names, from } of RE_EXPORTS) {
    const declared = declaredNames(fileURLToPath(new URL(from, INDEX_URL)))
    for (const name of names) assert.ok(declared.has(name), `${from} does not export ${name}`)
  }
})

// One name exported from two targets is a duplicate-export link error, and an
// undeclared name cannot be re-exported at all.
test('re-exported names are unique and syntactically valid', () => {
  const seen = new Map()
  for (const { names } of RE_EXPORTS) {
    for (const name of names) {
      assert.match(name, /^[A-Za-z_$][A-Za-z0-9_$]*$/, `not an identifier: ${name}`)
      assert.ok(!seen.has(name), `${name} is re-exported twice (also from ${seen.get(name)})`)
      seen.set(name, name)
    }
  }
  assert.ok(seen.size >= 6, `expected the documented exports, parsed ${seen.size}`)
})

// The runtime namespace is the contract; the parsed source must agree with it,
// so a new export cannot ship through the source parse unasserted.
test('parsed re-export names match the runtime namespace', () => {
  const parsed = new Set(RE_EXPORTS.flatMap(({ names }) => names))
  for (const name of Object.keys(entry)) {
    if (name === 'VERSION') continue
    assert.ok(parsed.has(name), `${name} is exported at runtime but not parsed from source`)
  }
  for (const name of parsed) assert.ok(name in entry, `${name} is re-exported but missing at runtime`)
})

// An empty or declarative-export entry still imports cleanly, so the surface
// itself must be non-empty: an entry trimmed to comments would pass every
// check above while shipping nothing.
test('the entry declares the documented export lines', () => {
  const lines = SOURCE.split(/\r?\n/).filter((line) => /^export\b/.test(line))
  assert.equal(lines.length, 7)
  assert.ok(lines.some((line) => /^export const VERSION = '\d+\.\d+\.\d+'$/.test(line)), 'VERSION must be a literal const')
  assert.doesNotMatch(SOURCE, /^export \*/m, 'a star re-export would make the surface unauditable')
})
