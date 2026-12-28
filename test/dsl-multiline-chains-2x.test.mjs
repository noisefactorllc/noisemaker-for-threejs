// Multiline call chains and newline continuations in the stable 2.x DSL front end.
//
// Canonical behavior (reference/01-dsl-frontend.md §1.4 rule 1, rule 14, §3.1, §4.1):
// the lexer skips `\n` as whitespace and emits no NEWLINE token, so a line break is
// insignificant before a `.`, after a `.`, between a name and its `(`, and inside a
// parenthesized argument list. `parseChain` continues only while the next non-comment
// token is `DOT`; any other token begins a new top-level statement. Comments collected
// before that test are handed back to the next statement when no `DOT` follows.
// Source positions are the only permitted difference between layouts.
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
for (const [ns, name] of [['synth', 'noise'], ['filter', 'blur'], ['filter', 'invert'], ['mixer', 'blendMode']]) {
  const { default: inst } = await import(`../export-kit/engine/effects/${ns}/${name}.js`)
  await registerEffectInstance(core, ns, name, inst, choices)
}
await finalizeEnums(core, choices)

const POSITION_KEYS = new Set(['loc', 'location', 'line', 'column', 'col'])
const strip = (value) => {
  if (Array.isArray(value)) return value.map(strip)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) if (!POSITION_KEYS.has(key)) out[key] = strip(value[key])
    return out
  }
  return value
}
const HEAD = 'search synth, filter\nseed 7\n'
const compiled = (body) => JSON.stringify(strip(core.compile(HEAD + body)))
const ops = (body) => core.parse(core.lex(HEAD + body)).plans.map(p => p.chain.map(n => n.type === 'Write' ? 'Write' : n.name))
// Message text is compared with positions removed: the two layouts place the same
// failure on different lines, and the position is the one permitted difference.
const failure = (body) => {
  try { core.parse(core.lex(HEAD + body)); return null } catch (err) {
    assert.equal(err.name, 'SyntaxError', 'parser failures are SyntaxError')
    return { code: err.diagnostic?.code, message: err.message.replace(/line \d+ col \d+/g, 'at') }
  }
}

// Baseline: the single-line form is accepted and has the expected shape, so the
// equality assertions below compare real programs rather than two failures.
test('baseline single-line chain compiles without diagnostics', () => {
  const out = core.compile(HEAD + 'noise(scaleX: 5).blur(radiusX: 2).invert().write(o0)\nrender(o0)\n')
  assert.equal(out.diagnostics.length, 0)
  assert.equal(out.plans.length, 1)
  assert.equal(out.plans[0].chain.length, 4)
  assert.equal(out.plans[0].write.name, 'o0')
})

test('newline before the dot, after the dot, before `(` and inside arguments is insignificant', () => {
  const single = compiled('noise(scaleX: 5).blur(radiusX: 2).invert().write(o0)\nrender(o0)\n')
  const layouts = {
    'break before dot': 'noise(scaleX: 5)\n  .blur(radiusX: 2)\n  .invert()\n  .write(o0)\nrender(o0)\n',
    'break after dot': 'noise(scaleX: 5).\n  blur(radiusX: 2).\n  invert().\n  write(o0)\nrender(o0)\n',
    'break before open paren': 'noise\n(scaleX: 5)\n.blur\n(radiusX: 2)\n.invert()\n.write\n(o0)\nrender(o0)\n',
    'break inside arguments': 'noise(\n scaleX: 5\n)\n.blur(\n radiusX: 2\n)\n.invert()\n.write(\n o0\n)\nrender(o0)\n',
    'blank lines and tabs': 'noise(scaleX: 5)\n\n\t.blur(radiusX: 2)\n\n\t.invert()\n\n\t.write(o0)\nrender(o0)\n',
    'every token on its own line': 'noise(\nscaleX: 5\n).blur(\nradiusX: 2\n).invert().write(\no0\n)\nrender(\no0\n)\n',
  }
  for (const [label, body] of Object.entries(layouts)) {
    assert.equal(compiled(body), single, `${label} must compile like the single-line chain`)
  }
})

test('multiline argument lists, positional arguments and folded arithmetic ignore newlines', () => {
  assert.equal(
    compiled('noise(\n  scaleX: 5,\n  octaves: 3\n)\n  .blur(radiusX: 2,\n        radiusY: 4)\n  .write(o0)\nrender(o0)\n'),
    compiled('noise(scaleX: 5, octaves: 3).blur(radiusX: 2, radiusY: 4).write(o0)\nrender(o0)\n'))
  assert.equal(
    compiled('noise(5,\n  3)\n.write(o0)\nrender(o0)\n'),
    compiled('noise(5, 3).write(o0)\nrender(o0)\n'))
  assert.equal(
    compiled('noise(scaleX: 5\n  + 2)\n.write(o0)\nrender(o0)\n'),
    compiled('noise(scaleX: 5 + 2).write(o0)\nrender(o0)\n'))
  assert.equal(
    compiled('noise(scaleX: 5,\n).write(o0)\nrender(o0)\n'),
    compiled('noise(scaleX: 5).write(o0)\nrender(o0)\n'))
})

test('a comment around the dot does not split the chain', () => {
  const single = compiled('noise(scaleX: 5).blur(radiusX: 2).write(o0)\nrender(o0)\n')
  const commented = compiled('noise(scaleX: 5)\n  // step\n  .blur(radiusX: 2)\n  /* write */ .write(o0)\nrender(o0)\n')
  // Comments are carried on the node they precede, so drop only those fields.
  const withoutComments = (text) => JSON.stringify(JSON.parse(text, (key, value) =>
    key === 'leadingComments' || key === 'trailingComments' ? undefined : value))
  assert.equal(withoutComments(commented), withoutComments(single))
  // Each comment stays attached to the call it precedes.
  const chain = core.parse(core.lex(HEAD + 'noise(scaleX: 5)\n  // step\n  .blur(radiusX: 2)\n'
    + '  /* write */ .write(o0)\nrender(o0)\n')).plans[0].chain
  assert.deepEqual(chain[1].leadingComments, ['// step'])
  assert.deepEqual(chain[2].leadingComments, ['/* write */'])
})

test('a trailing semicolon ends the statement without splitting a multiline chain', () => {
  const single = compiled('noise(scaleX: 5).blur(radiusX: 2).write(o0)\nrender(o0)\n')
  assert.equal(compiled('noise(scaleX: 5)\n  .blur(radiusX: 2)\n  .write(o0);\nrender(o0)\n'), single)
  // A semicolon before the dot ends the statement in both layouts, so the leading
  // `.` can no longer continue a chain and both forms fail the same way.
  const split = 'noise(scaleX: 5);\n  .blur(radiusX: 2)\n  .write(o0)\nrender(o0)\n'
  assert.ok(failure(split) !== null, 'a dot after a semicolon cannot continue the chain')
  assert.deepEqual(failure(split), failure('noise(scaleX: 5);.blur(radiusX: 2).write(o0)\nrender(o0)\n'))
})

test('CRLF line breaks in a multiline chain match LF', () => {
  const body = 'noise(scaleX: 5)\n  .blur(radiusX: 2)\n  .write(o0)\nrender(o0)\n'
  assert.equal(compiled(body.replace(/\n/g, '\r\n')), compiled(body))
})

test('consecutive statements stay distinct: a chain ends when the next token is not a dot', () => {
  const multiline = 'noise(scaleX: 5)\n  .write(o0)\nnoise(scaleX: 9)\n  .write(o1)\nrender(o0)\n'
  assert.deepEqual(ops(multiline), [['noise', 'Write'], ['noise', 'Write']])
  assert.equal(compiled(multiline),
    compiled('noise(scaleX: 5).write(o0)\nnoise(scaleX: 9).write(o1)\nrender(o0)\n'))
  // Two statements on adjacent lines without a semicolon: the second is not absorbed.
  assert.equal(compiled('noise().write(o0)\nrender(o0)\n'),
    compiled('noise().write(o0);render(o0)\n'))
  // A call without a dot is its own statement even when the next line starts with `.`.
  assert.deepEqual(ops('noise(scaleX: 5)\nblur(radiusX: 2)\n  .write(o0)\nrender(o0)\n'),
    [['noise'], ['blur', 'Write']])
})

test('render() terminates the program identically in both layouts', () => {
  const multiline = 'noise(scaleX: 5).write(o0)\nrender(o0)\nnoise(scaleX: 9)\n.write(o1)\n'
  const singleLine = 'noise(scaleX: 5).write(o0)\nrender(o0)\nnoise(scaleX: 9).write(o1)\n'
  assert.deepEqual(failure(multiline), { code: 'P001', message: 'Expected end of input at at' })
  assert.deepEqual(failure(multiline), failure(singleLine))
  // Without a trailing statement the same program parses in both layouts.
  assert.equal(compiled('noise(scaleX: 5).write(o0)\nrender(o0)\n'),
    compiled('noise(scaleX: 5)\n.write(o0)\nrender(o0)\n'))
})
