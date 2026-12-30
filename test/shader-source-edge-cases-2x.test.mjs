import test from 'node:test'
import assert from 'node:assert/strict'
import { stripShaderComments, stripVersion } from '../src/backend/shader-source.js'

// Edge cases for the two dependency-free shader-source helpers. Pure CPU: no three.js,
// no browser, no GPU. Every expectation below is a shader-text fact, not a parser quirk.
const EOLS = ['\n', '\r\n', '\r']

test('stripShaderComments ignores a polluted or inherited nested flag', () => {
  // A GLSL source must not become WGSL-nesting just because something put `nested` on
  // Object.prototype, nor because the options bag inherits it. Under GLSL (non-nested)
  // rules the inner `*/` closes the comment, so the tail stays in the output.
  const source = 'a /* x /* y */ z */ b'
  try {
    Object.prototype.nested = true
    assert.equal(stripShaderComments(source), 'a  z */ b', 'global pollution must not nest')
  } finally {
    delete Object.prototype.nested
  }
  assert.equal(Object.hasOwn(Object.prototype, 'nested'), false)
  assert.equal(stripShaderComments(source, Object.create({ nested: true })), 'a  z */ b')
  assert.equal(stripShaderComments(source, { nested: false }), 'a  z */ b')
  assert.equal(stripShaderComments(source, { nested: 0 }), 'a  z */ b')
})

test('stripShaderComments accepts an own nested flag and tolerant option bags', () => {
  const source = 'a /* x /* y */ z */ b'
  assert.equal(stripShaderComments(source, { nested: true }), 'a  b')
  assert.equal(stripShaderComments(source, { nested: 'yes' }), 'a  b')
  // A missing or unusable options bag degrades to the GLSL default instead of throwing.
  assert.equal(stripShaderComments('a/*c*/b', null), 'a b')
  assert.equal(stripShaderComments('a /* /* */ b', 'nested'), 'a  b')
  assert.equal(stripShaderComments('a /* /* */ b', 7), 'a  b')
})

test('stripShaderComments keeps its non-string and empty-source contract', () => {
  for (const value of [null, undefined, 0, false, 42, {}, [], ['x']]) {
    assert.equal(stripShaderComments(value), value)
  }
  assert.equal(stripShaderComments(''), '')
})

test('stripShaderComments keeps line structure for unterminated comments', () => {
  assert.equal(stripShaderComments('int x; /* never closed'), 'int x; ')
  assert.equal(stripShaderComments('int x; /* a /* b */', { nested: true }), 'int x; ')
  assert.equal(stripShaderComments('int x; // tail'), 'int x; ')
  // Every terminator inside a block comment survives, including mixed ones.
  assert.equal(stripShaderComments('a/*\r\n\r*/\rb'), 'a\r\n\r\rb')
})

test('stripShaderComments does not insert a separator it did not need', () => {
  // A newline left by a removed block comment already separates the neighbours, and an
  // existing space beside the comment is kept, so only the glued form gains one space.
  assert.equal(stripShaderComments('uniform/*\n*/vec4 x;'), 'uniform\nvec4 x;')
  assert.equal(stripShaderComments('uniform /*c*/vec4 x;'), 'uniform vec4 x;')
  assert.equal(stripShaderComments('/*c*/'), '')
  assert.equal(stripShaderComments('x/*c*/'), 'x')
})

test('stripVersion removes a #version line behind a byte-order mark', () => {
  // Editors that save UTF-8 with BOM put U+FEFF first. Left in place, three.js
  // prepends a second #version and the GLSL3 program fails to compile.
  for (const eol of EOLS) {
    assert.equal(stripVersion(`\uFEFF#version 300 es${eol}uniform float g;`), 'uniform float g;', JSON.stringify(eol))
  }
  assert.equal(stripVersion('\uFEFF#version 300 es'), '')
})

test('stripVersion treats vertical tab and form feed as indentation', () => {
  assert.equal(stripVersion('\v#version 300 es\nvoid main(){}'), 'void main(){}')
  assert.equal(stripVersion('\f#version 300 es\nvoid main(){}'), 'void main(){}')
  assert.equal(stripVersion(' \t\v\f#version 300 es\nvoid main(){}'), 'void main(){}')
})

test('stripVersion does not eat blank lines above the directive', () => {
  assert.equal(stripVersion('\n\n#version 300 es\nvoid main(){}'), '\n\nvoid main(){}')
  assert.equal(stripVersion('\r\n#version 300 es\r\nvoid main(){}'), '\r\nvoid main(){}')
  assert.equal(stripVersion('\r#version 300 es\rvoid main(){}'), '\rvoid main(){}')
})

test('stripVersion removes one line, on a line start, like the reference regex', () => {
  // Only the first directive goes (the reference removes one line, not all).
  assert.equal(stripVersion('#version 100\n#version 300 es\nvoid main(){}'), '#version 300 es\nvoid main(){}')
  // A mid-line #version is not a directive and stays.
  assert.equal(stripVersion('// doc\nint x; #version 300 es\nvoid main(){}'), '// doc\nint x; #version 300 es\nvoid main(){}')
  // Reference parity wherever the line terminator is not involved: the reference
  // `/^\s*#version.*$/m` never consumes the terminator (it leaves an empty line) while
  // this helper removes the directive's own terminator, which is the repo contract
  // asserted above in test/three-resources.test.mjs.
  const reference = (src) => src.replace(/^\s*#version.*$/m, '')
  const cases = [
    '// doc\nint x; #version 300 es\nvoid main(){}',
    'uniform float#version;\nvoid main(){}',
    '#version 300 es\nvoid main(){}',
  ]
  for (const src of cases) {
    assert.equal(stripVersion(src), reference(src).replace(/^\r?\n/, ''), JSON.stringify(src))
  }
  assert.equal(reference('// doc\n#version 300 es\nvoid main(){}'), '// doc\n\nvoid main(){}')
  assert.equal(stripVersion('// doc\n#version 300 es\nvoid main(){}'), '// doc\nvoid main(){}')
})

test('stripVersion keeps its non-string contract', () => {
  for (const value of [null, undefined, 0, false, 42, {}, []]) {
    assert.equal(stripVersion(value), value)
  }
  assert.equal(stripVersion(''), '')
})

test('stripVersion output is EOL-invariant for BOM, indent and doc-comment prefixes', () => {
  const sources = [
    ['// doc', '#version 300 es', 'uniform float g;', 'void main(){}'],
    ['\uFEFF/* banner */', '#version 300 es', 'uniform vec3 tint;', 'void main(){}'],
    ['  \t#version 300 es', 'uniform float g;', 'void main(){}'],
  ]
  for (const lines of sources) {
    const baseline = stripVersion(lines.join('\n')).split('\n').map((l) => l.trim()).join('|')
    assert.ok(!stripVersion(lines.join('\n')).includes('#version'))
    for (const eol of EOLS) {
      const stripped = stripVersion(lines.join(eol))
      assert.ok(!stripped.includes('#version'), JSON.stringify([lines, eol]))
      assert.equal(stripped.split(eol).map((l) => l.trim()).join('|'), baseline, JSON.stringify([lines, eol]))
    }
  }
})

test('a stripped BOM shader still exposes exactly one #version to three.js', () => {
  const source = ['\uFEFF#version 300 es', 'precision highp float;', 'void main() { }'].join('\r')
  const assembled = 'precision highp float;\nprecision highp int;\n' + stripVersion(stripShaderComments(source))
  assert.equal((assembled.match(/#version/g) || []).length, 0)
  assert.match(assembled, /^precision highp float;\nprecision highp int;\nprecision highp float;\rvoid main/, JSON.stringify(assembled))
})
