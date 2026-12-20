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

// Minimal GL stub: init() only needs its device-limit probe to complete, which
// allocates the backend's default texture through the production path.
function makeGl() {
  const attachments = new Map()
  let currentTexture = null
  return {
    MAX_DRAW_BUFFERS: 1,
    MAX_TEXTURE_SIZE: 2,
    READ_FRAMEBUFFER_BINDING: 3,
    DRAW_FRAMEBUFFER_BINDING: 4,
    TEXTURE_BINDING_2D: 5,
    READ_FRAMEBUFFER: 6,
    DRAW_FRAMEBUFFER: 7,
    FRAMEBUFFER: 8,
    TEXTURE_2D: 9,
    RGBA32F: 10,
    RGBA16F: 11,
    RGBA: 12,
    FLOAT: 13,
    HALF_FLOAT: 14,
    COLOR_ATTACHMENT0: 20,
    FRAMEBUFFER_COMPLETE: 30,
    FRAMEBUFFER_UNSUPPORTED: 31,
    NO_ERROR: 0,
    getParameter(parameter) {
      if (parameter === this.MAX_DRAW_BUFFERS) return 4
      if (parameter === this.MAX_TEXTURE_SIZE) return 8192
      if (parameter === this.READ_FRAMEBUFFER_BINDING) return null
      if (parameter === this.DRAW_FRAMEBUFFER_BINDING) return null
      if (parameter === this.TEXTURE_BINDING_2D) return null
      throw new Error(`unexpected getParameter(${parameter})`)
    },
    createFramebuffer() { return { framebuffer: true } },
    bindFramebuffer() {},
    deleteFramebuffer() {},
    createTexture() { return { texture: true, bytes: 0 } },
    bindTexture(_target, texture) { currentTexture = texture },
    texImage2D(_target, _level, internalFormat) {
      currentTexture.bytes = internalFormat === this.RGBA32F ? 16 : 8
    },
    framebufferTexture2D(_target, attachment, _textureTarget, texture) {
      if (texture) attachments.set(attachment, texture)
      else attachments.delete(attachment)
    },
    drawBuffers() {},
    checkFramebufferStatus() {
      const bytes = [...attachments.values()].reduce((sum, texture) => sum + texture.bytes, 0)
      return bytes > 0 ? this.FRAMEBUFFER_COMPLETE : this.FRAMEBUFFER_UNSUPPORTED
    },
    deleteTexture() {},
    getError() { return this.NO_ERROR },
  }
}

async function makeBackend() {
  const backend = new ThreeBackend({ getContext: () => makeGl(), properties: { get: () => ({}) } })
  await backend.init()
  // Seed the program with a resolved sampler list so bindMaterial never has to
  // compile against a real GL context; `material` is a bare uniform bag.
  const material = { uniforms: {} }
  backend.programs.set('prog1', { material, samplers: ['inputTex'], uniformSizes: {} })
  return { backend, material }
}

function makeState() {
  return { textures: new Map(), surfaces: {}, globalUniforms: {} }
}

test('bindMaterial binds the default texture for a declared input that does not resolve', async () => {
  const { backend, material } = await makeBackend()
  const defaultTexture = backend.defaultTexture
  assert.ok(defaultTexture, 'init() allocates the default texture')

  backend.bindMaterial({ id: 'pass1', program: 'prog1', inputs: { inputTex: 'missing_tex_id' } }, makeState())

  assert.ok(material.uniforms.inputTex, 'the sampler uniform is set')
  assert.equal(material.uniforms.inputTex.value, defaultTexture, 'the sampler holds the default texture')
  assert.equal(material.uniforms.inputTex.value.isTexture, true, 'the bound value is a texture, not null')
  assert.equal(defaultTexture.image.width, 1, 'the default texture is 1x1')
  assert.equal(defaultTexture.image.height, 1, 'the default texture is 1x1')
  assert.deepEqual(Array.from(defaultTexture.image.data), [0, 0, 0, 0], 'the default texture is transparent black')
})

test('bindMaterial keeps a resolved input texture', async () => {
  const { backend, material } = await makeBackend()
  const texture = new THREE.Texture()
  backend.textures.set('real_tex_id', { texture })

  backend.bindMaterial({ id: 'pass1', program: 'prog1', inputs: { inputTex: 'real_tex_id' } }, makeState())

  assert.equal(material.uniforms.inputTex.value, texture, 'the resolved texture is bound, not the default')
  assert.notEqual(material.uniforms.inputTex.value, backend.defaultTexture)
})

test('toUniformValue decodes four- and eight-digit hex colors with an alpha channel', async () => {
  const { backend } = await makeBackend()
  const material = { uniforms: {} }

  backend.setUniform(material, 'color', '#f008')
  assert.deepEqual(material.uniforms.color.value, [1, 0, 0, 0x88 / 255], '#f008 is rgba(1,0,0,0x88/255)')

  backend.setUniform(material, 'color', '#ff000080')
  assert.deepEqual(material.uniforms.color.value, [1, 0, 0, 128 / 255], '#ff000080 is rgba(1,0,0,128/255)')
})

test('toUniformValue keeps three- and six-digit hex colors unchanged', async () => {
  const { backend } = await makeBackend()
  const material = { uniforms: {} }

  backend.setUniform(material, 'color', '#f80')
  assert.deepEqual(material.uniforms.color.value, [1, 0x88 / 255, 0], '#f80 is rgb(1,0x88/255,0)')

  backend.setUniform(material, 'color', '#ff8800')
  assert.deepEqual(material.uniforms.color.value, [1, 0x88 / 255, 0], '#ff8800 is rgb(1,0x88/255,0)')

  backend.setUniform(material, 'color', '#000000')
  assert.deepEqual(material.uniforms.color.value, [0, 0, 0], 'black stays a three-channel value')
})
