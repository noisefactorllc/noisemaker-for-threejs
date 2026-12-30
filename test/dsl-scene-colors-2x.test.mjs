// W26 W13/W14 — colour expressions inside scene(...) in the 2.x stable DSL.
//
// Contract verified against the shipped engine (export-kit/engine/*.min.js):
//   * `hsl(h: …, s: …, l: …)` lexes as IDENT LPAREN IDENT COLON NUMBER … and
//     parses to a nested Call whose kwargs keep their declaration order.
//   * `colorMix([r,g,b], [r,g,b], t, "hsl")` parses to a nested Call whose
//     array arguments are ArrayLiterals and whose 4th argument is a String.
//   * Both nest anywhere an expression is allowed — positional args of
//     scene(), scene() kwargs (background:), mesh(material:) and let bindings.
//   * Whitespace, comments, trailing commas, line breaks and CRLF do not
//     disturb the shape; malformed spellings fail with the parser's own
//     P002/P007 diagnostics instead of being silently accepted as strings.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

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
globalThis.window = globalThis
globalThis.document = globalThis.document || {
  createElement() { return { style: {}, getContext() { return null }, appendChild() {}, setAttribute() {} } },
  createElementNS() { return { style: {} } }, head: { appendChild() {} }, body: { appendChild() {} },
}

const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')

// The probed call always lives on line 3 so a shifted column is unambiguous.
const program = (call) => ['search synth', 'seed 7', call, 'render(o0)'].join('\n')
const parseCall = (call) => core.parse(core.lex(program(call)))
const callOf = (ast) => ast.plans[0].chain[0]
const parseError = (call) => {
  try { core.parse(core.lex(program(call))); return null } catch (err) { return err }
}
const tokensOf = (call) => core.lex(program(call)).filter((t) => t.line === 3)

const HSL = 'hsl(h: 0.5, s: 0.8, l: 0.55)'
const MIX = 'colorMix([1, 0, 0], [0, 0, 1], 0.5, "hsl")'

test('hsl(h:…, s:…, l:…) lexes h/s/l as IDENT + COLON, not as one token', () => {
  const toks = tokensOf(`scene(${HSL})`)
  assert.deepEqual(toks.map((t) => t.type), [
    'IDENT', 'LPAREN', 'IDENT', 'LPAREN', 'IDENT', 'COLON', 'NUMBER', 'COMMA',
    'IDENT', 'COLON', 'NUMBER', 'COMMA', 'IDENT', 'COLON', 'NUMBER', 'RPAREN', 'RPAREN',
  ])
  assert.deepEqual(toks.map((t) => t.lexeme), [
    'scene', '(', 'hsl', '(', 'h', ':', '0.5', ',', 's', ':', '0.8', ',', 'l', ':', '0.55', ')', ')',
  ])
})

test('hsl(...) inside scene() parses to a nested Call with ordered kwargs', () => {
  const scene = callOf(parseCall(`scene(${HSL})`))
  assert.equal(scene.name, 'scene')
  assert.equal(scene.args.length, 1)
  const hsl = scene.args[0]
  assert.equal(hsl.type, 'Call')
  assert.equal(hsl.name, 'hsl')
  assert.deepEqual(hsl.args, [])
  assert.deepEqual(Object.keys(hsl.kwargs), ['h', 's', 'l'])
  assert.deepEqual(
    [hsl.kwargs.h, hsl.kwargs.s, hsl.kwargs.l].map((n) => [n.type, n.value]),
    [['Number', 0.5], ['Number', 0.8], ['Number', 0.55]],
  )
  assert.deepEqual(hsl.kwargs.h.loc, { line: 3, col: 14 })
})

test('colorMix([a],[b],t,"hsl") inside scene() parses arrays and the space string', () => {
  const mix = callOf(parseCall(`scene(${MIX})`)).args[0]
  assert.equal(mix.type, 'Call')
  assert.equal(mix.name, 'colorMix')
  assert.deepEqual(mix.kwargs ?? {}, {})
  assert.equal(mix.args.length, 4)
  assert.equal(mix.args[0].type, 'ArrayLiteral')
  assert.deepEqual(mix.args[0].elements.map((n) => n.value), [1, 0, 0])
  assert.equal(mix.args[1].type, 'ArrayLiteral')
  assert.deepEqual(mix.args[1].elements.map((n) => n.value), [0, 0, 1])
  assert.deepEqual([mix.args[2].type, mix.args[2].value], ['Number', 0.5])
  assert.deepEqual([mix.args[3].type, mix.args[3].value], ['String', 'hsl'])
})

test('colour expressions nest in scene kwargs, mesh(material:) and let bindings', () => {
  assert.equal(callOf(parseCall(`scene(background: ${HSL})`)).kwargs.background.name, 'hsl')
  const mesh = callOf(parseCall(`scene(mesh(material: ${MIX}))`)).args[0]
  assert.equal(mesh.name, 'mesh')
  assert.equal(mesh.kwargs.material.name, 'colorMix')
  const ast = parseCall(`let c = ${MIX}\nsolid(color: c).write(o0)`)
  assert.equal(ast.vars[0].expr.name, 'colorMix')
  assert.equal(ast.vars[0].expr.args[3].value, 'hsl')
})

test('spacing, comments, trailing commas, newlines and CRLF keep the same shape', () => {
  const shapes = [
    'scene(hsl(h:0.5,s:0.8,l:0.55))',
    'scene( hsl ( h : 0.5 , s : 0.8 , l : 0.55 ) )',
    'scene(hsl(h: 0.5, s: 0.8, l: 0.55,))',
    'scene(hsl(h: 0.5, // hue\n s: 0.8, l: 0.55))',
    'scene(hsl(\n  h: 0.5,\n  s: 0.8,\n  l: 0.55\n))',
    'scene(hsl(h: 0.5, s: 0.8, l: 0.55));',
    'scene(colorMix([1,0,0],[0,0,1],0.5,"hsl"))',
    'scene(colorMix([1, 0, 0], [0, 0, 1], 0.5, "hsl",))',
    "scene(colorMix([1, 0, 0], [0, 0, 1], 0.5, 'hsl'))",
  ]
  for (const call of shapes) {
    const arg = callOf(parseCall(call)).args[0]
    assert.ok(['hsl', 'colorMix'].includes(arg.name), `${call} → ${arg.name}`)
    assert.ok(arg.type === 'Call', `${call} stays a Call`)
  }
  const crlf = core.parse(core.lex(['search synth', 'seed 7', `scene(${HSL})`, 'render(o0)'].join('\r\n')))
  assert.equal(crlf.plans[0].chain[0].args[0].name, 'hsl')
  // Numeric folding still happens inside the keyword value.
  assert.equal(callOf(parseCall('scene(hsl(h: 0.25 * 2, s: 0.4 * 2, l: 0.55))')).args[0].kwargs.h.value, 0.5)
})

test('numeric and nesting forms keep the value and the Call shape', () => {
  const lead = callOf(parseCall('scene(hsl(h: .5, s: .8, l: .55))')).args[0]
  assert.deepEqual([lead.kwargs.h.value, lead.kwargs.s.value, lead.kwargs.l.value], [0.5, 0.8, 0.55])
  // Unary minus folds at parse time, like every other numeric argument.
  assert.equal(callOf(parseCall('scene(hsl(h: -0.5, s: 0.8, l: 0.55))')).args[0].kwargs.h.value, -0.5)
  // A repeated kwarg resolves last-wins, matching parseKwarg's plain assignment.
  assert.equal(callOf(parseCall('scene(hsl(h: 0.5, h: 0.7))')).args[0].kwargs.h.value, 0.7)
  // Colour expressions nest inside one another, so a mixed form keeps both Calls.
  const outer = callOf(parseCall(`scene(hsl(h: ${MIX}))`)).args[0]
  assert.equal(outer.name, 'hsl')
  assert.equal(outer.kwargs.h.type, 'Call')
  assert.equal(outer.kwargs.h.name, 'colorMix')
  const inner = callOf(parseCall('scene(colorMix([hsl(h: 0.5), 0, 0], [0, 0, 1], 0.5, "hsl"))')).args[0]
  assert.equal(inner.args[0].elements[0].type, 'Call')
  assert.equal(inner.args[0].elements[0].name, 'hsl')
  assert.equal(inner.args[0].elements[1].type, 'Number')
})

test('the 2.x stable core has no scene vocabulary, so only parsing is assertable', () => {
  // SCENE_FUNCTIONS is empty in the stable core, so scene() is an ordinary
  // unknown call and the validator reports S001 rather than resolving it.
  assert.equal(core.getEffect('scene'), undefined)
  const result = core.validate(parseCall(`scene(${HSL})`))
  assert.deepEqual(result.diagnostics.map((d) => d.code), ['S001'])
  assert.match(result.diagnostics[0].message, /'scene'/)
  const written = core.validate(parseCall(`scene(${HSL}).write(o0)`))
  assert.match(written.diagnostics[0].message, /Unknown effect: 'scene'/)
})

test('malformed colour spellings fail with parser diagnostics, never a silent string', () => {
  const unclosed = parseError(`scene(${HSL.slice(0, -1)}`)
  assert.ok(unclosed, 'an unclosed hsl() must not parse')
  assert.equal(unclosed.diagnostic?.code, 'P002')

  const missingColon = parseError('scene(hsl(h 0.5, s: 0.8, l: 0.55))')
  assert.ok(missingColon, 'a kwarg without a colon must not parse')
  assert.equal(missingColon.diagnostic?.code, 'P002')

  const mixed = parseError('scene(hsl(h: 0.5, 0.8, l: 0.55))')
  assert.ok(mixed, 'positional after keyword must not parse')
  assert.equal(mixed.diagnostic?.code, 'P007')

  // Defensive: a mis-typed colour is still a Call, so the validator—not the
  // lexer—is the layer that can reject the name.
  assert.equal(callOf(parseCall(`scene(${MIX})`)).args[0].args[3].value, 'hsl')
  assert.equal(callOf(parseCall('scene(colorMix([1, 0, 0], [0, 0, 1], 0.5, "hsv"))')).args[0].args[3].value, 'hsv')
})

test('empty array literals stay empty: no component is synthesised for a colour stop', () => {
  // Boundary: `[]` is a legal ArrayLiteral with zero elements. The parser must
  // not pad, default, or reject it — only the validator/runtime may complain.
  const mix = callOf(parseCall('scene(colorMix([], [], 0.5, "hsl"))')).args[0]
  assert.equal(mix.name, 'colorMix')
  assert.equal(mix.args.length, 4)
  assert.equal(mix.args[0].type, 'ArrayLiteral')
  assert.deepEqual(mix.args[0].elements, [])
  assert.equal(mix.args[1].type, 'ArrayLiteral')
  assert.deepEqual(mix.args[1].elements, [])
  assert.deepEqual([mix.args[2].value, mix.args[3].value], [0.5, 'hsl'])
})

test('colour names are case-sensitive: HSL() is an ordinary Call, not hsl()', () => {
  // `hsl` is matched by lexeme, so an upper-case spelling must survive verbatim
  // rather than being folded into the lower-case colour vocabulary.
  const call = callOf(parseCall('scene(HSL(h: 0.5))')).args[0]
  assert.equal(call.type, 'Call')
  assert.equal(call.name, 'HSL')
  assert.deepEqual(Object.keys(call.kwargs), ['h'])
  assert.equal(call.kwargs.h.value, 0.5)
})

test('tabs count as one column, so kwarg locs track the number token', () => {
  // Columns are per-character, not tab-expanded; the kwarg loc is the value's
  // own column. Anything else would make editor diagnostics point off by 7.
  const hsl = callOf(parseCall('scene(hsl(\th:\t0.5, s:\t0.8))')).args[0]
  assert.deepEqual(hsl.kwargs.h.loc, { line: 3, col: 15 })
  assert.deepEqual(hsl.kwargs.s.loc, { line: 3, col: 23 })
})

test('leading indentation and a leading block comment shift locs, not the shape', () => {
  // Both the outer call and the nested colour call carry their own loc; a shift
  // in the prefix must move both by the same amount and leave kwargs intact.
  const indented = callOf(parseCall('   scene(hsl(h: 0.5))'))
  assert.deepEqual(indented.loc, { line: 3, col: 4 })
  assert.equal(indented.args[0].name, 'hsl')
  assert.deepEqual(indented.args[0].loc, { line: 3, col: 10 })

  const commented = callOf(parseCall('/* lead */ scene(hsl(h: 0.5))'))
  assert.deepEqual(commented.loc, { line: 3, col: 12 })
  assert.deepEqual(commented.args[0].loc, { line: 3, col: 18 })
  assert.deepEqual(Object.keys(commented.args[0].kwargs), ['h'])
})

test('a .write() inside an argument position is rejected with P005', () => {
  // Chain statements only close in statement context; a colour expression must
  // not quietly swallow `.write(o0)` and parse as an output operation.
  for (const call of ['scene(hsl(h: 0.5, s: 0.8, l: 0.55).write(o0))', `scene(${MIX}.write(o0))`]) {
    const err = parseError(call)
    assert.ok(err, `${call} must not parse`)
    assert.equal(err.diagnostic?.code, 'P005', `${call} → ${err.diagnostic?.code}`)
  }
  // Control: the same write is legal at statement level.
  assert.equal(callOf(parseCall(`scene(${HSL}).write(o0)`)).name, 'scene')
})
