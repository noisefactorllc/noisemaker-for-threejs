import test from 'node:test'
import assert from 'node:assert/strict'
import { stripShaderComments, stripVersion } from '../src/backend/shader-source.js'

// GLSL/WGSL shader sources can arrive with LF, CRLF, or bare CR line endings (legacy
// exporters). In every one `//` runs to the end of the line, so comment stripping,
// `#version` removal and the uniform scans that consume them must match. This is NOT
// the DSL lexer, which keeps its own LF-only line-break rule (test/dsl_line_endings.test.mjs).
const EOLS = ['\n', '\r\n', '\r']
const join = (lines, eol) => lines.join(eol)

const GLSL_LINES = [
  '// leading doc comment',
  '#version 300 es',
  '/* block comment */ precision highp float;',
  'uniform highp vec3 tint;',
  'uniform float gain; // trailing note',
  '// uniform vec4 ghost;',
  'void main() { gl_FragColor = vec4(1.0); }',
]

test('stripShaderComments drops a CR-only // comment and keeps line structure', () => {
  const source = join(['#version 300 es', 'uniform vec3 real; // ghost', 'void main(){}'], '\r')
  const stripped = stripShaderComments(source)
  assert.ok(!stripped.includes('ghost'), JSON.stringify(stripped))
  assert.ok(!stripped.includes('//'), JSON.stringify(stripped))
  assert.ok(stripped.includes('uniform vec3 real;'), JSON.stringify(stripped))
  assert.equal(stripped.split('\r').length, 3, 'CR line structure preserved')
})

test('stripShaderComments output is EOL-invariant (GLSL line + block comments)', () => {
  const baseline = stripsOf(GLSL_LINES, '\n')
  for (const eol of EOLS) assert.equal(stripsOf(GLSL_LINES, eol), baseline, JSON.stringify(eol))
  assert.ok(!baseline.includes('leading doc') && !baseline.includes('block comment'))
  assert.ok(baseline.includes('uniform highp vec3 tint;') && baseline.includes('void main()'))
})

function stripsOf(lines, eol) {
  return stripShaderComments(join(lines, eol)).split(eol).map((l) => l.trim()).join('|')
}

test('stripShaderComments handles WGSL nested block comments the same in CR and LF', () => {
  const lines = ['// wgsl doc', '@fragment fn main() -> @location(0) vec4<f32> {', '  return vec4<f32>(1.0);', '}']
  const baseline = stripShaderComments(join(lines, '\n'), { nested: true })
  assert.ok(!baseline.includes('wgsl doc'))
  assert.ok(baseline.includes('@fragment fn main()'))
  for (const eol of EOLS) {
    assert.equal(stripShaderComments(join(lines, eol), { nested: true }).split(eol).length, lines.length, JSON.stringify(eol))
  }
  assert.equal(stripShaderComments('a /* x /* y */ z */ b', { nested: true }), 'a  b')
  assert.equal(stripShaderComments('a /* x */ b'), 'a  b')
  assert.equal(stripShaderComments('plain'), 'plain')
})

test('stripVersion removes a CR-only #version line and leaves the body intact', () => {
  const source = join(['#version 300 es', 'precision highp float;', 'void main(){}'], '\r')
  const stripped = stripVersion(source)
  assert.ok(!stripped.includes('#version'), JSON.stringify(stripped))
  assert.equal(stripped, 'precision highp float;\rvoid main(){}')
})

test('stripVersion is EOL-invariant, including a doc comment ahead of the directive', () => {
  const lines = ['// doc', '#version 300 es', 'precision highp float;', 'void main(){}']
  const baseline = stripVersion(join(lines, '\n'))
  for (const eol of EOLS) {
    const stripped = stripVersion(join(lines, eol))
    assert.ok(!stripped.includes('#version'), JSON.stringify(eol))
    assert.ok(stripped.includes('// doc'), JSON.stringify(eol))
    assert.equal(stripped.split(eol).map((l) => l.trim()).join('|'), baseline.split('\n').map((l) => l.trim()).join('|'), JSON.stringify(eol))
  }
  assert.equal(stripVersion('void main(){}'), 'void main(){}')
  assert.equal(stripVersion('#version 300 es'), '')
})

// The uniform scans live in three-resources.js, which imports three. Resolve the real
// package when installed; in an offline checkout register an import hook mapping `three`
// to an inert stub so the production parser code is still exercised (never skipped).
const haveResources = await (async () => {
  try {
    const { createRequire } = await import('node:module')
    createRequire(import.meta.url).resolve('three')
  } catch {
    const { registerHooks } = await import('node:module')
    const stub = new URL('./fixtures/three-stub/three.js', import.meta.url).href
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === 'three') return { url: stub, shortCircuit: true }
        return nextResolve(specifier, context)
      },
    })
  }
  const mod = await import('../src/backend/three-resources.js')
  return typeof mod.parseUniformSizes === 'function' ? mod : null
})()
const resources = haveResources

test('uniform scans ignore commented-out declarations under LF, CRLF and CR', { skip: !haveResources }, () => {
  const baselineSizes = resources.parseUniformSizes(join(GLSL_LINES, '\n'))
  const baselineTypes = resources.parseUniformTypes(join(GLSL_LINES, '\n'))
  assert.deepEqual(baselineSizes, { tint: 3, gain: 1 })
  assert.deepEqual(baselineTypes, { tint: 'vec3', gain: 'float' })
  for (const eol of EOLS) {
    const source = join(GLSL_LINES, eol)
    assert.deepEqual(resources.parseUniformSizes(source), baselineSizes, JSON.stringify(eol))
    assert.deepEqual(resources.parseUniformTypes(source), baselineTypes, JSON.stringify(eol))
  }
  for (const eol of EOLS) {
    const src = join(['uniform int table[4];', 'uniform vec4 c [ 2 ] ;', 'uniform sampler2D t;'], eol)
    assert.deepEqual(resources.parseUniformSizes(src), {}, JSON.stringify(eol))
  }
  // Trailing // comment after a real declaration never hides it, or exposes a second one.
  for (const eol of EOLS) {
    const sizes = resources.parseUniformSizes(join(['uniform vec3 real; // uniform vec4 other;'], eol))
    assert.deepEqual(sizes, { real: 3 }, JSON.stringify(eol))
  }
})

test('production export surface (three-resources) strips #version and comments for CR', { skip: !haveResources }, () => {
  assert.equal(resources.stripVersion(join(['#version 300 es', 'uniform float gain;'], '\r')), 'uniform float gain;')
  assert.equal(resources.stripShaderComments('// x\rvoid main(){}'), '\rvoid main(){}')
})

test('entry point and #version preflight survive comment stripping in CR sources', () => {
  for (const eol of EOLS) {
    const source = join(['#version 300 es', 'uniform vec3 real; // hides uniform vec4 ghost;', 'void main() { gl_FragColor = vec4(1.0); }'], eol)
    const stripped = stripVersion(stripShaderComments(source))
    assert.match(stripped, /\bvoid\s+main\s*\(/, JSON.stringify(eol))
    assert.equal((stripped.match(/\bmain\s*\(/g) || []).length, 1, JSON.stringify(eol))
    assert.ok(!stripped.includes('#version'), JSON.stringify(eol))
    assert.match(stripped, /\buniform\s+vec3\s+real\s*;/, JSON.stringify(eol))
    assert.ok(!stripped.includes('ghost'), JSON.stringify(eol))
  }
})
