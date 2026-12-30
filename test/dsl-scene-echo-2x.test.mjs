// W26 W13/W14 — echo(...) and iterate(echo: 3, ...) in the 2.x scene() DSL.
//
// Contract verified against the shipped engine
// (export-kit/engine/noisemaker-shaders-core.esm.min.js, 2.0.0-pre.27):
//   * `echo(...)` is an ordinary call node — the parser does not need an echo
//     entry point, so the oracle's kwarg vocabulary (copies, step, span,
//     boundary, order, curve, opacity, scale, mesh:) lexes and binds as
//     IDENT/COLON pairs and parses to an ordered kwargs object.
//   * `iterate(echo: 3, ...)` is likewise an ordinary call: `echo:` is a plain
//     kwarg name, the binder keeps `echo` first in declaration order and its
//     value stays a Number node (never consumed or rewritten by the binder).
//   * Argument lists are either all-positional or all-keyword for every head,
//     including scene(): a positional after a kwarg (or the reverse) is a P007
//     "Cannot mix positional and keyword arguments" error. The oracle's
//     trailing `mesh("sphere")` therefore has to be written as a positional
//     *before* the kwargs or as the kwarg `mesh: "sphere"`; both shapes are
//     pinned below. This is the documented grammar (reference/01-dsl-frontend.md
//     §4.2 lines 242-243, §8.13), not a parser defect.
//   * `scene()` is a render-surface/canvas head in this engine; it parses to a
//     chain node like any other call, but the tests below only exercise lexing
//     and parsing (no browser, no GPU, no NM_REFERENCE_ROOT).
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
  head: { appendChild() {} },
  body: { appendChild() {} },
}

let core = null
async function boot() {
  if (!core) core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
  return core
}

// The probed call always lives on line 3 so a shifted column is unambiguous.
const program = (call, eol = '\n') => ['search synth', 'seed 7', call, 'render(o0)'].join(eol)
const parseCall = (c, call) => c.parse(c.lex(program(call))).plans[0].chain[0]
const parseDiagnostic = (c, call) => {
  try {
    c.parse(c.lex(program(call)))
    return null
  } catch (err) {
    return err.diagnostic ?? { code: 'NO_DIAGNOSTIC', message: err.message }
  }
}

// Canonical noisemaker 2.x W26 echo() oracle.
const ECHO_ORACLE =
  'echo(copies: 6, step: 0.05, boundary: "wrap", order: "oldestFirst", ' +
  'curve: "easeOut", opacity: [1, 0.1], scale: [1, 0.5], mesh: "sphere")'
const ECHO_SPAN =
  'echo(copies: 4, span: 0.2, boundary: "clamp", mesh: "box")'

test('echo(...) oracle kwargs lex as IDENT + COLON pairs', { skip }, async () => {
  const c = await boot()
  const toks = c.lex(program(ECHO_ORACLE)).filter((t) => t.line === 3)
  assert.deepEqual(toks.slice(0, 5).map((t) => [t.type, t.lexeme]), [
    ['IDENT', 'echo'],
    ['LPAREN', '('],
    ['IDENT', 'copies'],
    ['COLON', ':'],
    ['NUMBER', '6'],
  ])
  // No value token ever fuses a kwarg name with its colon.
  for (const t of toks) {
    if (t.type !== 'COLON') assert.ok(!t.lexeme.includes(':'), `token ${t.type}:${t.lexeme}`)
  }
  assert.equal(toks.filter((t) => t.type === 'COLON').length, 8)
})

test('echo(...) oracle parses to one call node with ordered kwargs and no positionals', { skip }, async () => {
  const c = await boot()
  const echo = parseCall(c, ECHO_ORACLE)
  assert.equal(echo.type, 'Call')
  assert.equal(echo.name, 'echo')
  assert.deepEqual(echo.args, [])
  assert.deepEqual(Object.keys(echo.kwargs), [
    'copies', 'step', 'boundary', 'order', 'curve', 'opacity', 'scale', 'mesh',
  ])
  assert.deepEqual([echo.kwargs.copies.type, echo.kwargs.copies.value], ['Number', 6])
  assert.deepEqual([echo.kwargs.step.type, echo.kwargs.step.value], ['Number', 0.05])
  assert.deepEqual([echo.kwargs.boundary.type, echo.kwargs.boundary.value], ['String', 'wrap'])
  assert.deepEqual([echo.kwargs.order.type, echo.kwargs.order.value], ['String', 'oldestFirst'])
  assert.deepEqual([echo.kwargs.curve.type, echo.kwargs.curve.value], ['String', 'easeOut'])
  assert.deepEqual([echo.kwargs.mesh.type, echo.kwargs.mesh.value], ['String', 'sphere'])
  assert.equal(echo.kwargs.mesh.loc.line, 3)
})

test('echo(...) array kwargs stay ArrayLiterals with the declared values', { skip }, async () => {
  const c = await boot()
  const { opacity, scale } = parseCall(c, ECHO_ORACLE).kwargs
  for (const [node, want] of [[opacity, [1, 0.1]], [scale, [1, 0.5]]]) {
    assert.equal(node.type, 'ArrayLiteral')
    assert.deepEqual(node.elements.map((n) => n.type), ['Number', 'Number'])
    assert.deepEqual(node.elements.map((n) => n.value), want)
  }
})

test('echo(copies: 4, span: 0.2, ...) keeps span as its own kwarg', { skip }, async () => {
  const c = await boot()
  const echo = parseCall(c, ECHO_SPAN)
  assert.equal(echo.name, 'echo')
  assert.deepEqual(Object.keys(echo.kwargs), ['copies', 'span', 'boundary', 'mesh'])
  assert.deepEqual([echo.kwargs.span.type, echo.kwargs.span.value], ['Number', 0.2])
  assert.deepEqual([echo.kwargs.boundary.value, echo.kwargs.mesh.value], ['clamp', 'box'])
})

test('echo(...) nests in scene(): as a positional, as a kwarg value and inside mesh()', { skip }, async () => {
  const c = await boot()
  const scene = parseCall(c, 'scene(echo(copies: 6, opacity: [1, 0.1]))')
  assert.equal(scene.name, 'scene')
  assert.equal(scene.args.length, 1)
  assert.deepEqual([scene.args[0].type, scene.args[0].name], ['Call', 'echo'])
  assert.deepEqual(scene.args[0].kwargs.opacity.elements.map((n) => n.value), [1, 0.1])

  const kw = parseCall(c, 'scene(background: echo(copies: 2))')
  assert.equal(kw.kwargs.background.name, 'echo')

  const mesh = parseCall(c, 'scene(mesh(echo(copies: 3)))')
  assert.equal(mesh.args[0].name, 'mesh')
  assert.equal(mesh.args[0].args[0].name, 'echo')
})

test('scene() accepts the echo oracle as the mesh kwarg or as a leading positional', { skip }, async () => {
  const c = await boot()
  const asKwarg = parseCall(c, 'scene(mesh: "sphere", echo: 6)')
  assert.deepEqual(Object.keys(asKwarg.kwargs), ['mesh', 'echo'])

  const asPositional = parseCall(c, 'scene(echo(copies: 6), mesh("sphere"))')
  assert.deepEqual(asPositional.args.map((a) => a.name), ['echo', 'mesh'])
  assert.deepEqual(asPositional.kwargs ?? {}, {})
})

test('iterate(echo: 3) preserves the echo binder as the first kwarg, value a Number', { skip }, async () => {
  const c = await boot()
  const it = parseCall(c, 'iterate(echo: 3, copies: 6, mesh: "sphere")')
  assert.equal(it.name, 'iterate')
  assert.deepEqual(Object.keys(it.kwargs), ['echo', 'copies', 'mesh'])
  const binder = it.kwargs.echo
  assert.equal(binder.type, 'Number')
  assert.equal(binder.value, 3)
  assert.deepEqual(binder.loc, { line: 3, col: 15 })
  // The binder is not rewritten into a call or a string.
  assert.equal(it.kwargs.mesh.value, 'sphere')

  const bare = parseCall(c, 'iterate(echo: 3)')
  assert.deepEqual(Object.keys(bare.kwargs), ['echo'])
  assert.equal(bare.kwargs.echo.value, 3)
})

test('iterate(echo: …) survives let bindings, spacing, comments, trailing commas and CRLF', { skip }, async () => {
  const c = await boot()
  const shapes = [
    'iterate(echo: 3)',
    'iterate( echo : 3 )',
    'iterate(echo: 3,)',
    'iterate(echo: 1 + 2)',
    'iterate(echo: 3, // keep three copies\n copies: 6)',
  ]
  for (const call of shapes) {
    const it = parseCall(c, call)
    assert.equal(it.name, 'iterate', call)
    assert.equal(Object.keys(it.kwargs)[0], 'echo', `${call} → ${Object.keys(it.kwargs)}`)
    assert.equal(it.kwargs.echo.type, 'Number', call)
  }
  assert.equal(parseCall(c, 'iterate(echo: 1 + 2)').kwargs.echo.value, 3)
  assert.equal(parseCall(c, 'iterate(echo: 3,)').kwargs.echo.value, 3)

  const crlf = parseCall(c, 'iterate(echo: 3,\r\n copies: 6)', '\r\n')
  assert.deepEqual(Object.keys(crlf.kwargs), ['echo', 'copies'])
  assert.equal(crlf.kwargs.copies.value, 6)
})

test('string enum values keep their exact spelling, including case', { skip }, async () => {
  const c = await boot()
  const single = parseCall(c, "echo(boundary: 'wrap', order: 'oldestFirst')")
  assert.deepEqual([single.kwargs.boundary.value, single.kwargs.order.value], ['wrap', 'oldestFirst'])
  assert.deepEqual(
    ['oldestFirst', 'newestFirst', 'easeOut', 'easeIn', 'linear', 'wrap', 'clamp', 'mirror'].map(
      (v) => parseCall(c, `echo(curve: "${v}")`).kwargs.curve.value,
    ),
    ['oldestFirst', 'newestFirst', 'easeOut', 'easeIn', 'linear', 'wrap', 'clamp', 'mirror'],
  )
})

test('a duplicated kwarg keeps the last binding and its own source location', { skip }, async () => {
  const c = await boot()
  const echo = parseCall(c, 'echo(copies: 6, copies: 4)')
  assert.deepEqual(Object.keys(echo.kwargs), ['copies'])
  assert.equal(echo.kwargs.copies.value, 4)
  assert.deepEqual(echo.kwargs.copies.loc, { line: 3, col: 25 })
})

test('mixing a positional mesh(...) after kwargs is P007, and only that', { skip }, async () => {
  const c = await boot()
  const diag = parseDiagnostic(
    c,
    'echo(copies: 6, step: 0.05, boundary: "wrap", order: "oldestFirst", ' +
      'curve: "easeOut", opacity: [1, 0.1], scale: [1, 0.5], mesh("sphere"))',
  )
  assert.ok(diag, 'mixed form must be rejected')
  assert.equal(diag.code, 'P007')
  assert.equal(diag.stage, 'parser')
  assert.deepEqual(diag.location, { line: 3, column: 123 })
  assert.match(diag.message, /Cannot mix positional and keyword arguments/)

  // The reverse order is rejected the same way, and echo itself is not special.
  assert.equal(parseDiagnostic(c, 'echo(mesh("box"), boundary: "clamp")').code, 'P007')
  assert.equal(parseDiagnostic(c, 'iterate(3, echo: 2)').code, 'P007')
  assert.equal(parseDiagnostic(c, 'scene(echo(copies: 6), mesh: "sphere")').code, 'P007')
})

test('malformed echo kwargs fail with the parser diagnostics, not silent strings', { skip }, async () => {
  const c = await boot()
  assert.match(parseDiagnostic(c, 'echo(copies 6)').message, /Expect '\)'/)
  assert.match(parseDiagnostic(c, 'iterate(echo 3)').message, /Expect '\)'/)
  assert.match(parseDiagnostic(c, 'echo(: 3)').message, /Unexpected token COLON/)
  assert.match(parseDiagnostic(c, 'echo(copies: 6,, step: 0.05)').message, /Cannot mix/)
  // `echo` is a plain identifier: neighbouring names are not keyword-matched.
  assert.equal(parseCall(c, 'echoes(copies: 1)').name, 'echoes')
  assert.equal(parseCall(c, 'echo2(copies: 1)').name, 'echo2')
  // echo() is legal with no arguments at all.
  const empty = parseCall(c, 'echo()')
  assert.deepEqual([empty.kwargs ?? {}, empty.args], [{}, []])
})

test('numeric kwarg literals: leading dot and unary sign fold, exponent and trailing dot do not', { skip }, async () => {
  const c = await boot()
  // §1.4 rule 17: digits, optional '.' + digits; no exponent, no hex, sign handled by unary.
  const dotted = parseCall(c, 'echo(step: .5)')
  assert.deepEqual([dotted.kwargs.step.type, dotted.kwargs.step.value], ['Number', 0.5])
  assert.deepEqual(dotted.kwargs.step.loc, { line: 3, col: 12 })

  const signed = parseCall(c, 'echo(step: -0.05)')
  assert.deepEqual([signed.kwargs.step.type, signed.kwargs.step.value], ['Number', -0.05])
  assert.deepEqual(signed.kwargs.step.loc, { line: 3, col: 13 })

  for (const call of ['echo(copies: 1e3)', 'echo(copies: 6.)', 'echo(copies: 0x10)']) {
    const diag = parseDiagnostic(c, call)
    assert.ok(diag, `${call} must not silently parse`)
    assert.equal(diag.code, 'P002', `${call} → ${diag.code} ${diag.message}`)
    assert.equal(diag.stage, 'parser')
  }
  // A tab is one column, exactly like a single space.
  assert.deepEqual(parseDiagnostic(c, 'echo(copies:\t1e3)').location, { line: 3, column: 15 })
})

test('constant folding yields one Number at the value start; 1 / 0 stays Infinity; string math is P001', { skip }, async () => {
  const c = await boot()
  const sum = parseCall(c, 'echo(step: 1 + 2)')
  assert.deepEqual([sum.kwargs.step.type, sum.kwargs.step.value], ['Number', 3])
  assert.deepEqual(sum.kwargs.step.loc, { line: 3, col: 12 })

  const grouped = parseCall(c, 'echo(copies: (2 + 4) * 1)')
  assert.deepEqual([grouped.kwargs.copies.value, grouped.kwargs.copies.loc], [6, { line: 3, col: 15 }])

  const byZero = parseCall(c, 'echo(step: 1 / 0)')
  assert.equal(byZero.kwargs.step.type, 'Number')
  assert.equal(byZero.kwargs.step.value, Infinity)

  const strMath = parseDiagnostic(c, 'echo(boundary: "wrap" + "x")')
  assert.equal(strMath.code, 'P001')
  assert.match(strMath.message, /Expected number/)
  assert.deepEqual(strMath.location, { line: 3, column: 16 })
})

test('a kwarg name must be a plain IDENT immediately followed by its colon', { skip }, async () => {
  const c = await boot()
  const reserved = parseDiagnostic(c, 'echo(let: 3)')
  assert.equal(reserved.code, 'P001')
  assert.match(reserved.message, /Unexpected token LET/)
  assert.deepEqual(reserved.location, { line: 3, column: 6 })
  assert.equal(parseDiagnostic(c, 'echo(if: 1)').code, 'P001')

  // A comment may precede the pair, but not sit between name and colon.
  assert.equal(parseDiagnostic(c, 'echo(copies /*c*/ : 6)').code, 'P002')

  // Missing comma between two kwargs is a hard parse error, not a silent merge.
  const noComma = parseDiagnostic(c, 'echo(copies: 6 step: 0.05)')
  assert.equal(noComma.code, 'P002')
  assert.deepEqual(noComma.location, { line: 3, column: 16 })

  // Non-reserved identifiers, including real parameter names, are ordinary names.
  assert.deepEqual(Object.keys(parseCall(c, 'echo(std: 1)').kwargs), ['std'])
})

test('truncated echo(...) input never parses silently', { skip }, async () => {
  const c = await boot()
  for (const [call, code] of [
    ['echo(copies: 6', 'P002'],
    ['echo(copies: 6,', 'P007'],
    ['echo(', 'P001'],
    ['echo(opacity: [1, 0.1', 'P001'],
  ]) {
    const diag = parseDiagnostic(c, call)
    assert.ok(diag, `${call} must not parse`)
    assert.equal(diag.code, code, `${call} → ${diag.code} ${diag.message}`)
    assert.equal(diag.stage, 'parser', call)
  }
})

test('kwarg names are case-sensitive and cannot reach the object prototype', { skip }, async () => {
  const c = await boot()
  const both = parseCall(c, 'echo(Copies: 6, copies: 4)')
  assert.deepEqual(Object.keys(both.kwargs), ['Copies', 'copies'])
  assert.deepEqual([both.kwargs.Copies.value, both.kwargs.copies.value], [6, 4])

  const proto = parseCall(c, 'echo(__proto__: 1, constructor: 2, copies: 3)')
  assert.deepEqual(Object.keys(proto.kwargs), ['__proto__', 'constructor', 'copies'])
  assert.equal(proto.kwargs.__proto__.type, 'Number')
  assert.equal(proto.kwargs.__proto__.value, 1)
  assert.ok(Object.prototype.hasOwnProperty.call(proto.kwargs, '__proto__'))
  assert.equal(Object.getPrototypeOf(proto.kwargs), Object.prototype)
  assert.equal(({}).copies, undefined)
})

test('comments inside kwargs do not shift keys, values or locations', { skip }, async () => {
  const c = await boot()
  const block = parseCall(c, 'echo(copies: 6, /*c*/ step: 0.05)')
  assert.deepEqual(Object.keys(block.kwargs), ['copies', 'step'])
  assert.deepEqual([block.kwargs.step.value, block.kwargs.step.loc], [0.05, { line: 3, col: 29 }])

  // A trailing line comment inside the parens still closes the call.
  const trailing = parseCall(c, 'echo(copies: 6 // c)\n)')
  assert.deepEqual(Object.keys(trailing.kwargs), ['copies'])
  assert.equal(trailing.kwargs.copies.value, 6)

  // Comment-only argument list is an empty call, not a positional or a kwarg.
  const only = parseCall(c, 'echo(// only a comment\n)')
  assert.deepEqual(only.args, [])
  assert.equal(only.kwargs, undefined)
})

test('array kwargs: empty, nested and trailing-comma literals keep their shape', { skip }, async () => {
  const c = await boot()
  const empty = parseCall(c, 'echo(opacity: [])').kwargs.opacity
  assert.equal(empty.type, 'ArrayLiteral')
  assert.deepEqual(empty.elements, [])

  const nested = parseCall(c, 'echo(curve: [[1], [2, 3]])').kwargs.curve
  assert.equal(nested.type, 'ArrayLiteral')
  assert.deepEqual(nested.elements.map((n) => [n.type, n.elements.length]), [
    ['ArrayLiteral', 1],
    ['ArrayLiteral', 2],
  ])
  assert.deepEqual(nested.elements[1].elements.map((n) => n.value), [2, 3])

  const trailing = parseCall(c, 'echo(opacity: [1, 0.1,])').kwargs.opacity
  assert.deepEqual(trailing.elements.map((n) => n.value), [1, 0.1])
  const negative = parseCall(c, 'echo(opacity: [-1])').kwargs.opacity
  assert.deepEqual([negative.elements[0].type, negative.elements[0].value], ['Number', -1])
})

test('string kwargs keep raw, undecoded escapes (§1.4 rule 16)', { skip }, async () => {
  const c = await boot()
  const escaped = parseCall(c, 'echo(mesh: "a\\"b")').kwargs.mesh
  assert.equal(escaped.type, 'String')
  assert.equal(escaped.value, 'a\\"b')
  assert.equal(escaped.value.length, 4)
  // The other quote character needs no escape and survives verbatim.
  assert.equal(parseCall(c, "echo(mesh: \"'\")").kwargs.mesh.value, "'")
})
