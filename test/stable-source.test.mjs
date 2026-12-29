import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { bootEngine } from '../vendor/engine.mjs'
import { applyPatch } from '../vendor/build-stable-core.mjs'
import { bootCore, registerEffectInstance, finalizeEnums } from '../src/effects/register-effect.js'
import { routeOf } from '../parity/fixture-routing.mjs'

// The engine cache is gitignored and `bash vendor/fetch.sh` fills it. Booting at
// module scope would crash the whole file — including the patch checks below,
// which need no engine — so the engine-backed tests skip instead.
const engineSkip = existsSync(fileURLToPath(new URL('../vendor/noisemaker/noisemaker-shaders-core.esm.js', import.meta.url)))
  ? false
  : 'vendored engine missing — run `bash vendor/fetch.sh`'
const skip = engineSkip

let candidate, compileGraph, reference
if (!skip) {
  const engine = await bootEngine()
  candidate = engine.core
  compileGraph = engine.compileGraph
  reference = await import('../vendor/noisemaker/noisemaker-shaders-reference.esm.js')
  const manifest = JSON.parse(readFileSync(new URL('../vendor/noisemaker/effects/manifest.json', import.meta.url)))
  await bootCore(reference)
  const choices = {}
  for (const id of Object.keys(manifest)) {
    const [namespace, name] = id.split('/')
    const { default: instance } = await import(new URL(`../vendor/noisemaker/effects/${id}.js`, import.meta.url))
    await registerEffectInstance(reference, namespace, name, instance, choices)
  }
  await finalizeEnums(reference, choices)
}

const canonicalGraph = graph => {
  const { compiledAt, _isScene, sceneIR, sceneVolumeAtlasScopes, ...stable } = graph
  assert.ok(compiledAt > 0)
  if (_isScene !== undefined) assert.equal(_isScene, false)
  if (sceneIR !== undefined) assert.equal(sceneIR, null)
  if (sceneVolumeAtlasScopes !== undefined) assert.deepEqual(sceneVolumeAtlasScopes, {})
  const values = value => {
    // The published bundle minifies the validator's per-frame integer wrapper
    // helper (evaluate2); the derived stable source keeps its source name.
    if (typeof value === 'function') return { functionSource: value.toString().replace(/\bevaluate\d*\b/g, 'evaluate') }
    if (value instanceof Map) return { mapEntries: [...value].map(values) }
    if (Array.isArray(value)) return value.map(values)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, values(child)]))
    return value
  }
  return values(stable)
}

test('stable fixture graphs agree with the independent published compiler', { skip }, () => {
  const directory = new URL('../parity/programs/', import.meta.url)
  const retired = new Set(['bc.dsl', 'hs.dsl', 'colorspace.dsl'])
  for (const name of readdirSync(directory).filter(name => name.endsWith('.dsl') && !retired.has(name))) {
    const source = readFileSync(new URL(name, directory), 'utf8')
    // Routed fixtures (parity/fixture-routing.mjs): a migrated fixture compiles
    // each engine's own migrate() output. The legacy-edition, excluded and
    // refused fixtures do not compile at the pin; test/fixture-routing.test.mjs
    // checks them.
    const { lane } = routeOf(name.slice(0, -'.dsl'.length))
    if (lane === 'legacy' || lane === 'excluded' || lane === 'refusal') continue
    const own = core => lane === 'migrated' ? core.migrate(source).source : source
    assert.deepEqual(canonicalGraph(compileGraph(own(candidate))), canonicalGraph(reference.compileGraph(own(reference))), name)
  }
})

test('stable derivation preserves shared geometry and excludes experimental modules', { skip }, async () => {
  const { SURFACE } = await import('../vendor/noisemaker/stability.mjs')
  const inputs = JSON.parse(readFileSync(new URL('../vendor/noisemaker/stable-source-inputs.json', import.meta.url)))
  for (const path of Object.keys(SURFACE.modules)) assert.ok(!inputs.inputs[`shaders/src/${path}`], path)
  assert.ok(inputs.inputs['shaders/src/geometry/geometry.js'])
  for (const [path, record] of Object.entries(inputs.inputs)) {
    const bytes = readFileSync(new URL(`../vendor/noisemaker/stable-source/${path}`, import.meta.url))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), record.outputSha256, path)
  }
  const { Geometry } = await import('../vendor/noisemaker/stable-source/shaders/src/geometry/geometry.js')
  const geometry = new Geometry({
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
    indices: new Uint32Array([2, 0, 1]),
  })
  const packed = geometry.toPackedTextures(2, 2)
  assert.deepEqual(Array.from(packed.positionData), [0, 1, 0, 1, 0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 0])
})

test('experimental grammar exists in the reference but is absent from the stable compiler', { skip }, () => {
  const source = 'search synth\nnoise(1, scaleX: 2).write(o0)'
  assert.doesNotThrow(() => reference.compileGraph(source))
  assert.throws(() => compileGraph(source), /Cannot mix positional and keyword/)
  assert.ok('isScene' in reference.CanvasRenderer.prototype)
  assert.ok(!('isScene' in candidate.CanvasRenderer.prototype))
})

test('array bindings unparse with the published precision and literal forms', { skip }, () => {
  const source = 'search synth\nlet values = [0.123456789012345, 1 / 7, #804020, true]\nnoise().write(o0)'
  assert.equal(candidate.unparse(candidate.compile(source)), reference.unparse(reference.compile(source)))
})

test('depth attachment preserves the framebuffer selected by its caller', { skip }, () => {
  const probe = Backend => {
    const target = { name: 'draw-target' }
    let bound = target
    const gl = {
      FRAMEBUFFER: 1, FRAMEBUFFER_BINDING: 2, FRAMEBUFFER_COMPLETE: 3,
      RENDERBUFFER: 4, DEPTH_COMPONENT24: 5, DEPTH_ATTACHMENT: 6,
      getParameter: () => bound, createRenderbuffer: () => ({}),
      bindRenderbuffer() {}, renderbufferStorage() {}, framebufferRenderbuffer() {},
      checkFramebufferStatus: () => 3,
      bindFramebuffer: (_, value) => { bound = value },
    }
    Backend.prototype.ensureDepthBuffer.call({ gl, depthBuffers: new Map() }, target, 8, 8)
    return bound === target
  }
  assert.equal(probe(reference.WebGL2Backend), true)
  assert.equal(probe(candidate.WebGL2Backend), true)
})

test('single-channel readback expands and flips rows like the published backend', { skip }, () => {
  const probe = (Backend, float) => {
    const calls = []
    const gl = {
      FRAMEBUFFER: 1, FRAMEBUFFER_COMPLETE: 2, COLOR_ATTACHMENT0: 3, TEXTURE_2D: 4,
      RED: 5, RGBA: 6, FLOAT: 7, HALF_FLOAT: 8, UNSIGNED_BYTE: 9,
      createFramebuffer: () => ({}), bindFramebuffer() {}, framebufferTexture2D() {}, deleteFramebuffer() {},
      checkFramebufferStatus: () => 2,
      readPixels: (x, y, w, h, format, type, buffer) => {
        calls.push({ format, type, length: buffer.length })
        buffer.set(float ? [0.5, 1] : [128, 255])
      },
    }
    const textures = new Map([['depth', { handle: {}, width: 1, height: 2, glFormat: { format: gl.RED, type: float ? gl.FLOAT : gl.UNSIGNED_BYTE } }]])
    return { calls, pixels: Array.from(Backend.prototype.readPixels.call({ gl, textures }, 'depth').data) }
  }
  for (const float of [false, true]) {
    const expected = probe(reference.WebGL2Backend, float)
    assert.deepEqual(expected.pixels, [255, 255, 255, 255, 128, 128, 128, 255])
    assert.deepEqual(probe(candidate.WebGL2Backend, float), expected)
  }
})

test('stable-source patches fail on changed context or incorrect lengths', () => {
  const patch = '--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n a\n-b\n+c\n \n'
  assert.equal(applyPatch('a\nb\n\n', patch), 'a\nc\n\n')
  assert.throws(() => applyPatch('a\nx\n\n', patch), /context mismatch/)
  assert.throws(() => applyPatch('a\nb\n\n', patch.replace('+1,3', '+1,4')), /length mismatch/)
})

// git's own range forms: `-0,0` marks a range that starts before the first
// line, and a count-less header (`+3,2`, `-1`) means exactly one line. A patch
// header may also carry the `function context` tail.
test('stable-source patches apply git range forms and offset hunks', () => {
  const create = '--- a/x\n+++ b/x\n@@ -0,0 +1,2 @@\n+a\n+b\n'
  assert.equal(applyPatch('', create), 'a\nb\n')
  const insert = '--- a/x\n+++ b/x\n@@ -3 +3,2 @@ last-line\n c\n+d\n'
  assert.equal(applyPatch('a\nb\nc\n', insert), 'a\nb\nc\nd\n')
  const deleteAll = '--- a/x\n+++ b/x\n@@ -1 +0,0 @@\n-x\n'
  assert.equal(applyPatch('x\n', deleteAll), '')
})

// Two accepted patches must not silently disagree: an out-of-order hunk (it
// would interleave with the previous one) is refused, and a later hunk keeps
// the text the earlier one emitted instead of re-reading the original.
test('stable-source patches refuse out-of-order hunks and chain ordered ones', () => {
  const backwards = '--- a/x\n+++ b/x\n@@ -3 +3 @@\n-c\n+C\n@@ -1 +1 @@\n-a\n+A\n'
  assert.throws(() => applyPatch('a\nb\nc\n', backwards), /Overlapping/)
  // The two hunks git emits for `a b c` -> `A new c B`, in order.
  const chained = '--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-a\n-b\n+A\n+new\n@@ -3,0 +4 @@ c\n+B\n'
  assert.equal(applyPatch('a\nb\nc\n', chained), 'A\nnew\nc\nB\n')
})

// A hunk that claims more context than the source holds fails on the context
// read, and a missing/invalid header is reported, never applied to the tail.
test('stable-source patches reject a hunk past the end of the source', () => {
  const past = '--- a/x\n+++ b/x\n@@ -4,3 +4,3 @@\n c\n-d\n+D\n e\n'
  assert.throws(() => applyPatch('a\nb\nc\n', past), /context mismatch/)
  assert.throws(() => applyPatch('a\nb\n', '--- a/x\n+++ b/x\n@@ nonsense @@\n a\n'), /Invalid stable-core patch header/)
  assert.throws(() => applyPatch('a\nb\n', '--- a/x\n+++ b/x\n 1\n'), /no hunks/)
})

// `slice` returns nothing for a start beyond the last line, so the hunk body
// used to land past the tail and drop the text in between. A pure insertion
// one line past the end is the real git append form and must still apply.
test('stable-source patches refuse a hunk that starts past the end of the source', () => {
  const beyond = '--- a/x\n+++ b/x\n@@ -9,0 +10,2 @@\n+d\n+e\n'
  assert.throws(() => applyPatch('a\nb\nc\n', beyond), /past the end of the source/)
  // `-2,3` cannot fit either: the start is inside the file, the length is not.
  const overlong = '--- a/x\n+++ b/x\n@@ -2,3 +2,3 @@\n b\n-c\n+C\n'
  assert.throws(() => applyPatch('a\nb\n', overlong), /context mismatch/)
  const append = '--- a/x\n+++ b/x\n@@ -3,0 +4,2 @@ c\n+d\n+e\n'
  assert.equal(applyPatch('a\nb\nc\n', append), 'a\nb\nc\nd\ne\n')
})

test('stable-source patch lines that cut a line terminator are refused', () => {
  const mixed = '--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n a\n b\n-c\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n'
  assert.throws(() => applyPatch('a\nb\nc', mixed), /Unsupported stable-core patch line terminator/)
})

