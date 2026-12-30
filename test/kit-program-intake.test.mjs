import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Intake (2.x): the compiled program a kit consumer actually receives is the
// `const DSL = {{NM_DSL_JSON}};` literal exported into export-kit/kit/index.template.html.
// This test recovers that literal the way the export writes it, parses it back as
// JSON, and feeds the shipped engine the same way test/seed-held.test.mjs boots it.
const TEMPLATE = fileURLToPath(new URL('../export-kit/kit/index.template.html', import.meta.url))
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

let engine = null
async function boot () {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  const { default: noise } = await import('../export-kit/engine/effects/synth/noise.js')
  await registerEffectInstance(core, 'synth', 'noise', noise, choices)
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

const PROGRAM = [
  'search synth',
  'migration 12',
  'seed 7',
  'noise(octaves: 2.5, _id: "hero").write(o0)',
  'render(o0)',
].join('\n')

// The export substitute replaces the placeholder with JSON.stringify(dsl). Recover
// the literal from the spliced template and prove it survives as a JS string.
function recoverDslLiteral (html) {
  const marker = 'const DSL = '
  const at = html.indexOf(marker)
  assert.ok(at >= 0, 'template must declare `const DSL = {{NM_DSL_JSON}};`')
  assert.ok(!html.includes('{{NM_DSL_JSON}}'), 'placeholder must be consumed by the export splice')
  const end = html.indexOf(';\n', at + marker.length)
  assert.ok(end > at, 'DSL statement must be terminated')
  return html.slice(at + marker.length, end)
}

test('the exported DSL literal compiles to the seeded keyed hero program', { skip }, async () => {
  const template = readFileSync(TEMPLATE, 'utf8')
  const spliced = template.replace(/\{\{NM_DSL_JSON\}\}/g, JSON.stringify(PROGRAM))
  const literal = recoverDslLiteral(spliced)

  // Quoting: the literal is JSON, so it re-parses to the exact source, its quotes are
  // escaped for the surrounding JS string, and it cannot close the hosting <script>.
  const dsl = JSON.parse(literal)
  assert.equal(dsl, PROGRAM)
  assert.ok(literal.startsWith('"') && literal.endsWith('"'), 'literal must be a quoted JSON string')
  assert.equal(JSON.stringify(dsl), literal, 'literal is exactly JSON.stringify of the program')
  assert.ok(!literal.includes('"_id"'), 'inner quotes stay escaped, not raw')
  assert.ok(!literal.includes(String.fromCharCode(10)) && !literal.includes('</'), 'no raw newline or script terminator')

  const core = await boot()
  const graph = core.compileGraph(dsl)
  assert.equal(graph.renderSurface, 'o0')
  assert.equal(graph.shaders, null, '2.x program stays off the 1.x edition lane')

  const noise = graph.passes.filter(pass => pass.effectFunc === 'noise')
  assert.equal(noise.length, 1)
  const [hero] = noise

  // Label preservation: `_id: "hero"` survives the round trip and keys the element.
  const plan = core.compile(dsl).plans[0].chain[0]
  assert.equal(plan.args._id, 'hero')
  assert.equal(plan.keyName, 'hero')
  assert.equal(hero.stateId, 'id_hero@synth.noise')
  assert.deepEqual(graph.elementKeys.hero, { op: 'synth.noise', key: 'id_hero@synth.noise', state: {} })
  assert.deepEqual(Object.keys(graph.stepStateKeys), ['0'])

  // Integer value 3: `octaves: 2.5` is normalised to the integer 3, while the authored
  // argument remains the parsed number 2.5.
  assert.equal(hero.uniforms.octaves, 3)
  assert.ok(Number.isInteger(hero.uniforms.octaves))
  assert.equal(hero.uniforms.seed, 28)
  assert.equal(graph.passes.find(pass => pass.nodeId === 'node_1').outputs.color, 'global_o0')
})

test('the intake program is compiled through the DSL literal from the template', { skip }, async () => {
  const core = await boot()
  const template = readFileSync(TEMPLATE, 'utf8')
  const literal = recoverDslLiteral(template.replace(/\{\{NM_DSL_JSON\}\}/g, JSON.stringify(PROGRAM)))

  // Without the splice the placeholder is not JSON: the raw statement must fail to
  // parse rather than compile an empty program silently.
  const rawAt = template.indexOf('const DSL = ') + 'const DSL = '.length
  const rawLiteral = template.slice(rawAt, template.indexOf(';\n', rawAt))
  assert.equal(rawLiteral, '{{NM_DSL_JSON}}')
  assert.throws(() => JSON.parse(rawLiteral), SyntaxError)

  // A bad shader edition is refused at the parser, before any effect work.
  const bad = JSON.parse(literal).replace('migration 12', 'shaders 99\nmigration 12')
  let error = null
  try { core.compileGraph(bad) } catch (e) { error = e }
  assert.ok(error, 'shaders 99 must be rejected')
  assert.equal(error.diagnostic.code, 'P014')
  assert.equal(error.diagnostic.stage, 'parser')
  assert.deepEqual(error.diagnostic.location, { line: 2, column: 9 })
})

// ---- intake hardening: malformed programs and directive boundaries ------------------

function diagnosticsOf (error) {
  if (Array.isArray(error && error.diagnostics)) return error.diagnostics
  if (error && error.diagnostic) return [error.diagnostic]
  return []
}

function rejection (core, source) {
  try {
    core.compileGraph(source)
  } catch (error) {
    return { error, diagnostics: diagnosticsOf(error) }
  }
  assert.fail(`program must be rejected: ${JSON.stringify(source)}`)
}

// Every malformed intake program is refused by the lexer/parser before any effect
// work, with a single error diagnostic carrying the offending line and column.
const MALFORMED = [
  ['empty source', '', 'P004', 'parser', { line: 1, column: 1 }],
  ['whitespace only', ' \n\t\r\n ', 'P004', 'parser', { line: 3, column: 2 }],
  ['comment only', '// nothing to compile\n', 'P004', 'parser', { line: 2, column: 1 }],
  ['missing search directive', 'noise().write(o0)\nrender(o0)', 'P004', 'parser', { line: 2, column: 11 }],
  ['duplicate search directive', 'search synth\nsearch synth\nnoise().write(o0)\nrender(o0)', 'P004', 'parser', { line: 2, column: 1 }],
  ['unknown namespace', 'search bogus\nnoise().write(o0)\nrender(o0)', 'P004', 'parser', { line: 1, column: 8 }],
  ['namespace missing', 'search\nnoise().write(o0)\nrender(o0)', 'P004', 'parser', { line: 2, column: 1 }],
  ['unterminated string', 'search synth\nnoise(_id: "hero).write(o0)\nrender(o0)', 'L002', 'lexer', { line: 2, column: 12 }],
  ['unterminated comment', 'search synth\n/* open\nnoise().write(o0)', 'L003', 'lexer', { line: 2, column: 1 }],
  ['byte order mark', '\ufeffsearch synth\nnoise().write(o0)\nrender(o0)', 'L001', 'lexer', { line: 1, column: 1 }],
  ['write surface out of range', 'search synth\nnoise().write(o8)\nrender(o0)', 'L004', 'lexer', { line: 2, column: 15 }],
  ['render surface out of range', 'search synth\nnoise().write(o0)\nrender(o8)', 'L004', 'lexer', { line: 3, column: 8 }],
  ['seed above uint32', 'search synth\nseed 4294967296\nnoise().write(o0)\nrender(o0)', 'P011', 'parser', { line: 2, column: 6 }],
  ['negative seed', 'search synth\nseed -1\nnoise().write(o0)\nrender(o0)', 'P011', 'parser', { line: 2, column: 6 }],
  ['fractional seed', 'search synth\nseed 7.5\nnoise().write(o0)\nrender(o0)', 'P011', 'parser', { line: 2, column: 6 }],
  ['seed twice', 'search synth\nseed 1\nseed 2\nnoise().write(o0)\nrender(o0)', 'P011', 'parser', { line: 3, column: 1 }],
  ['seed after a statement', 'search synth\nnoise().write(o0)\nseed 1\nrender(o0)', 'P011', 'parser', { line: 3, column: 1 }],
  ['seed before search', 'seed 1\nsearch synth\nnoise().write(o0)\nrender(o0)', 'P011', 'parser', { line: 1, column: 1 }],
  ['migration zero', 'search synth\nmigration 0\nnoise().write(o0)\nrender(o0)', 'P013', 'parser', { line: 2, column: 11 }],
  ['migration above uint32', 'search synth\nmigration 4294967296\nnoise().write(o0)\nrender(o0)', 'P013', 'parser', { line: 2, column: 11 }],
  ['gamut not p3', 'search synth\ngamut srgb\nnoise().write(o0)\nrender(o0)', 'P012', 'parser', { line: 2, column: 7 }],
  ['duplicate render', 'search synth\nnoise().write(o0)\nrender(o0)\nrender(o0)', 'P001', 'parser', { line: 4, column: 1 }],
  ['shaders 99', 'search synth\nshaders 99\nnoise().write(o0)\nrender(o0)', 'P014', 'parser', { line: 2, column: 9 }],
  ['shaders 2.0', 'search synth\nshaders 2.0\nnoise().write(o0)\nrender(o0)', 'P014', 'parser', { line: 2, column: 9 }],
  ['shaders four components', 'search synth\nshaders 1.0.353.1\nnoise().write(o0)\nrender(o0)', 'P014', 'parser', { line: 2, column: 9 }],
]

for (const [name, source, code, stage, location] of MALFORMED) {
  test(`malformed intake is rejected at the ${stage}: ${name}`, { skip }, async () => {
    const core = await boot()
    const { error, diagnostics } = rejection(core, source)

    assert.ok(error instanceof SyntaxError, `${name} must raise the parser SyntaxError`)
    assert.equal(diagnostics.length, 1, `${name} reports exactly one diagnostic`)
    const [diagnostic] = diagnostics
    assert.equal(diagnostic.code, code)
    assert.equal(diagnostic.stage, stage)
    assert.equal(diagnostic.severity, 'error')
    assert.deepEqual(diagnostic.location, location, `${name} points at the offending token`)
    assert.equal(typeof diagnostic.message, 'string')
    assert.ok(diagnostic.message.length > 0)
  })
}

test('directive boundaries accept the last legal value and the first illegal one', { skip }, async () => {
  const core = await boot()
  const wrap = lines => ['search synth', ...lines, 'noise().write(o0)', 'render(o0)'].join('\n')

  // seed and migration are uint32: 0..4294967295 inclusive.
  for (const seed of [0, 4294967295]) {
    const graph = core.compileGraph(wrap([`seed ${seed}`]))
    assert.equal(graph.passes.length, 2)
    assert.equal(graph.shaders, null, 'a seed alone stays on the 2.x lane')
  }
  for (const migration of [1, 4294967295]) {
    assert.equal(core.compileGraph(wrap([`migration ${migration}`])).passes.length, 2)
  }
  assert.equal(rejection(core, wrap(['migration 0'])).diagnostics[0].code, 'P013')

  // Output surfaces stop at o7; o7 renders, o8 is refused on the intake path.
  assert.equal(core.compileGraph(wrap([]).replace('render(o0)', 'render(o7)')).renderSurface, 'o7')
  assert.equal(rejection(core, wrap([]).replace('render(o0)', 'render(o8)')).diagnostics[0].code, 'L004')

  // The 1.x edition lane is reported verbatim when it is well formed.
  for (const version of ['1', '1.0', '1.0.353', '1.1']) {
    assert.equal(core.compileGraph(wrap([`shaders ${version}`])).shaders, version)
  }
  assert.equal(core.compileGraph(wrap(['gamut p3'])).gamut, 'p3')

  // Omitting the render directive is allowed and defaults to the first surface.
  assert.equal(core.compileGraph(['search synth', 'noise().write(o0)'].join('\n')).renderSurface, 'o0')

  // CRLF line endings are the same program, keys included.
  const crlf = core.compileGraph('search synth\r\nseed 7\r\nnoise(_id: "hero").write(o0)\r\nrender(o0)\r\n')
  assert.deepEqual(Object.keys(crlf.elementKeys), ['hero'])
  assert.equal(crlf.passes.find(pass => pass.effectFunc === 'noise').stateId, 'id_hero@synth.noise')
})

test('intake refuses non-text source and non-parser rejections stay distinguishable', { skip }, async () => {
  const core = await boot()

  // Only a string reaches the lexer: JSON intake of a wrong type fails loudly.
  for (const value of [null, undefined, 42, ['search synth']]) {
    const { error } = rejection(core, value)
    assert.equal(error.constructor.name, 'TypeError')
    assert.equal(error.message, 'compileGraph: source must be a string')
    assert.equal(diagnosticsOf(error).length, 0, 'a type error carries no diagnostic')
  }

  // A well-formed program naming an unknown effect fails later, at pipeline stage,
  // and is not confusable with a syntax rejection. The unknown effect also loses its
  // input, so it reports the follow-on write error too.
  const pipeline = [
    ['unknown effect', 'search synth\nnosuch().write(o0)\nrender(o0)', ['S001', 'S005']],
    ['unknown argument', 'search synth\nnoise(zork: 1).write(o0)\nrender(o0)', ['S001']],
  ]
  for (const [name, source, codes] of pipeline) {
    const { error, diagnostics } = rejection(core, source)
    assert.equal(error.code, 'ERR_COMPILATION_FAILED', `${name} uses the pipeline error code`)
    assert.ok(!(error instanceof SyntaxError), `${name} is not a syntax rejection`)
    assert.deepEqual(diagnostics.map(d => d.code), codes, `${name} reports its semantic diagnostics`)
    assert.ok(diagnostics.every(d => d.severity === 'error' && typeof d.message === 'string'))
  }
})

// Directive values that look almost legal: each must be refused at the value token
// (or, when the value is absent, at the token that follows it), never coerced.
const NEAR_MISS = [
  ['shaders zero', 'shaders 0', 'P014', { line: 2, column: 9 }],
  ['shaders two', 'shaders 2', 'P014', { line: 2, column: 9 }],
  ['shaders leading zero', 'shaders 01', 'P014', { line: 2, column: 9 }],
  ['shaders leading dot', 'shaders .1', 'P014', { line: 2, column: 9 }],
  ['shaders five components', 'shaders 1.0.353.0.1', 'P014', { line: 2, column: 9 }],
  ['shaders trailing dot', 'shaders 1.', 'P014', { line: 2, column: 10 }],
  ['shaders negative', 'shaders -1', 'P014', { line: 2, column: 9 }],
  ['shaders without value', 'shaders', 'P014', { line: 3, column: 1 }],
  ['shaders twice', 'shaders 1\nshaders 1', 'P014', { line: 3, column: 1 }],
  ['migration twice', 'migration 1\nmigration 2', 'P013', { line: 3, column: 1 }],
  ['gamut case', 'gamut P3', 'P012', { line: 2, column: 7 }],
  ['gamut without value', 'gamut', 'P012', { line: 3, column: 1 }],
  ['gamut twice', 'gamut p3\ngamut p3', 'P012', { line: 3, column: 1 }],
  ['seed negative zero', 'seed -0', 'P011', { line: 2, column: 6 }],
  ['seed signed', 'seed +1', 'P011', { line: 2, column: 6 }],
  ['seed without value', 'seed', 'P011', { line: 3, column: 1 }],
]

test('near-miss directive values are refused at the value token', { skip }, async () => {
  const core = await boot()
  const wrap = lines => ['search synth', ...lines, 'noise().write(o0)', 'render(o0)'].join('\n')

  for (const [name, directive, code, location] of NEAR_MISS) {
    const { error, diagnostics } = rejection(core, wrap([directive]))
    assert.ok(error instanceof SyntaxError, `${name} must be a syntax rejection`)
    assert.equal(diagnostics.length, 1, `${name} reports exactly one diagnostic`)
    assert.equal(diagnostics[0].code, code, name)
    assert.equal(diagnostics[0].stage, 'parser', name)
    assert.deepEqual(diagnostics[0].location, location, name)
    // Rejection is deterministic: the same program reports the same code and anchor.
    const again = rejection(core, wrap([directive]))
    assert.equal(again.diagnostics[0].code, code, `${name} is stable across runs`)
    assert.deepEqual(again.diagnostics[0].location, location, `${name} anchor is stable`)
    assert.equal(again.diagnostics[0].message, diagnostics[0].message, `${name} message is stable`)
  }
})

test('surface references are validated digit for digit, not truncated', { skip }, async () => {
  const core = await boot()
  const program = surface => ['search synth', `noise().write(${surface})`, 'render(o0)'].join('\n')

  // o7 is the last surface and renders; zero padding is out of range, so `o07` is
  // refused rather than silently read as o7.
  const o7 = core.compileGraph(['search synth', 'noise().write(o7)', 'render(o7)'].join('\n'))
  assert.equal(o7.renderSurface, 'o7')
  assert.equal(o7.passes.find(pass => pass.effectFunc === 'noise').outputs.fragColor, 'node_0_out')

  for (const surface of ['o07', 'o00', 'o9', 'o10']) {
    const { diagnostics } = rejection(core, program(surface))
    assert.equal(diagnostics[0].code, 'L004', `${surface} is out of range`)
    assert.equal(diagnostics[0].stage, 'lexer', surface)
  }

  // A source ref is not a write target; an empty or over-full render is malformed.
  assert.equal(rejection(core, program('s9')).diagnostics[0].code, 'P005')
  assert.equal(rejection(core, 'search synth\nnoise().write(o0)\nrender()').diagnostics[0].code, 'P005')
  const twoSurfaces = rejection(core, 'search synth\nnoise().write(o0)\nrender(o0,o1)')
  assert.equal(twoSurfaces.diagnostics[0].code, 'P002')
  assert.deepEqual(twoSurfaces.diagnostics[0].location, { line: 3, column: 10 })
})

test('seed digits are read as an integer literal, never evaluated', { skip }, async () => {
  const core = await boot()
  const seeded = value => core.compileGraph(
    `search synth\nseed ${value}\nnoise(_id: "hero").write(o0)\nrender(o0)`
  ).passes.find(pass => pass.effectFunc === 'noise').uniforms.seed

  // Leading zeros are the same integer; the maximum uint32 is 4294967295.
  assert.equal(seeded('007'), seeded('7'), 'leading zeros do not change the seed')
  assert.equal(seeded('0000'), seeded('0'))
  assert.equal(Number.isInteger(seeded('4294967295')), true)

  // Exponent and hex spellings are not numbers here: they fail at the parser
  // instead of being evaluated into a seed.
  for (const value of ['1e3', '0x10']) {
    const { error, diagnostics } = rejection(core, `search synth\nseed ${value}\nnoise().write(o0)`)
    assert.ok(error instanceof SyntaxError, `${value} must not be a seed`)
    assert.equal(diagnostics[0].code, 'P001', `${value} is a stray token`)
  }
})

test('line endings change neither the diagnostics nor the accepted program', { skip }, async () => {
  const core = await boot()

  // A duplicate render keeps its line and column under CRLF, exactly as under LF.
  const lf = rejection(core, 'search synth\nnoise().write(o0)\nrender(o0)\nrender(o0)')
  const crlf = rejection(core, 'search synth\r\nnoise().write(o0)\r\nrender(o0)\r\nrender(o0)')
  assert.equal(lf.diagnostics[0].code, 'P001')
  assert.deepEqual(crlf.diagnostics[0].location, lf.diagnostics[0].location)
  assert.equal(crlf.diagnostics[0].message, lf.diagnostics[0].message)

  // A lone CR does not start a new line, so the column counts through it instead.
  const cr = rejection(core, 'search synth\rnoise().write(o0)\rrender(o0)\rrender(o0)')
  assert.equal(cr.diagnostics[0].code, 'P001')
  assert.deepEqual(cr.diagnostics[0].location, { line: 1, column: 43 })

  // A tab advances exactly one column, so the anchor still lands on the value.
  const tab = rejection(core, 'search synth\n\tseed -1\nnoise().write(o0)')
  assert.equal(tab.diagnostics[0].code, 'P011')
  assert.deepEqual(tab.diagnostics[0].location, { line: 2, column: 7 })

  // Splicing with CRLF endings recovers the same program the export writes.
  const crlfProgram = ['search synth', 'seed 7', 'noise(_id: "hero").write(o0)', 'render(o0)'].join('\r\n')
  const literal = recoverDslLiteral(
    readFileSync(TEMPLATE, 'utf8').replace(/\{\{NM_DSL_JSON\}\}/g, () => JSON.stringify(crlfProgram))
  )
  assert.equal(JSON.parse(literal), crlfProgram)
  assert.equal(core.compileGraph(JSON.parse(literal)).passes.find(p => p.effectFunc === 'noise').stateId,
    'id_hero@synth.noise')
})

test('an empty program is only accepted once it names a surface', { skip }, async () => {
  const core = await boot()

  // `search synth` alone has nothing to expand: it fails past the parser, with no
  // syntax diagnostic, so it cannot be mistaken for a directive error.
  const bare = rejection(core, 'search synth')
  assert.ok(!(bare.error instanceof SyntaxError), 'a bare search is not a syntax rejection')
  assert.equal(bare.error.code, 'ERR_EXPANSION_FAILED')
  assert.equal(bare.diagnostics.length, 0)

  // Declaring the surface makes the same program compile to an empty graph.
  const empty = core.compileGraph('search synth\nrender(o0)')
  assert.deepEqual(empty.passes, [])
  assert.equal(empty.renderSurface, 'o0')
  assert.equal(empty.shaders, null)

  // A statement that never writes fails at pipeline stage with a semantic code.
  const noWrite = rejection(core, 'search synth\nnoise()\nrender(o0)')
  assert.equal(noWrite.error.code, 'ERR_COMPILATION_FAILED')
  assert.deepEqual(noWrite.diagnostics.map(d => d.code), ['S001'])
})

test('a duplicate search wins over the namespace that follows it', { skip }, async () => {
  const core = await boot()

  // `search synth,filter` is a legal order; the repeat is what is refused, and it
  // is refused before the trailing namespace is validated.
  assert.equal(core.compileGraph('search synth,filter\nnoise().write(o0)\nrender(o0)').passes.length, 2)
  const duplicate = rejection(core, 'search synth\nsearch')
  assert.equal(duplicate.diagnostics[0].code, 'P004')
  assert.deepEqual(duplicate.diagnostics[0].location, { line: 2, column: 1 })

  // A separating comma is required, and identifiers are case sensitive.
  assert.deepEqual(rejection(core, 'search,synth').diagnostics[0].location, { line: 1, column: 7 })
  assert.equal(rejection(core, 'search Synth').diagnostics[0].code, 'P004')
})

test('the splice must use a function replacer, not a replacement string', { skip }, async () => {
  const core = await boot()
  const program = ['search synth', '// $& and $` are literal here', 'noise(_id: "hero").write(o0)', 'render(o0)'].join('\n')
  const template = readFileSync(TEMPLATE, 'utf8')

  // Negative control: a bare replacement string expands `$&`, `$'` and $` back into
  // the published text, so the placeholder reappears and the raw template head is
  // injected into the JSON string literal.
  const naiveHtml = template.replace(/\{\{NM_DSL_JSON\}\}/g, JSON.stringify(program))
  assert.ok(naiveHtml.includes('{{NM_DSL_JSON}}'), 'the placeholder leaks into the published program')
  const naiveAt = naiveHtml.indexOf('const DSL = ') + 'const DSL = '.length
  const naiveLiteral = naiveHtml.slice(naiveAt, naiveHtml.indexOf(';\n', naiveAt))
  assert.throws(() => JSON.parse(naiveLiteral), SyntaxError, 'a string replacer corrupts the program')

  // The function replacer keeps the authored text and still compiles.
  const safe = JSON.parse(recoverDslLiteral(template.replace(/\{\{NM_DSL_JSON\}\}/g, () => JSON.stringify(program))))
  assert.equal(safe, program)
  const graph = core.compileGraph(safe)
  assert.equal(graph.passes.find(pass => pass.effectFunc === 'noise').stateId, 'id_hero@synth.noise')
})

test('the spliced DSL literal survives adversarial program text', { skip }, async () => {
  const core = await boot()
  const program = [
    'search synth',
    '// $& $\' $` $$ </script> \u2028 \u2029 "quoted" \\backslash',
    'noise(_id: "hero").write(o0)',
    'render(o0)',
  ].join('\n')

  // A function replacer is the only safe splice: a bare string replacement would
  // expand $& and friends out of the program text itself.
  const template = readFileSync(TEMPLATE, 'utf8')
  const spliced = template.replace(/\{\{NM_DSL_JSON\}\}/g, () => JSON.stringify(program))
  assert.ok(!spliced.includes('{{NM_DSL_JSON}}'), 'every placeholder copy is consumed by the splice')
  const literal = recoverDslLiteral(spliced)

  assert.equal(JSON.parse(literal), program, 'JSON round trip keeps the program byte for byte')
  assert.equal(Function(`return ${literal}`)(), program, 'the literal survives as a JS string expression')
  assert.ok(!literal.includes('\n'), 'the literal stays on one line')

  // The recovered program still compiles, and its comment text is inert.
  const graph = core.compileGraph(JSON.parse(literal))
  assert.equal(graph.renderSurface, 'o0')
  assert.equal(graph.passes.filter(pass => pass.effectFunc === 'noise').length, 1)
  assert.equal(graph.passes.find(pass => pass.effectFunc === 'noise').stateId, 'id_hero@synth.noise')
})
