// Regression: effect bindings that hold arrow functions must unparse to valid
// DSL source (never '[object Object]') and re-compile to the same program.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

const CORE = new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url).href

globalThis.HTMLElement = class {}
globalThis.customElements = { define() {}, get() {}, whenDefined() { return Promise.resolve() } }
globalThis.window = globalThis
globalThis.document = {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } },
  head: { appendChild() {} },
  body: { appendChild() {} },
}

async function loadCore() {
  const core = await import(CORE)
  await bootCore(core)
  const manifest = JSON.parse(
    readFileSync(new URL('../export-kit/engine/effects/manifest.json', import.meta.url), 'utf8'),
  )
  const choices = {}
  for (const id of Object.keys(manifest)) {
    const [ns, name] = id.split('/')
    try {
      const mod = await import(new URL(`../export-kit/engine/effects/${ns}/${name}.js`, import.meta.url).href)
      await registerEffectInstance(core, ns, name, mod.default, choices)
    } catch {
      // effect without a loadable instance in this build
    }
  }
  await finalizeEnums(core, choices)
  return core
}

const core = await loadCore()

function collectFuncSources(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collectFuncSources(item, out)
    return out
  }
  if (node._ast && node._ast.type === 'Func') out.push(node._ast.src)
  else if (node.type === 'Func' && typeof node.src === 'string') out.push(node.src)
  for (const key of Object.keys(node)) collectFuncSources(node[key], out)
  return out
}

function collectRawKwargs(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collectRawKwargs(item, out)
    return out
  }
  if (node.rawKwargs) out.push(canonical(node.rawKwargs))
  for (const key of Object.keys(node)) collectRawKwargs(node[key], out)
  return out
}

// Keyword arguments come back in the order they were written, so compare a
// key-sorted rendering instead of insertion order. Source positions are
// dropped: unparse reformats the program, so only node shape must match.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.keys(value)
      .filter(key => key !== 'loc' && key !== 'position')
      .sort()
      .map(key => [key, canonical(value[key])]),
  )
}

const codes = program => (program.diagnostics || []).map(d => d.code)

test('unparser API is present', () => {
  assert.equal(typeof core.compile, 'function')
  assert.equal(typeof core.unparse, 'function')
})

const programs = {
  'keyword arrow binding': 'search synth\nnoise(scaleX: () => 3).write(o0)',
  'two arrow bindings': 'search synth\nnoise(scaleX: () => 1, octaves: 3, scaleY: () => 2 * 4).write(o0)',
  'let-bound arrow used as binding': 'search synth\nlet f = () => 3\nnoise(scaleX: f).write(o0)',
  'arrow inside subchain effect binding':
    'search synth\nnoise().subchain(name: "a", id: "b") { .noise(scaleX: () => 3) }.write(o0)',
  'arrow in let array value': 'search synth\nlet a = [() => 1, () => 2]\nnoise().write(o0)',
  // The Func branch re-emits the captured source verbatim, so anything that
  // would end the FUNC token early is the escape-sensitive path.
  'arrow with backtick template': 'search synth\nnoise(scaleX: () => `a ${1} b`).write(o0)',
  'arrow with nested arrow': 'search synth\nnoise(scaleX: () => () => 1).write(o0)',
}

for (const [label, source] of Object.entries(programs)) {
  test(`round-trip: ${label}`, () => {
    const first = core.compile(source)
    assert.deepEqual(codes(first), [], `${label}: source must compile cleanly`)

    const text = core.unparse(first)
    assert.equal(typeof text, 'string')
    assert.ok(text.length > 0, `${label}: unparse produced empty source`)
    assert.ok(!text.includes('[object Object]'), `${label}: unparse emitted [object Object]: ${text}`)
    assert.match(text, /=>/, `${label}: arrow function lost during unparse: ${text}`)

    const second = core.compile(text)
    assert.deepEqual(codes(second), codes(first), `${label}: diagnostics changed after re-parse`)
    assert.deepEqual(collectFuncSources(second).sort(), collectFuncSources(first).sort(),
      `${label}: arrow function sources changed after round-trip`)
    assert.ok(collectFuncSources(first).length > 0, `${label}: expected at least one arrow function in AST`)

    // Every effect binding, positional or keyword, must survive with the same
    // AST node shape: no value degraded into a stringified object.
    assert.deepEqual(collectRawKwargs(second), collectRawKwargs(first),
      `${label}: effect binding AST changed after round-trip`)

    // stable under a second pass
    assert.equal(core.unparse(second), text, `${label}: unparse is not idempotent`)
  })
}
