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

// 5. Lexeme shape, not numeric value, decides the range. o00 / o07 name values
// 0 and 7 but are not the canonical `o<digit>` spelling, so they must be
// rejected exactly like o8 — and the diagnostic must quote the lexeme as
// written, not its numeric reading.
test('zero-padded output references are rejected like out-of-range ones', () => {
  for (const bad of ['o00', 'o07']) {
    const src = `search synth\nread(${bad}).write(o1)\nrender(o1)`
    const err = compileError(src)
    assert.ok(err, `${bad} must be rejected`)
    assert.equal(err.diagnostic?.code, 'L004', `${bad} uses L004`)
    assert.ok(err.message.includes(`'${bad}' is out of range`), `${bad}: got: ${err.message}`)
    assert.deepEqual(err.diagnostic?.location, { line: 2, column: 6 }, `${bad} location`)
    // Contrast: the same digit without padding in the same slot compiles.
    assert.equal(compileError(src.replace(bad, 'o0')), null, `read(o0) must compile`)
  }
  // A lexer error throws, so it never yields a token stream to inspect. What
  // must hold instead is that every padding width is caught as one lexeme,
  // including widths that are numerically in range (o08 reads as 8, o007 reads
  // as 7) — value is irrelevant, the spelling is not canonical.
  for (const bad of ['o08', 'o007', 'o70']) {
    const err = compileError(`search synth\nread(${bad}).write(o1)`)
    assert.ok(err, `${bad} must be rejected`)
    assert.ok(err.message.includes(`'${bad}' is out of range`), `${bad}: got: ${err.message}`)
    // The span covers the whole padded lexeme, not just its first two chars.
    const start = `search synth\nread(`.length
    assert.deepEqual(err.diagnostic?.span, { start, end: start + bad.length }, `${bad} span width`)
  }
  // An underscore is not a digit, so it ends the ref run and makes an IDENT;
  // this is the boundary that keeps padded lexemes from being split.
  assert.deepEqual(types('o1_'), ['IDENT'])
  assert.deepEqual(tokens('o1_').map((t) => t.lexeme), ['o1_'])
})

// 6. The diagnostic span must cover exactly the offending reference: start at
// its first char, end one past its last char (exclusive), and the sliced text
// must be the lexeme itself. This holds at EOF, mid-program, and for a
// multi-digit surface, so the width cannot be hard-coded to two characters.
test('L004 diagnostic span covers exactly the offending reference', () => {
  const cases = [
    { src: 'search synth\nread(o0).write(o1)\nrender(o8)', at: 'render(o8)', lexeme: 'o8', line: 3, col: 8 },
    { src: 'search synth\nread(o99)', at: 'read(o99)', lexeme: 'o99', line: 2, col: 6 },
    { src: 'search synth\nread(o0).write(o9999)', at: 'write(o9999)', lexeme: 'o9999', line: 2, col: 16 },
  ]
  for (const c of cases) {
    const err = compileError(c.src)
    const start = c.src.indexOf(c.lexeme, c.src.indexOf(c.at))
    assert.deepEqual(err.diagnostic?.span, { start, end: start + c.lexeme.length }, `${c.lexeme} span`)
    assert.equal(c.src.slice(err.diagnostic.span.start, err.diagnostic.span.end), c.lexeme)
    // A two-character-wide span would be wrong for o99/o9999: prove it is not.
    assert.equal(err.diagnostic.span.end - err.diagnostic.span.start, c.lexeme.length)
    assert.deepEqual(err.diagnostic?.location, { line: c.line, column: c.col })
  }
  // EOF-terminated programs: the offending lexeme is the last few chars of the
  // source, with no closing `)` after it, so the span must end exactly at the
  // source length rather than one character short of it.
  for (const [src, lexeme, col] of [
    ['search synth\nread(o99', 'o99', 6],
    ['search synth\nrender(o9999', 'o9999', 8],
  ]) {
    const err = compileError(src)
    assert.ok(err, `${JSON.stringify(src)} must be rejected`)
    assert.ok(src.endsWith(lexeme), 'the case must genuinely terminate at EOF')
    assert.deepEqual(
      err.diagnostic?.span,
      { start: src.length - lexeme.length, end: src.length },
      `${lexeme} EOF span`
    )
    assert.equal(src.slice(err.diagnostic.span.start, err.diagnostic.span.end), lexeme)
    assert.equal(err.diagnostic.span.end, src.length, 'EOF span ends at source length')
    assert.deepEqual(err.diagnostic?.location, { line: 2, column: col })
  }
})

// 7. Compilation stops at the first offending reference, and that is the
// leftmost one in source order — not the earliest slot (read/write/render) and
// not a later line.
test('only the first out-of-range reference is reported', () => {
  const sameLine = 'search synth\nread(o9).write(o8)'
  const e = compileError(sameLine)
  assert.ok(e.message.includes("'o9' is out of range"), `got: ${e.message}`)
  assert.ok(!e.message.includes("'o8'"), 'the later reference must not be reported')
  assert.equal(sameLine.slice(e.diagnostic.span.start, e.diagnostic.span.end), 'o9')

  // Across lines: an out-of-range read on line 2 hides render(o8) on line 4,
  // so the reported location is the line-2 one, not the render slot's.
  const multi = 'search synth\nread(o9).write(o1)\nfoo()\nrender(o8)'
  const m = compileError(multi)
  assert.ok(m.message.includes("'o9' is out of range"), `got: ${m.message}`)
  assert.ok(!m.message.includes("'o8'"), 'render(o8) on a later line must not be reported')
  assert.deepEqual(m.diagnostic?.location, { line: 2, column: 6 })
})

// 8. The rule is lexical, so an output-shaped run inside a string or a comment
// is not a reference at all — while render() still demands a real one.
test('output-shaped text in strings and comments is not range-checked', () => {
  assert.equal(compileError("search synth\nlet s = 'o8'\nread(o0).write(o1)\nrender(o1)"), null)
  assert.equal(compileError('search synth\nread(o0).write(o1) /* o99 */\nrender(o1)'), null)
  assert.equal(compileError('search synth\nread(o0).write(o1) // o99\nrender(o1)'), null)
  // The literal never becomes a ref token, so no L004 can fire from it.
  assert.deepEqual(types("'o99'"), ['STRING'])
  assert.deepEqual(types('/* o99 */'), ['COMMENT'])
  assert.deepEqual(types('// o99'), ['COMMENT'])
  // Contrast: the same lexeme outside a literal is rejected (this throws, so it
  // cannot be probed with `types`), and render() rejects a non-reference rather
  // than skipping it, with a parser code rather than the lexer's L004.
  assert.ok(compileError('search synth\nread(o0).write(o1)\nrender(o99)'))
  const noneErr = compileError('search synth\nread(o0).write(o1)\nrender(none)')
  assert.equal(noneErr.diagnostic?.code, 'P005', 'render(none) is a parser error, not L004')
  assert.ok(noneErr.message.includes('Expected output reference in render()'), `got: ${noneErr.message}`)
  // write(none) is the documented escape hatch and must stay legal.
  assert.equal(compileError('search synth\nread(o0).write(none)\nrender(o1)'), null)
})

// 9. The check runs on the token stream, so it fires inside a nested block and
// reports the inner line/col rather than the block's.
test('out-of-range reference inside a nested block is rejected in place', () => {
  const src = 'search synth\nif (true) {\n  read(o8).write(o2)\n}\nrender(o2)'
  const err = compileError(src)
  assert.equal(err.diagnostic?.code, 'L004')
  assert.deepEqual(err.diagnostic?.location, { line: 3, column: 8 })
  // Contrast: the same nesting with an in-range reference lexes cleanly, so the
  // rejection comes from the inner lexeme and not from the block itself.
  assert.deepEqual(
    tokens('if (true) {\n  read(o7).write(o2)\n}').map((t) => t.type).slice(0, 4),
    ['IF', 'LPAREN', 'TRUE', 'RPAREN']
  )
  // Contrast at the same level: the identical block with an in-range reference
  // parses to an IfStmt whose then-branch carries the o7 read, so the rejection
  // above comes from the inner lexeme and not from the block itself. Compiling
  // this block is legitimately impossible, but for an unrelated reason: the
  // grammar accepts `if (cond) { … }` (the IfStmt proves it) while expansion
  // rejects it at runtime with ERR_EXPANSION_FAILED, so a compile assertion
  // here would be asserting a control-flow limitation, not a range rule.
  const program = core.parse(core.lex('search synth\nif (true) {\n  read(o7).write(o2)\n}\nrender(o2)'))
  assert.equal(program.plans[0].type, 'IfStmt', 'if-blocks are grammar, not a range concern')
  assert.equal(program.plans[0].then[0].chain[0].surface.name, 'o7')
  const positive = tokens('if (true) {\n  read(o7).write(o2)\n}').map((t) => [t.type, t.lexeme])
  assert.ok(positive.some(([ty, lx]) => ty === 'OUTPUT_REF' && lx === 'o7'), 'inner o7 lexes')
  assert.ok(!positive.some(([, lx]) => lx === 'o8'), 'no o8 survives in the positive probe')
})

// 10. Location bookkeeping at the edges: a leading tab counts as one column, a
// CRLF counts as one line break, and the offset-to-line/col mapping stays
// correct for a surface deep in a multi-line program. A regression here would
// misreport every diagnostic after the first unusual line ending.
test('line and column stay correct across tabs, CRLF and many lines', () => {
  const cases = [
    { name: 'tab indent', src: 'search synth\n\tread(o99)', line: 2, col: 7 },
    { name: 'CRLF break', src: 'search synth\r\nread(o99)', line: 2, col: 6 },
    { name: 'CRLF blank line', src: 'search synth\r\n\r\nrender(o8)', line: 3, col: 8 },
    { name: 'deep program', src: 'search synth\n' + 'read(o0).write(o1)\n'.repeat(4) + 'render(o9)', line: 6, col: 8 },
  ]
  for (const c of cases) {
    const err = compileError(c.src)
    assert.equal(err.diagnostic?.code, 'L004', `${c.name}: L004`)
    assert.deepEqual(err.diagnostic?.location, { line: c.line, column: c.col }, `${c.name} location`)
    // The span still slices out the lexeme, whatever the line endings were.
    const lexeme = c.src.slice(err.diagnostic.span.start, err.diagnostic.span.end)
    assert.match(lexeme, /^o\d{1,2}$/, `${c.name}: span text ${JSON.stringify(lexeme)}`)
    assert.ok(err.message.includes(`at line ${c.line} col ${c.col}`), `${c.name}: got: ${err.message}`)
  }
})
