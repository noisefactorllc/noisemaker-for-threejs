import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

// Shipped-compiler coverage for string-literal escape handling on the 2.x DSL.
//
// Canonical Noisemaker 2.x (`shaders/src/lang/lexer.js`, rule 16, and
// `parser.js` STRING -> {type:'String', value: lexeme}) does NOT decode escape
// sequences in the lexer: a quoted literal keeps its inter-delimiter text
// verbatim, so `\n` stays backslash+n and only a downstream consumer turns the
// pair into a character. What the lexer must get right is the scan itself: a
// backslash consumes exactly two code units, so `\"`, `\'` and `\\` never
// terminate the literal, and a complete literal keeps its token positions
// exact. The assertions below pin that contract (raw pass-through, escape-pair
// boundaries, UTF-16 columns) rather than inventing a decoding step the shipped
// engine does not perform. Every assertion reads the real export-kit engine.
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
    ['filter', 'text'],
  ]) {
    const { default: instance } = await import(`../export-kit/engine/effects/${ns}/${eff}.js`)
    await registerEffectInstance(core, ns, eff, instance, choices)
  }
  await finalizeEnums(core, choices)
  engine = core
  return engine
}

// `search synth, filter` / seed / <chain>.write(o0) / `render(o0)`. The chain
// always lands on line 3, so every location below is line 3.
function program(chain) {
  return ['search synth, filter', 'seed 7', `${chain}.write(o0)`, 'render(o0)'].join('\n')
}

// A prefix that reaches `filter.text(text: ..., justify: ...)` with the argument
// list still open, so a literal can be spliced in at a known column.
const HEAD = 'solid(color: [0.1, 0.2, 0.3]).text('

async function lex(source) {
  const core = await boot()
  return core.lex(source)
}

async function parse(chain) {
  const core = await boot()
  return core.parse(core.lex(program(chain)))
}

async function compile(chain) {
  const core = await boot()
  return core.compile(program(chain))
}

// Lexer columns count UTF-16 code units, tabs count one, and the first column of
// a line is 1 (reference/01-dsl-frontend.md §1.2/§7). Derived from the source so
// the expectation is tied to the literal offsets actually spliced in.
function expectedPosition(source, index, marker) {
  assert.equal(source.slice(index, index + marker.length), marker, `marker ${JSON.stringify(marker)} at ${index}`)
  const lineStart = source.lastIndexOf('\n', index - 1) + 1
  const line = source.slice(0, index).split('\n').length
  return { line, col: index - lineStart + 1 }
}

// The canonical escape map a downstream consumer applies to the raw STRING
// lexeme. Used only to show that each preserved pair denotes exactly one
// canonical character and that no pair was mangled during the scan.
const CANONICAL_ESCAPES = { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', "'": "'" }

function decodeCanonical(raw) {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch !== '\\') { out += ch; continue }
    const next = raw[i + 1]
    assert.ok(next !== undefined, `dangling backslash at end of ${JSON.stringify(raw)}`)
    assert.ok(next in CANONICAL_ESCAPES, `unexpected escape \\${next} in ${JSON.stringify(raw)}`)
    out += CANONICAL_ESCAPES[next]
    i++
  }
  return out
}

function stringTokens(tokens) {
  return tokens.filter((token) => token.type === 'STRING')
}

function codes(result) {
  return (result.diagnostics ?? []).map((d) => d.code)
}

function textArg(result) {
  const step = result.plans.flatMap((plan) => plan.chain ?? []).find((node) => node.op === 'filter.text')
  assert.ok(step, 'expected a filter.text step in the compiled plan')
  return step.args.text
}

test('standard escapes survive lexing as escape pairs that map to canonical characters', async () => {
  const raw = 'a\\nb\\tc\\rd\\\\e\\"f\\\'g'
  const source = program(`${HEAD}text: "${raw}", justify: "left")`)
  const tokens = stringTokens(await lex(source))

  assert.equal(tokens.length, 2)
  assert.equal(tokens[0].lexeme, raw, 'STRING lexeme keeps the inter-delimiter text verbatim')
  assert.equal(decodeCanonical(tokens[0].lexeme), 'a\nb\tc\rd\\e"f\'g', 'each pair decodes to one canonical character')

  const pos = expectedPosition(source, source.indexOf(`"${raw}"`), `"${raw}"`)
  assert.deepEqual({ line: tokens[0].line, col: tokens[0].col }, pos)
  assert.equal(tokens[0].line, 3)
  assert.deepEqual({ line: tokens[1].line, col: tokens[1].col }, expectedPosition(source, source.indexOf('"left"'), '"left"'))
})

test('standard escapes reach the compiled argument as unmodified escape pairs', async () => {
  const raw = 'a\\nb\\tc\\rd\\\\e\\"f\\\'g'
  const result = await compile(`${HEAD}text: "${raw}", justify: "left")`)
  assert.deepEqual(codes(result), [])
  assert.equal(textArg(result), raw)
  assert.equal(decodeCanonical(textArg(result)), 'a\nb\tc\rd\\e"f\'g')
})

test('escaped quote does not terminate the literal; following token positions stay exact', async () => {
  const raw = 'q\\"q'
  const source = program(`${HEAD}text: "${raw}", justify: "left")`)
  const tokens = stringTokens(await lex(source))

  assert.equal(tokens.length, 2)
  assert.equal(tokens[0].lexeme, raw)
  assert.deepEqual(
    { line: tokens[1].line, col: tokens[1].col },
    expectedPosition(source, source.indexOf('"left"'), '"left"'),
  )

  const ast = await parse(`${HEAD}text: "${raw}", justify: "left")`)
  const node = ast.plans[0].chain[1].kwargs.text
  assert.deepEqual(node, { type: 'String', value: raw, loc: { line: 3, col: 42 } })
})

test('a single-quoted literal with an escaped quote and escaped backslash closes cleanly', async () => {
  const raw = 'it\\\'s \\\\ here'
  const source = program(`${HEAD}text: '${raw}', justify: "left")`)
  const tokens = stringTokens(await lex(source))

  assert.equal(tokens.length, 2)
  assert.equal(tokens[0].lexeme, raw)
  assert.equal(decodeCanonical(tokens[0].lexeme), "it's \\ here")
  assert.deepEqual(
    { line: tokens[1].line, col: tokens[1].col },
    expectedPosition(source, source.indexOf('"left"'), '"left"'),
  )
})

test('escaped backslash before the closing quote terminates without swallowing it', async () => {
  const raw = 'foo\\\\'
  const source = program(`${HEAD}text: "${raw}", justify: "left")`)
  const tokens = stringTokens(await lex(source))

  assert.equal(tokens.length, 2, 'the literal ends at its own closing quote')
  assert.equal(tokens[0].lexeme, raw)
  assert.equal(decodeCanonical(tokens[0].lexeme), 'foo\\')
  assert.deepEqual(
    { line: tokens[1].line, col: tokens[1].col },
    expectedPosition(source, source.indexOf('"left"'), '"left"'),
  )

  const result = await compile(`${HEAD}text: "${raw}", justify: "left")`)
  assert.deepEqual(codes(result), [])
  assert.equal(textArg(result), raw)
  assert.equal(textArg(result).length, 5)
})

test('a literal that is only an escaped backslash also closes cleanly', async () => {
  const source = program(`${HEAD}text: "\\\\", justify: "left")`)
  const tokens = stringTokens(await lex(source))

  assert.equal(tokens.length, 2)
  assert.equal(tokens[0].lexeme, '\\\\')
  assert.deepEqual(
    { line: tokens[1].line, col: tokens[1].col },
    expectedPosition(source, source.indexOf('"left"'), '"left"'),
  )
})

test('non-ASCII and astral characters survive lexing and parsing intact', async () => {
  const raw = 'éλ漢😀 mixed'
  const source = program(`${HEAD}text: "${raw}", justify: "left")`)
  const tokens = stringTokens(await lex(source))

  assert.equal(tokens.length, 2)
  assert.equal(tokens[0].lexeme, raw)
  assert.deepEqual([...tokens[0].lexeme].map((c) => c.codePointAt(0)), [0xe9, 0x3bb, 0x6f22, 0x1f600, 0x20, 0x6d, 0x69, 0x78, 0x65, 0x64])

  const pos = expectedPosition(source, source.indexOf(`"${raw}"`), `"${raw}"`)
  assert.deepEqual({ line: tokens[0].line, col: tokens[0].col }, pos)
  assert.deepEqual({ line: tokens[1].line, col: tokens[1].col }, expectedPosition(source, source.indexOf('"left"'), '"left"'))

  const ast = await parse(`${HEAD}text: "${raw}", justify: "left")`)
  const node = ast.plans[0].chain[1].kwargs.text
  assert.equal(node.type, 'String')
  assert.equal(node.value, raw)
  assert.deepEqual(node.loc, pos)
})

test('token columns after an astral character advance by UTF-16 code units', async () => {
  // `😀` is one code point but two UTF-16 code units, so the token that follows
  // the literal sits two columns further right than a code-point count predicts.
  const raw = '😀'
  const source = program(`${HEAD}text: "${raw}", justify: "left")`)
  const tokens = stringTokens(await lex(source))
  const literalStart = source.indexOf(`"${raw}"`)
  const quoteAfter = source.indexOf('"', literalStart + 1) + 1

  assert.equal(tokens[0].lexeme, raw)
  assert.equal(raw.length, 2, 'the emoji occupies two code units')
  assert.equal([...raw].length, 1, 'the emoji is a single code point')
  assert.equal(quoteAfter, literalStart + raw.length + 2)
  // Opening quote at col 42, two code units of content, two quotes, then
  // `, justify: ` (11 code units) puts the next literal at col 57.
  assert.equal(tokens[0].col, 42)
  assert.equal(tokens[1].col, 42 + raw.length + 2 + ', justify: '.length)
  assert.deepEqual({ line: tokens[1].line, col: tokens[1].col }, expectedPosition(source, source.indexOf('"left"'), '"left"'))
})

test('an unterminated literal ending in a trailing backslash reports L002 without crashing', async () => {
  const core = await boot()
  const cases = [
    `${HEAD}text: "abc\\`,
    `${HEAD}text: "abc\\\n.write(o0)\nrender(o0)`,
  ]
  for (const chain of cases) {
    const source = ['search synth, filter', 'seed 7', chain].join('\n')
    for (const entry of ['lex', 'compile']) {
      assert.throws(
        () => core[entry](source),
        (error) => {
          assert.equal(error.name, 'SyntaxError', `${entry} throws a SyntaxError`)
          assert.equal(error.diagnostic?.code, 'L002', `${entry} reports L002`)
          assert.equal(error.diagnostic?.stage, 'lexer')
          assert.equal(error.diagnostic?.severity, 'error')
          assert.equal(error.message, 'Unterminated string literal at line 3 col 42', `${entry} message is the canonical one`)
          assert.deepEqual(error.diagnostic.location, { line: 3, column: 42 })
          assert.equal(error.diagnostic.span.start, 69, 'span starts at the opening quote')
          assert.ok(error.diagnostic.span.end <= source.length, 'span stops at or before end of source')
          return true
        },
      )
    }
  }
})

test('a backslash before a newline continues the literal onto the next line', async () => {
  // Rule 16: a backslash consumes two characters, so `\` + LF is a legal pair
  // and the scan continues on the following line rather than raising L002.
  const raw = 'ab\\\ncd'
  const chain = `${HEAD}text: "${raw}", justify: "left")`
  const source = program(chain)
  const tokens = stringTokens(await lex(source))

  assert.equal(tokens.length, 2)
  assert.equal(tokens[0].lexeme, raw, 'the \\<LF> pair stays inside the literal verbatim')
  assert.deepEqual({ line: tokens[0].line, col: tokens[0].col }, { line: 3, col: 42 })
  // The literal swallowed the newline, so the next argument starts on line 4.
  assert.deepEqual(
    { line: tokens[1].line, col: tokens[1].col },
    expectedPosition(source, source.indexOf('"left"'), '"left"'),
  )
  assert.equal(tokens[1].line, 4)

  const result = await compile(chain)
  assert.deepEqual(codes(result), [])
  assert.equal(textArg(result), raw)
})
