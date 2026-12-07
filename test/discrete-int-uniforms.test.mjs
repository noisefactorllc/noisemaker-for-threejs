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

test('ThreeBackend.setUniform rounds int/ivec/uint uniforms via Math.round, canonicalizes -0, and refuses |x| >= 2^24', async () => {
  const backend = new ThreeBackend(makeMockRenderer())
  const prog = await backend.compileProgram('int-prog', {
    glsl: [
      '#version 300 es',
      'precision highp float;',
      'precision highp int;',
      'uniform int seed;',
      'uniform ivec2 tile;',
      'uniform uint mask;',
      'uniform float gain;',
      'out vec4 fragColor;',
      'void main() { fragColor = vec4(float(seed), float(tile.x), float(mask), gain); }',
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

  backend.setUniform(material, 'tile', [-2.5, 2.5], uniformSizes, uniformTypes)
  assert.deepEqual(material.uniforms.tile.value, [-2, 3])

  backend.setUniform(material, 'mask', 4.5, uniformSizes, uniformTypes)
  assert.equal(material.uniforms.mask.value, 5)

  // Legacy 1.x shaders pragma preserves WebIDL truncation when truncateInt is true.
  backend.setUniform(material, 'seed', 2.9, uniformSizes, uniformTypes, true)
  assert.equal(material.uniforms.seed.value, 2)

  // Float uniforms canonicalize -0 to +0 without rounding fractional values.
  backend.setUniform(material, 'gain', -0, uniformSizes, uniformTypes)
  assert.equal(Object.is(material.uniforms.gain.value, 0), true)
  backend.setUniform(material, 'gain', 2.5, uniformSizes, uniformTypes)
  assert.equal(material.uniforms.gain.value, 2.5)

  for (const bad of [16777216, -16777216, 16777215.5, -16777215.6, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(
      () => backend.setUniform(material, 'seed', bad, uniformSizes, uniformTypes),
      /2\^24|finite|integer/i,
      `expected rejection for seed=${bad}`,
    )
  }
})

test('ThreeBackend.packUniformsWithLayout packs int/i32, uint/u32, and canonicalized float slots', () => {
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
  // Float slot must hold +0 (0x00000000), never -0 (0x80000000).
  assert.equal(view.getUint32(12, true), 0)
  assert.equal(view.getInt32(16, true), 0)
  assert.equal(view.getInt32(20, true), 4)

  assert.throws(
    () => backend.packUniformsWithLayout({ count: 16777216 }, layout),
    /2\^24|integer/i,
  )
  assert.throws(
    () => backend.packUniformsWithLayout({ count: 16777215.5 }, layout),
    /2\^24|integer/i,
  )
})
