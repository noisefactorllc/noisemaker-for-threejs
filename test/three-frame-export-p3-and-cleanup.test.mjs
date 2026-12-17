import assert from 'node:assert/strict'
import test from 'node:test'
import { ThreeFrameExportAdapter } from '../src/backend/three-frame-export.js'

class FaultyFakeGL {
  constructor () {
    Object.assign(this, {
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      COMPILE_STATUS: 3,
      LINK_STATUS: 4,
      TEXTURE_2D: 5,
      RGBA8: 6,
      RGBA: 7,
      UNSIGNED_BYTE: 8,
      TEXTURE_MIN_FILTER: 9,
      TEXTURE_MAG_FILTER: 10,
      TEXTURE_WRAP_S: 11,
      TEXTURE_WRAP_T: 12,
      NEAREST: 13,
      CLAMP_TO_EDGE: 14,
      FRAMEBUFFER: 15,
      COLOR_ATTACHMENT0: 16,
      FRAMEBUFFER_COMPLETE: 17,
      PIXEL_PACK_BUFFER: 18,
      STREAM_READ: 19,
      BLEND: 20,
      DEPTH_TEST: 21,
      SCISSOR_TEST: 22,
      CULL_FACE: 23,
      TEXTURE0: 24,
      TRIANGLES: 25,
      SYNC_GPU_COMMANDS_COMPLETE: 26,
      TIMEOUT_EXPIRED: 27,
      ALREADY_SIGNALED: 28,
      CONDITION_SATISFIED: 29,
      WAIT_FAILED: 30,
    })
    this.nextId = 0
    this.calls = []
    this.created = []
    this.deleted = []
    this.shaderSources = new Map()
    this.uniformCalls = []
    this.hooks = {}
  }

  _obj (kind) {
    const obj = { kind, id: ++this.nextId }
    this.created.push(obj)
    return obj
  }

  _hook (name, ...args) {
    this.calls.push([name, ...args])
    if (this.hooks[name]) return this.hooks[name](...args)
    return undefined
  }

  createShader (type) { this._hook('createShader', type); return this._obj(type === this.VERTEX_SHADER ? 'vshader' : 'fshader') }
  shaderSource (shader, src) { this._hook('shaderSource', shader, src); this.shaderSources.set(shader, src) }
  compileShader (shader) { this._hook('compileShader', shader) }
  getShaderParameter () { return true }
  getShaderInfoLog () { return '' }
  deleteShader (shader) { this._hook('deleteShader', shader); this.deleted.push(shader) }
  createProgram () { this._hook('createProgram'); return this._obj('program') }
  attachShader (prog, shader) { this._hook('attachShader', prog, shader) }
  linkProgram (prog) { this._hook('linkProgram', prog) }
  getProgramParameter () { return true }
  getProgramInfoLog () { return '' }
  getUniformLocation (prog, name) { this._hook('getUniformLocation', prog, name); return { prog, name } }
  deleteProgram (prog) { this._hook('deleteProgram', prog); this.deleted.push(prog) }
  createVertexArray () { this._hook('createVertexArray'); return this._obj('vao') }
  deleteVertexArray (vao) { this._hook('deleteVertexArray', vao); this.deleted.push(vao) }
  bindVertexArray (vao) { this._hook('bindVertexArray', vao) }
  createTexture () { this._hook('createTexture'); return this._obj('texture') }
  bindTexture (target, tex) { this._hook('bindTexture', target, tex) }
  texImage2D (...args) { this._hook('texImage2D', ...args) }
  texParameteri (...args) { this._hook('texParameteri', ...args) }
  deleteTexture (tex) { this._hook('deleteTexture', tex); this.deleted.push(tex) }
  createFramebuffer () { this._hook('createFramebuffer'); return this._obj('framebuffer') }
  bindFramebuffer (target, fbo) { this._hook('bindFramebuffer', target, fbo) }
  framebufferTexture2D (...args) { this._hook('framebufferTexture2D', ...args) }
  checkFramebufferStatus () { return this.FRAMEBUFFER_COMPLETE }
  deleteFramebuffer (fbo) { this._hook('deleteFramebuffer', fbo); this.deleted.push(fbo) }
  createBuffer () { this._hook('createBuffer'); return this._obj('buffer') }
  bindBuffer (target, buf) { this._hook('bindBuffer', target, buf) }
  bufferData (...args) { this._hook('bufferData', ...args) }
  deleteBuffer (buf) { this._hook('deleteBuffer', buf); this.deleted.push(buf) }
  viewport (...args) { this._hook('viewport', ...args) }
  disable (...args) { this._hook('disable', ...args) }
  useProgram (prog) { this._hook('useProgram', prog) }
  activeTexture (unit) { this._hook('activeTexture', unit) }
  uniform1i (loc, val) { this._hook('uniform1i', loc, val); this.uniformCalls.push([loc?.name, val]) }
  drawArrays (...args) { this._hook('drawArrays', ...args) }
  readPixels (...args) { this._hook('readPixels', ...args) }
  fenceSync () { this._hook('fenceSync'); return this._obj('fence') }
  flush () { this._hook('flush') }
  clientWaitSync (fence, flags, timeout) {
    const hooked = this._hook('clientWaitSync', fence, flags, timeout)
    return hooked !== undefined ? hooked : this.CONDITION_SATISFIED
  }
  deleteSync (sync) { this._hook('deleteSync', sync); this.deleted.push(sync) }
  getBufferSubData (target, offset, dest) { this._hook('getBufferSubData', target, offset, dest) }
}

function makeAdapter ({ gamut = 'srgb' } = {}) {
  const gl = new FaultyFakeGL()
  const sourceTexture = { kind: 'three-texture' }
  const sourceHandle = { kind: 'webgl-texture' }
  let currentGamut = gamut
  let resetStateCalls = 0
  const backend = {
    gl,
    textures: new Map([['src', { texture: sourceTexture, width: 4, height: 2 }]]),
    gamutOf: () => currentGamut,
    renderer: {
      properties: {
        get (tex) { return tex === sourceTexture ? { __webglTexture: sourceHandle } : {} },
      },
      resetState () { resetStateCalls++ },
    },
  }
  const adapter = new ThreeFrameExportAdapter(backend)
  return {
    adapter,
    gl,
    backend,
    setGamut: (g) => { currentGamut = g },
    resetStateCalls: () => resetStateCalls,
  }
}

function makeDesc (colorSpace = 'srgb', alphaMode = 'straight') {
  return { width: 4, height: 2, format: 'rgba8unorm', colorSpace, alphaMode, fps: 60 }
}

test('display-p3 slot records colorSpace, compiles P3 conversion shader, binds gamut clamp, and destroys both programs', () => {
  const { adapter, gl, setGamut } = makeAdapter({ gamut: 'srgb' })

  const p3Slot = adapter.createSlot(0, makeDesc('display-p3', 'straight'))
  const srgbSlot = adapter.createSlot(1, makeDesc('srgb', 'opaque'))

  assert.equal(p3Slot.colorSpace, 'display-p3')
  assert.equal(p3Slot.frame.colorSpace, 'display-p3')
  assert.equal(srgbSlot.colorSpace, 'srgb')
  assert.equal(srgbSlot.frame.colorSpace, 'srgb')

  const fragSources = [...gl.shaderSources.entries()]
    .filter(([s]) => s.kind === 'fshader')
    .map(([, src]) => src)
  assert.ok(
    fragSources.some((src) => src.includes('NM_SRGB_TO_DISPLAY_P3') && src.includes('nmExportDisplayP3Straight') && src.includes('u_clampToSrgb')),
    'expected Display P3 fragment shader with conversion matrix and gamut clamp uniform'
  )

  gl.uniformCalls.length = 0
  adapter.begin(p3Slot, 'src')
  assert.ok(
    gl.uniformCalls.some(([name, val]) => name === 'u_clampToSrgb' && val === 1),
    `expected u_clampToSrgb=1 for default srgb gamut: ${JSON.stringify(gl.uniformCalls)}`
  )
  assert.equal(adapter.poll(p3Slot), true)
  adapter.read(p3Slot)

  setGamut('p3')
  gl.uniformCalls.length = 0
  adapter.begin(p3Slot, 'src')
  assert.ok(
    gl.uniformCalls.some(([name, val]) => name === 'u_clampToSrgb' && val === 0),
    `expected u_clampToSrgb=0 for gamut p3: ${JSON.stringify(gl.uniformCalls)}`
  )

  adapter.destroySlot(p3Slot)
  adapter.destroySlot(srgbSlot)
  assert.equal(adapter.slotCount, 0)
  assert.equal(adapter.program, null)
  assert.equal(adapter.displayP3Program, null)
  assert.equal(adapter.vao, null)

  const deletedPrograms = gl.deleted.filter((o) => o.kind === 'program')
  assert.equal(deletedPrograms.length, 2, 'both sRGB and Display P3 programs must be deleted')
  assert.equal(gl.deleted.filter((o) => o.kind === 'vao').length, 1)
})

test('destroySlot isolates deleteBuffer throw so framebuffer, texture, program, VAO, and resetState still clean up', () => {
  const { adapter, gl, resetStateCalls } = makeAdapter()
  const slot = adapter.createSlot(0, makeDesc('srgb'))
  adapter.begin(slot, 'src')
  const resetsBefore = resetStateCalls()

  gl.hooks.deleteBuffer = () => { throw new Error('deleteBuffer failed') }
  assert.throws(() => adapter.destroySlot(slot), /deleteBuffer failed/)

  assert.equal(slot.fence, null)
  assert.equal(slot.pbo, null)
  assert.equal(slot.framebuffer, null)
  assert.equal(slot.texture, null)
  assert.equal(adapter.program, null)
  assert.equal(adapter.vao, null)
  assert.equal(gl.deleted.filter((o) => o.kind === 'fence').length, 1)
  assert.equal(gl.deleted.filter((o) => o.kind === 'framebuffer').length, 1)
  assert.equal(gl.deleted.filter((o) => o.kind === 'texture').length, 1)
  assert.equal(gl.deleted.filter((o) => o.kind === 'program').length, 1)
  assert.equal(gl.deleted.filter((o) => o.kind === 'vao').length, 1)
  assert.equal(resetStateCalls(), resetsBefore + 1)
})

test('destroyProgram isolates deleteVertexArray throw so both programs still delete and fields clear', () => {
  const { adapter, gl } = makeAdapter()
  const s1 = adapter.createSlot(0, makeDesc('srgb'))
  const s2 = adapter.createSlot(1, makeDesc('display-p3'))
  adapter.destroySlot(s1)

  gl.hooks.deleteVertexArray = () => { throw new Error('deleteVertexArray failed') }
  assert.throws(() => adapter.destroySlot(s2), /deleteVertexArray failed/)

  assert.equal(adapter.vao, null)
  assert.equal(adapter.program, null)
  assert.equal(adapter.displayP3Program, null)
  assert.equal(gl.deleted.filter((o) => o.kind === 'program').length, 2)
})

test('read isolates PBO unbind throw so fence still deletes, and preserves primary getBufferSubData error', () => {
  const { adapter, gl } = makeAdapter()
  const slot = adapter.createSlot(0, makeDesc('srgb'))

  // Case 1: unbind throws after successful read -> deleteSync still runs, slot.fence/ready cleared, unbind error thrown.
  adapter.begin(slot, 'src')
  assert.equal(adapter.poll(slot), true)
  gl.hooks.bindBuffer = (_t, buf) => { if (buf === null) throw new Error('unbind PBO failed') }
  assert.throws(() => adapter.read(slot), /unbind PBO failed/)
  assert.equal(slot.fence, null)
  assert.equal(slot.ready, false)
  assert.equal(gl.deleted.filter((o) => o.kind === 'fence').length, 1)

  // Case 2: primary read error is not masked when unbind and deleteSync also throw.
  delete gl.hooks.bindBuffer
  adapter.begin(slot, 'src')
  assert.equal(adapter.poll(slot), true)
  gl.hooks.getBufferSubData = () => { throw new Error('primary read failed') }
  gl.hooks.bindBuffer = (_t, buf) => { if (buf === null) throw new Error('secondary unbind failed') }
  gl.hooks.deleteSync = () => { throw new Error('secondary deleteSync failed') }
  assert.throws(() => adapter.read(slot), /primary read failed/)
  assert.equal(slot.fence, null)
  assert.equal(slot.ready, false)
})

test('poll preserves primary clientWaitSync and WAIT_FAILED errors even when deleteSync throws', () => {
  const { adapter, gl } = makeAdapter()
  const slot = adapter.createSlot(0, makeDesc('srgb'))

  adapter.begin(slot, 'src')
  gl.hooks.clientWaitSync = () => { throw new Error('clientWaitSync boom') }
  gl.hooks.deleteSync = () => { throw new Error('deleteSync secondary') }
  assert.throws(() => adapter.poll(slot), /clientWaitSync boom/)
  assert.equal(slot.fence, null)
  assert.equal(slot.ready, false)

  delete gl.hooks.clientWaitSync
  delete gl.hooks.deleteSync
  adapter.begin(slot, 'src')
  gl.hooks.clientWaitSync = () => gl.WAIT_FAILED
  gl.hooks.deleteSync = () => { throw new Error('deleteSync secondary') }
  assert.throws(() => adapter.poll(slot), /wait failed/i)
  assert.equal(slot.fence, null)
  assert.equal(slot.ready, false)
})

test('compileShader deletes shader handle when shaderSource or compileShader throws', () => {
  const { adapter, gl } = makeAdapter()
  gl.hooks.shaderSource = () => { throw new Error('shaderSource failed') }
  assert.throws(() => adapter.compileShader(gl.VERTEX_SHADER, 'src'), /shaderSource failed/)
  assert.equal(gl.deleted.filter((o) => o.kind === 'vshader').length, 1)

  delete gl.hooks.shaderSource
  gl.hooks.compileShader = () => { throw new Error('compileShader failed') }
  assert.throws(() => adapter.compileShader(gl.FRAGMENT_SHADER, 'src'), /compileShader failed/)
  assert.equal(gl.deleted.filter((o) => o.kind === 'fshader').length, 1)
})

test('resetState invokes every unbind step and backend.renderer.resetState even when earlier GL unbinds throw', () => {
  const { adapter, gl, resetStateCalls } = makeAdapter()
  const resetsBefore = resetStateCalls()
  gl.calls.length = 0

  gl.hooks.bindBuffer = () => { throw new Error('bindBuffer failed') }
  gl.hooks.bindFramebuffer = () => { throw new Error('bindFramebuffer failed') }

  assert.throws(() => adapter.resetState(), /bindBuffer failed/)
  assert.equal(resetStateCalls(), resetsBefore + 1)
  assert.ok(gl.calls.some(([name, arg]) => name === 'bindVertexArray' && arg === null))
  assert.ok(gl.calls.some(([name, , arg]) => name === 'bindTexture' && arg === null))
  assert.ok(gl.calls.some(([name, arg]) => name === 'useProgram' && arg === null))
  assert.ok(gl.calls.some(([name, , arg]) => name === 'bindFramebuffer' && arg === null))
})
