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
  Pipeline.prototype.init = function (width, height) {
    const gate = deferred()
    pending.push({ pipeline: this, width, height, ...gate })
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

function createPass(t) {
  const intercepted = interceptPipelineInit()
  const pass = new NoisemakerPass({ getContext: () => ({}) }, { width: 120, height: 50 })
  t.after(() => {
    pass.dispose()
    intercepted.restore()
  })
  return { pass, intercepted }
}

test('NoisemakerPass applies the latest size received during first pipeline init', async (t) => {
  const { pass, intercepted } = createPass(t)
  const compiling = pass.compile(firstDsl)
  const first = await intercepted.next()
  const resize = t.mock.method(first.pipeline, 'resize', () => {})
  pass.setSize(122, 50)
  pass.setSize(126, 50)
  first.resolve()
  await compiling
  assert.equal(pass.pipeline, first.pipeline)
  assert.deepEqual(resize.mock.calls.map((call) => call.arguments), [[126, 50]])
})

test('NoisemakerPass resizes both the active and incoming pipelines during recompile', async (t) => {
  const { pass, intercepted } = createPass(t)
  const compiling = pass.compile(firstDsl)
  pass.setSize(126, 50)
  const first = await intercepted.next()
  assert.deepEqual([first.width, first.height], [126, 50])
  const activeResize = t.mock.method(first.pipeline, 'resize', () => {})
  first.resolve()
  await compiling
  assert.equal(activeResize.mock.callCount(), 0)

  const recompiling = pass.compile(secondDsl)
  const next = await intercepted.next()
  const resize = t.mock.method(next.pipeline, 'resize', () => {})
  pass.setSize(126, 60)
  assert.deepEqual(activeResize.mock.calls[0].arguments, [126, 60])
  next.resolve()
  await recompiling
  assert.equal(pass.pipeline, next.pipeline)
  assert.deepEqual(resize.mock.calls.map((call) => call.arguments), [[126, 60]])
  assert.deepEqual(intercepted.disposed, [first.pipeline])
})

for (const action of ['dispose', 'recompile']) {
  test(`NoisemakerPass skips stale resize after ${action}`, async (t) => {
    const { pass, intercepted } = createPass(t)
    const compiling = pass.compile(firstDsl)
    const first = await intercepted.next()
    const resize = t.mock.method(first.pipeline, 'resize', () => {})
    pass.setSize(126, 50)
    if (action === 'dispose') pass.dispose()
    else {
      const recompiling = pass.compile(secondDsl)
      const next = await intercepted.next()
      next.resolve()
      await recompiling
    }
    first.resolve()
    assert.equal(await compiling, null)
    assert.equal(resize.mock.callCount(), 0)
    assert.deepEqual(intercepted.disposed, [first.pipeline])
  })
}

test('NoisemakerPass discards a replacement if its pending resize fails', async (t) => {
  const { pass, intercepted } = createPass(t)
  const compiling = pass.compile(firstDsl)
  const first = await intercepted.next()
  t.mock.method(first.pipeline, 'resize', () => {})
  first.resolve()
  const graph = await compiling
  const recompiling = pass.compile(secondDsl)
  const next = await intercepted.next()
  t.mock.method(next.pipeline, 'resize', () => { throw new Error('resize failed') })
  pass.setSize(126, 50)
  next.resolve()
  await assert.rejects(recompiling, /resize failed/)
  assert.equal(pass.pipeline, first.pipeline)
  assert.equal(pass.graph, graph)
  assert.deepEqual(intercepted.disposed, [next.pipeline])
})
