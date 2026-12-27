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
