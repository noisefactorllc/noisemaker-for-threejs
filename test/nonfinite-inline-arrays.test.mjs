import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Shipped-compiler regression for nonfinite inline array literals (approved contract
// c96546ea / ce9fa5e5 on noisemaker-for-threejs 2.x). `0 / 0`, `1 / 0` and `-1 / 0` are
// legal DSL arithmetic that evaluate to NaN, Infinity and -Infinity: the validator must
// warn with S002 ("requires a finite number"), name the offending value, and replace the
// whole inline array with the effect's declared default — mat3 identity for
// renderCubemap3d.cubeBasis, neutral grey for solid.color — while finite array literals
// compile untouched with no diagnostics. Runs against the real export-kit effects through
// the real registerEffectInstance and the real kit compiler. No mocks, no `three` import.
const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
if (!existsSync(CORE)) {
  throw new Error(`kit engine missing at ${CORE} — run \`bash vendor/fetch.sh\``)
}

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

const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1]
const NEUTRAL = [0.5, 0.5, 0.5]

let engine = null
async function boot() {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [
    ['synth3d', 'noise3d'],
    ['synth', 'solid'],
    ['render', 'renderCubemap3d'],
  ]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

// `search synth, synth3d, render` / <chain>.write(o0) / `render(o0)`, exactly as shipped.
async function compile(chain) {
  const core = await boot()
  return core.compile([
    'search synth, synth3d, render',
    `${chain}.write(o0)`,
    'render(o0)',
  ].join('\n'))
}

function argsOf(result, op) {
  const step = result.plans.flatMap(p => p.chain).find(s => s.op === op)
  assert.ok(step, `${op} step missing from the plan: ${JSON.stringify(result.plans)}`)
  return step.args
}

const cubemap = basis => `noise3d(volumeSize: x16).renderCubemap3d(cubeBasis: ${basis})`
const solid = color => `noise3d(volumeSize: x16).solid(color: ${color})`

// A compound literal like `0 / 0` carries the syntactic identifier `[Number]` in the
// shipped diagnostic, so the invalid value is asserted through the message text; a bare
// `1 / 0` / `-1 / 0` also names it in `identifier`.
const NONFINITE = [
  { expr: '0 / 0', label: 'NaN', name: /got NaN,/ },
  { expr: '1 / 0', label: 'Infinity', name: /got Infinity,/ },
  { expr: '-1 / 0', label: '-Infinity', name: /got -Infinity,/ },
]

for (const { expr, label, name } of NONFINITE) {
  test(`renderCubemap3d.cubeBasis ${expr} warns S002 naming ${label} and falls back to mat3 identity`, async () => {
    const result = await compile(cubemap(`[2, 0, 0, 0, ${expr}, 0, 0, 0, 4]`))
    const found = result.diagnostics.filter(d => d.code === 'S002')
    assert.equal(found.length, 1, JSON.stringify(result.diagnostics))
    const [diagnostic] = found
    assert.equal(diagnostic.severity, 'warning')
    assert.match(diagnostic.message, name)
    assert.match(diagnostic.message, /Argument out of range for 'cubeBasis' in renderCubemap3d\(\)/)
    assert.match(diagnostic.message, /requires a finite number/)
    assert.equal(diagnostic.location.line, 2)
    assert.ok(Number.isInteger(diagnostic.location.column), JSON.stringify(diagnostic.location))

    const args = argsOf(result, 'render.renderCubemap3d')
    assert.deepEqual(args.cubeBasis, IDENTITY)
    // Neither neighbour of the invalid value leaks into the fallback.
    assert.deepEqual({ ...args, cubeBasis: null }, {
      volumeSize: 64,
      filtering: 0,
      threshold: 0.5,
      invert: false,
      cubeBasis: null,
      bgColor: [0.02, 0.02, 0.02],
      bgAlpha: 1,
    })
  })

  test(`solid.color ${expr} warns S002 naming ${label} and falls back to neutral grey`, async () => {
    const result = await compile(solid(`[0.2, ${expr}, 0.6]`))
    const found = result.diagnostics.filter(d => d.code === 'S002')
    assert.equal(found.length, 1, JSON.stringify(result.diagnostics))
    const [diagnostic] = found
    assert.equal(diagnostic.severity, 'warning')
    assert.match(diagnostic.message, name)
    assert.match(diagnostic.message, /Argument out of range for 'color' in solid\(\)/)
    assert.equal(diagnostic.location.line, 2)

    const args = argsOf(result, 'synth.solid')
    assert.deepEqual(args, { color: NEUTRAL, alpha: 1 })
  })
}

test('a nonfinite cubeBasis keeps the other explicit renderCubemap3d arguments', async () => {
  const result = await compile(
    'noise3d(volumeSize: x16).renderCubemap3d(cubeBasis: [1 / 0, 0, 0, 0, 1, 0, 0, 0, 1], threshold: 0.25, invert: true, bgColor: [0.1, 0.2, 0.3], bgAlpha: 0.5)')
  const args = argsOf(result, 'render.renderCubemap3d')
  assert.deepEqual(args.cubeBasis, IDENTITY)
  assert.equal(args.threshold, 0.25)
  assert.equal(args.invert, true)
  assert.deepEqual(args.bgColor, [0.1, 0.2, 0.3])
  assert.equal(args.bgAlpha, 0.5)
})

test('a nonfinite solid.color keeps an explicit finite alpha', async () => {
  const result = await compile('noise3d(volumeSize: x16).solid(color: [0 / 0, 0.4, 0.6], alpha: 0.25)')
  const args = argsOf(result, 'synth.solid')
  assert.deepEqual(args, { color: NEUTRAL, alpha: 0.25 })
})

test('finite inline array literals compile unchanged with no diagnostics', async () => {
  const basis = await compile(cubemap('[2, 0, 0, 0, 3, 0, 0, 0, 4]'))
  assert.deepEqual(basis.diagnostics, [])
  assert.deepEqual(argsOf(basis, 'render.renderCubemap3d').cubeBasis, [2, 0, 0, 0, 3, 0, 0, 0, 4])

  const color = await compile('noise3d(volumeSize: x16).solid(color: [0.2, 0.4, 0.6], alpha: 0.75)')
  assert.deepEqual(color.diagnostics, [])
  assert.deepEqual(argsOf(color, 'synth.solid'), { color: [0.2, 0.4, 0.6], alpha: 0.75 })

  // Negative, zero and fractional finite entries must not trip the finite-number guard.
  const signed = await compile(cubemap('[-1, 0, 0, 0, -0.5, 0, 0, 0, 0.25]'))
  assert.deepEqual(signed.diagnostics, [])
  assert.deepEqual(argsOf(signed, 'render.renderCubemap3d').cubeBasis, [-1, 0, 0, 0, -0.5, 0, 0, 0, 0.25])

  // Unset arrays keep the same declared defaults the fallback restores.
  const bare = await compile('noise3d(volumeSize: x16).renderCubemap3d()')
  assert.deepEqual(bare.diagnostics, [])
  assert.deepEqual(argsOf(bare, 'render.renderCubemap3d').cubeBasis, IDENTITY)
  const bareSolid = await compile('noise3d(volumeSize: x16).solid()')
  assert.deepEqual(bareSolid.diagnostics, [])
  assert.deepEqual(argsOf(bareSolid, 'synth.solid'), { color: NEUTRAL, alpha: 1 })
})
