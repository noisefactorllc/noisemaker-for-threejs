import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bootEngine } from '../vendor/engine.mjs'

await bootEngine()

const { Pipeline } = await import('../src/engine-browser.js')
const { ThreeBackend } = await import('../src/backend/three-backend.js')
const { createThreePipeline } = await import('../src/runtime/create-three-pipeline.js')

function makeMockRenderer() {
  const deletedBuffers = []
  const deletedTextures = []
  const gl = {
    MAX_DRAW_BUFFERS: 1,
    MAX_TEXTURE_SIZE: 2,
    READ_FRAMEBUFFER_BINDING: 3,
    DRAW_FRAMEBUFFER_BINDING: 4,
    TEXTURE_BINDING_2D: 5,
    NO_ERROR: 0,
    getParameter(param) {
      if (param === 1) return 4
      if (param === 2) return 4096
      return 0
    },
    getError: () => 0,
    createFramebuffer: () => null,
    deleteBuffer: (buf) => deletedBuffers.push(buf),
    deleteTexture: (tex) => deletedTextures.push(tex),
    deleteRenderbuffer() {},
  }
  return {
    deletedBuffers,
    deletedTextures,
    autoClear: true,
    getContext: () => gl,
    properties: { get: () => ({}) },
    getRenderTarget: () => null,
    setRenderTarget() {},
    setClearColor() {},
    clear() {},
    render() {},
    resetState() {},
  }
}

test('createThreePipeline disposes ThreeBackend resources when pipeline.init fails after backend.init', async () => {
  const originalCompilePrograms = Pipeline.prototype.compilePrograms
  const originalDestroy = ThreeBackend.prototype.destroy
  let capturedBackend = null
  let destroyCalls = 0
  let disposedGeo = 0
  let disposedPresent = 0
  let disposedMedia = 0
  let disposedDefaultTex = 0

  Pipeline.prototype.compilePrograms = async function () {
    capturedBackend = this.backend
    const origGeoDispose = this.backend.geometry.dispose.bind(this.backend.geometry)
    this.backend.geometry.dispose = () => { disposedGeo++; origGeoDispose() }
    const origPresentDispose = this.backend.presentMaterial.dispose.bind(this.backend.presentMaterial)
    this.backend.presentMaterial.dispose = () => { disposedPresent++; origPresentDispose() }
    const origMediaDispose = this.backend.mediaTopDownMaterial.dispose.bind(this.backend.mediaTopDownMaterial)
    this.backend.mediaTopDownMaterial.dispose = () => { disposedMedia++; origMediaDispose() }
    const origDefaultDispose = this.backend.defaultTexture.dispose.bind(this.backend.defaultTexture)
    this.backend.defaultTexture.dispose = () => { disposedDefaultTex++; origDefaultDispose() }
    throw new Error('simulated shader compile failure')
  }
  ThreeBackend.prototype.destroy = function (...args) {
    destroyCalls++
    return originalDestroy.apply(this, args)
  }

  try {
    await assert.rejects(
      () => createThreePipeline({ passes: [], textures: {} }, { renderer: makeMockRenderer(), width: 32, height: 32 }),
      /simulated shader compile failure/,
    )
    assert.ok(capturedBackend, 'backend should have been initialized before compilePrograms threw')
    assert.equal(destroyCalls, 1)
    assert.equal(disposedGeo, 1)
    assert.equal(disposedPresent, 1)
    assert.equal(disposedMedia, 1)
    assert.equal(disposedDefaultTex, 1)
  } finally {
    Pipeline.prototype.compilePrograms = originalCompilePrograms
    ThreeBackend.prototype.destroy = originalDestroy
  }
})

test('createThreePipeline disposes constructor geometry when backend.init throws before material allocation', async () => {
  const originalBackendInit = ThreeBackend.prototype.init
  const originalDestroy = ThreeBackend.prototype.destroy
  let destroyCalls = 0
  let disposedGeo = 0

  ThreeBackend.prototype.init = async function () {
    const origGeoDispose = this.geometry.dispose.bind(this.geometry)
    this.geometry.dispose = () => { disposedGeo++; origGeoDispose() }
    throw new Error('simulated backend init failure')
  }
  ThreeBackend.prototype.destroy = function (...args) {
    destroyCalls++
    return originalDestroy.apply(this, args)
  }

  try {
    await assert.rejects(
      () => createThreePipeline({ passes: [], textures: {} }, { renderer: makeMockRenderer(), width: 32, height: 32 }),
      /simulated backend init failure/,
    )
    assert.equal(destroyCalls, 1)
    assert.equal(disposedGeo, 1)
  } finally {
    ThreeBackend.prototype.init = originalBackendInit
    ThreeBackend.prototype.destroy = originalDestroy
  }
})

test('createThreePipeline preserves the original init error if cleanup throws', async () => {
  const originalInit = Pipeline.prototype.init
  const originalDispose = Pipeline.prototype.dispose
  const originalDestroy = ThreeBackend.prototype.destroy
  let disposeAttempts = 0
  let destroyCalls = 0

  Pipeline.prototype.init = async function () {
    throw new Error('primary init failure')
  }
  Pipeline.prototype.dispose = function () {
    disposeAttempts++
    throw new Error('secondary dispose failure')
  }
  ThreeBackend.prototype.destroy = function (...args) {
    destroyCalls++
    return originalDestroy.apply(this, args)
  }

  try {
    await assert.rejects(
      () => createThreePipeline({ passes: [], textures: {} }, { renderer: makeMockRenderer(), width: 32, height: 32 }),
      /primary init failure/,
    )
    assert.equal(disposeAttempts, 1)
    assert.equal(destroyCalls, 1, 'the backend must still be destroyed when pipeline.dispose throws')
  } finally {
    Pipeline.prototype.init = originalInit
    Pipeline.prototype.dispose = originalDispose
    ThreeBackend.prototype.destroy = originalDestroy
  }
})
