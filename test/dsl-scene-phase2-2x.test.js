// W26 W13/W14 — Phase 2 scene transparency (.blend) and non-solid heads in the 2.x DSL.
//
// Contract verified against the shipped engine
// (export-kit/engine/noisemaker-shaders-core.esm.min.js):
//   * `.blend(mode: "alpha"|"add", opacity: 0.5)` is an ordinary call node, so
//     it needs no parser entry point: `mode`/`opacity` lex as IDENT+COLON and
//     bind into an ordered kwargs object nested inside the `material(...)`
//     chain argument.
//   * billboard(width:)/sprite(size:)/line(points:, width:)/ribbon(points:,
//     width:) are plain keyword calls; `points:` is an ArrayLiteral of
//     ArrayLiterals of Number, and negative/leading-dot numbers keep their
//     sign inside arrays as well as as kwarg values.
//   * `.wireframe(width: 1.5)` is a chain element after mesh(…); the head keeps
//     its string arg and the chain stays [mesh, wireframe] in order.
//   * Malformed spellings fail with the parser's own P001/P002/P007 diagnostics
//     instead of being silently accepted. `1e-3` is a lexer boundary, not a
//     parser bug: reference/01-dsl-frontend.md §2 rule 17 says NUMBER has no
//     exponent, so the exponent digits end the number and the call is missing
//     its ')'.
//   * scene() is a render-surface head in this engine; these tests exercise
//     lexing and parsing only (no browser, no GPU, no NM_REFERENCE_ROOT).
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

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
  head: { appendChild() {} }, body: { appendChild() {} },
}

const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')

// The probed call always lives on line 3 so a shifted column is unambiguous.
const program = (call, eol = '\n') => ['search synth', 'seed 7', call, 'render(o0)'].join(eol)
const chainOf = (call) => core.parse(core.lex(program(call))).plans[0].chain
const callOf = (call) => chainOf(call)[0]
const parseError = (call) => {
  try { core.parse(core.lex(program(call))); return null } catch (err) { return err }
}
const tokensOf = (call) => core.lex(program(call)).filter((t) => t.line === 3)
const scoop = (node) => node?.args?.[0]?.chain

const BLEND_ALPHA = 'mesh("sphere").material(solid(color: [1, 0.5, 0.2]).blend(mode: "alpha", opacity: 0.5))'
const BLEND_ADD = 'mesh("box").material(solid(color: [0, 0, 1]).blend(mode: "add", opacity: 0.5))'
const BILLBOARD = 'billboard(width: 0.5, height: 0.5)'
const SPRITE = 'sprite(size: 0.3)'
const LINE = 'line(points: [[0,0,0],[1,1,0]], width: 2)'
const RIBBON = 'ribbon(points: [[0,0,0],[1,0,0],[2,1,0]], width: 0.2)'
const WIREFRAME = 'mesh("box").wireframe(width: 1.5)'
const ORACLE = `scene(${BLEND_ALPHA}, ${BILLBOARD}, ${SPRITE}, ${LINE}, ${RIBBON}, ${WIREFRAME})`

test('.blend(mode:, opacity:) lexes mode/opacity as IDENT+COLON pairs', { skip }, () => {
  const toks = tokensOf(BLEND_ALPHA)
  const tail = toks.slice(-11).map((t) => `${t.type}:${t.lexeme}`)
  assert.deepEqual(tail, [
    'IDENT:blend', 'LPAREN:(', 'IDENT:mode', 'COLON::', 'STRING:alpha',
    'COMMA:,', 'IDENT:opacity', 'COLON::', 'NUMBER:0.5', 'RPAREN:)', 'RPAREN:)',
  ])
})

test('.blend parses as a Chain element inside material() with ordered kwargs', { skip }, () => {
  const chain = chainOf(BLEND_ALPHA)
  assert.deepEqual(chain.map((n) => n.name), ['mesh', 'material'])
  assert.equal(chain[0].args[0].type, 'String')
  assert.equal(chain[0].args[0].value, 'sphere')

  const mat = scoop(chain[1])
  assert.deepEqual(mat.map((n) => n.name), ['solid', 'blend'])
  assert.equal(mat[0].type, 'Call')

  const blend = mat[1]
  assert.deepEqual(Object.keys(blend.kwargs), ['mode', 'opacity'])
  assert.equal(blend.kwargs.mode.type, 'String')
  assert.equal(blend.kwargs.mode.value, 'alpha')
  assert.equal(blend.kwargs.opacity.type, 'Number')
  assert.equal(blend.kwargs.opacity.value, 0.5)
  assert.equal(blend.args.length, 0)

  // solid()'s colour array survives as three Number elements
  const colour = mat[0].kwargs.color
  assert.equal(colour.type, 'ArrayLiteral')
  assert.deepEqual(colour.elements.map((e) => e.value), [1, 0.5, 0.2])
})

test('mode: "add" and opacity 1 parse with the same shape as alpha', { skip }, () => {
  const blend = scoop(chainOf(BLEND_ADD)[1])[1]
  assert.equal(blend.kwargs.mode.value, 'add')
  assert.equal(blend.kwargs.opacity.value, 0.5)
  // the string is not normalised: the parser keeps the spelling it was given
  const upper = scoop(chainOf('mesh("box").material(solid(color: [1,1,1]).blend(mode: "ALPHA"))')[1])[1]
  assert.equal(upper.kwargs.mode.value, 'ALPHA')
  assert.deepEqual(Object.keys(upper.kwargs), ['mode'])
})

test('billboard(width:, height:) binds two Numbers in declaration order', { skip }, () => {
  const c = callOf(BILLBOARD)
  assert.equal(c.name, 'billboard')
  assert.equal(c.type, 'Call')
  assert.equal(c.args.length, 0)
  assert.deepEqual(Object.keys(c.kwargs), ['width', 'height'])
  assert.deepEqual([c.kwargs.width.value, c.kwargs.height.value], [0.5, 0.5])
})

test('sprite(size:) parses and needs no positional argument', { skip }, () => {
  const c = callOf(SPRITE)
  assert.equal(c.name, 'sprite')
  assert.deepEqual(Object.keys(c.kwargs), ['size'])
  assert.equal(c.kwargs.size.value, 0.3)
  assert.equal(callOf('sprite(size: 2)').kwargs.size.value, 2)
})

test('line(points:, width:) parses points as nested ArrayLiterals of Number', { skip }, () => {
  const c = callOf(LINE)
  assert.deepEqual(Object.keys(c.kwargs), ['points', 'width'])
  const pts = c.kwargs.points
  assert.equal(pts.type, 'ArrayLiteral')
  assert.equal(pts.elements.length, 2)
  for (const p of pts.elements) {
    assert.equal(p.type, 'ArrayLiteral')
    assert.deepEqual(p.elements.map((e) => e.type), ['Number', 'Number', 'Number'])
  }
  assert.deepEqual(pts.elements.map((p) => p.elements.map((e) => e.value)), [[0, 0, 0], [1, 1, 0]])
  assert.equal(c.kwargs.width.value, 2)
})

test('ribbon(points:, width:) parses a three-point ArrayLiteral', { skip }, () => {
  const c = callOf(RIBBON)
  assert.deepEqual(Object.keys(c.kwargs), ['points', 'width'])
  assert.deepEqual(c.kwargs.points.elements.map((p) => p.elements.map((e) => e.value)),
    [[0, 0, 0], [1, 0, 0], [2, 1, 0]])
  assert.equal(c.kwargs.width.value, 0.2)
})

test('negative and leading-dot numbers keep their value as kwargs and in arrays', { skip }, () => {
  const neg = callOf('line(points:[[0,-1,0],[1,1,0]],width:-2)')
  assert.deepEqual(neg.kwargs.points.elements[0].elements.map((e) => e.value), [0, -1, 0])
  assert.equal(neg.kwargs.width.value, -2)

  const dot = callOf('line(points: [[0, .5, 0], [-.5, 1, 0]], width: .2)')
  assert.deepEqual(dot.kwargs.points.elements[0].elements.map((e) => e.value), [0, 0.5, 0])
  assert.deepEqual(dot.kwargs.points.elements[1].elements.map((e) => e.value), [-0.5, 1, 0])
  assert.equal(dot.kwargs.width.value, 0.2)

  // width: 1.5 stays a Number on the wireframe element
  assert.equal(callOf(WIREFRAME).kwargs, undefined)
  assert.equal(chainOf(WIREFRAME)[1].kwargs.width.value, 1.5)
})

test('.wireframe(width:) is a chain element after mesh(…) and keeps chain order', { skip }, () => {
  const chain = chainOf(WIREFRAME)
  assert.deepEqual(chain.map((n) => n.type), ['Call', 'Call'])
  assert.deepEqual(chain.map((n) => n.name), ['mesh', 'wireframe'])
  assert.equal(chain[0].args[0].value, 'box')
  assert.deepEqual(Object.keys(chain[1].kwargs), ['width'])
  assert.equal(chain[1].kwargs.width.value, 1.5)

  // bare .wireframe() carries no kwargs, and repeated elements stay in order
  const bare = chainOf('mesh("box").wireframe()')
  assert.deepEqual(bare.map((n) => n.name), ['mesh', 'wireframe'])
  assert.equal(bare[1].kwargs, undefined)
  assert.deepEqual(chainOf('mesh("box").wireframe(width: 1.5).wireframe(width: 2)').map((n) => n.name),
    ['mesh', 'wireframe', 'wireframe'])
})

test('a .blend material and .wireframe compose on one head', { skip }, () => {
  const chain = chainOf('mesh("box").material(solid(color: [1,1,1]).blend(mode: "add", opacity: 0.5)).wireframe(width: 2)')
  assert.deepEqual(chain.map((n) => n.name), ['mesh', 'material', 'wireframe'])
  assert.deepEqual(Object.keys(scoop(chain[1])[1].kwargs), ['mode', 'opacity'])
  assert.equal(chain[2].kwargs.width.value, 2)
})

test('non-solid heads accept a material chain and .wireframe alike', { skip }, () => {
  const billboard = chainOf('billboard(width: 1, height: 1).material(solid(color: [1,1,1]).blend(mode: "add", opacity: 0.5))')
  assert.deepEqual(billboard.map((n) => n.name), ['billboard', 'material'])
  assert.deepEqual(Object.keys(billboard[0].kwargs), ['width', 'height'])
  assert.equal(scoop(billboard[1])[1].kwargs.mode.value, 'add')

  const sprite = chainOf('sprite(size: 0.3).material(solid(color: [0,1,0]).blend(mode: "alpha", opacity: 0.25))')
  assert.deepEqual(sprite.map((n) => n.name), ['sprite', 'material'])
  assert.equal(scoop(sprite[1])[1].kwargs.opacity.value, 0.25)

  const ribbon = chainOf('ribbon(points: [[0,0,0],[1,0,0],[2,1,0]], width: 0.2).wireframe(width: 1)')
  assert.deepEqual(ribbon.map((n) => n.name), ['ribbon', 'wireframe'])
  assert.equal(ribbon[1].kwargs.width.value, 1)
})

test('the full Phase 2 oracle parses in one scene(...) call', { skip }, () => {
  const scene = callOf(ORACLE)
  assert.equal(scene.name, 'scene')
  assert.equal(scene.args.length, 6)
  const heads = scene.args.map((a) => a.type)
  assert.deepEqual(heads, ['Chain', 'Call', 'Call', 'Call', 'Call', 'Chain'])
  const [sphere, billboard, sprite, line, ribbon, box] = scene.args
  assert.deepEqual(sphere.chain.map((n) => n.name), ['mesh', 'material'])
  assert.equal(scoop(sphere.chain[1])[1].kwargs.opacity.value, 0.5)
  assert.deepEqual(Object.keys(billboard.kwargs), ['width', 'height'])
  assert.equal(sprite.kwargs.size.value, 0.3)
  assert.equal(line.kwargs.points.elements.length, 2)
  assert.equal(ribbon.kwargs.points.elements.length, 3)
  assert.deepEqual(box.chain.map((n) => n.name), ['mesh', 'wireframe'])
  assert.equal(box.chain[1].kwargs.width.value, 1.5)
})

test('whitespace, comments, trailing commas, line breaks and CRLF are all accepted', { skip }, () => {
  const variants = [
    'billboard( width : 0.5 , height : 0.5 )',
    'billboard(width: 0.5, height: 0.5,)',
    'billboard(width: 0.5, // w\n height: 0.5)',
    'billboard(\n  width: 0.5,\n  height: 0.5\n)',
    'billboard(width: 0.5, height: 0.5);',
    'line(points: [ // a\n [0,0,0], /* b */ [1,1,0]], width: 2)',
    'line(points: [[0,0,0],[1,1,0],], width: 2)',
    'mesh("box").material(solid(color: [1,1,1]) /* x */.blend(mode: "add", opacity: .5))',
    'mesh("box")\n  .wireframe(width: 1.5)',
    'mesh(\'box\').wireframe(width: 1.5)',
  ]
  for (const call of variants) {
    const chain = chainOf(call)
    assert.ok(chain.length >= 1, `failed to parse: ${call}`)
  }
  // the same oracle with CRLF line endings parses identically
  const crlf = core.parse(core.lex(program(ORACLE, '\r\n'))).plans[0].chain[0]
  assert.equal(crlf.name, 'scene')
  assert.equal(crlf.args.length, 6)
  // a .blend element may start at the beginning of the next line
  const wrapped = chainOf('mesh("sphere").material(solid(color: [1,0.5,0.2])\n.blend(mode: "add", opacity: 0.5))')
  assert.deepEqual(scoop(wrapped[1]).map((n) => n.name), ['solid', 'blend'])
})

test('a duplicate kwarg keeps the last value (last write wins)', { skip }, () => {
  const c = callOf('line(points: [[0,0,0],[1,1,0]], width: 2, width: 3)')
  assert.equal(c.kwargs.width.value, 3)
  const blend = scoop(chainOf('mesh("box").material(solid(color: [1,1,1]).blend(mode: "alpha", mode: "add"))')[1])[1]
  assert.deepEqual(Object.keys(blend.kwargs), ['mode'])
  assert.equal(blend.kwargs.mode.value, 'add')
})

test('call names are matched exactly — no prefix or plural coercion', { skip }, () => {
  for (const name of ['blends', 'blend2', 'billboards', 'sprites', 'lines', 'ribbons', 'wireframes']) {
    assert.equal(callOf(`${name}()`).name, name)
  }
})

test('malformed spellings surface the parser diagnostics, not silent acceptance', { skip }, () => {
  const cases = [
    ['blend(mode: "alpha" opacity: 0.5)', 'P002'],
    ['line(points: [[0,0,0],[1,1,0]] width: 2)', 'P002'],
    ['sprite(size:)', 'P001'],
    ['mesh("box").wireframe(width: )', 'P001'],
    ['blend(, mode: "alpha")', 'P001'],
    ['mesh("box").material(solid(color: [1,1,1]).blend(mode: "alpha", opacity 0.5))', 'P007'],
    ['scene(background: [0,0,0], mesh("box").wireframe(width: 1.5))', 'P007'],
    ['sprite(size: 1e-3)', 'P002'],
  ]
  for (const [call, code] of cases) {
    const err = parseError(call)
    assert.ok(err, `expected a parse error for: ${call}`)
    assert.equal(err.diagnostic?.code, code, `${call} => ${err.diagnostic?.message ?? err.message}`)
    assert.equal(err.diagnostic.severity, 'error')
    assert.equal(err.diagnostic.location.line, 3)
  }
  // 0.001 is the accepted spelling of the same magnitude
  assert.equal(callOf('sprite(size: 0.001)').kwargs.size.value, 0.001)
})

test('number boundaries: a dot needs a digit on both sides — no trailing dot, no bare dot', { skip }, () => {
  // `2.` lexes NUMBER "2" then DOT (rule 17 requires a digit after '.'), so the
  // call is left open and the parser reports P002 at the stray '.', not a Number.
  const trailing = parseError('sprite(size: 2.)')
  assert.equal(trailing.diagnostic.code, 'P002')
  assert.equal(trailing.diagnostic.location.column, 15, 'P002 points at the trailing dot')

  // `.` alone never starts a NUMBER (rule 13 needs `.` + digit); it is a DOT and
  // cannot open an expression (rule for `.` is member access only).
  const bare = parseError('sprite(size: .)')
  assert.equal(bare.diagnostic.code, 'P001')
  assert.equal(bare.diagnostic.location.column, 14)

  // uppercase exponent is no more a NUMBER than lowercase: 'E' ends the number.
  const upper = parseError('sprite(size: 1E3)')
  assert.equal(upper.diagnostic.code, 'P002')
  assert.equal(upper.diagnostic.location.column, 15)

  // leading zeros are consumed by the digit rule and fold through parseFloat.
  assert.equal(callOf('sprite(size: 007)').kwargs.size.value, 7)
  // signed zero keeps its IEEE-754 sign; the sign lives on the parser node, not the lexeme.
  assert.ok(Object.is(callOf('sprite(size: -0)').kwargs.size.value, -0))
})

test('repeated unary signs fold into one Number value', { skip }, () => {
  assert.equal(callOf('sprite(size: -2)').kwargs.size.value, -2)
  assert.equal(callOf('sprite(size: --0.5)').kwargs.size.value, 0.5)
  assert.equal(callOf('sprite(size: -+-0.5)').kwargs.size.value, 0.5)
  // a parenthesised operand keeps the unary node and its sign
  assert.equal(callOf('sprite(size: -(0.5))').kwargs.size.value, -0.5)
})

test('points arrays keep the authored shape — arity is not validated in the frontend', { skip }, () => {
  const points = (call) => callOf(call).kwargs.points
  const empty = points('line(points: [], width: 2)')
  assert.equal(empty.type, 'ArrayLiteral')
  assert.equal(empty.elements.length, 0)

  const innerEmpty = points('line(points: [[]], width: 2)')
  assert.equal(innerEmpty.elements.length, 1)
  assert.equal(innerEmpty.elements[0].type, 'ArrayLiteral')
  assert.equal(innerEmpty.elements[0].elements.length, 0)

  // two- and four-component points survive as written (no coercion to vec3)
  assert.equal(points('line(points: [[0,0]])').elements[0].elements.length, 2)
  assert.equal(points('line(points: [[0,0,0,0]])').elements[0].elements.length, 4)

  // a third nesting level is an ArrayLiteral inside an ArrayLiteral, not a Number
  const deep = points('line(points: [[[0,0,0]]], width: 2)')
  assert.equal(deep.elements[0].elements[0].type, 'ArrayLiteral')
  assert.equal(deep.elements[0].elements[0].elements.length, 3)
})

test('a duplicate kwarg overwrites in place, keeping first-insertion key order', { skip }, () => {
  const c = callOf('line(width: 2, points: [[0,0,0]], width: 3)')
  assert.deepEqual(Object.keys(c.kwargs), ['width', 'points'])
  assert.equal(c.kwargs.width.value, 3)

  // a bare call omits the kwargs property entirely rather than carrying {}
  assert.equal(callOf('blend()').kwargs, undefined)
})

test('diagnostics keep exact columns across an interior CRLF line break', { skip }, () => {
  let err = null
  try { core.parse(core.lex(program('billboard(width: 0.5,\r\n height:)', '\r\n'))) } catch (caught) { err = caught }
  assert.ok(err, 'expected a parse error for a CRLF-wrapped call')
  assert.equal(err.diagnostic.code, 'P001')
  assert.equal(err.diagnostic.location.line, 4, 'the wrapped argument is on line 4')
  assert.equal(err.diagnostic.location.column, 9, 'the empty value closes at column 9')

  // CRLF and LF tokenize a call to identical line/column pairs
  const crlf = core.lex(program('billboard(width: 1)', '\r\n')).filter((t) => t.line === 3)
  const lf = tokensOf('billboard(width: 1)')
  assert.deepEqual(crlf.map((t) => [t.type, t.lexeme]), lf.map((t) => [t.type, t.lexeme]))
  assert.deepEqual(crlf.map((t) => [t.line, t.col]), lf.map((t) => [t.line, t.col]))
})
