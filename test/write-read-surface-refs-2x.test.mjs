// write()/read() surface-reference surface of the shipped 2.x DSL front end.
// Expectation source: reference/01-dsl-frontend.md and the canonical 2.x
// shaders/src/lang/lexer.js & parser.js images vendored into export-kit/engine.
// Pinned here: terminal write targets o0..o7 plus none, chain-starter reads over
// output refs (o0) and source refs (s0), P005 for non-surface/missing write
// arguments, L004 for out-of-range output refs, and the canonical parser's
// acceptance of an argument-less read() (which the validator answers with S001).
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { bootCore, registerEffectInstance, finalizeEnums } from '../src/effects/register-effect.js'

const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
if (!existsSync(CORE)) {
  throw new Error(`kit engine missing at ${CORE} — run \`bash vendor/fetch.sh\``)
}

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || {
  define () {},
  get () {},
  whenDefined () { return Promise.resolve() },
}
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement () { return { style: {}, getContext () { return null }, appendChild () {}, setAttribute () {} } },
  createElementNS () { return { style: {} } },
  head: { appendChild () {} },
  body: { appendChild () {} },
}

let engine = null
async function core () {
  if (engine) return engine
  const mod = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(mod)
  const choices = {}
  for (const [ns, name] of [['synth', 'noise'], ['filter', 'invert']]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${name}.js`)
    await registerEffectInstance(mod, ns, name, instance, choices)
  }
  await finalizeEnums(mod, choices)
  engine = mod
  return engine
}

const HEADER = 'search filter, synth\n'
const compile = async (body, render = 'o0') => (await core()).compile(`${HEADER}${body}\nrender(${render})`)
const parseFailure = async (source) => {
  const mod = await core()
  try {
    mod.parse(mod.lex(source))
    return null
  } catch (err) {
    assert.equal(err.name, 'SyntaxError', 'front-end failures are SyntaxError')
    return {
      code: err.diagnostic?.code,
      message: err.message,
      line: err.diagnostic?.location?.line,
      column: err.diagnostic?.location?.column,
    }
  }
}
const refTokens = async (source, type) =>
  (await core()).lex(source).filter((token) => token.type === type).map((token) => token.lexeme)

test('lexer marks write(o0)/write(o7) arguments as OUTPUT_REF', async () => {
  assert.deepEqual(await refTokens(`${HEADER}noise().write(o0)`, 'OUTPUT_REF'), ['o0'])
  assert.deepEqual(await refTokens(`${HEADER}noise().write(o7)`, 'OUTPUT_REF'), ['o7'])
})

test('write(o0), write(o7) and write(none) parse as terminal write targets', async () => {
  const mod = await core()
  for (const body of ['noise().write(o0)', 'noise().write(o7)', 'noise().write(none)']) {
    assert.doesNotThrow(() => mod.parse(mod.lex(`${HEADER}${body}`)), `${body} parses`)
    const graph = await compile(body, body.endsWith('(o7)') ? 'o7' : 'o0')
    assert.deepEqual(graph.diagnostics ?? [], [], `${body} validates without diagnostics`)
  }
})

test('read(o0) and read(s0) parse as chain starters', async () => {
  const mod = await core()
  const outputRef = mod.lex(`${HEADER}read(o0).write(o1)`)
  assert.deepEqual(outputRef.filter((t) => t.type === 'OUTPUT_REF').map((t) => t.lexeme), ['o0', 'o1'])
  assert.deepEqual(await refTokens(`${HEADER}read(s0).write(o0)`, 'SOURCE_REF'), ['s0'])

  assert.deepEqual((await compile('read(o0).invert().write(o1)')).diagnostics ?? [], [])
  assert.deepEqual((await compile('read(s0).write(o0)')).diagnostics ?? [], [])
})

test('write(foo) and write() raise P005 explicit-surface-reference', async () => {
  for (const body of ['noise().write(foo)', 'noise().write()']) {
    const err = await parseFailure(`${HEADER}${body}`)
    assert.equal(err.code, 'P005', `${body} is P005`)
    assert.match(err.message, /explicit surface reference/)
    assert.deepEqual([err.line, err.column], [2, 15], `${body} points at the argument slot`)
  }
})

test('write(o8) raises L004 out-of-range in the lexer', async () => {
  const err = await parseFailure(`${HEADER}noise().write(o8)`)
  assert.equal(err.code, 'L004')
  assert.match(err.message, /out of range/)
  assert.match(err.message, /o0-o7/)
  assert.deepEqual([err.line, err.column], [2, 15])
})

test('read() with no argument is accepted by the parser; the validator answers S001', async () => {
  const mod = await core()
  assert.doesNotThrow(() => mod.parse(mod.lex(`${HEADER}read()`)), 'canonical parser accepts read()')
  const graph = await compile('read()')
  const codes = (graph.diagnostics ?? []).map((d) => d.code)
  assert.ok(codes.includes('S001'), `expected S001, saw ${JSON.stringify(codes)}`)
  assert.ok(!codes.includes('P005'), 'argument-less read() is not a parser error')
})
