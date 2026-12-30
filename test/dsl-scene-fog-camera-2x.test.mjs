// W26 W13/W14 — fog(...) modes and camera(projection: "orthographic", height: 4)
// inside scene(...) in the 2.x DSL.
//
// Contract verified against the shipped engine
// (export-kit/engine/noisemaker-shaders-core.esm.min.js), lexer + parser only:
//   * fog(...) and camera(...) are ordinary call nodes: the parser needs no
//     entry point for them, so `mode`/`near`/`far`/`projection`/`height` lex as
//     IDENT + COLON pairs and bind into one ordered kwargs object per call.
//   * scene(a, b) keeps both calls as separate positional args, in source order.
//   * Line/column tracking inside nested kwargs is per-character, so a shifted
//     column (tabs, comments, line breaks, CRLF) is directly observable.
//   * Malformed spellings fail with the parser's own P001/P002/P007
//     diagnostics. `1e3` is a lexer boundary, not a parser defect: reference/
//     01-dsl-frontend.md rule 17 says NUMBER has no exponent, so the exponent
//     digits end the number and the call is missing its `)`.
//   * Reserved words and surface refs are not usable kwarg names: `write:` and
//     `let:` are keyword tokens (P001) and `o0:` is an OUTPUT_REF (P002).
//   * Duplicate kwarg keys are last-wins silently at this layer (P009 is
//     subchain-only), and kwarg values stay typed nodes (Call, ArrayLiteral).
//     Hex and object literals are not expression starters: they fail P002/P001.
//   * No browser, no GPU, no NM_REFERENCE_ROOT and no submodule is touched.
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

const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')

// The probed call always lives on line 3 so a shifted column is unambiguous.
const program = (call, eol = '\n') => ['search synth', 'seed 7', call, 'render(o0)'].join(eol)
const callOf = (call, eol) => core.parse(core.lex(program(call, eol))).plans[0].chain[0]
const argOf = (call, i, eol) => callOf(call, eol).args[i]
const parseError = (call, eol) => {
  try { core.parse(core.lex(program(call, eol))); return null } catch (err) { return err }
}
const tokensOf = (call) => core.lex(program(call)).filter((t) => t.line === 3)
const named = (toks) => toks.map((t) => `${t.type}:${t.lexeme}`)
const kwargsOf = (node) => Object.entries(node.kwargs ?? {}).map(([k, v]) => [k, v.type, v.value ?? v.name])

const FOG = 'fog(mode: "linear", near: 1, far: 9)'
const CAMERA = 'camera(projection: "orthographic", height: 4)'
const SCENE = `scene(${FOG}, ${CAMERA})`

test('KWARG_NAMES lex as IDENT + COLON, not as single tokens', { skip }, () => {
  const toks = tokensOf(SCENE)
  assert.deepEqual(named(toks.slice(0, 6)), ['IDENT:scene', 'LPAREN:(', 'IDENT:fog', 'LPAREN:(', 'IDENT:mode', 'COLON::'])
  const camel = toks.filter((t) => ['projection', 'height'].includes(t.lexeme))
  assert.deepEqual(named(camel), ['IDENT:projection', 'IDENT:height'])
  assert.equal(toks.filter((t) => t.type === 'COLON').length, 5)
})

test('fog(...) and camera(...) parse as two ordered scene() positional args', { skip }, () => {
  const scene = callOf(SCENE)
  assert.equal(scene.name, 'scene')
  assert.equal(scene.args.length, 2)
  assert.deepEqual(scene.args.map((n) => n.name), ['fog', 'camera'])
  // Positional args mean the call node carries no kwargs object at all.
  assert.equal(scene.kwargs, undefined)
})

test('fog() mode strings pass through verbatim, near/far stay ordered kwargs', { skip }, () => {
  // The parser is mode-agnostic: any string binds unchanged, so these are the
  // W26 spellings, not an enum the front-end enforces.
  const modes = ['linear', 'exp2', 'quadratic']
  for (const mode of modes) {
    const fog = argOf(`scene(fog(mode: "${mode}", near: 1, far: 9))`, 0)
    assert.deepEqual(kwargsOf(fog), [['mode', 'String', mode], ['near', 'Number', 1], ['far', 'Number', 9]], mode)
  }
})

test('fog(mode:) with only a mode, and fog() with none, both stay calls', { skip }, () => {
  const one = argOf('scene(fog(mode: "linear"))', 0)
  assert.deepEqual(kwargsOf(one), [['mode', 'String', 'linear']])
  const none = argOf('scene(fog(), camera())', 0)
  assert.equal(none.name, 'fog')
  assert.deepEqual(none.args, [])
  assert.equal(none.kwargs === undefined || Object.keys(none.kwargs).length === 0, true)
})

test('camera(projection: "orthographic", height: 4) binds String + Number', { skip }, () => {
  const cam = argOf(`scene(${CAMERA})`, 0)
  assert.equal(cam.name, 'camera')
  assert.deepEqual(kwargsOf(cam), [['projection', 'String', 'orthographic'], ['height', 'Number', 4]])
})

test('camera height keeps sign and leading-dot forms', { skip }, () => {
  assert.deepEqual(kwargsOf(argOf('scene(camera(projection: "orthographic", height: -4))', 0)),
    [['projection', 'String', 'orthographic'], ['height', 'Number', -4]])
  assert.deepEqual(kwargsOf(argOf('scene(camera(projection: "orthographic", height: .5))', 0)),
    [['projection', 'String', 'orthographic'], ['height', 'Number', 0.5]])
  assert.deepEqual(kwargsOf(argOf('scene(camera(projection: "orthographic", height: (2 + 2)))', 0)),
    [['projection', 'String', 'orthographic'], ['height', 'Number', 4]])
})

test('columns track the projection/height lines exactly', { skip }, () => {
  const toks = tokensOf(SCENE)
  const at = (lexeme, type) => toks.find((t) => t.lexeme === lexeme && t.type === type)
  assert.deepEqual([at('camera', 'IDENT').col, at('projection', 'IDENT').col, at('orthographic', 'STRING').col],
    [45, 52, 64])
  assert.deepEqual([at('height', 'IDENT').col, at('4', 'NUMBER').col], [80, 88])
  // The camera call closes the scene() argument list: both `)` land on line 3.
  assert.deepEqual(toks.slice(-2).map((t) => `${t.type}@${t.col}`), ['RPAREN@89', 'RPAREN@90'])
})

test('line breaks, comments, CRLF, tabs and spacing do not disturb the shape', { skip }, () => {
  const multiline = 'scene(camera(\n  projection: "orthographic",\n  height: 4\n))'
  assert.deepEqual(kwargsOf(argOf(multiline, 0)), [['projection', 'String', 'orthographic'], ['height', 'Number', 4]])
  const commented = 'scene(fog(mode: "linear") // linear fade\n, camera(projection: "orthographic", height: 4))'
  const scene = callOf(commented)
  assert.deepEqual(scene.args.map((n) => n.name), ['fog', 'camera'])
  assert.deepEqual(kwargsOf(scene.args[1]), [['projection', 'String', 'orthographic'], ['height', 'Number', 4]])
  for (const [label, call, eol] of [
    ['crlf', SCENE, '\r\n'],
    ['no-space', 'scene(camera(projection:"orthographic",height:4))', '\n'],
    ['tab', 'scene(camera(projection:\t"orthographic"))', '\n'],
    ['space-before-colon', 'scene(camera(projection : "orthographic"))', '\n'],
    ['trailing-comma', 'scene(fog(mode: "linear"),)', '\n'],
  ]) {
    const scene2 = callOf(call, eol)
    assert.equal(scene2.name, 'scene', label)
    assert.equal(Object.keys(scene2.args[0].kwargs).includes('projection') ||
      Object.keys(scene2.args[0].kwargs).includes('mode'), true, label)
  }
})

test('nested camera(...) is a Chain element, not a flattened kwarg list', { skip }, () => {
  // A dotted tail on the nested head turns the argument into a Chain node.
  const scene = callOf('scene(fog(mode: "linear").mix(1))')
  assert.equal(scene.args[0].type, 'Chain')
  assert.deepEqual(scene.args[0].chain.map((n) => n.name), ['fog', 'mix'])
})

test('malformed kwargs fail with the parser diagnostics, not silently', { skip }, () => {
  const cases = [
    ['unterminated call', 'scene(fog(mode: "linear"', 'P002', 4, 1],
    ['missing colon', 'scene(fog(mode "linear"))', 'P002', 3, 16],
    ['empty value', 'scene(fog(mode: ))', 'P001', 3, 17],
    ['missing comma', 'scene(fog(mode: "linear") camera(height: 4))', 'P002', 3, 27],
    ['equals instead of colon', 'scene(camera(projection = "orthographic"))', 'P002', 3, 25],
    ['exponent height', 'scene(camera(height: 4e3))', 'P002', 3, 23],
  ]
  for (const [label, call, code, line, column] of cases) {
    const err = parseError(call)
    assert.ok(err, `${label}: expected a parse error`)
    assert.equal(err.diagnostic?.code, code, `${label}: code`)
    assert.deepEqual(err.diagnostic?.location, { line, column }, `${label}: location`)
  }
})

test('mixed positional and keyword arguments stay P007, in both directions', { skip }, () => {
  for (const [call, column] of [
    ['scene(fog("linear", mode: "linear"))', 21],
    ['scene(camera(projection: "orthographic", 4))', 42],
  ]) {
    const err = parseError(call)
    assert.equal(err.diagnostic?.code, 'P007')
    assert.deepEqual(err.diagnostic?.location, { line: 3, column })
    assert.match(err.message, /Cannot mix positional and keyword arguments/)
  }
})

test('reserved words and output refs are rejected as kwarg names', { skip }, () => {
  assert.equal(parseError('scene(camera(write: 1))').diagnostic.code, 'P001')
  assert.match(parseError('scene(camera(write: 1))').message, /Unexpected token WRITE at line 3 col 14/)
  assert.equal(parseError('scene(camera(render: 1))').diagnostic.code, 'P001')
  assert.equal(parseError('scene(camera(let: 1))').diagnostic.code, 'P001')
  assert.equal(parseError('scene(camera(o0: 1))').diagnostic.code, 'P002')
  assert.equal(parseError('scene(camera(true: 1))').diagnostic.code, 'P002')
})

test('kwarg names are identifiers, not enumerated; the validator judges them', { skip }, () => {
  // The parser accepts any identifier-shaped name and keeps it verbatim.
  assert.deepEqual(kwargsOf(argOf('scene(camera(_p: 1))', 0)), [['_p', 'Number', 1]])
  assert.deepEqual(kwargsOf(argOf('scene(camera(Projection: "orthographic"))', 0)),
    [['Projection', 'String', 'orthographic']])
  // An unquoted value is an Ident node, not a String: quoting is the author's job.
  assert.deepEqual(kwargsOf(argOf('scene(camera(projection: orthographic))', 0)),
    [['projection', 'Ident', 'orthographic']])
})

test('duplicate kwargs keep the last value in the first key position', { skip }, () => {
  // The parser keeps kwargs in a plain object with last-wins semantics and no
  // diagnostic: P009 (duplicate key) belongs to subchain() only, not to calls.
  const cam = argOf('scene(camera(height: 4, projection: "orthographic", height: 9))', 0)
  assert.deepEqual(Object.keys(cam.kwargs), ['height', 'projection'])
  assert.deepEqual(kwargsOf(cam), [['height', 'Number', 9], ['projection', 'String', 'orthographic']])
  assert.deepEqual(kwargsOf(argOf('scene(fog(mode: "linear", mode: "exp2", near: 1))', 0)),
    [['mode', 'String', 'exp2'], ['near', 'Number', 1]])
})

test('kwarg values stay typed nodes; they are not coerced to numbers or strings', { skip }, () => {
  const call = argOf('scene(camera(height: max(1, 2)))', 0).kwargs.height
  assert.equal(call.type, 'Call')
  assert.equal(call.name, 'max')
  assert.deepEqual(call.args.map((a) => a.value), [1, 2])
  const arr = argOf('scene(fog(mode: "linear", steps: [1, 2]))', 0).kwargs.steps
  assert.equal(arr.type, 'ArrayLiteral')
  assert.deepEqual(arr.elements.map((e) => e.value), [1, 2])
})

test('scene itself can take kwargs, but suffixing positional args is P007', { skip }, () => {
  // scene(mode: ...) binds on the scene() call node, not on fog/camera.
  const scene = callOf('scene(mode: "linear", near: 2)')
  assert.deepEqual(scene.args, [])
  assert.deepEqual(kwargsOf(scene), [['mode', 'String', 'linear'], ['near', 'Number', 2]])
  // Swinging back to a positional arg after a kwarg is the same P007 as nested.
  const err = parseError('scene(fog(mode: "linear"), near: 3)')
  assert.equal(err.diagnostic?.code, 'P007')
  assert.deepEqual(err.diagnostic?.location, { line: 3, column: 28 })
})

test('hex literals and object literals are rejected, not silently mis-bound', { skip }, () => {
  // 0x10 lexes as NUMBER 0 then IDENT x10, so the camera call loses its `)`.
  assert.deepEqual(parseError('scene(camera(height: 0x10))').diagnostic?.location, { line: 3, column: 23 })
  assert.equal(parseError('scene(camera(height: 0x10))').diagnostic?.code, 'P002')
  // `{` is not an expression starter; braces only appear in blocks.
  const dict = parseError('scene(fog(opts: {a: 1}))')
  assert.equal(dict.diagnostic?.code, 'P001')
  assert.deepEqual(dict.diagnostic?.location, { line: 3, column: 17 })
  assert.match(dict.message, /Unexpected token LBRACE/)
})

test('a top-level camera/fog statement parses but the validator wants a write()', { skip }, () => {
  // Verified: chain length 1, then S001 names the head before S005. The 2.x
  // stable core has no program-camera statement (vendor/stable-core.patch).
  const chain = core.parse(core.lex(program(CAMERA))).plans[0].chain
  assert.equal(chain.length, 1)
  assert.equal(chain[0].name, 'camera')
  for (const head of ['camera(projection: "orthographic", height: 4)', 'fog(mode: "linear")']) {
    const name = head.slice(0, head.indexOf('('))
    const compiled = core.compile(program(head))
    assert.deepEqual(compiled.diagnostics.map((d) => d.code), ['S001'])
    assert.match(compiled.diagnostics[0].message, new RegExp(`Chain must have explicit write\\(\\) or write3d\\(\\) target: '${name}'`))
  }
})

test('scene(...) validates as an unknown head; write() stays a separate element', { skip }, () => {
  // scene() is not in this engine's effect table, so the whole chain has no
  // input and the write() is reported too; lexing and parsing still succeed.
  const compiled = core.compile(program(`${SCENE}.write(o0)`))
  assert.deepEqual(compiled.diagnostics.map((d) => d.code), ['S001', 'S005'])
  assert.match(compiled.diagnostics[0].message, /Unknown effect: 'scene'/)
  // compile() drops plans for an invalid program, so count the chain on parse().
  // scene(...) and write(o0) stay two separate chain elements.
  const chain = core.parse(core.lex(program(`${SCENE}.write(o0)`))).plans[0].chain
  assert.deepEqual(chain.map((n) => n.name ?? n.type), ['scene', 'Write'])
  assert.equal(chain[0].args.length, 2)
})
