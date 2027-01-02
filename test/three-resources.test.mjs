import { test } from 'node:test'
import assert from 'node:assert'

// three-resources.js imports `three`, which is a peer/dev dependency and is absent in an
// offline checkout. Resolve the real package when installed; otherwise register an import
// hook that maps `three` to the inert stub so the production code paths are still
// exercised and these tests assert instead of skipping. Static `import` statements are
// hoisted above any registration, so the specifiers are loaded dynamically below.
const THREE = await (async () => {
  try {
    const { createRequire } = await import('node:module')
    createRequire(import.meta.url).resolve('three')
  } catch {
    const { registerHooks } = await import('node:module')
    const stub = new URL('./fixtures/three-stub/three.js', import.meta.url).href
    registerHooks({
      resolve (specifier, context, nextResolve) {
        if (specifier === 'three') return { url: stub, shortCircuit: true }
        return nextResolve(specifier, context)
      },
    })
  }
  return import('three')
})()

const {
  formatToType,
  fullscreenTriangle,
  stripVersion,
  parseUniformSizes,
  parseUniformTypes,
  stripShaderComments,
  DEFAULT_VERTEX_SHADER,
} = await import('../src/backend/three-resources.js')

test('formatToType maps noisemaker formats to three.js types', () => {
  assert.equal(formatToType('rgba16f'), THREE.HalfFloatType)
  assert.equal(formatToType('rgba32f'), THREE.FloatType)
  assert.equal(formatToType('r16f'), THREE.HalfFloatType)
  assert.equal(formatToType('r32f'), THREE.FloatType)
  // The reference resolves the WebGPU spellings since engine 1.0.262 (bloom declares
  // rgba16float, buddhabrot rgba32float); unknown and absent formats stay rgba8.
  assert.equal(formatToType('rgba8unorm'), THREE.UnsignedByteType)
  assert.equal(formatToType('rgba16float'), THREE.HalfFloatType)
  assert.equal(formatToType('rgba32float'), THREE.FloatType)
  assert.equal(formatToType('r16float'), THREE.HalfFloatType)
  assert.equal(formatToType('r32float'), THREE.FloatType)
  assert.equal(formatToType('bgra8'), THREE.UnsignedByteType)
  assert.equal(formatToType(undefined), THREE.UnsignedByteType)
})

test('fullscreenTriangle has 3 verts on position', () => {
  const g = fullscreenTriangle()
  const attr = g.getAttribute('position')
  assert.equal(attr.count, 3)
  assert.equal(attr.itemSize, 2)
})

test('stripVersion removes a leading #version line only', () => {
  const src = '#version 300 es\nprecision highp float;\nvoid main(){}'
  assert.equal(stripVersion(src), 'precision highp float;\nvoid main(){}')
  // No #version -> unchanged.
  assert.equal(stripVersion('void main(){}'), 'void main(){}')
})

test('DEFAULT_VERTEX_SHADER carries no #version line (three.js adds it)', () => {
  assert.ok(!DEFAULT_VERTEX_SHADER.includes('#version'))
  assert.ok(DEFAULT_VERTEX_SHADER.includes('position'))
  assert.ok(DEFAULT_VERTEX_SHADER.includes('v_texCoord'))
})

test('parseUniformSizes reads scalar/vector uniforms and skips arrays', () => {
  const src = 'uniform float a;\nuniform highp vec3 b ;\nuniform vec4 c [ 2 ] ;\nuniform mediump vec2 d [3];\nuniform sampler2D t;'
  assert.deepEqual(parseUniformSizes(src), { a: 1, b: 3 })
})

test('parseUniformSizes stays linear on long whitespace runs (js/polynomial-redos)', () => {
  const start = process.hrtime.bigint()
  parseUniformSizes('uniform float a' + ' '.repeat(200000) + 'x')
  parseUniformSizes('uniform float a' + ' '.repeat(200000) + '[3]' + ' '.repeat(200000) + 'x')
  const ms = Number(process.hrtime.bigint() - start) / 1e6
  assert.ok(ms < 1000, `whitespace run took ${ms}ms`)
})

test('parseUniformSizes stays linear on repeated unterminated `uniform <type> <name> [`', () => {
  // `[^\]]*` inside the optional array group let the group and the trailing `;` fight
  // over the same bracket body at every start offset: 128 KB of these prefixes took
  // ~2 s. The bracket body now excludes `[`, so growth is linear. The assertion is a
  // ratio plus an absolute cap, which holds regardless of machine speed.
  const src = (n) => 'uniform vec4 c ['.repeat(n)
  const time = (n) => {
    const start = process.hrtime.bigint()
    assert.deepEqual(parseUniformSizes(src(n)), {})
    return Number(process.hrtime.bigint() - start) / 1e6
  }
  time(2000) // warm up the JIT so the measurement is not dominated by first-call cost
  const large = time(32000) // 512 KB; quadratic behaviour put 128 KB above 2 s
  assert.ok(large < 400, `512 KB of bracket prefixes took ${large}ms`)
})

test('parseUniformTypes shares the linear bracket scan and the same skips', () => {
  assert.deepEqual(
    parseUniformTypes('uniform highp vec3 a;\nuniform vec4 b [ 3 ] ;\nuniform mediump vec2 d;\nuniform sampler2D t;'),
    { a: 'vec3', d: 'vec2' },
  )
  const start = process.hrtime.bigint()
  assert.deepEqual(parseUniformTypes('uniform vec4 c ['.repeat(32000)), {})
  const ms = Number(process.hrtime.bigint() - start) / 1e6
  assert.ok(ms < 400, `512 KB of bracket prefixes took ${ms}ms`)
})

test('a block comment separates tokens instead of gluing them', () => {
  // Deleting the comment outright turned `uniform/*c*/vec4` into `uniformvec4` and
  // `1/*c*/0` into `10`: a comment was a word joiner, so a real uniform vanished from
  // the scan while a `#version`-style neighbour silently changed identity. Sources that
  // already space the comment keep their exact layout (asserted in
  // test/shader_cr_comment_stripping.test.mjs), so only the glued form gains a space.
  assert.equal(stripShaderComments('a /* x */ b'), 'a  b')
  assert.equal(stripShaderComments('a/*c*/b'), 'a b')
  assert.equal(stripShaderComments('uniform/*c*/vec4 x;'), 'uniform vec4 x;')
  assert.equal(stripShaderComments('x/*c*/'), 'x')
  assert.equal(stripShaderComments('/*c*/y'), 'y')
})

test('commented-out declarations neither hide real uniforms nor invent ones', () => {
  const src = [
    'uniform/*c*/vec4 color;',        // comment glued between qualifier and type
    'uniform vec4/*c*/tint;',         // comment glued between type and name
    'uniform vec3 ok /*note*/;',      // comment already spaced on both sides
    'uniform vec2/*c*/ kept[2];',     // glued, but an array -> skipped by both scans
    '// uniform float ghost;',        // line comment -> skipped entirely
  ].join('\n')
  assert.deepEqual(parseUniformSizes(src), { color: 4, tint: 4, ok: 3 })
  assert.deepEqual(parseUniformTypes(src), { color: 'vec4', tint: 'vec4', ok: 'vec3' })
  // The two scans read the same stripped body, so every size has a matching type.
  const sizes = parseUniformSizes(src)
  for (const [name, size] of Object.entries(sizes)) {
    const type = parseUniformTypes(src)[name]
    assert.ok(type, `${name} missing from parseUniformTypes`)
    assert.equal(size, { float: 1, int: 1, bool: 1, vec2: 2, vec3: 3, vec4: 4 }[type], `${name}: ${type}`)
  }
})

test('uniform scans tolerate non-string and empty input', () => {
  for (const value of [undefined, null, 0, {}, []]) {
    assert.deepEqual(parseUniformSizes(value), {})
    assert.deepEqual(parseUniformTypes(value), {})
  }
  assert.deepEqual(parseUniformSizes(''), {})
  assert.deepEqual(parseUniformTypes(''), {})
})

test('fullscreenTriangle allocates a fresh, self-contained geometry per call', () => {
  // The triangle is the fullscreen draw geometry for a backend instance, so a shared
  // instance or a shared attribute array would let one backend's buffer update or
  // dispose rewrite another's draw. Each call must own its storage.
  const a = fullscreenTriangle()
  const b = fullscreenTriangle()
  assert.notEqual(a, b, 'each call allocates its own geometry')
  const attrA = a.getAttribute('position')
  const attrB = b.getAttribute('position')
  assert.notEqual(attrA, attrB, 'each geometry owns its own attribute')
  assert.notEqual(attrA.array, attrB.array, 'each geometry owns its vertex array')
  assert.deepEqual(Array.from(attrA.array), [-1, -1, 3, -1, -1, 3])
  assert.equal(attrA.itemSize, 2)

  // A fixed bounding sphere keeps frustum culling from reading a NaN radius off vec2 data.
  assert.ok(a.boundingSphere, 'boundingSphere is set')
  assert.ok(Number.isFinite(a.boundingSphere.radius), `radius is finite, got ${a.boundingSphere?.radius}`)

  // Mutating one geometry must not leak into the next allocation.
  attrA.array[0] = 42
  assert.equal(fullscreenTriangle().getAttribute('position').array[0], -1)

  // The backend disposes this geometry in destroy(); release must be repeatable
  // (destroy can run on an init failure and again on a later user dispose).
  assert.equal(typeof a.dispose, 'function', 'the geometry is releasable')
  a.dispose()
  a.dispose()
})

test('each fullscreenTriangle allocation releases independently of its siblings', () => {
  // A pool shared between backend instances would make one destroy() free the other's
  // draw geometry. Release each allocation and confirm only that one is freed, then
  // confirm the release is idempotent per allocation.
  // Count releases per instance through a wrapper that forwards to the original
  // dispose(): the installed three package exposes only `dispose()` (no per-instance
  // counter), so a stub-only property would assert something a real checkout lacks.
  const countDisposals = (geometry) => {
    const original = geometry.dispose
    let calls = 0
    geometry.dispose = function (...args) { calls += 1; return original.apply(this, args) }
    return () => calls
  }

  const first = fullscreenTriangle()
  const second = fullscreenTriangle()
  const firstCalls = countDisposals(first)
  const secondCalls = countDisposals(second)

  first.dispose()
  assert.equal(firstCalls(), 1, 'release touched only the disposed allocation')
  assert.equal(secondCalls(), 0, 'the sibling allocation is still live')

  // destroy() can run twice (an init failure, then a user dispose). three's dispose()
  // only dispatches an event and the renderer frees each geometry once, so the repeat
  // call is a repeated notification rather than a second free.
  first.dispose()
  assert.equal(firstCalls(), 2, 'a repeat release is observed, not silently swallowed')
  assert.equal(secondCalls(), 0)

  // The storage survives a release, so a later allocation cannot alias it.
  second.dispose()
  assert.equal(secondCalls(), 1)
  assert.deepEqual(Array.from(first.getAttribute('position').array), [-1, -1, 3, -1, -1, 3])
  assert.deepEqual(Array.from(second.getAttribute('position').array), [-1, -1, 3, -1, -1, 3])
})
