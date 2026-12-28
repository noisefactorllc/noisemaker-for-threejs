// let-binding diagnostics for the 2.x DSL validator (shadowing, use before
// declaration, self reference). Driven through the shipped export-kit core and
// effects; no stand-in ops, no `three`.
//
// Ground truth: reference/02-validator.md §3 (variables are processed in
// declaration order into one `symbols` table) and §4.3/§7 (S003 on an Ident that
// is neither a symbol, a state value, a bare op nor an enum path).
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bootCore, finalizeEnums, registerEffectInstance } from '../src/effects/register-effect.js'

const CORE = fileURLToPath(new URL('../export-kit/engine/noisemaker-shaders-core.esm.min.js', import.meta.url))
if (!existsSync(CORE)) throw new Error(`kit engine missing at ${CORE} — run \`bash vendor/fetch.sh\``)

globalThis.HTMLElement = globalThis.HTMLElement || class {}
globalThis.customElements = globalThis.customElements || { define () {}, get () {}, whenDefined () { return Promise.resolve() } }
globalThis.window = globalThis.window || globalThis
globalThis.document = globalThis.document || {
  createElement () { return { style: {}, getContext () { return null }, appendChild () {}, setAttribute () {} } },
  createElementNS () { return { style: {} } },
  head: { appendChild () {} },
  body: { appendChild () {} },
}

const core = await import('../export-kit/engine/noisemaker-shaders-core.esm.min.js')
await bootCore(core)
const choices = {}
for (const [ns, name] of [['synth', 'solid'], ['synth', 'noise']]) {
  const { default: effect } = await import(`../export-kit/engine/effects/${ns}/${name}.js`)
  await registerEffectInstance(core, ns, name, effect, choices)
}
await finalizeEnums(core, choices)

const program = (...lines) => ['search synth, render', ...lines, 'render(o0)'].join('\n')
// [code, identifier, location|null, message] — the exact diagnostic list, in order.
const diags = source => core.compile(source).diagnostics
  .map(d => [d.code, d.identifier, d.location ?? null, d.message])
const alphas = source => {
  const out = []
  const walk = node => {
    if (Array.isArray(node)) return node.forEach(walk)
    if (!node || typeof node !== 'object') return
    if (node.op === 'synth.solid') out.push(node.args.alpha)
    if (node.chain) walk(node.chain)
    walk(node.then)
    walk(node.else)
    if (node.elif) node.elif.forEach(e => walk(e.then))
  }
  walk(core.compile(source).plans)
  return out
}

test('re-declaring a let binding is not a diagnostic: the last declaration wins', () => {
  // Numeric rebinding: no diagnostic, the later value is what the plan reads.
  assert.deepEqual(diags(program('let x = 0.5', 'let x = 0.7', 'solid(alpha: x).write(o0)')), [])
  assert.deepEqual(alphas(program('let x = 0.5', 'let x = 0.7', 'solid(alpha: x).write(o0)')),
    [{ _varRef: 'x', value: 0.7 }])
  // Rebinding an effect alias first to noise then to solid resolves to solid.
  const rebound = program('let x = noise', 'let x = solid', 'x(alpha: 0.3).write(o0)')
  assert.deepEqual(diags(rebound), [])
  assert.deepEqual(core.compile(rebound).plans[0].chain.map(s => s.op), ['synth.solid', '_write'])
})

test('a let declared inside an if block shadows an outer binding only inside that block', () => {
  // Inside the block the inner declaration wins; no diagnostic for the shadow itself.
  const inner = program('let x = 0.5', 'if (true) {', 'let x = 0.7', 'solid(alpha: x).write(o0)', '}')
  assert.deepEqual(diags(inner), [])
  assert.deepEqual(alphas(inner), [{ _varRef: 'x', value: 0.7 }])
  // After the block the outer value is restored — the shadow does not leak out.
  const after = program('let x = 0.5', 'if (true) {', 'let x = 0.7', '}', 'solid(alpha: x).write(o0)')
  assert.deepEqual(diags(after), [])
  assert.deepEqual(alphas(after), [{ _varRef: 'x', value: 0.5 }])
  // A binding that exists only in the block is not visible after it.
  const leaked = program('if (true) {', 'let x = 0.7', '}', 'solid(alpha: x).write(o0)')
  assert.deepEqual(diags(leaked), [['S003', 'x', null, "Variable used before assignment: 'x'"]])
  // Shadowing an effect alias with a number makes the inner call unresolvable, it is
  // not silently rebound to the outer effect.
  const alias = program('let f = noise', 'if (true) {', 'let f = 0.5', 'f(alpha: 1).write(o0)', '}')
  assert.deepEqual(diags(alias).map(d => [d[0], d[1]]), [['S001', 'f'], ['S005', '[Write]']])
})

test('referencing a let before its declaration is one located S003 at the reference', () => {
  const source = program('solid(alpha: x).write(o0)', 'let x = 0.5')
  assert.deepEqual(diags(source), [
    ['S003', 'x', { line: 2, column: 14 }, "Variable used before assignment: 'x'"],
  ])
  // Deterministic: re-compiling the same source repeats exactly the same list.
  assert.deepEqual(diags(source), diags(source))
  assert.deepEqual(diags(source), diags(source))
})

test('a forward reference inside an if is reported once at the reference and once at the declaration', () => {
  // The condition is compiled before `let x` is in scope, so `x` is unknown there:
  // one located S003 for the read at 2:5, plus one unlocated S003 for the same name
  // reported at the declaration. Both are pinned exactly as the shipped validator
  // emits them — one entry per failure site, no duplicates beyond that pair.
  const source = program('if (x) {', 'solid(alpha: 1).write(o0)', '}', 'let x = true')
  const expected = [
    ['S003', 'x', { line: 2, column: 5 }, "Variable used before assignment: 'x'"],
    ['S003', 'x', null, "Variable used before assignment: 'x'"],
  ]
  assert.deepEqual(diags(source), expected)
  assert.deepEqual(diags(source), expected)
})

test('a self-referential let is one unlocated S001 naming the cycle', () => {
  const direct = program('let x = x', 'solid(alpha: 1).write(o0)')
  assert.deepEqual(diags(direct), [['S001', 'x', null, 'Automation cycle detected: x -> x']])
  // The cycle is also caught when the binding holds an effect call that reads it.
  const call = program('let a = solid(alpha: a)', 'solid(alpha: 1).write(o0)')
  assert.deepEqual(diags(call), [['S001', 'a', null, 'Automation cycle detected: a -> a']])
  // Deep inside a nested call and a chained op, the same cycle is still one S001.
  const nested = program('let a = noise(scale: a)', 'solid(alpha: 1).write(o0)')
  assert.deepEqual(diags(nested), [['S001', 'a', null, 'Automation cycle detected: a -> a']])
  const chained = program('let a = solid(alpha: 0.2).noise(scale: a)', 'solid(alpha: 1).write(o0)')
  assert.deepEqual(diags(chained), [['S001', 'a', null, 'Automation cycle detected: a -> a']])
  // Using the cycled binding later does not add a second diagnostic.
  const used = program('let x = x', 'solid(alpha: x).write(o0)')
  assert.deepEqual(diags(used), [['S001', 'x', null, 'Automation cycle detected: x -> x']])
})

test('a multi-link cycle names every link once, in a stable order', () => {
  // Two effect bindings that read each other: one S001 for the cycle, naming the
  // whole path and the link that closes it.
  const pair = program('let a = solid(alpha: b)', 'let b = solid(alpha: a)', 'solid(alpha: 1).write(o0)')
  assert.deepEqual(diags(pair), [['S001', 'b', null, 'Automation cycle detected: b -> a -> b']])
  const triple = program('let a = solid(alpha: b)', 'let b = solid(alpha: c)',
    'let c = solid(alpha: a)', 'solid(alpha: 1).write(o0)')
  assert.deepEqual(diags(triple), [['S001', 'c', null, 'Automation cycle detected: c -> a -> b -> c']])
  // The path is stable across repeated compiles — no accumulated state.
  assert.deepEqual(diags(triple), diags(triple))
})

test('cyclic compiles do not recurse and leave no state behind', () => {
  const cyclic = [
    program('let x = x', 'solid(alpha: 1).write(o0)'),
    program('let a = solid(alpha: a)', 'solid(alpha: 1).write(o0)'),
    program('if (x) {', 'solid(alpha: 1).write(o0)', '}', 'let x = true'),
  ]
  const first = cyclic.map(diags)
  for (let round = 0; round < 3; round++) assert.deepEqual(cyclic.map(diags), first)
  // compileGraph surfaces the same cycle as a compilation failure, not a stack overflow.
  assert.throws(() => core.compileGraph(program('let x = x', 'solid(alpha: x).write(o0)')),
    err => err.code === 'ERR_COMPILATION_FAILED' && err.diagnostics.some(d => d.code === 'S001'))
  // A clean program compiled after the failures is unaffected.
  const clean = program('let x = 0.5', 'solid(alpha: x).write(o0)')
  assert.deepEqual(diags(clean), [])
  assert.deepEqual(alphas(clean), [{ _varRef: 'x', value: 0.5 }])
})

test('a chain of forward references reports each unresolved name once', () => {
  // Reference §3 step 4: each declaration whose expression names nothing in scope
  // raises one S003 and binds nothing, so the next link also fails. The first entry
  // for 'b' carries the default message (the declaration node has no identifier of
  // its own); later ones name the reference.
  assert.deepEqual(diags(program('let a = b', 'let b = c')), [
    ['S003', 'b', null, 'Variable used before assignment'],
    ['S003', 'c', null, "Variable used before assignment: 'c'"],
  ])
  // One entry per unresolved link, in declaration order. Whether the message names
  // the identifier depends on whether a later expression consumes the declaration
  // (the tail of the chain is reported before anything names it), so only the code
  // and identifier are pinned here.
  assert.deepEqual(diags(program('let a = b', 'let b = c', 'let c = d')).map(d => [d[0], d[1]]), [
    ['S003', 'b'], ['S003', 'c'], ['S003', 'd'],
  ])
  // Pinned as shipped: `let a = b; let b = a` fails at the first declaration and the
  // second one therefore binds a resolved nothing, so exactly one S003 is reported —
  // declaration order is processed left to right and stops propagating at 'a'->'b'.
  assert.deepEqual(diags(program('let a = b', 'let b = a')), [
    ['S003', 'b', null, 'Variable used before assignment'],
  ])
})
