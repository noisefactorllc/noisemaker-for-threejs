import assert from 'node:assert/strict'
import test from 'node:test'
import * as THREE from 'three'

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

const { ThreeBackend } = await import('../src/backend/three-backend.js')

function makeMockRenderer(activeSamplers = []) {
  const propsMap = new WeakMap()
  const gl = {
    SAMPLER_2D: 0x8b5e,
    ACTIVE_UNIFORMS: 0x8b86,
    getParameter() { return 0 },
    getError() { return 0 },
    getProgramParameter(_prog, pname) {
      return pname === gl.ACTIVE_UNIFORMS ? activeSamplers.length : 0
    },
    getActiveUniform(_prog, index) {
      return { name: activeSamplers[index], type: gl.SAMPLER_2D, size: 1 }
    },
  }
  return {
    autoClear: false,
    getContext() { return gl },
    properties: {
      get(obj) {
        let p = propsMap.get(obj)
        if (!p) {
          p = { currentProgram: { program: {} } }
          propsMap.set(obj, p)
        }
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

test('compileProgram preserves expanded shared hash GLSL with precision highp int and vertex defines', async () => {
  const backend = new ThreeBackend(makeMockRenderer())
  const expandedFragment = [
    '#version 300 es',
    'precision highp float;',
    'uniform int seed;',
    'uint nm_hash_u32(uint x) { x ^= x >> 16u; x *= 0x7feb352du; return x; }',
    'out vec4 fragColor;',
    'void main() { uint h = nm_hash_u32(uint(seed)); fragColor = vec4(float(h & 255u) / 255.0); }',
  ].join('\n')
  const expandedVertex = [
    '#version 300 es',
    'uniform int seed;',
    'void main() { gl_Position = vec4(0.0, 0.0, 0.0, 1.0); gl_PointSize = float(VIEW_MODE); }',
  ].join('\n')

  const prog = await backend.compileProgram('hash-points', {
    glsl: expandedFragment,
    vertex: expandedVertex,
    defines: { VIEW_MODE: 2 },
  })
  assert.equal(prog.material.fragmentShader.includes('#version'), false)
  assert.equal(prog.material.vertexShader.includes('#version'), false)
  assert.equal(prog.material.fragmentShader.includes('precision highp int;'), true)
  assert.equal(prog.material.fragmentShader.includes('nm_hash_u32'), true)
  assert.equal(prog.material.vertexShader.includes('#define VIEW_MODE 2'), true)
  assert.equal(prog.uniformTypes.seed, 'int')
})

test('bindMaterial binds inherited pointsEmit heightTex and diffuseTex on points/billboards without defaultTexture fallback', async () => {
  const backend = new ThreeBackend(makeMockRenderer(['xyzTex', 'heightTex', 'diffuseTex', 'unusedTex']))
  backend.defaultTexture = new THREE.Texture()
  const xyzTex = new THREE.Texture()
  const heightTex = new THREE.Texture()
  const diffuseTex = new THREE.Texture()

  backend.textures.set('global_xyz_id_emit@render.pointsEmit', { texture: xyzTex, width: 16, height: 16 })
  backend.textures.set('tex_height_0', { texture: heightTex, width: 64, height: 64 })
  backend.textures.set('tex_diffuse_0', { texture: diffuseTex, width: 64, height: 64 })

  await backend.compileProgram('points-billboard', {
    glsl: 'uniform sampler2D xyzTex; uniform sampler2D heightTex; uniform sampler2D diffuseTex; uniform sampler2D unusedTex; out vec4 fragColor; void main() { fragColor = vec4(1.0); }',
    vertex: 'uniform sampler2D xyzTex; uniform sampler2D heightTex; void main() { gl_Position = vec4(0.0); }',
  })

  const material = backend.bindMaterial({
    id: 'deposit',
    program: 'points-billboard',
    drawMode: 'billboards',
    blend: ['ONE', 'ONE_MINUS_SRC_ALPHA'],
    inputs: {
      xyzTex: 'global_xyz_id_emit@render.pointsEmit',
      heightTex: 'tex_height_0',
      diffuseTex: 'tex_diffuse_0',
    },
    uniforms: { fieldActive: 1, diffuseActive: 1 },
  }, { globalUniforms: {}, surfaces: {} })

  assert.equal(material.uniforms.xyzTex.value, xyzTex)
  assert.equal(material.uniforms.heightTex.value, heightTex)
  assert.equal(material.uniforms.diffuseTex.value, diffuseTex)
  assert.equal(material.uniforms.unusedTex.value, backend.defaultTexture)
  assert.equal(material.blending, THREE.CustomBlending)
  assert.equal(material.blendSrc, THREE.OneFactor)
  assert.equal(material.blendDst, THREE.OneMinusSrcAlphaFactor)
})
