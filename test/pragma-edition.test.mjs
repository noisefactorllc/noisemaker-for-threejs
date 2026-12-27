// pragma-edition.test.mjs — offline 2.x kit-entry check of the `shaders` pragma gate.
//
//   node --test test/pragma-edition.test.mjs
//
// Loads the committed export-kit engine + offline overlay (the exact code a kit host runs),
// and compiles, in memory only:
//   A  search synth / perlin().write(o0) / render(o0)        -> 2.x lane, no legacy edition
//   B  the same program after `shaders 99`                   -> refused before execution
//   C  the same program after `shaders 1` with no provider    -> fails closed offline, no fetch
// Nothing touches the network; every leg counts host fetches and compileGraph entries.
import assert from 'node:assert/strict'

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || { define () {}, get () {}, whenDefined () { return Promise.resolve() } }
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement () { return { style: {}, getContext () { return null }, appendChild () {}, setAttribute () {} } },
  createElementNS () { return { style: {} } },
  head: { appendChild () {} }, body: { appendChild () {} },
}

let fetches = 0
globalThis.fetch = async (url) => { fetches++; throw new Error(`unexpected fetch ${url}`) }

const coreNs = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
const { compileDslForHost, parseShadersPragma, extractShadersPragma } = await import('../export-kit/overlay/shaders-pragma.js')
const { bootCore, registerEffectInstance, finalizeEnums } = await import('../src/effects/register-effect.js')

await bootCore(coreNs)
const { default: perlin } = await import('../export-kit/engine/effects/synth/perlin.js')
const choices = {}
await registerEffectInstance(coreNs, 'synth', 'perlin', perlin, choices)
await finalizeEnums(coreNs, choices)

let compiled = 0
const core = { ...coreNs, compileGraph: (dsl, opts) => { compiled++; return coreNs.compileGraph(dsl, opts) } }

async function attempt (dsl, opts = {}) {
  compiled = 0
  const before = fetches
  try {
    const graph = await compileDslForHost(core, dsl, { loadEffectsForDsl: async () => {}, ...opts })
    return { ok: true, graph, compiled, fetches: fetches - before }
  } catch (error) {
    const diagnostics = error.diagnostics ?? (error.diagnostic ? [error.diagnostic] : [])
    return { ok: false, error, diagnostics, codes: diagnostics.map((d) => d.code), compiled, fetches: fetches - before }
  }
}

const base = 'search synth\nperlin().write(o0)\nrender(o0)'
const v2 = await attempt(base)
assert.equal(v2.ok, true, `2.x baseline must compile: ${v2.error?.message}`)
assert.equal(v2.compiled, 1)
assert.equal(v2.graph.shaders, null, '2.x program must not enter a legacy edition (core reports shaders:null)')
assert.ok(v2.graph.passes.length > 0, '2.x program must produce passes')
assert.equal(v2.fetches, 0)
console.log(`A ok passes=${v2.graph.passes.length} shaders=${v2.graph.shaders} fetches=0`)

const bad = await attempt(base.replace('search synth', 'search synth\nshaders 99'))
assert.equal(bad.ok, false, 'shaders 99 must be refused')
assert.deepEqual(bad.codes, ['P014'], `expected P014, got ${JSON.stringify(bad.codes)}`)
assert.equal(bad.compiled, 0, 'refused before compileGraph: no execution')
assert.equal(bad.fetches, 0)
assert.equal(bad.diagnostics[0].stage, 'parser')
assert.deepEqual(bad.diagnostics[0].location, { line: 2, column: 9 })
assert.match(bad.error.message, /must be a 1\.x version/)
console.log(`B refused ${bad.codes[0]} line=2 col=9: ${bad.error.message.slice(0, 40)}`)

assert.throws(() => parseShadersPragma('99'), /Invalid shaders pragma/, 'kit pragma gate must reject 99')
let extractCode = null
try { extractShadersPragma('search synth\nshaders 99\nperlin().write(o0)', coreNs) } catch (error) { extractCode = error.diagnostic?.code }
assert.equal(extractCode, 'P014', 'host extract must raise P014, never return null silently')
console.log(`C parseShadersPragma(99) throws; extract raises ${extractCode}`)

const legacy = await attempt(base.replace('search synth', 'search synth\nshaders 1'))
assert.equal(legacy.ok, false, 'offline kit must not serve shaders 1')
assert.match(legacy.error.message, /Offline export kit cannot fetch 1\.x/)
assert.equal(legacy.fetches, 0, 'offline kit must not reach the network')
assert.equal(legacy.compiled, 0, 'no 2.x compile may stand in for a refused 1.x program')
console.log(`D shaders 1 -> ${legacy.error.message.slice(0, 40)} fetches=0 compiled=0`)

console.log('GATE PASS: 2.x compiles; 99 refused at parser; 1 fails closed offline')
