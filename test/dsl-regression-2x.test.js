// Offline Node regression tests for the Three.js 2.x DSL diagnostics covering
// undefined surface reads and duplicate output write targets.
//
// Pure Node, no network and no node_modules: the tests load the vendored core
// bundle (export-kit/engine, committed) plus three effect modules, exactly as
// the export kit does.
// Run: node --test test/dsl-regression-2x.test.js
import test from 'node:test'
import assert from 'node:assert/strict'

// The core bundle touches a few DOM globals while it evaluates.
globalThis.HTMLElement ??= class {}
globalThis.customElements ??= { define () {}, get () {}, whenDefined () { return Promise.resolve() } }
globalThis.window ??= globalThis
globalThis.document ??= {
  createElement: () => ({ style: {}, getContext: () => null, appendChild () {}, setAttribute () {} }),
  createElementNS: () => ({ style: {} }),
  head: { appendChild () {} },
  body: { appendChild () {} },
}

const { bootCore, finalizeEnums, registerEffectInstance } = await import('../src/effects/register-effect.js')

let engine = null
async function boot () {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [['synth', 'noise'], ['filter', 'invert'], ['filter', 'blur']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

const program = (lines, render = 'o0') => ['search filter, synth', ...lines, `render(${render})`].join('\n')
const compile = async (lines, render) => (await boot()).compileGraph(program(lines, render))
const reject = (lines, render) => compile(lines, render).then(() => null, e => e)
const sampled = (pass, name) => Object.values(pass.inputs || {}).filter(t => t === `global_${name}`).length
const writers = (g, name) => g.passes.filter(p => Object.values(p.outputs || {}).includes(`global_${name}`))
const readers = (g, name) => g.passes.filter(p => sampled(p, name) > 0)

// --- undefined surface read(x) -------------------------------------------------

test('read(missing) is a hard S001 with no graph, and the core still compiles after', async () => {
  const err = await reject(['noise().write(o0)', 'read(missing).invert().write(o1)'], 'o1')
  assert.ok(err, 'compile rejects an undefined surface read')
  assert.equal(err.code, 'ERR_COMPILATION_FAILED')
  assert.equal(err.passes, undefined, 'no partially built graph escapes')
  assert.ok(Array.isArray(err.diagnostics) && err.diagnostics.length > 0, 'diagnostics are present')
  const s001 = err.diagnostics.filter(d => d.code === 'S001')
  assert.equal(s001.length, 1, 'exactly one S001 for the bad read')
  assert.match(s001[0].message, /read\(\) requires a valid surface reference/)
  assert.equal(s001[0].location.line, 3, 'reported at the read() line')
  assert.ok(err.diagnostics.every(d => d.severity === 'error'))
  const after = await compile(['noise().write(o0)', 'read(o0).invert().write(o1)'], 'o1')
  assert.deepEqual(after.diagnostics ?? [], [], 'a valid read still compiles')
})

test('read() with no argument, null, and a string are all S001, never a silent surface', async () => {
  for (const call of ['read()', 'read(null)', 'read("o0")']) {
    const err = await reject([`${call}.write(o0)`], 'o0')
    assert.ok(err, `${call} must be rejected`)
    assert.equal(err.code, 'ERR_COMPILATION_FAILED')
    const s001 = err.diagnostics.filter(d => d.code === 'S001')
    assert.equal(s001.length, 1, `${call}: one S001`)
    assert.match(s001[0].message, /read\(\) requires a valid surface reference/)
  }
})

test('read() in chain position after a value is S001, not a second starter', async () => {
  const err = await reject(['read(o0).read(o1).write(o0)'], 'o0')
  assert.ok(err)
  assert.equal(err.code, 'ERR_COMPILATION_FAILED')
  const s001 = err.diagnostics.filter(d => d.code === 'S001')
  assert.equal(s001.length, 1)
  assert.match(s001[0].message, /starter node and cannot be chained inline/)
})

test('read(o3) never written this frame stays a legal prev-frame input', async () => {
  const g = await compile(['noise().write(o0)', 'read(o3).invert().write(o1)'], 'o1')
  assert.deepEqual(g.diagnostics ?? [], [], 'no diagnostic for an unwritten named surface')
  assert.equal(writers(g, 'o3').length, 0, 'nothing writes o3 this frame')
  const seen = readers(g, 'o3')
  assert.equal(seen.length, 1, 'exactly one pass samples global_o3')
  assert.equal(sampled(seen[0], 'o3'), 1)
})

test('read(o0) after write(o0) binds the in-frame writer, before the reader', async () => {
  const g = await compile(['noise().write(o0)', 'read(o0).invert().write(o1)'], 'o1')
  assert.deepEqual(g.diagnostics ?? [], [])
  const [w] = writers(g, 'o0')
  const [r] = readers(g, 'o0')
  assert.ok(w && r, 'both writer and reader exist')
  assert.ok(g.passes.indexOf(w) < g.passes.indexOf(r), 'writer dispatches before the reader')
})

test('read(o9) is lexer L004 (surface out of range), not a semantic read', async () => {
  const err = await reject(['noise().write(o0)', 'read(o9).invert().write(o1)'], 'o1')
  assert.ok(err)
  assert.equal(err.constructor.name, 'SyntaxError')
  assert.equal(err.diagnostic.code, 'L004')
  assert.match(err.diagnostic.message, /o0-o7/)
  assert.equal(err.diagnostics, undefined, 'it fails at lex time, before validation')
})

// --- duplicate output oN write targets ----------------------------------------

test('two chains writing o0 emit two ordered writers on that one surface', async () => {
  const g = await compile(['noise().write(o0)', 'noise().invert().write(o0)'], 'o0')
  assert.deepEqual(g.diagnostics ?? [], [], 'a duplicate write is not a diagnostic in 2.x')
  const two = writers(g, 'o0')
  assert.equal(two.length, 2)
  assert.deepEqual(two.map(p => p.id), ['node_1_write_blit', 'node_4_write_blit'])
  assert.ok(g.passes.indexOf(two[0]) < g.passes.indexOf(two[1]), 'source order is preserved')
  for (const w of two) {
    assert.equal(Object.values(w.outputs).filter(t => t === 'global_o0').length, 1, 'one target per pass')
  }
})

test('a duplicate write aliases no other output surface and is deterministic', async () => {
  const lines = ['noise().write(o7)', 'noise().invert().write(o7)']
  const g = await compile(lines, 'o7')
  assert.deepEqual(g.diagnostics ?? [], [])
  assert.equal(writers(g, 'o7').length, 2)
  for (let i = 0; i < 7; i++) assert.equal(writers(g, `o${i}`).length, 0, `o${i} untouched`)
  const again = await compile(lines, 'o7')
  assert.deepEqual(
    again.passes.map(p => [p.id, p.inputs, p.outputs]),
    g.passes.map(p => [p.id, p.inputs, p.outputs]),
    'repeat compile has identical topology')
})

test('a duplicate write keeps later reads on the freshest content of that surface', async () => {
  const g = await compile(
    ['noise().write(o0)', 'noise().invert().write(o0)', 'read(o0).blur().write(o1)'], 'o1')
  assert.deepEqual(g.diagnostics ?? [], [])
  const two = writers(g, 'o0')
  assert.equal(two.length, 2)
  assert.equal(writers(g, 'o1').length, 1)
  const [r] = readers(g, 'o0')
  assert.ok(r, 'the trailing chain reads global_o0')
  assert.ok(g.passes.indexOf(r) > g.passes.indexOf(two[1]), 'read follows both writes')
})

test('a duplicate write steals no other output surface', async () => {
  const g = await compile(
    ['noise().write(o0)', 'noise().invert().write(o0)', 'noise().blur().write(o1)'], 'o1')
  assert.deepEqual(g.diagnostics ?? [], [])
  assert.equal(writers(g, 'o0').length, 2)
  assert.equal(writers(g, 'o1').length, 1)
  for (let i = 2; i < 8; i++) assert.equal(writers(g, `o${i}`).length, 0, `o${i} untouched`)
})

// --- single-line /*...*/ block comments separate tokens -----------------------
//
// A block comment scans to the first `*/` and is inert to the token stream, so
// it must separate its neighbours rather than glue them: `filter/*c*/feedback()`
// has to lex exactly like `filter feedback()`.

const significant = (src, core) =>
  core.lex(src).filter(t => t.type !== 'COMMENT').map(t => `${t.type}:${t.lexeme}`)

test('a single-line block comment does not glue adjacent identifiers', async () => {
  const core = await boot()
  assert.deepEqual(
    core.lex('a/*c*/b').map(t => `${t.type}:${t.lexeme}`),
    ['IDENT:a', 'COMMENT:/*c*/', 'IDENT:b', 'EOF:'], 'the comment is its own token')
  assert.deepEqual(
    significant('search/*c*/synth', core),
    significant('search synth', core), 'search/*c*/synth is a search directive plus a namespace')
  assert.deepEqual(
    significant('filter/*c*/feedback()', core),
    significant('filter feedback()', core), 'a namespace and an effect name stay apart')
  assert.deepEqual(
    significant('gamut p3/*c*/noise()', core),
    significant('gamut p3 noise()', core), 'gamut p3/*c*/noise() keeps p3 and noise() separate')
})

test('a block comment is lexically equivalent to a space in every position', async () => {
  const core = await boot()
  for (const src of [
    'a/*c*/b',
    'filter/*c*/feedback()',
    '1/*c*/2',
    'o0/*c*/1',
    'noise/*c*/()',
    '.5/*c*/+1',
    'noise()/*c*/.blur()',
    'a/**/b',
    'search/*c*/synth, filter',
    'search synth\nnoise(1/*c*/,/*c*/2).write(o0)',
  ]) {
    const spaced = src.replace(/\/\*[\s\S]*?\*\//g, ' ')
    assert.notEqual(spaced, src, `fixture must contain a comment: ${src}`)
    assert.deepEqual(significant(src, core), significant(spaced, core), src)
  }
})

test('a commented chain still compiles to the same graph as the spaced form', async () => {
  const core = await boot()
  const compact = 'search filter, synth\nnoise()/*c*/.blur(2)/*c*/.write(o0)\nrender(o0)'
  const spaced = 'search filter, synth\nnoise() .blur(2) .write(o0)\nrender(o0)'
  const shape = (src) => {
    const g = core.compileGraph(src)
    return g.passes.map(p => [p.id, p.inputs, p.outputs])
  }
  assert.deepEqual(shape(compact), shape(spaced), 'comments change no pass topology')
})

test('the pragma fallback stripper separates tokens and keeps a comment before ;', async () => {
  for (const specifier of ['../src/runtime/shaders-pragma.js', '../export-kit/overlay/shaders-pragma.js']) {
    const { extractShadersPragma } = await import(specifier)
    // No core argument: the local comment stripper is what runs.
    const prog = (pragma) => `search synth\n${pragma}\nnoise().write(o0)`
    assert.equal(extractShadersPragma(prog('shaders/*c*/1')), '1', `${specifier}: shaders/*c*/1`)
    assert.equal(extractShadersPragma(prog('shaders 1')), '1', `${specifier}: baseline`)
    assert.equal(extractShadersPragma(prog('shaders 1/*c*/;')), '1', `${specifier}: comment before ;`)
    assert.equal(
      extractShadersPragma(prog('shaders 1.0.353/*c*/;')), '1.0.353',
      `${specifier}: patch version with a comment before ;`)
    assert.equal(extractShadersPragma(prog('shaders 1 // c')), '1', `${specifier}: trailing line comment`)
    assert.equal(
      extractShadersPragma('search/*c*/synth\nshaders 1\nnoise().write(o0)'), '1',
      `${specifier}: a commented search line still counts as search`)
    // A multi-line comment between directives must not join the two lines.
    assert.equal(
      extractShadersPragma('search synth\n/*a\nb*/\nshaders 1\nnoise().write(o0)'), '1',
      `${specifier}: multi-line comment keeps its line breaks`)
  }
})
