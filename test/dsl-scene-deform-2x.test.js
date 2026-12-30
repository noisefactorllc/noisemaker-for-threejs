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

test('deform() accepts a trailing comma and a comment between kwargs', { skip }, async () => {
  const c = await boot()
  assert.deepEqual(Object.keys(deformOf(c, 'mesh("box").deform(mode: "twist", strength: 0.5,)').kwargs), [
    'mode',
    'strength',
  ])
  assert.deepEqual(Object.keys(deformOf(c, 'mesh("box").deform(mode: "twist",)').kwargs), ['mode'])
  const commented = deformOf(c, 'mesh("box").deform(mode: "twist" /* tail */, strength: 0.5)')
  assert.deepEqual([commented.kwargs.mode.value, commented.kwargs.strength.value], ['twist', 0.5])
  // A bare comma is still a positional slot, so it is P001 at the comma, not a silent drop.
  const lead = parseDiagnostic(c, 'mesh("box").deform(, mode: "twist")')
  assert.deepEqual([lead.code, lead.stage], ['P001', 'parser'])
  assert.match(lead.message, /Unexpected token COMMA/)
  // `,,` leaves a positional slot open, so the following kwarg trips the mix guard.
  assert.equal(parseDiagnostic(c, 'mesh("box").deform(mode: "twist",, strength: 1)').code, 'P007')
})

test('a repeated heightMap kwarg rebinds to the last ref without disturbing later kwargs', { skip }, async () => {
  const c = await boot()
  const call = 'mesh("box").deform(mode: "heightMap", heightMap: o1, heightMap: o4, strength: 0.2)'
  const deform = deformOf(c, call)
  // Key order is first-seen order, and the last binding wins: `heightMap` keeps slot 2.
  assert.deepEqual(Object.keys(deform.kwargs), ['mode', 'heightMap', 'strength'])
  assert.deepEqual(plain(deform.kwargs.heightMap), { type: 'OutputRef', name: 'o4' })
  // Ref nodes carry no `loc`, so the surviving ref cannot drift the strength column below it.
  assert.equal('loc' in deform.kwargs.heightMap, false)
  const line = program(call).split('\n')[2]
  assert.equal(deform.kwargs.strength.loc.col, line.indexOf('0.2') + 1)
  assert.equal(deform.kwargs.strength.value, 0.2)
})

test('heightMap keeps the ref hole local: lookalikes stay Idents and refs must be bare', { skip }, async () => {
  const c = await boot()
  for (const [src, want] of [
    ['o7', { type: 'OutputRef', name: 'o7' }],
    ['o07', null],
    ['o10', null],
    ['o7x', { type: 'Ident', name: 'o7x' }],
    ['oa', { type: 'Ident', name: 'oa' }],
    ['o', { type: 'Ident', name: 'o' }],
    ['O1', { type: 'Ident', name: 'O1' }],
  ]) {
    const call = `mesh("box").deform(mode: "heightMap", heightMap: ${src})`
    if (want === null) {
      const diag = parseDiagnostic(c, call)
      assert.deepEqual([diag.code, diag.stage], ['L004', 'lexer'], src)
      assert.match(diag.message, /out of range; expected o0-o7/)
    } else {
      const node = deformOf(c, call).kwargs.heightMap
      assert.deepEqual(plain(node), want, src)
    }
  }
  // A suffix or index after the ref is a parser error, not a silently dropped member.
  assert.equal(parseDiagnostic(c, 'mesh("box").deform(mode: "heightMap", heightMap: o1.rgb)').code, 'P002')
})

test('an out-of-range heightMap points at the ref itself in every syntactic position', { skip }, async () => {
  const c = await boot()
  for (const [value, column] of [
    ['o8', 50],
    ['o8.rgb', 50],
    ['(o8)', 51],
  ]) {
    const call = `mesh("box").deform(mode: "heightMap", heightMap: ${value})`
    const source = program(call)
    let caught = null
    try {
      c.parse(c.lex(source))
    } catch (err) {
      caught = err.diagnostic
    }
    assert.ok(caught, `${value} must not parse`)
    assert.deepEqual([caught.code, caught.stage], ['L004', 'lexer'], value)
    // The diagnostic locates the offending ref, never the enclosing call or the closing paren.
    assert.deepEqual(caught.location, { line: 3, column }, value)
    assert.deepEqual(caught.span, { start: source.indexOf('o8'), end: source.indexOf('o8') + 2 }, value)
  }
})

test('an unterminated deform() at EOF is a parser error at the EOF position', { skip }, async () => {
  const c = await boot()
  // Missing ')' before a trailing EOL: the parser lands on the token after the last kwarg.
  for (const eol of ['\n', '\r\n']) {
    const diag = (() => {
      try {
        c.parse(c.lex(['search synth', 'seed 7', 'mesh("box").deform(mode: "twist",', ''].join(eol)))
        return null
      } catch (err) {
        return err.diagnostic
      }
    })()
    assert.deepEqual([diag.code, diag.stage], ['P007', 'parser'], JSON.stringify(eol))
    assert.match(diag.message, /Cannot mix positional and keyword arguments at line 4 col 1/)
  }
  // Missing kwarg value at EOF is P001, not an L-series lexer fault.
  const truncated = (() => {
    try {
      c.parse(c.lex('search synth\nseed 7\nmesh("box").deform(mode: "twist", strength:\n'))
      return null
    } catch (err) {
      return err.diagnostic
    }
  })()
  assert.deepEqual([truncated.code, truncated.stage], ['P001', 'parser'])
  assert.match(truncated.message, /Expected expression after '=' at line 4 col 1/)
})

test('kwarg names are case-sensitive identifiers, not matched case-insensitively', { skip }, async () => {
  const c = await boot()
  // The parser does not fold call names: `DEFORM` stays a distinct call, so the engine only
  // recognises the exact lowercase `deform` spelling.
  assert.equal(parseChain(c, 'mesh("box").DEFORM(mode: "twist")').at(-1).name, 'DEFORM')
  assert.equal(parseChain(c, 'mesh("box").Deform(mode: "twist")').at(-1).name, 'Deform')
  const upper = deformOf(c, 'mesh("box").deform(MODE: "twist")')
  assert.deepEqual(Object.keys(upper.kwargs), ['MODE'])
  assert.equal(upper.kwargs.MODE.value, 'twist')
  // An empty mode string is still a String node; mode validation is not the parser's job.
  assert.deepEqual(plain(deformOf(c, 'mesh("box").deform(mode: "")').kwargs.mode), { type: 'String', value: '' })
  // An unquoted mode is an Ident, so the String contract is worth asserting.
  assert.deepEqual(plain(deformOf(c, 'mesh("box").deform(mode: twist)').kwargs.mode), {
    type: 'Ident',
    name: 'twist',
  })
})

test('deform() kwargs survive a multiline call with 1-based line/column locs', { skip }, async () => {
  const c = await boot()
  for (const eol of ['\n', '\r\n']) {
    const call = ['mesh("box").deform(', '  mode: "twist",', '  strength: 0.5,', ')'].join(eol)
    const deform = deformOf(c, call, eol)
    assert.deepEqual(Object.keys(deform.kwargs), ['mode', 'strength'], JSON.stringify(eol))
    assert.deepEqual(deform.kwargs.mode.loc, { line: 4, col: 9 })
    assert.deepEqual(deform.kwargs.strength.loc, { line: 5, col: 13 })
  }
  // A tab is one column, so the loc stays comparable with the source text.
  const tabbed = deformOf(c, 'mesh("box").deform(\tmode: "twist")')
  assert.deepEqual(tabbed.kwargs.mode.loc, { line: 3, col: 27 })
})

test('line 3 columns agree with indexOf for every deform kwarg', { skip }, async () => {
  const c = await boot()
  const call = 'mesh("box").deform(mode: "twist", strength: 0.5)'
  const deform = deformOf(c, call)
  const line = program(call).split('\n')[2]
  assert.equal(deform.loc.col, line.indexOf('.deform') + 2)
  for (const [key, text] of [
    ['mode', '"twist"'],
    ['strength', '0.5'],
  ]) {
    assert.equal(deform.kwargs[key].loc.col, line.indexOf(text) + 1, key)
  }
})

test('deform Number kwargs keep the folded double, including two spellings of zero', { skip }, async () => {
  const c = await boot()
  const deform = deformOf(c, 'mesh("box").deform(mode: "twist", strength: 007, frequency: .5, seed: 0)')
  assert.deepEqual([deform.kwargs.strength.value, deform.kwargs.frequency.value, deform.kwargs.seed.value], [
    7,
    0.5,
    0,
  ])
  // -0 folds through unary minus and survives as IEEE-754 negative zero.
  const negZero = deformOf(c, 'mesh("box").deform(mode: "twist", strength: -0)').kwargs.strength
  assert.equal(negZero.type, 'Number')
  assert.ok(Object.is(negZero.value, -0), '-0 must not collapse to +0')
  // A trailing dot and a double dot are lexer boundaries, not truncated numbers.
  for (const bad of ['1.', '5.', '1..2', '1.5.2']) {
    assert.equal(parseDiagnostic(c, `mesh("box").deform(mode: "twist", strength: ${bad})`).code, 'P002', bad)
  }
  // Literal kwargs stay Number nodes even though arithmetic would fold them: the AST is unparsed.
  const folded = deformOf(c, 'mesh("box").deform(mode: "twist", strength: 0.5 * 2)')
  assert.deepEqual([folded.kwargs.strength.type, folded.kwargs.strength.value], ['Number', 1])
})

test('deform() is available outside mesh() and inside multi-arg scene()', { skip }, async () => {
  const c = await boot()
  // A bare deform() call is a plain Call, not an implicit modifier of the previous statement.
  const bare = parseCall(c, 'deform(mode: "twist")')
  assert.deepEqual([bare.type, bare.name, bare.args], ['Call', 'deform', []])
  assert.equal(bare.kwargs.mode.value, 'twist')
  // The `deform:` kwarg on mesh() is a binder, not a call: no chain grows.
  const binder = parseChain(c, 'mesh(deform: 3)')
  assert.equal(binder.length, 1)
  assert.equal(binder[0].kwargs.deform.value, 3)

  const scene = parseCall(c, 'scene(mesh("a").deform(mode: "twist"), mesh("b").deform(mode: "bend"))')
  assert.equal(scene.args.length, 2)
  assert.deepEqual(
    plain(scene.args).map((arg) => [arg.type, arg.chain.map((n) => n.name), arg.chain[1].kwargs.mode.value]),
    [
      ['Chain', ['mesh', 'deform'], 'twist'],
      ['Chain', ['mesh', 'deform'], 'bend'],
    ],
  )
})
