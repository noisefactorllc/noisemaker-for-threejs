import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Shipped-compiler coverage for array-literal edge cases on the 2.x DSL:
// empty literals (`[]`), nested literals (`[[1, 2], [3, 4]]`), and trailing
// commas in array literals and in call argument lists. Per the frontend grammar an
// ArrayLiteral is `[` + comma-separated expressions + `]` (trailing comma allowed
// before `]`, no elisions), and a call argument list may end with one trailing
// comma after either positional or keyword arguments. Diagnostics are asserted
// exactly; behavior is read from the real export-kit engine, no mocks.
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

let engine = null
async function boot() {
  if (engine) return engine
  const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  await bootCore(core)
  const choices = {}
  for (const [ns, eff] of [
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

// `search synth, render` / <chain>.write(o0) / `render(o0)`, exactly as shipped.
function program(chain) {
  return ['search synth, render', 'seed 7', `${chain}.write(o0)`, 'render(o0)'].join('\n')
}

async function parse(chain) {
  const core = await boot()
  return core.parse(core.lex(program(chain)))
}

async function compile(chain) {
  const core = await boot()
  return core.compile(program(chain))
}

// Args of the named effect step, e.g. 'synth.solid'.
function stepArgs(result, op) {
  const step = result.plans.flatMap((plan) => plan.chain ?? []).find((node) => node.op === op)
  assert.ok(step, `expected a ${op} step in the compiled plan`)
  return step.args
}

function codes(result) {
  return (result.diagnostics ?? []).map((d) => d.code)
}

function firstArgChain(ast) {
  return ast.plans[0].chain[0]
}

test('empty array literal parses to an ArrayLiteral with no elements', async () => {
  const ast = await parse('solid(color: [])')
  const arg = firstArgChain(ast).kwargs.color
  assert.equal(arg.type, 'ArrayLiteral')
  assert.deepEqual(arg.elements, [])
})

test('empty array literal reaches the compiled arguments unchanged', async () => {
  const solid = await compile('solid(color: [])')
  assert.deepEqual(codes(solid), [])
  assert.deepEqual(stepArgs(solid, 'synth.solid').color, [])

  const cubemap = await compile('solid(color: [0.2, 0.4, 0.6]).renderCubemap3d(cubeBasis: [])')
  assert.deepEqual(codes(cubemap), [])
  assert.deepEqual(stepArgs(cubemap, 'render.renderCubemap3d').cubeBasis, [])
})

test('nested array literal keeps both nesting levels in the AST', async () => {
  const ast = await parse('solid(color: [[1, 2], [3, 4]])')
  const outer = firstArgChain(ast).kwargs.color
  assert.equal(outer.type, 'ArrayLiteral')
  assert.equal(outer.elements.length, 2)
  for (const inner of outer.elements) {
    assert.equal(inner.type, 'ArrayLiteral')
    assert.equal(inner.elements.length, 2)
    assert.ok(inner.elements.every((n) => n.type === 'Number'))
  }
  assert.deepEqual(outer.elements[0].elements.map((n) => n.value), [1, 2])
  assert.deepEqual(outer.elements[1].elements.map((n) => n.value), [3, 4])
})

test('deeply nested and nested-with-trailing-comma literals parse', async () => {
  const deep = await parse('solid(color: [[[]]])')
  const l1 = firstArgChain(deep).kwargs.color
  assert.equal(l1.elements.length, 1)
  assert.equal(l1.elements[0].elements[0].type, 'ArrayLiteral')
  assert.deepEqual(l1.elements[0].elements[0].elements, [])

  const nested = await parse('solid(color: [[1, 2,], [3, 4,],],)')
  const outer = firstArgChain(nested).kwargs.color
  assert.deepEqual(outer.elements.map((inner) => inner.elements.map((n) => n.value)), [[1, 2], [3, 4]])
})

test('nested literal for a scalar-array parameter reports S002 per element', async () => {
  const result = await compile('solid(color: [[1, 2], [3, 4]])')
  assert.deepEqual(codes(result), ['S002', 'S002'])
  for (const d of result.diagnostics) {
    assert.match(d.message, /Array element must be a number for 'color' in solid\(\)/)
  }
  assert.deepEqual(stepArgs(result, 'synth.solid').color, [0, 0])
})

test('a whitespace- or comment-only literal is empty rather than malformed', async () => {
  for (const literal of ['[ ]', '[\t]', '[\n]', '[\n  \n]', '[/* only */]', '[ /* a */ /* b */ ]']) {
    const ast = await parse(`solid(color: ${literal})`)
    const arg = firstArgChain(ast).kwargs.color
    assert.equal(arg.type, 'ArrayLiteral', literal)
    assert.deepEqual(arg.elements, [], `${literal} has no elements`)

    const result = await compile(`solid(color: ${literal})`)
    assert.deepEqual(codes(result), [], `no diagnostics for ${literal}`)
    assert.deepEqual(stepArgs(result, 'synth.solid').color, [], `${literal} compiles empty`)
  }
})

test('duplicate keyword array arguments fold to the last literal', async () => {
  const result = await compile('solid(color: [1, 2], color: [3])')
  assert.deepEqual(codes(result), [])
  assert.deepEqual(stepArgs(result, 'synth.solid').color, [3])

  const sameLine = await compile('solid(color: [], color: [0.25, 0.75])')
  assert.deepEqual(codes(sameLine), [])
  assert.deepEqual(stepArgs(sameLine, 'synth.solid').color, [0.25, 0.75])
})

test('an empty nested literal contributes a zero placeholder in place', async () => {
  const trailing = await compile('solid(color: [[], 1])')
  assert.deepEqual(codes(trailing), ['S002'])
  assert.match(trailing.diagnostics[0].message, /Array element must be a number for 'color' in solid\(\)/)
  assert.deepEqual(stepArgs(trailing, 'synth.solid').color, [0, 1], 'the number keeps index 1')

  const leading = await compile('solid(color: [1, []])')
  assert.deepEqual(codes(leading), ['S002'])
  assert.deepEqual(stepArgs(leading, 'synth.solid').color, [1, 0])

  const both = await compile('solid(color: [[], []])')
  assert.deepEqual(codes(both), ['S002', 'S002'])
  assert.deepEqual(stepArgs(both, 'synth.solid').color, [0, 0])
  assert.deepEqual(both.diagnostics.map((d) => d.location), [
    { line: 3, column: 15 },
    { line: 3, column: 19 },
  ])
})

test('every non-numeric element kind reports S002 with a zero placeholder', async () => {
  const result = await compile("solid(color: [true, 'x', o0])")
  assert.deepEqual(codes(result), ['S002', 'S002', 'S002'])
  for (const d of result.diagnostics) {
    assert.equal(d.message, "Array element must be a number for 'color' in solid()")
  }
  assert.deepEqual(stepArgs(result, 'synth.solid').color, [0, 0, 0])
})

test('a non-finite negative element reports once and falls back to the default', async () => {
  const result = await compile('solid(color: [1, -1/0])')
  assert.deepEqual(codes(result), ['S002'])
  assert.match(
    result.diagnostics[0].message,
    /Argument out of range for 'color' in solid\(\) \(got -Infinity, requires a finite number\)/,
  )
  assert.deepEqual(stepArgs(result, 'synth.solid').color, [0.5, 0.5, 0.5], 'whole value falls back')
})

test('a second closing bracket or a stray separator after a literal is rejected', async () => {
  const cases = [
    // [chain, expected exact diagnostic message, line, column, expected code]
    ['solid(color: []]', "Expect ')' at line 3 col 16", 3, 16, 'P002'],
    ['solid(color: [1, 2,,])', 'Unexpected token COMMA at line 3 col 20', 3, 20, 'P001'],
    ['solid(color: [;])', 'Unexpected token SEMICOLON at line 3 col 15', 3, 15, 'P001'],
    ['solid(color: [1; 2])', "Expected ']' at line 3 col 16", 3, 16, 'P001'],
  ]
  for (const [chain, message, line, column, code] of cases) {
    await assert.rejects(
      () => compile(chain),
      (error) => {
        assert.equal(error.name, 'SyntaxError', `${chain} throws a SyntaxError`)
        assert.equal(error.diagnostic?.code, code, chain)
        assert.equal(error.message, message, chain)
        assert.deepEqual(error.diagnostic?.location, { line, column }, chain)
        return true
      },
    )
  }
})

test('trailing comma inside an array literal is accepted', async () => {
  for (const literal of ['[1, 2,]', '[1, 2, ]', '[1,]']) {
    const result = await compile(`solid(color: ${literal})`)
    assert.deepEqual(codes(result), [], `no diagnostics for ${literal}`)
    assert.deepEqual(stepArgs(result, 'synth.solid').color, literal === '[1,]' ? [1] : [1, 2])
  }
})

test('trailing comma before a following keyword argument is accepted', async () => {
  const result = await compile('solid(color: [1, 2,], alpha: 0.5)')
  assert.deepEqual(codes(result), [])
  const args = stepArgs(result, 'synth.solid')
  assert.deepEqual(args.color, [1, 2])
  assert.equal(args.alpha, 0.5)
})

test('trailing comma in a positional and in a keyword call argument list is accepted', async () => {
  const positional = await compile('solid([1, 2, 3],)')
  assert.deepEqual(codes(positional), [])
  assert.deepEqual(stepArgs(positional, 'synth.solid').color, [1, 2, 3])

  const keyword = await compile(
    'solid(color: [0.2, 0.4, 0.6]).renderCubemap3d(cubeBasis: [1, 0, 0, 0, 1, 0, 0, 0, 1],)',
  )
  assert.deepEqual(codes(keyword), [])
  assert.deepEqual(stepArgs(keyword, 'render.renderCubemap3d').cubeBasis, [1, 0, 0, 0, 1, 0, 0, 0, 1])

  const trailingInLiteral = await compile(
    'solid(color: [0.2, 0.4, 0.6]).renderCubemap3d(cubeBasis: [1, 0, 0, 0, 1, 0, 0, 0, 1,])',
  )
  assert.deepEqual(codes(trailingInLiteral), [])
  assert.deepEqual(stepArgs(trailingInLiteral, 'render.renderCubemap3d').cubeBasis, [1, 0, 0, 0, 1, 0, 0, 0, 1])
})

test('comments between array elements are skipped, before a trailing comma too', async () => {
  const result = await compile('solid(color: [1, /* c */ 2,])')
  assert.deepEqual(codes(result), [])
  assert.deepEqual(stepArgs(result, 'synth.solid').color, [1, 2])
})

test('a comment before the closing bracket does not break the literal', async () => {
  for (const literal of ['[1 /* tail */]', '[1, 2 /* tail */]', '[1, 2, /* tail */]']) {
    const ast = await parse(`solid(color: ${literal})`)
    const arg = firstArgChain(ast).kwargs.color
    assert.equal(arg.type, 'ArrayLiteral', literal)
    assert.deepEqual(arg.elements.map((n) => n.value), literal === '[1 /* tail */]' ? [1] : [1, 2], literal)
  }
})

test('array elements keep the expression kind of each argument', async () => {
  const strings = await parse("solid(color: ['a', 'b'])")
  assert.deepEqual(
    firstArgChain(strings).kwargs.color.elements.map((n) => [n.type, n.value]),
    [['String', 'a'], ['String', 'b']],
  )

  const colors = await parse('solid(color: [#ff00ff, #0f0])')
  assert.deepEqual(
    firstArgChain(colors).kwargs.color.elements.map((n) => [n.type, n.value]),
    [['Color', [1, 0, 1, 1]], ['Color', [0, 1, 0, 1]]],
  )

  const numbers = await parse('solid(color: [-1, +2, 1 + 2, (1 + 2) * -3])')
  assert.deepEqual(
    firstArgChain(numbers).kwargs.color.elements.map((n) => [n.type, n.value]),
    [['Number', -1], ['Number', 2], ['Number', 3], ['Number', -9]],
  )
})

test('elisions and a missing bracket are rejected at parse time', async () => {
  const cases = [
    // [chain, expected exact diagnostic message, line, column]
    ['solid(color: [,])', "Unexpected token COMMA at line 3 col 15", 3, 15],
    ['solid(color: [1,,2])', "Unexpected token COMMA at line 3 col 17", 3, 17],
    ['solid(color: [1, 2)', "Expected ']' at line 3 col 19", 3, 19],
    ['solid(color: [1 2])', "Expected ']' at line 3 col 17", 3, 17],
    ['solid(color: [1, 2', "Expected ']' at line 3 col 19", 3, 19],
    ['solid(color: [\n  1,\n  2\n', "Expected ']' at line 6 col 1", 6, 1],
  ]
  for (const [chain, message, line, column] of cases) {
    await assert.rejects(
      () => parse(chain),
      (error) => {
        assert.equal(error.name, 'SyntaxError', `${chain} throws a SyntaxError`)
        assert.equal(error.diagnostic?.code, 'P001', `${chain} reports P001`)
        assert.equal(error.message, message, chain)
        assert.deepEqual(error.diagnostic?.location, { line, column }, chain)
        return true
      },
    )
  }
})

test('a doubled comma in a mixed keyword call argument list is rejected', async () => {
  await assert.rejects(
    () => compile('solid(color: [1, 2],, alpha: 0.5)'),
    (error) => {
      assert.equal(error.diagnostic?.code, 'P007')
      assert.match(error.message, /Cannot mix positional and keyword arguments/)
      return true
    },
  )
})
