import assert from 'node:assert/strict'
import test from 'node:test'
import { bootEngine } from '../vendor/engine.mjs'

const { core, compileGraph, Pipeline, Backend, WebGL2Backend } = await bootEngine()
const { WebGPUBackend } = core

test('identifier names inherited by the keyword table', () => {
  for (const name of ['toString', 'valueOf', 'constructor', 'hasOwnProperty', '__proto__']) {
    assert.equal(core.lex(name)[0].type, 'IDENT', name)
    assert.deepEqual(core.lex('oscKind.toString').map(token => token.type), ['IDENT', 'DOT', 'IDENT', 'EOF'])
    const compiled = core.compile(`search synth\nlet ${name} = 2\nnoise(scaleX: ${name}).write(o0)\nrender(o0)`)
    assert.deepEqual(compiled.diagnostics, [], name)
    const step = compiled.plans[0].chain.find(step => step.op === 'synth.noise')
    assert.deepEqual(step.args.scaleX, { _varRef: name, value: 2 }, name)
  }
})

test('resolvePassViewport resolves omitted and explicit zero origins to 0', () => {
  const backend = new Backend()
  backend.beginFrame = () => {}
  backend.endFrame = () => {}
  const pipeline = new Pipeline({ passes: [] }, backend)
  pipeline.width = 64
  pipeline.height = 64
  const cases = [
    [{ width: 32, height: 32 }, {}, { x: 0, y: 0, w: 32, h: 32 }],
    [{ x: 0, y: 0, width: 32, height: 32 }, {}, { x: 0, y: 0, w: 32, h: 32 }],
    [{ x: null, width: 16, height: 12 }, {}, { x: 0, y: 0, w: 16, h: 12 }],
    [{ y: null, width: 16, height: 12 }, {}, { x: 0, y: 0, w: 16, h: 12 }],
    [{ x: null, y: null, width: 16, height: 12 }, {}, { x: 0, y: 0, w: 16, h: 12 }],
    [{ x: null, y: 4, width: 16, height: 12 }, {}, { x: 0, y: 4, w: 16, h: 12 }],
    [{ x: 4, y: null, width: 16, height: 12 }, {}, { x: 4, y: 0, w: 16, h: 12 }],
    [{ w: 24, h: 20 }, {}, { x: 0, y: 0, w: 24, h: 20 }],
    [{ x: '0%', y: '25%', width: '50%', height: '50%' }, {}, { x: 0, y: 16, w: 32, h: 32 }],
    [{ x: -4, y: -2, width: 16, height: 16 }, {}, { x: 0, y: 0, w: 16, h: 16 }],
    [{ width: { param: 'volumeSize', default: 32 }, height: { param: 'volumeSize', power: 2, default: 1024 } }, { volumeSize: 32 }, { x: 0, y: 0, w: 32, h: 1024 }],
    [{ x: { param: 'ox', paramDefault: 0 }, y: { param: 'oy', paramDefault: 0 }, width: 16, height: 12 }, { ox: 0, oy: 0 }, { x: 0, y: 0, w: 16, h: 12 }],
  ]
  for (const [viewport, uniforms, expected] of cases) {
    const pass = { viewport, uniforms }
    pipeline.resolvePassViewport(pass)
    assert.deepEqual(pass.viewportResolved, expected, `viewport ${JSON.stringify(viewport)}`)
  }
})

test('WebGPUBackend.resolveViewport prefers pass.viewportResolved over target texture dimensions', () => {
  const tex = { width: 64, height: 64 }
  assert.deepEqual(
    WebGPUBackend.prototype.resolveViewport.call({}, { viewportResolved: { x: 8, y: 12, w: 24, h: 20 } }, tex),
    { x: 8, y: 12, w: 24, h: 20 }
  )
  assert.deepEqual(
    WebGPUBackend.prototype.resolveViewport.call({}, { viewport: { x: 4, y: 6, w: 16, h: 12 } }, tex),
    { x: 4, y: 6, w: 16, h: 12 }
  )
  assert.deepEqual(
    WebGPUBackend.prototype.resolveViewport.call({}, {}, tex),
    { x: 0, y: 0, w: 64, h: 64 }
  )
})

function mockGL() {
  const calls = []
  const cache = new Map()
  let nextConst = 1
  const gl = new Proxy({}, {
    get(_target, prop) {
      if (cache.has(prop)) return cache.get(prop)
      let value
      if (prop === 'NO_ERROR') value = 0
      else if (prop === 'getShaderParameter') value = () => true
      else if (prop === 'getProgramParameter') value = (_p, pname) => (pname === cache.get('LINK_STATUS') ? true : 0)
      else if (prop === 'getAttribLocation' || prop === 'getUniformLocation') value = () => -1
      else if (prop === 'checkFramebufferStatus') value = () => gl.FRAMEBUFFER_COMPLETE
      else if (prop === 'getError') value = () => 0
      else if (prop === 'createProgram' || prop === 'createShader' || prop === 'createBuffer' || prop === 'createVertexArray' || prop === 'createFramebuffer') value = () => ({})
      else if (prop === 'canvas') value = null
      else if (prop === 'drawingBufferWidth' || prop === 'drawingBufferHeight') value = 128
      else if (typeof prop === 'string' && /^[A-Z][A-Z0-9_]*$/.test(prop)) value = nextConst++
      else value = (...args) => { calls.push([prop, ...args]) }
      cache.set(prop, value)
      return value
    }
  })
  void gl.LINK_STATUS
  return { gl, calls }
}

test('WebGL2Backend.executePass honors authored pass viewport on texture-output passes and clears on pass.clear', () => {
  const { gl, calls } = mockGL()
  const backend = new WebGL2Backend(gl, null)
  void backend.compileProgram('prog0', { source: 'void main() {}' })
  backend.textures.set('targetA', { handle: {}, width: 64, height: 64, format: 'rgba8' })
  backend.textures.set('targetB', { handle: {}, width: 64, height: 64, format: 'rgba8' })
  backend.fbos.set('targetA', {})
  backend.fbos.set('targetB', {})
  const state = { globalUniforms: {}, surfaces: {} }

  calls.length = 0
  backend.executePass({
    id: 'p_single', program: 'prog0', outputs: { color: 'targetA' },
    viewportResolved: { x: 8, y: 12, w: 24, h: 20 }
  }, state)
  assert.deepEqual(calls.filter(([name]) => name === 'viewport'), [['viewport', 8, 12, 24, 20]],
    'single-target texture pass must pass resolved viewport to gl.viewport')

  calls.length = 0
  backend.executePass({
    id: 'p_mrt', program: 'prog0', drawBuffers: 2, outputs: { out0: 'targetA', out1: 'targetB' },
    viewportResolved: { x: 4, y: 6, w: 16, h: 12 }
  }, state)
  assert.deepEqual(calls.filter(([name]) => name === 'viewport'), [['viewport', 4, 6, 16, 12]],
    'MRT texture pass must pass resolved viewport to gl.viewport')

  calls.length = 0
  backend.executePass({ id: 'p_default', program: 'prog0', outputs: { color: 'targetA' } }, state)
  assert.deepEqual(calls.filter(([name]) => name === 'viewport'), [['viewport', 0, 0, 64, 64]],
    'texture pass without viewport must fall back to full target texture dimensions')

  calls.length = 0
  backend.executePass({ id: 'p_clear', program: 'prog0', outputs: { color: 'targetA' }, clear: true }, state)
  assert.ok(calls.some(([name, ...args]) => name === 'clearColor' && args[0] === 0 && args[1] === 0 && args[2] === 0 && args[3] === 0),
    'effect pass with clear must clear to transparent black')
  assert.ok(calls.some(([name, mask]) => name === 'clear' && mask === gl.COLOR_BUFFER_BIT),
    'effect pass with clear must clear the colour buffer')

  calls.length = 0
  backend.executePass({ id: 'p_noclear', program: 'prog0', outputs: { color: 'targetA' } }, state)
  assert.ok(!calls.some(([name]) => name === 'clear'),
    'effect pass without clear must not clear')
})

test('ThreeBackend.applyPassViewportAndClear mirrors the reference WebGL2 executePass', async () => {
  const { ThreeBackend } = await import('../src/backend/three-backend.js')
  const calls = []
  const gl = new Proxy({}, {
    get(_target, prop) {
      if (typeof prop === 'string' && /^[A-Z][A-Z0-9_]*$/.test(prop)) return prop
      return (...args) => { calls.push([prop, ...args]) }
    }
  })
  ThreeBackend.prototype.applyPassViewportAndClear.call({ gl }, {
    viewportResolved: { x: 8, y: 12, w: 24, h: 20 }, clear: true
  })
  assert.deepEqual(calls.filter(([name]) => name === 'viewport'), [['viewport', 8, 12, 24, 20]])
  assert.ok(calls.some(([name, ...args]) => name === 'clearColor' && args[0] === 0 && args[1] === 0 && args[2] === 0 && args[3] === 0),
    'a clear pass must set the transparent-black clear colour')
  const clearColorIndex = calls.findIndex(([name]) => name === 'clearColor')
  const clearIndex = calls.findIndex(([name]) => name === 'clear')
  assert.ok(clearColorIndex !== -1 && clearIndex > clearColorIndex,
    'a clear pass must clear the colour buffer after setting the clear colour')
  assert.deepEqual(calls[clearIndex], ['clear', gl.COLOR_BUFFER_BIT])

  calls.length = 0
  ThreeBackend.prototype.applyPassViewportAndClear.call({ gl }, { viewport: { x: 4, y: 6, w: 16, h: 12 } })
  assert.deepEqual(calls.filter(([name]) => name === 'viewport'), [['viewport', 4, 6, 16, 12]])
  assert.ok(!calls.some(([name]) => name === 'clear'), 'no clear flag, no clear call')
})

test('compileGraph still produces passes for the synced engine', () => {
  const graph = compileGraph('search synth\nnoise().write(o0)\nrender(o0)')
  assert.ok(graph.passes.length)
})
