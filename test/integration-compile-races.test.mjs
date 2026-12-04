import { after, test } from 'node:test'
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
after(() => { globalThis.fetch = originalFetch })

const { Pipeline, loadEffectsForDsl } = await import('../src/engine-browser.js')
const { NoisemakerTexture } = await import('../src/integration/texture.js')
const { NoisemakerPass } = await import('../src/integration/pass.js')

const firstDsl = 'search synth\nnoise().write(o0)'
const secondDsl = 'search synth\ncell().write(o0)'
await loadEffectsForDsl(firstDsl)
await loadEffectsForDsl(secondDsl)

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

function interceptPipelineInit() {
  const originalInit = Pipeline.prototype.init
  const originalDispose = Pipeline.prototype.dispose
  const pending = []
  const disposed = []
  let waiter = null
  Pipeline.prototype.init = function () {
    const gate = deferred()
    pending.push({ pipeline: this, ...gate })
    waiter?.()
    waiter = null
    return gate.promise
  }
  Pipeline.prototype.dispose = function () { disposed.push(this) }
  return {
    disposed,
    async next() {
      if (pending.length === 0) await new Promise((resolve) => { waiter = resolve })
      return pending.shift()
    },
    restore() {
      Pipeline.prototype.init = originalInit
      Pipeline.prototype.dispose = originalDispose
    },
  }
}

for (const [name, Wrapper] of [
  ['NoisemakerTexture', NoisemakerTexture],
  ['NoisemakerPass', NoisemakerPass],
]) {
  test(`${name} disposes a pipeline created after dispose`, async () => {
    const intercepted = interceptPipelineInit()
    const wrapper = new Wrapper({ getContext: () => ({}) }, { width: 4, height: 4 })
    try {
      const compiling = wrapper.compile(firstDsl)
      const first = await intercepted.next()
      wrapper.dispose()
      first.resolve()
      assert.equal(await compiling, null)
      assert.equal(wrapper.pipeline, null)
      assert.deepEqual(intercepted.disposed, [first.pipeline])
      if (name === 'NoisemakerPass') {
        assert.equal(wrapper.graph, null)
        assert.equal(wrapper.sourceIds, null)
      }
    } finally {
      intercepted.restore()
    }
  })

  test(`${name} keeps the newer pipeline when compiles complete out of order`, async () => {
    const intercepted = interceptPipelineInit()
    const wrapper = new Wrapper({ getContext: () => ({}) }, { width: 4, height: 4 })
    try {
      const oldCompile = wrapper.compile(firstDsl)
      const old = await intercepted.next()
      const newCompile = wrapper.compile(secondDsl)
      const current = await intercepted.next()
      current.resolve()
      const currentGraph = await newCompile
      assert.equal(wrapper.pipeline, current.pipeline)
      old.resolve()
      assert.equal(await oldCompile, null)
      assert.equal(wrapper.pipeline, current.pipeline)
      assert.deepEqual(intercepted.disposed, [old.pipeline])
      if (name === 'NoisemakerPass') {
        assert.equal(wrapper.graph, currentGraph)
        assert.equal(wrapper.sourceIds?.length, 0)
      }
    } finally {
      wrapper.dispose()
      intercepted.restore()
    }
  })
}
