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

test('a dangling dot fails identically at end of file, line, block and before render', () => {
  // §4.1 step 2d: after `.` the next token must start a call. The failure is
  // `Expected identifier` (P001) whatever whitespace, comment or construct the
  // dot runs into — a line break may join a chain but never completes one.
  const canonical = { code: 'P001', message: 'Expected identifier at at' }
  assert.deepEqual(failure('noise(scaleX: 5).\n'), canonical)
  assert.deepEqual(failure('noise(scaleX: 5)\n.\n'), canonical)
  assert.deepEqual(failure('noise(scaleX: 5).\n// nothing follows\n'), canonical)
  assert.deepEqual(failure('noise(scaleX: 5).write(o0)\n.\nrender(o0)\n'), canonical)
  assert.deepEqual(failure('if (1) {\nnoise(scaleX: 5).\n}\nrender(o0)\n'), canonical)
})

test('a comment cannot sit between a callee name and its `(`', () => {
  // Comments are skipped around the dot (§4.1 step 2c) but not between a name and
  // its argument list (§4.2 step 3), so the line break is insignificant only where
  // the comment is already legal.
  const single = 'noise /* c */ (scaleX: 5)\n'
  assert.deepEqual(failure('noise /* c */ (scaleX: 5)\n'), { code: 'P001', message: "Expect '(' at at" })
  assert.deepEqual(failure('noise // c\n(scaleX: 5)\n'), failure(single))
  assert.deepEqual(failure('noise // c\n(scaleX: 5)\n'), failure('noise /* c */\n(scaleX: 5)\n'))
  // The same comments are ignored when they precede a dot-called step, on the dot
  // line or after it, and they attach to the call they precede.
  const chain = core.parse(core.lex(HEAD + 'noise(scaleX: 5)\n. // after the dot\nblur(radiusX: 2)\n'
    + '.write(o0)\nrender(o0)\n')).plans[0].chain
  assert.deepEqual(chain.map(n => n.name ?? 'Write'), ['noise', 'blur', 'Write'])
  assert.deepEqual(chain[1].leadingComments, ['// after the dot'])
  // A comment opening the argument list is skipped, as it is in the one-line form.
  const inArgs = core.parse(core.lex(HEAD + 'noise( // first arg\nscaleX: 5).write(o0)\nrender(o0)\n')).plans[0]
  assert.deepEqual(inArgs.chain.map(n => n.name ?? 'Write'), ['noise', 'Write'])
  assert.equal(inArgs.chain[0].leadingComments, undefined)
})

test('write() keeps its single-surface contract across line breaks', () => {
  // A trailing comma is legal in a call's kwargs (§4.2 step 4) but not in write().
  assert.deepEqual(failure('noise().write(o0,\n)\nrender(o0)\n'), { code: 'P002', message: "Expect ')' at at" })
  assert.deepEqual(failure('noise().write(o0,\n)\nrender(o0)\n'), failure('noise().write(o0,)\nrender(o0)\n'))
  assert.deepEqual(failure('noise().write(o0,\no1)\nrender(o0)\n'), failure('noise().write(o0, o1)\nrender(o0)\n'))
  const empty = failure('noise().write(\n)\nrender(o0)\n')
  assert.equal(empty.code, 'P005')
  assert.match(empty.message, /requires an explicit surface reference/)
  assert.deepEqual(empty, failure('noise().write()\nrender(o0)\n'))
})

test('a write that is not the last step stays a passthrough node in both layouts', () => {
  // §3.3 step 4: only a terminal write supplies `write`; a mid-chain write is an
  // ordinary node, so the statement has no surface and the validator reports S001.
  const multiline = 'noise(scaleX: 5)\n.write(o0)\n.blur(radiusX: 2)\nrender(o0)\n'
  const singleLine = 'noise(scaleX: 5).write(o0).blur(radiusX: 2)\nrender(o0)\n'
  assert.deepEqual(ops(multiline), [['noise', 'Write', 'blur']])
  const plan = core.parse(core.lex(HEAD + multiline)).plans[0]
  assert.equal(plan.write, null)
  assert.deepEqual(core.compile(HEAD + multiline).diagnostics.map(d => d.code), ['S001'])
  assert.equal(compiled(multiline), compiled(singleLine))
})

test('.write() is rejected in expression context whatever the layout', () => {
  const multiline = 'let x = noise(scaleX: 5)\n  .blur(radiusX: 2)\n  .write(o0)\n'
  const failureCase = failure(multiline)
  assert.equal(failureCase.code, 'P005')
  assert.match(failureCase.message, /only allowed in statement context/)
  assert.deepEqual(failureCase, failure('let x = noise(scaleX: 5).blur(radiusX: 2).write(o0)\n'))
  // Control: the same multiline chain without write() does bind in expression
  // context, so the P005 above comes from the write and not from the break.
  const bound = core.parse(core.lex(HEAD + 'let x = noise(scaleX: 5)\n  .blur(radiusX: 2)\nrender(o0)\n'))
  assert.equal(bound.vars.length, 1)
  assert.equal(bound.vars[0].expr.type, 'Chain')
  assert.equal(bound.vars[0].expr.chain.length, 2)
  assert.equal(bound.plans.length, 0)
  assert.equal(core.compile(HEAD + 'let x = noise(scaleX: 5)\n  .blur(radiusX: 2)\nrender(o0)\n').diagnostics.length, 0)
})

test('chain length is not bounded by the number of line breaks', () => {
  const long = 'noise(scaleX: 5)' + '\n.blur(radiusX: 2)'.repeat(40) + '\n.write(o0)\nrender(o0)\n'
  assert.equal(core.parse(core.lex(HEAD + long)).plans[0].chain.length, 42)
  assert.equal(core.compile(HEAD + long).diagnostics.length, 0)
  assert.equal(compiled(long),
    compiled('noise(scaleX: 5)' + '.blur(radiusX: 2)'.repeat(40) + '.write(o0)\nrender(o0)\n'))
})

test('CR-only line breaks end a comment nowhere, unlike LF', () => {
  // §1.4 rule 2 scans a line comment to `\n` (exclusive), so a CR-only file has no
  // comment terminator: the rest of the chain is swallowed into the comment. This
  // is the specified behaviour, not a layout equivalence, and it differs from LF.
  const body = 'noise(scaleX: 5)\n// s\n.blur(radiusX: 2)\n.write(o0)\n'
  const parsed = core.parse(core.lex(HEAD + body.replace(/\n/g, '\r')))
  assert.equal(parsed.plans.length, 1)
  assert.deepEqual(parsed.plans[0].chain.map(n => n.name ?? 'Write'), ['noise'])
  assert.equal(parsed.plans[0].chain[0].leadingComments, undefined)
  assert.equal(parsed.render, null)
  assert.deepEqual(parsed.trailingComments, ['// s\r.blur(radiusX: 2)\r.write(o0)\r'])
  // LF and CRLF keep the step and attach the comment instead.
  for (const eol of ['\n', '\r\n']) {
    const chain = core.parse(core.lex(HEAD + body.replace(/\n/g, eol))).plans[0].chain
    assert.deepEqual(chain.map(n => n.name ?? 'Write'), ['noise', 'blur', 'Write'])
    assert.deepEqual(chain[1].leadingComments, ['// s' + (eol === '\r\n' ? '\r' : '')])
  }
})

test('comments collected before a non-dot token belong to the next statement', () => {
  // §4.1 step 2b restores the position when no DOT follows, so a comment on the
  // line after a finished chain is handed to whatever comes next.
  const parsed = core.parse(core.lex(HEAD + 'noise(scaleX: 5).write(o0)\n// orphan\nrender(o0)\n'))
  assert.deepEqual(parsed.plans[0].chain.map(n => n.name ?? 'Write'), ['noise', 'Write'])
  assert.deepEqual(parsed.render.leadingComments, ['// orphan'])
  assert.equal(parsed.plans[0].chain[1].leadingComments, undefined)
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
