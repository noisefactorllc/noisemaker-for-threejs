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
