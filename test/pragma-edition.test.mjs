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

// E  the same program with CR-only or CRLF breaks must classify and compile
// identically: the core lexer treats a lone CR as inline whitespace and never
// advances the line, so a document normalized only for the pragma scan would pass
// the gate and then fail inside compileGraph. The text that was classified has to
// be the text that is compiled.
for (const [label, eol] of [['CR', '\r'], ['CRLF', '\r\n']]) {
  for (const prefix of ['', '\uFEFF']) {
    const dsl = prefix + base.split('\n').join(eol)
    const v2eol = await attempt(dsl)
    assert.equal(v2eol.ok, true, `${label} 2.x program must compile: ${v2eol.error?.message}`)
    assert.equal(v2eol.compiled, 1, `${label}: exactly one compileGraph entry`)
    assert.equal(v2eol.graph.shaders, null, `${label}: no legacy edition`)
    assert.equal(v2eol.graph.passes.length, v2.graph.passes.length, `${label}: same passes as LF`)
    assert.equal(v2eol.fetches, 0, `${label}: no fetch`)

    const badEol = await attempt(dsl.replace('search synth', `search synth${eol}shaders 99`))
    assert.equal(badEol.ok, false, `${label}: shaders 99 must be refused`)
    assert.deepEqual(badEol.codes, ['P014'], `${label}: expected P014, got ${JSON.stringify(badEol.codes)}`)
    assert.equal(badEol.compiled, 0, `${label}: refused before compileGraph`)
    assert.equal(badEol.fetches, 0, `${label}: no fetch`)
  }
  console.log(`E ${label} 2.x compiles, 99 refused at parser, fetches=0`)
}

// F  The host loader is a contract: it is handed the program the author wrote
// (minus a leading BOM), once, whatever its line endings. Only the compiler gets
// the normalized copy.
for (const [label, eol] of [['LF', '\n'], ['CR', '\r'], ['CRLF', '\r\n']]) {
  const seen = []
  const graph = await compileDslForHost(core, base.split('\n').join(eol), {
    loadEffectsForDsl: async (text) => { seen.push(text) },
  })
  assert.deepEqual(seen, [base.split('\n').join(eol)], `${label}: loader sees the authored text once`)
  assert.ok(graph.passes.length > 0, `${label}: program compiled`)
  assert.equal(fetches, 0)
}
console.log('F loader receives authored text once for LF/CR/CRLF')

// G  A CR-only document whose lone breaks sit inside a quoted span must not have
// those bytes rewritten: a string literal is data, and turning a CR inside it into
// a raw LF would make the core lexer reject the program (L002). The normalizer has
// to leave quoted spans byte-exact while still normalizing the structural breaks
// around them. Both copies of the helper are exercised through the host compile
// path, with the exact text the compiler was handed observed at the core boundary.
for (const [label, mod] of [
  ['runtime', (await import('../src/runtime/shaders-pragma.js'))],
  ['export-kit', (await import('../export-kit/overlay/shaders-pragma.js'))],
]) {
  for (const [eolLabel, eol] of [['CR', '\r'], ['CRLF', '\r\n'], ['LF', '\n']]) {
    // A quoted span containing a lone CR, then a structural break of the same
    // flavour after the closing quote.
    const quoted = `search synth${eol}perlin().setLabel("a\rb")${eol}render(o0)`
    const seen = []
    const coreSeen = []
    const seenCore = {
      compileGraph: (text) => { coreSeen.push(text); return { passes: [{}], shaders: null } },
    }
    const graph = await mod.compileDslForHost(seenCore, quoted, {
      loadEffectsForDsl: async (text) => { seen.push(text) },
    })
    assert.equal(graph.passes.length, 1, `${label}/${eolLabel}: compiled`)
    assert.deepEqual(seen, [quoted], `${label}/${eolLabel}: loader sees the authored text once`)
    const handed = coreSeen[0]
    assert.equal(handed.includes('"a\rb"'), true, `${label}/${eolLabel}: CR inside the quoted span is preserved`)
    const structural = handed.slice(handed.indexOf('")'))
    assert.equal(structural.includes('\r'), false, `${label}/${eolLabel}: every structural break was rewritten to LF`)
  }
}
console.log('G quoted CR preserved; structural breaks normalized on both copies')

// H  A triple-quoted span is raw text: the core lexer scans it to the next `"""` with
// no escape handling, so a CR inside it is data. The normalizer must not treat the
// opening `"` as a one-character span (which would end at the second quote and leave
// the following CR to be rewritten as a structural break). Verified through the host
// compile path on both copies, with the literal re-read from the compiler input.
for (const [label, mod] of [
  ['runtime', (await import('../src/runtime/shaders-pragma.js'))],
  ['export-kit', (await import('../export-kit/overlay/shaders-pragma.js'))],
]) {
  for (const eol of ['\n', '\r']) {
    const literal = `let text = """a"b\rc"""`
    const quoted = ['search synth', literal, 'perlin().write(o0)', 'render(o0)'].join(eol)
    const coreSeen = []
    const graph = await mod.compileDslForHost(
      { compileGraph: (text) => { coreSeen.push(text); return { passes: [{}], shaders: null } } },
      quoted,
      { loadEffectsForDsl: async () => {} },
    )
    assert.equal(graph.passes.length, 1, `${label}: triple-quoted program compiles`)
    assert.equal(coreSeen.length, 1, `${label}: exactly one compileGraph entry`)
    const handed = coreSeen[0]
    assert.ok(handed.includes(literal), `${label}: the triple-quoted literal is byte-exact (${JSON.stringify(handed)})`)
    // The literal keeps its own CR, so check only the text around it: every other
    // break (a lone CR when the document is CR-separated) must read as LF.
    const structural = handed.split(literal).join('')
    assert.equal(structural.includes('\r'), false, `${label}: structural CR outside the literal was normalized`)
    assert.equal(structural.split('\n').length, 4, `${label}: the three structural breaks survive as LF`)
  }
}
console.log('H triple-quoted CR preserved; structural breaks normalized on both copies')

console.log('GATE PASS: 2.x compiles; 99 refused at parser; 1 fails closed offline')
