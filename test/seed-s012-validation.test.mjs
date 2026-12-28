// _seed argument validation: S012 (non-whole number) vs S013 (random call) vs clean integer literals.
import test from 'node:test'
import assert from 'node:assert/strict'

const CORE = new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url)
globalThis.HTMLElement = class {}
globalThis.customElements = { define() {}, get() {}, whenDefined() { return Promise.resolve() } }
globalThis.window = globalThis
globalThis.document = {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}
const { bootCore, finalizeEnums, registerEffectInstance } = await import('../src/effects/register-effect.js')
const core = await import(CORE)
await bootCore(core)
const choices = {}
for (const [ns, name] of [['synth', 'noise'], ['mixer', 'blendMode']]) {
  const { default: inst } = await import(`../export-kit/engine/effects/${ns}/${name}.js`)
  await registerEffectInstance(core, ns, name, inst, choices)
}
await finalizeEnums(core, choices)

const program = (...body) => ['search synth, mixer', 'seed 7', ...body, 'render(o0)'].join('\n')
const diagnostics = (...body) => core.compile(program(...body)).diagnostics ?? []
const codes = (...body) => diagnostics(...body).map(d => d.code)
// Only effect draws consume the seeded RNG; the trailing write blit has no seed uniform.
const seedUniforms = (...body) => core.compileGraph(program(...body)).passes
  .filter(p => p.effectFunc === 'noise').map(p => p.uniforms.seed)

test('float literal _seed: 1.5 is rejected as S012', () => {
  const d = diagnostics('noise(_seed: 1.5).write(o0)')
  assert.deepEqual(d.map(x => x.code), ['S012'])
  assert.equal(d[0].severity, 'error')
  assert.match(d[0].message, /_seed must be a whole number from 0 to 4294967295/)
  assert.match(d[0].message, /1\.5/)
})

test('_seed: randFloat(0, 1) is S012 (float source, not a random-integer call)', () => {
  // A float-valued call is not a random-integer call, so S013 (random call not
  // allowed here) does not apply. The whole-number contract rejects it as S012
  // and the message names the callee, not the resolved float.
  const d = diagnostics('noise(_seed: randFloat(0, 1)).write(o0)')
  assert.deepEqual(d.map(x => x.code), ['S012'])
  assert.equal(d[0].severity, 'error')
  assert.match(d[0].message, /_seed must be a whole number from 0 to 4294967295/)
  assert.match(d[0].message, /randFloat/)
})

test('_seed bound to a let identifier is refused as S012 (value must be a number literal)', () => {
  // _seed is drawn from the host RNG before `let` bindings exist, so an identifier
  // cannot supply it even when it holds an integer. A number-typed expression folds
  // and stays valid, which is what separates "identifier" from "expression".
  for (const body of ['let s = 2', 'let s = 2\nlet t = s']) {
    const name = body.includes('t = s') ? 't' : 's'
    const d = diagnostics(body, `noise(_seed: ${name}).write(o0)`)
    assert.deepEqual(d.map(x => x.code), ['S012'], body)
    assert.equal(d[0].severity, 'error')
    assert.match(d[0].message, /_seed must be a whole number from 0 to 4294967295/)
  }
  assert.deepEqual(diagnostics('noise(_seed: 2 + 0).write(o0)'), [], 'folded expression')
  assert.deepEqual(seedUniforms('noise(_seed: 2 + 0).write(o0)'), seedUniforms('noise(_seed: 2).write(o0)'))
})

test('whole-number literals with a zero fraction are accepted; a real fraction is not', () => {
  // `2.0` is a whole number and compiles to the same seed uniform as `2`.
  // `3.0001` keeps a fraction, so it stays S012 rather than being truncated.
  assert.deepEqual(diagnostics('noise(_seed: 2.0).write(o0)'), [])
  assert.deepEqual(seedUniforms('noise(_seed: 2.0).write(o0)'), seedUniforms('noise(_seed: 2).write(o0)'))
  assert.deepEqual(diagnostics('noise(_seed: -0).write(o0)'), [])
  assert.deepEqual(seedUniforms('noise(_seed: -0).write(o0)'), seedUniforms('noise(_seed: 0).write(o0)'))
  const d = diagnostics('noise(_seed: 3.0001).write(o0)')
  assert.deepEqual(d.map(x => x.code), ['S012'])
  assert.match(d[0].message, /3\.0001/)
})

test('_seed bound to a let identifier holding a float is rejected as S012', () => {
  const d = diagnostics('let s = 1.5', 'noise(_seed: s).write(o0)')
  assert.deepEqual(d.map(x => x.code), ['S012'])
  assert.match(d[0].message, /whole number/)
})

test('negative _seed is rejected as S012', () => {
  const d = diagnostics('noise(_seed: -1).write(o0)')
  assert.deepEqual(d.map(x => x.code), ['S012'])
  assert.match(d[0].message, /_seed must be a whole number/)
})

test('non-finite _seed is rejected as S012', () => {
  for (const bad of ['1/0', '0/0', '-1/0']) {
    const d = diagnostics(`noise(_seed: ${bad}).write(o0)`)
    assert.deepEqual(d.map(x => x.code), ['S012'], bad)
    assert.match(d[0].message, /_seed must be a whole number from 0 to 4294967295/, bad)
  }
})

test('non-numeric _seed kinds (string, boolean, null) are S012', () => {
  for (const bad of ['"3"', "'3'", 'true', 'null']) {
    const d = diagnostics(`noise(_seed: ${bad}).write(o0)`)
    assert.deepEqual(d.map(x => x.code), ['S012'], bad)
    assert.equal(d[0].severity, 'error')
  }
})

test('_seed above the uint32 range is rejected as S012', () => {
  const d = diagnostics('noise(_seed: 4294967296).write(o0)')
  assert.deepEqual(d.map(x => x.code), ['S012'])
})

test('random integer call _seed: randInt(1, 5) is S013', () => {
  const d = diagnostics('noise(_seed: randInt(1, 5)).write(o0)')
  assert.deepEqual(d.map(x => x.code), ['S013'])
  assert.equal(d[0].severity, 'error')
  assert.match(d[0].message, /random/i)
})

test('random integer call _seed: pick(1, 2, 3) is S013', () => {
  const d = diagnostics('noise(_seed: pick(1, 2, 3)).write(o0)')
  assert.deepEqual(d.map(x => x.code), ['S013'])
})

test('_seed: randInt(...) under an operator is still S013', () => {
  assert.deepEqual(codes('noise(_seed: 2 * randInt(1, 2)).write(o0)'), ['S013'])
})

test('integer literals 0 and 9 compile with no diagnostics', () => {
  for (const value of [0, 9, 4294967295]) {
    assert.deepEqual(diagnostics(`noise(_seed: ${value}).write(o0)`), [], `_seed: ${value}`)
  }
})

test('integer literals yield deterministic seeded draw outputs', () => {
  // The seed uniform is a host-derived integer in uint32 range. Recompiling the
  // same program is byte-stable, and distinct literals map to distinct seeds, so
  // the seeded draw stream cannot alias between _seed: 0 and _seed: 9.
  const a = seedUniforms('noise(_seed: 0).write(o0)')
  const b = seedUniforms('noise(_seed: 0).write(o0)')
  assert.deepEqual(a, b)
  assert.equal(a.length, 1)
  assert.ok(Number.isInteger(a[0]) && a[0] >= 0 && a[0] <= 4294967295, `seed uniform ${a[0]}`)
  const seven = seedUniforms('noise(_seed: 9).write(o0)')
  assert.notDeepEqual(a, seven)
  const pair = seedUniforms('noise(_seed: 0).write(o0)\nnoise(_seed: 9).write(o1)')
  assert.deepEqual(pair, [a[0], seven[0]])
  // The host `seed 7` directive is independent of an explicit _seed literal.
  const viaDirective = core.compileGraph(['search synth, mixer', 'seed 7', 'noise().write(o0)', 'render(o0)'].join('\n'))
    .passes.filter(p => p.effectFunc === 'noise').map(p => p.uniforms.seed)
  assert.equal(viaDirective.length, 1)
  assert.ok(Number.isInteger(viaDirective[0]))
})

test('use() with _seed follows the same contract', () => {
  assert.deepEqual(diagnostics('part p { noise() }', 'use(p, _seed: 2).write(o0)'), [])
  assert.deepEqual(codes('part p { noise() }', 'use(p, _seed: 1.5).write(o0)'), ['S012'])
  assert.deepEqual(codes('part p { noise() }', 'use(p, _seed: randInt(1, 5)).write(o0)'), ['S013'])
})
