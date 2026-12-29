// Duplicate / misordered top-level directives in the stable 2.x DSL parser.
//
// Ground truth: reference/01-dsl-frontend.md — grammar §3 (`SearchDirective`
// once, `RenderDirective` at most one, `seed` before other statements),
// §3.1b–d (parseProgram order), §3.2 (`Only one search directive …`), §10
// rules 8/9. Every case below must throw SyntaxError with a stable code and
// token location, must never crash with a non-SyntaxError, and must never be
// silently accepted (no overwritten seed, search order or render target).
import test from 'node:test'
import assert from 'node:assert/strict'

globalThis.HTMLElement = class {}
globalThis.customElements = { define() {}, get() {}, whenDefined() { return Promise.resolve() } }
globalThis.window = globalThis
globalThis.document = {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}
const { bootCore, finalizeEnums, registerEffectInstance } = await import('../src/effects/register-effect.js')
const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
await bootCore(core)
const choices = {}
const { default: noise } = await import('../export-kit/engine/effects/synth/noise.js')
await registerEffectInstance(core, 'synth', 'noise', noise, choices)
await finalizeEnums(core, choices)

const parse = (src) => core.parse(core.lex(src))
const thrown = (src) => {
  try { parse(src); return null } catch (err) { return err }
}
// Assert a SyntaxError with the expected parser code and 1-based token anchor.
const rejects = (src, code, line, column) => {
  const err = thrown(src)
  assert.ok(err, `expected a rejection for ${JSON.stringify(src)}`)
  assert.ok(err instanceof SyntaxError, `expected SyntaxError, got ${err.constructor.name}: ${err.message}`)
  assert.equal(err.diagnostic?.code, code, err.message)
  assert.equal(err.diagnostic?.stage, 'parser')
  assert.deepEqual(err.diagnostic?.location, { line, column }, err.message)
  // Deterministic: the same source yields the same message on a re-parse.
  assert.equal(thrown(src)?.message, err.message)
  return err
}

test('a duplicate search directive is rejected at the second directive', () => {
  const same = rejects('search synth\nsearch synth', 'P004', 2, 1)
  assert.equal(same.message, 'Only one search directive is allowed per program at line 2 col 1')
  // A different namespace list must not silently replace the first search order.
  rejects('search synth\nsearch filter', 'P004', 2, 1)
  rejects('search synth, filter\nsearch,filter', 'P004', 2, 1)
  // Same, when the repeat follows a semicolon or a leading comment.
  rejects('search synth;\nsearch filter', 'P004', 2, 1)
  rejects('search synth\n// why\nsearch filter', 'P004', 3, 1)
})

test('a duplicate seed directive is rejected at the second seed', () => {
  const err = rejects('search synth\nseed 1\nseed 2', 'P011', 3, 1)
  assert.equal(err.message, 'Only one seed directive is allowed per program at line 3 col 1')
  rejects('search synth\nseed 1\nseed 1', 'P011', 3, 1)
  // A later seed does not silently replace the first: it is an error either way.
  rejects('search synth\nseed 1\nnoise(scale: 1).write(o0)\nseed 2', 'P011', 4, 1)
})

test('a second render() is rejected, never silently re-targeted', () => {
  // §3.1d: render terminates the program, so the trailing `render(...)` is
  // diagnosed at its own token instead of being parsed as a second target.
  for (const src of ['search synth\nrender(o0)\nrender(o0)', 'search synth\nrender(o0)\nrender(o1)']) {
    const err = rejects(src, 'P001', 3, 1)
    assert.match(err.message, /Expected end of input at line 3 col 1/)
  }
  // Nothing after a render() is parsed: the render target stays o0 and no
  // trailing statement/directive is appended to the accepted program.
  assert.equal(parse('search synth\nnoise(scale: 1).write(o0)\nrender(o0)\n// tail').render.name, 'o0')
  rejects('search synth\nrender(o0)\nseed 1', 'P001', 3, 1)
  rejects('search synth\nrender(o0)\nsearch synth', 'P001', 3, 1)
})

test('directives after chain statements are rejected with position diagnostics', () => {
  const body = 'search synth\nnoise(scale: 1).write(o0)\n'
  const search = rejects(`${body}search synth`, 'P004', 3, 1)
  assert.equal(search.message, "'search' directive must appear before other statements at line 3 col 1")
  const seed = rejects(`${body}seed 2`, 'P011', 3, 1)
  assert.equal(seed.message, "'seed' directive must appear before other statements at line 3 col 1")
  // seed before its required search directive.
  rejects('seed 2\nsearch synth', 'P011', 1, 1)
})

test('core.compile surfaces the same duplicate-directive diagnostics', () => {
  const failures = [
    ['search synth\nsearch filter', 'P004', 2, 1],
    ['search synth\nseed 1\nseed 2', 'P011', 3, 1],
    ['search synth\nrender(o0)\nrender(o1)', 'P001', 3, 1],
    ['search synth\nnoise(scale: 1)\nsearch filter', 'P004', 3, 1],
    ['search synth\nnoise(scale: 1)\nseed 2', 'P011', 3, 1]
  ]
  for (const [src, code, line, column] of failures) {
    assert.throws(() => core.compile(src), (err) => {
      assert.ok(err instanceof SyntaxError, `expected SyntaxError for ${JSON.stringify(src)}`)
      assert.equal(err.diagnostic?.code, code)
      assert.equal(err.diagnostic?.stage, 'parser')
      assert.deepEqual(err.diagnostic?.location, { line, column })
      return true
    })
  }
})

test('the legal order stays accepted and compiling it is deterministic', () => {
  const src = 'search synth\nseed 7\nnoise(scale: 1).write(o0)\nrender(o0)'
  const prog = parse(src)
  assert.deepEqual(prog.namespace.searchOrder, ['synth'])
  assert.equal(prog.seed.value, 7)
  assert.equal(prog.render.name, 'o0')
  assert.equal(prog.plans.length, 1)
  const first = JSON.stringify(core.compile(src).diagnostics ?? [])
  const second = JSON.stringify(core.compile(src).diagnostics ?? [])
  assert.equal(first, second)
})
