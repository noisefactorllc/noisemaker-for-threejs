// Output-surface range parity for the stable 2.x DSL front end.
//
// Canonical 2.x contract (verified live in noisemaker-2.x shaders/tests/
// test_output_surface_range.js), driven here through the shipped core's own
// `lex` / `parse` / `compileGraph`:
//
//   1. o0 and o7 are the valid output-surface boundaries and compile in all
//      three positions: read surface, write target, and render() directive.
//   2. Out-of-range output surfaces are rejected with a SyntaxError that names
//      the offending surface and its exact line/col: o8 in render, o99 in read,
//      o10 in write.
//   3. An output-shaped segment after a `.` stays a member path (foo.o0, foo.o7,
//      foo.o8, foo.o99); the range check must not fire there.
//   4. Non-output ref families (s99, vol99, geo99, xyz99, vel99, rgba99,
//      mesh99) keep their own token types.
//
// Every negative assertion is paired with a contrasting positive probe of the
// same shape, so a test cannot pass because the input was ignored entirely.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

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

const { bootCore, registerEffectInstance, finalizeEnums } = await import('../src/effects/register-effect.js')
const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
await bootCore(core)
const choices = {}
for (const [ns, name] of [['synth', 'noise'], ['filter', 'invert'], ['filter', 'feedback']]) {
  const { default: inst } = await import(`../export-kit/engine/effects/${ns}/${name}.js`)
  await registerEffectInstance(core, ns, name, inst, choices)
}
await finalizeEnums(core, choices)

const tokens = (src) => core.lex(src).filter((t) => t.type !== 'EOF')
const types = (src) => tokens(src).map((t) => t.type)
const compileError = (src) => {
  try { core.compileGraph(src); return null } catch (err) {
    assert.equal(err.name, 'SyntaxError', `expected a SyntaxError, got ${err.name}: ${err.message}`)
    return err
  }
}

// 1. Boundary values in every surface slot. The search/plan body is identical in
// all three, so a pass here cannot come from the statement being skipped: the
// compiled graph must carry the surfaces it was given.
test('o0 and o7 are accepted in read, write and render', () => {
  const graph = core.compileGraph('search synth\nread(o0).write(o7)\nrender(o7)')
  assert.equal(graph.renderSurface, 'o7')
  assert.equal(graph.passes.length, 1)
  assert.deepEqual(graph.passes[0].inputs, { src: 'global_o0' })

  const program = core.parse(core.lex('search synth\nread(o7).write(o0)'))
  assert.deepEqual(program.plans[0].chain[0].surface, { type: 'OutputRef', name: 'o7' })
  assert.deepEqual(program.plans[0].write, { type: 'OutputRef', name: 'o0' })

  // Middle of the range is quoted as valid too, so the boundary pair is not the
  // only accepted shape.
  assert.equal(core.compileGraph('search synth\nread(o3).write(o4)\nrender(o4)').renderSurface, 'o4')
})

// 2. Out-of-range surfaces, one per slot. Each case asserts the surface lexeme,
// the line/col, and the diagnostic code, then re-compiles the same program with
// the surface moved back in range to prove the rest of the program is valid.
test('out-of-range surfaces are rejected with surface, line and col', () => {
  const cases = [
    { name: 'render(o8)', src: 'search synth\nread(o0).write(o1)\nrender(o8)', surface: 'o8', line: 3, col: 8, ok: 'o8' },
    { name: 'read(o99)', src: 'search synth\nread(o99).write(o1)', surface: 'o99', line: 2, col: 6, ok: 'o99' },
    { name: 'write(o10)', src: 'search synth\nread(o0).write(o10)', surface: 'o10', line: 2, col: 16, ok: 'o10' },
  ]
  for (const c of cases) {
    const err = compileError(c.src)
    assert.ok(err, `${c.name} must be rejected`)
    assert.ok(
      err.message.includes(`'${c.surface}' is out of range`),
      `${c.name}: message must name ${c.surface}, got: ${err.message}`
    )
    assert.ok(
      err.message.includes(`at line ${c.line} col ${c.col}`),
      `${c.name}: message must report line ${c.line} col ${c.col}, got: ${err.message}`
    )
    assert.equal(err.diagnostic?.code, 'L004', `${c.name}: out-of-range surfaces use L004`)
    assert.deepEqual(err.diagnostic?.location, { line: c.line, column: c.col })
    // Contrast: substituting an in-range surface of the same shape compiles.
    const inRange = c.src.replace(c.surface, 'o7')
    assert.equal(compileError(inRange), null, `${c.name}: ${inRange.replace(/\n/g, ' | ')} must compile`)
  }
})

// 3. Member segments. o0/o7 are in range and o8/o99 are not, so if the lexer
// range check leaked past a DOT at least one of these would throw. The parsed
// Member path proves the segments were kept, not silently dropped.
test('output-shaped member segments stay member paths', () => {
  for (const seg of ['o0', 'o7', 'o8', 'o99']) {
    const src = `search synth\nlet v = foo.${seg}\nread(o0).write(o1)\nrender(o1)`
    const program = core.parse(core.lex(src))
    assert.deepEqual(program.vars[0].expr, { type: 'Member', path: ['foo', seg] }, `foo.${seg} must be a Member`)
    assert.deepEqual(types(`foo.${seg}`), ['IDENT', 'DOT', 'OUTPUT_REF'], `foo.${seg} segments`)
  }
  // Contrast: the identical token sequence without the leading DOT is rejected,
  // so the member case is passing because of the DOT, not because the check is
  // absent for these lexemes.
  assert.ok(compileError('search synth\nlet v = o8\nread(o0).write(o1)\nrender(o1)'))
  assert.deepEqual(tokens('foo.o8').map((t) => t.lexeme), ['foo', '.', 'o8'])
})

// 4. Non-output ref families are untouched by the output-range rule. s99 is the
// contrast partner for o99: same digit run, different prefix, still a SOURCE_REF.
test('non-output ref families keep their token types', () => {
  const expected = {
    s99: 'SOURCE_REF',
    vol99: 'VOL_REF',
    geo99: 'GEO_REF',
    xyz99: 'XYZ_REF',
    vel99: 'VEL_REF',
    rgba99: 'RGBA_REF',
    mesh99: 'MESH_REF',
  }
  for (const [lexeme, type] of Object.entries(expected)) {
    assert.deepEqual(types(lexeme), [type], `${lexeme} must lex as ${type}`)
    assert.equal(core.lex(lexeme)[0].lexeme, lexeme)
  }
  // Boundary contrast inside the same rule family: o0..o7 are OUTPUT_REF, and
  // exactly o8 is the first rejection.
  assert.deepEqual(types('o0'), ['OUTPUT_REF'])
  assert.deepEqual(types('o7'), ['OUTPUT_REF'])
  assert.ok(compileError('search synth\nread(o0).write(o1)\nrender(o8)'))
  // A trailing identifier stops the ref rule, so o8x is an identifier, not o8.
  assert.deepEqual(types('o8x'), ['IDENT'])
})
