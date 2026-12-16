import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { bootEngine } from '../vendor/engine.mjs'

await bootEngine()

const originalFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  const data = await readFile(fileURLToPath(String(url)), 'utf8')
  return {
    ok: true,
    status: 200,
    json: async () => JSON.parse(data),
    text: async () => data,
  }
}
after(() => {
  globalThis.fetch = originalFetch
})

const { NoisemakerPass } = await import('../src/integration/pass.js')

function createMockRenderer(shouldFailInit) {
  const gl = {
    MAX_DRAW_BUFFERS: 0x8824,
    MAX_TEXTURE_SIZE: 0x0d33,
    READ_FRAMEBUFFER_BINDING: 0x8caa,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
    TEXTURE_BINDING_2D: 0x8069,
    DRAW_FRAMEBUFFER: 0x8ca9,
    READ_FRAMEBUFFER: 0x8ca8,
    TEXTURE_2D: 0x0de1,
    COLOR_ATTACHMENT0: 0x8ce0,
    RGBA: 0x1908,
    RGBA32F: 0x8814,
    RGBA16F: 0x881a,
    FLOAT: 0x1406,
    HALF_FLOAT: 0x140b,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    NO_ERROR: 0,
    getParameter(param) {
      if (shouldFailInit()) throw new Error('simulated pipeline init failure')
      if (param === 0x8824) return 4
      if (param === 0x0d33) return 4096
      return null
    },
    createFramebuffer: () => ({}),
    deleteFramebuffer: () => {},
    bindFramebuffer: () => {},
    createTexture: () => ({}),
    deleteTexture: () => {},
    bindTexture: () => {},
    texImage2D: () => {},
    framebufferTexture2D: () => {},
    drawBuffers: () => {},
    checkFramebufferStatus: () => 0x8cd5,
    getError: () => 0,
  }
  return {
    autoClear: false,
    getContext: () => gl,
    getRenderTarget: () => null,
    setRenderTarget: () => {},
    getClearColor: (target) => target,
    getClearAlpha: () => 1,
    setClearColor: () => {},
    clear: () => {},
    render: () => {},
  }
}

test('NoisemakerPass.compile leaves graph and sourceIds unchanged when initial pipeline creation fails', async () => {
  let failInit = true
  const pass = new NoisemakerPass(createMockRenderer(() => failInit), { width: 64, height: 64 })
  try {
    await assert.rejects(
      () => pass.compile('search synth\nnoise().write(o0)'),
      /simulated pipeline init failure/,
    )
    assert.equal(pass.pipeline, null)
    assert.equal(pass.graph, null)
    assert.equal(pass.sourceIds, null)

    failInit = false
    await pass.compile('search synth\nmedia().write(o0)')
    assert.ok(pass.pipeline !== null)
    assert.equal(pass.graph, pass.pipeline.graph)
    assert.deepEqual(pass.sourceIds, ['imageTex_step_0'])

    const bound = []
    const origSetExternalTexture = pass.pipeline.backend.setExternalTexture.bind(pass.pipeline.backend)
    pass.pipeline.backend.setExternalTexture = (id, tex, w, h) => {
      bound.push({ id, tex, w, h })
      return origSetExternalTexture(id, tex, w, h)
    }
    pass.pipeline.render = () => {}
    pass.pipeline.backend.getPresentedTexture = () => ({})
    pass.pipeline.backend.blitToTarget = () => {}

    const sceneTexture = { isTexture: true }
    pass.render(pass.renderer, null, { texture: sceneTexture, width: 64, height: 64 }, 0.016)
    assert.deepEqual(bound, [{ id: 'imageTex_step_0', tex: sceneTexture, w: 64, h: 64 }])
  } finally {
    pass.dispose()
  }
})

test('NoisemakerPass.compile keeps graph aligned with active pipeline when recompile fails', async () => {
  let failInit = false
  const pass = new NoisemakerPass(createMockRenderer(() => failInit), { width: 64, height: 64 })
  try {
    const firstGraph = await pass.compile('search synth\nnoise().write(o0)')
    const firstPipeline = pass.pipeline
    assert.equal(pass.graph, firstGraph)
    assert.equal(pass.graph, firstPipeline.graph)
    assert.deepEqual(pass.sourceIds, [])

    failInit = true
    await assert.rejects(
      () => pass.compile('search synth\ncell().write(o0)'),
      /simulated pipeline init failure/,
    )
    assert.equal(pass.pipeline, firstPipeline)
    assert.equal(pass.graph, firstGraph)
    assert.equal(pass.graph, pass.pipeline.graph)
    assert.deepEqual(pass.sourceIds, [])
  } finally {
    pass.dispose()
  }
})

test('NoisemakerPass.compile preserves explicit sourceId across failed and succeeded compiles', async () => {
  let failInit = true
  const pass = new NoisemakerPass(createMockRenderer(() => failInit), {
    width: 64,
    height: 64,
    sourceId: 'customTex_step_0',
  })
  try {
    await assert.rejects(
      () => pass.compile('search synth\nmedia().write(o0)'),
      /simulated pipeline init failure/,
    )
    assert.equal(pass.pipeline, null)
    assert.equal(pass.graph, null)
    assert.deepEqual(pass.sourceIds, ['customTex_step_0'])

    failInit = false
    await pass.compile('search synth\nmedia().write(o0)')
    assert.equal(pass.graph, pass.pipeline.graph)
    assert.deepEqual(pass.sourceIds, ['customTex_step_0'])

    await pass.compile('search synth\nnoise().write(o0)')
    assert.equal(pass.graph, pass.pipeline.graph)
    assert.deepEqual(pass.sourceIds, ['customTex_step_0'])
  } finally {
    pass.dispose()
  }
})

test('NoisemakerPass.compile refreshes auto-detected sourceIds across generative and filter recompiles', async () => {
  let failInit = false
  const pass = new NoisemakerPass(createMockRenderer(() => failInit), { width: 64, height: 64 })
  try {
    await pass.compile('search synth\nnoise().write(o0)')
    assert.deepEqual(pass.sourceIds, [])

    await pass.compile('search synth\nmedia().write(o0)')
    assert.deepEqual(pass.sourceIds, ['imageTex_step_0'])

    const boundFilter = []
    const origFilterBind = pass.pipeline.backend.setExternalTexture.bind(pass.pipeline.backend)
    pass.pipeline.backend.setExternalTexture = (id, tex, w, h) => {
      boundFilter.push({ id, tex, w, h })
      return origFilterBind(id, tex, w, h)
    }
    pass.pipeline.render = () => {}
    pass.pipeline.backend.getPresentedTexture = () => ({})
    pass.pipeline.backend.blitToTarget = () => {}
    const sceneTexture = { isTexture: true }
    pass.render(pass.renderer, null, { texture: sceneTexture, width: 64, height: 64 }, 0.016)
    assert.deepEqual(boundFilter, [{ id: 'imageTex_step_0', tex: sceneTexture, w: 64, h: 64 }])

    // Failed recompile must preserve active filter sourceIds.
    failInit = true
    await assert.rejects(
      () => pass.compile('search synth\nnoise().write(o0)'),
      /simulated pipeline init failure/,
    )
    assert.deepEqual(pass.sourceIds, ['imageTex_step_0'])

    // Recompiling filter back into generative clears auto-detected sourceIds and skips external binding.
    failInit = false
    await pass.compile('search synth\nnoise().write(o0)')
    assert.deepEqual(pass.sourceIds, [])

    const boundGen = []
    pass.pipeline.backend.setExternalTexture = (id, tex, w, h) => {
      boundGen.push({ id, tex, w, h })
    }
    pass.pipeline.render = () => {}
    pass.pipeline.backend.getPresentedTexture = () => ({})
    pass.pipeline.backend.blitToTarget = () => {}
    pass.render(pass.renderer, null, { texture: sceneTexture, width: 64, height: 64 }, 0.016)
    assert.deepEqual(boundGen, [])
  } finally {
    pass.dispose()
  }
})
