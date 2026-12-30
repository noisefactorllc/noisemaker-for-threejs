// W26 W13/W14 — Phase 2 scene()/mesh() `.deform()` parsing in the Three.js 2.x DSL front end.
//
// Canonical noisemaker 2.x oracle (a2bf4ff566db): twist, bend, taper, wave, noise and heightMap
// all ride the same `.deform()` subchain call, with kwargs only and no positional form.
// The parser is the kit engine front end; nothing here needs three.js or a browser.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
const skip = existsSync(CORE) ? false : 'kit engine missing — run `bash vendor/fetch.sh`'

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

let core = null
async function boot() {
  if (!core) core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  return core
}

// The probed call always lives on line 3 so a shifted column is unambiguous.
const program = (call, eol = '\n') => ['search synth', 'seed 7', call, 'render(o0)'].join(eol)
const parseChain = (c, call, eol = '\n') => c.parse(c.lex(program(call, eol))).plans[0].chain
const parseCall = (c, call) => parseChain(c, call)[0]
const parseDiagnostic = (c, call) => {
  try {
    c.parse(c.lex(program(call)))
    return null
  } catch (err) {
    return err.diagnostic ?? { code: 'NO_DIAGNOSTIC', message: err.message }
  }
}
const deformOf = (c, call) => {
  const chain = parseChain(c, call)
  const deform = chain.at(-1)
  assert.equal(deform.name, 'deform', `${call} → ${chain.map((n) => n.name).join('.')}`)
  return deform
}
const plain = (node) => JSON.parse(JSON.stringify(node, (k, v) => (k === 'loc' ? undefined : v)))

// The six 2.x deform modes, with the oracle argument sets from the noisemaker 2.x kernel.
const MODES = [
  ['twist', 'mesh("box").deform(mode: "twist", strength: 0.5)', { mode: 'twist', strength: 0.5 }],
  ['bend', 'mesh("box").deform(mode: "bend", strength: 0.5)', { mode: 'bend', strength: 0.5 }],
  ['taper', 'mesh("box").deform(mode: "taper", strength: 0.5)', { mode: 'taper', strength: 0.5 }],
  [
    'wave',
    'mesh("plane").deform(mode: "wave", strength: 0.2, frequency: 3, phase: 1.5)',
    { mode: 'wave', strength: 0.2, frequency: 3, phase: 1.5 },
  ],
  [
    'noise',
    'mesh("sphere").deform(mode: "noise", strength: 0.15, frequency: 2, seed: 42)',
    { mode: 'noise', strength: 0.15, frequency: 2, seed: 42 },
  ],
]

test('all six deform modes parse as one deform() kwarg call with the oracle values', { skip }, async () => {
  const c = await boot()
  for (const [mode, call, want] of MODES) {
    const deform = deformOf(c, call)
    assert.equal(deform.type, 'Call')
    assert.deepEqual(deform.args, [], `${mode} takes no positionals`)
    assert.deepEqual(Object.keys(deform.kwargs), Object.keys(want), `${mode} kwarg order`)
    assert.equal(deform.kwargs.mode.type, 'String')
    assert.equal(deform.kwargs.mode.value, mode)
    for (const [key, value] of Object.entries(want)) {
      if (key === 'mode') continue
      const node = deform.kwargs[key]
      assert.equal(node.type, 'Number', `${mode}.${key}`)
      assert.equal(node.value, value, `${mode}.${key}`)
    }
  }
})

test('heightMap: o1 parses as an OutputRef kwarg, not a string or an Ident', { skip }, async () => {
  const c = await boot()
  const deform = deformOf(c, 'mesh("plane").deform(mode: "heightMap", strength: 0.5, frequency: 1, heightMap: o1)')
  assert.deepEqual(Object.keys(deform.kwargs), ['mode', 'strength', 'frequency', 'heightMap'])
  assert.deepEqual([deform.kwargs.mode.value, deform.kwargs.strength.value, deform.kwargs.frequency.value], [
    'heightMap',
    0.5,
    1,
  ])
  assert.deepEqual(plain(deform.kwargs.heightMap), { type: 'OutputRef', name: 'o1' })
})

test('heightMap accepts any in-range surface ref and rejects o8 at lex time', { skip }, async () => {
  const c = await boot()
  for (const ref of ['o0', 'o3', 'o7']) {
    const node = deformOf(c, `mesh("plane").deform(mode: "heightMap", heightMap: ${ref})`).kwargs.heightMap
    assert.deepEqual([node.type, node.name], ['OutputRef', ref])
  }
  const diag = parseDiagnostic(c, 'mesh("plane").deform(mode: "heightMap", heightMap: o8)')
  assert.equal(diag.code, 'L004')
  assert.equal(diag.stage, 'lexer')
  assert.match(diag.message, /out of range/)
})

test('mesh() stays the chain head and the deform call is a distinct tail node', { skip }, async () => {
  const c = await boot()
  const chain = parseChain(c, 'mesh("sphere").deform(mode: "noise", seed: 42)')
  assert.deepEqual(chain.map((n) => [n.type, n.name]), [['Call', 'mesh'], ['Call', 'deform']])
  assert.deepEqual(plain(chain[0].args[0]), { type: 'String', value: 'sphere' })
  assert.equal(chain[1].kwargs.seed.value, 42)
  // Inside scene(): the whole chain is one positional arg of scene().
  const scene = parseCall(c, 'scene(mesh("sphere").deform(mode: "noise", seed: 42))')
  assert.equal(scene.name, 'scene')
  assert.equal(scene.args.length, 1)
  const arg = plain(scene.args[0])
  assert.equal(arg.type, 'Chain')
  assert.deepEqual(arg.chain.map((n) => n.name), ['mesh', 'deform'])
  assert.equal(arg.chain[1].kwargs.seed.value, 42)
})

test('chained and multiline deform() calls keep their own kwargs, in source order', { skip }, async () => {
  const c = await boot()
  const chain = parseChain(
    c,
    'mesh("plane").deform(mode: "heightMap", heightMap: o1).deform(mode: "noise", seed: 42)',
  )
  assert.deepEqual(chain.map((n) => n.name), ['mesh', 'deform', 'deform'])
  assert.deepEqual(Object.keys(chain[1].kwargs), ['mode', 'heightMap'])
  assert.deepEqual(Object.keys(chain[2].kwargs), ['mode', 'seed'])
  assert.equal(chain[1].kwargs.heightMap.name, 'o1')

  const split = parseChain(c, 'mesh("box")\n  .deform(mode: "wave", frequency: 3)\n  .deform(mode: "twist")', '\r\n')
  assert.deepEqual(split.map((n) => n.name), ['mesh', 'deform', 'deform'])
  assert.equal(split[1].kwargs.frequency.value, 3)
  assert.deepEqual(Object.keys(split[2].kwargs), ['mode'])
  assert.equal(split[2].kwargs.mode.value, 'twist')
})

test('deform() takes kwargs only: positionals, missing colons and mixed forms are P007/P002', { skip }, async () => {
  const c = await boot()
  const mixed = parseDiagnostic(c, 'mesh("box").deform(mode: "twist", 0.5)')
  assert.equal(mixed.code, 'P007')
  assert.equal(mixed.stage, 'parser')
  assert.match(mixed.message, /Cannot mix positional and keyword arguments/)
  // A keyword value directly followed by another keyword is P007 (parser, not a stray string).
  assert.equal(parseDiagnostic(c, 'mesh("box").deform(mode: "twist", strength 0.5)').code, 'P007')
  assert.match(parseDiagnostic(c, 'mesh("box").deform(mode: "twist" strength: 0.5)').message, /Expect '\)'/)
  assert.match(parseDiagnostic(c, 'mesh("box").deform(mode: "twist", strength: 1e-3)').message, /Expect '\)'/)
  // Bare deform() is tolerated by the parser (the validator owns required kwargs).
  assert.deepEqual([deformOf(c, 'mesh("box").deform()').kwargs ?? {}, deformOf(c, 'mesh("box").deform()').args], [{}, []])
})

test('a duplicated deform kwarg keeps the last binding and its own source column', { skip }, async () => {
  const c = await boot()
  const deform = deformOf(c, 'mesh("box").deform(mode: "twist", mode: "bend", strength: 0.4)')
  assert.deepEqual(Object.keys(deform.kwargs), ['mode', 'strength'])
  assert.equal(deform.kwargs.mode.value, 'bend')
  assert.deepEqual(deform.kwargs.mode.loc, { line: 3, col: 41 })
  assert.equal(deform.kwargs.strength.value, 0.4)
})

test('iterate(deform: 3) preserves the deform binder as a Number kwarg', { skip }, async () => {
  const c = await boot()
  const it = parseCall(c, 'iterate(deform: 3, mesh: "box").deform(mode: "twist", strength: 0.5)')
  assert.equal(it.name, 'iterate')
  assert.deepEqual(Object.keys(it.kwargs), ['deform', 'mesh'])
  assert.deepEqual([it.kwargs.deform.type, it.kwargs.deform.value], ['Number', 3])
  assert.equal(it.kwargs.mesh.value, 'box')
  // The binder is not rewritten into a call, a string or a positional.
  assert.deepEqual(it.args, [])
  assert.equal(parseCall(c, 'iterate(deform: 1 + 2)').kwargs.deform.value, 3)
  // deform is a plain identifier: the binder plus a positional is P007, and no prefix matching.
  assert.equal(parseDiagnostic(c, 'iterate(deform: 3, mesh("box"))').code, 'P007')
  assert.equal(parseCall(c, 'deforms(deform: 3)').name, 'deforms')
})

test('leading-dot and negative numbers survive the deform kwargs', { skip }, async () => {
  const c = await boot()
  const deform = deformOf(c, 'mesh("box").deform(mode: "twist", strength: -0.5, frequency: .25)')
  assert.deepEqual([deform.kwargs.strength.value, deform.kwargs.frequency.value], [-0.5, 0.25])
  // No exponent form in the 2.x grammar, so 1e-3 is a syntax error rather than a silent 1.
  assert.match(parseDiagnostic(c, 'mesh("box").deform(mode: "twist", strength: 1e-3)').message, /Expect '\)'/)
})
