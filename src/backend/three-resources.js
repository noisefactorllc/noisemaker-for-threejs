/**
 * three.js resource helpers for ThreeBackend.
 *
 * Pure/GL-light building blocks: texture-format mapping, the fullscreen-triangle
 * geometry, the default vertex shader, and #version stripping (three.js RawShaderMaterial
 * with glslVersion:GLSL3 re-adds `#version 300 es`, so source must not carry its own).
 */
import * as THREE from 'three'

/**
 * Map a noisemaker texture format string to a three.js texture data type, matching the
 * reference webgl2 resolveFormat: rgba8/rgba16f/rgba32f and the single-channel r8/r16f/r32f
 * keep their precision (every texture here is RGBA), and the WebGPU spellings of the same
 * formats resolve to them, as the reference does since engine 1.0.262: bloom declares
 * "rgba16float" intermediates (half float, so HDR input is not clamped to [0,1]) and
 * buddhabrot "rgba32float" state. Unknown strings and an absent format fall back to
 * rgba8 = UnsignedByte, as in the reference.
 */
const FORMAT_ALIASES = {
  rgba8unorm: 'rgba8',
  rgba16float: 'rgba16f',
  rgba32float: 'rgba32f',
  r8unorm: 'r8',
  r16float: 'r16f',
  r32float: 'r32f'
}

export function formatToType(fmt) {
  switch (FORMAT_ALIASES[fmt] ?? fmt) {
    case 'rgba16f':
    case 'r16f':
      return THREE.HalfFloatType
    case 'rgba32f':
    case 'r32f':
      return THREE.FloatType
    default:
      return THREE.UnsignedByteType
  }
}

/**
 * Fullscreen triangle geometry with an `a_position` attribute, matching the
 * reference DEFAULT_VERTEX_SHADER (FULLSCREEN_TRIANGLE_POSITIONS).
 */
export function fullscreenTriangle() {
  const geo = new THREE.BufferGeometry()
  // Must be named `position`: three.js derives the draw vertex count from
  // geometry.attributes.position. (The VS reads `position` directly.)
  geo.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array([-1, -1, 3, -1, -1, 3]), 2)
  )
  // Set boundingSphere manually: auto-compute reads a 3rd component from our vec2
  // positions and warns "radius is NaN". A fixed sphere is fine (frustumCulled=false).
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 2)
  return geo
}

/**
 * Default vertex shader (GLSL ES 3.00 body WITHOUT the `#version` line — three.js
 * prepends it for GLSL3). Mirrors the reference runtime/default-shaders.js DEFAULT_VERTEX_SHADER:
 * passes a 0..1 `v_texCoord` and positions a fullscreen triangle.
 */
export const DEFAULT_VERTEX_SHADER = `precision highp float;
in vec2 position;
out vec2 v_texCoord;

void main() {
    v_texCoord = position * 0.5 + 0.5;
    gl_Position = vec4(position, 0.0, 1.0);
}
`

/**
 * Remove the `#version ...` directive so three.js can supply its own for GLSL3.
 * GLSL guarantees `#version` is the first non-comment token, but some effects
 * (e.g. render/render3d) put a doc-comment block ahead of it, so the directive
 * is not on line 1. The `m` flag matches it at the start of any line; `.replace`
 * without `g` removes only the first (real) directive. Leaving the preceding
 * comment in place is harmless — comments are inert after three's prepend.
 *
 * Implemented in ./shader-source.js so the line-ending handling (CRLF, CR, LF) is
 * testable without three.js and shared with stripShaderComments.
 */
import { stripShaderComments } from './shader-source.js'
export { stripVersion, stripShaderComments } from './shader-source.js'

// Component count per GLSL scalar/vector type — for coercing array uniform values to
// the exact length the uniform expects (see parseUniformSizes). Prototype-free: the
// lookup is `GLSL_UNIFORM_COMPONENTS[type]`, and on a plain literal an unknown type
// spelled like an inherited member (`__proto__`, `constructor`) answers with a
// truthy Object.prototype value, which would be reported as a declared type.
const GLSL_UNIFORM_COMPONENTS = Object.assign(Object.create(null), {
  float: 1, int: 1, uint: 1, bool: 1,
  vec2: 2, vec3: 3, vec4: 4,
  ivec2: 2, ivec3: 3, ivec4: 4,
  uvec2: 2, uvec3: 3, uvec4: 4,
  bvec2: 2, bvec3: 3, bvec4: 4,
})

export const DISCRETE_INT_LIMIT = 16777216 // 2^24 exact binary32 integer bound

/**
 * Read a rounding option from an own property only. Destructuring a defaulted bag
 * reads through the prototype chain, so a truthy `truncate`/`unsigned` (or a stray
 * `name`) inherited from Object.prototype or supplied by the caller's prototype
 * silently switched rounding and diagnostics. A non-object bag carries no options.
 */
function ownOption(options, key) {
  if (options === null || typeof options !== 'object') return undefined
  return Object.hasOwn(options, key) ? options[key] : undefined
}

/**
 * Render the offending uniform's name for a diagnostic, keeping the falsy-name rule
 * (an empty or absent name adds no quoted placeholder). `String(name)` rather than
 * interpolation: a Symbol name throws on template interpolation, which replaced the
 * intended TypeError/RangeError with an unrelated "cannot convert" error and lost the
 * message entirely.
 *
 * Call this only on the throw path: it converts the name, so calling it up front let a
 * `name` whose `toString` throws replace a successful coercion (2.5 -> 3) with the
 * caller's error.
 */
function uniformLabel(name) {
  return name ? ` "${String(name)}"` : ''
}

/**
 * Coerce a discrete integer uniform value to an exact binary32 integer:
 * rejects non-finite values and magnitudes >= 2^24 (before and after rounding),
 * rounds fractional values in binary64 via Math.round (half toward +Infinity),
 * and canonicalizes -0 to +0. Under legacy 1.x shaders (`truncate: true`),
 * keeps WebIDL GLint truncation.
 */
export function coerceDiscreteInt(value, options = {}) {
  const truncate = Boolean(ownOption(options, 'truncate'))
  const unsigned = Boolean(ownOption(options, 'unsigned'))
  const name = ownOption(options, 'name') ?? ''
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`Integer uniform${uniformLabel(name)} must be a finite number`)
  }
  if (Math.abs(value) >= DISCRETE_INT_LIMIT) {
    throw new RangeError(`Integer uniform${uniformLabel(name)} must satisfy |value| < 2^24`)
  }
  const rounded = truncate ? (value | 0) : Math.round(value)
  if (Math.abs(rounded) >= DISCRETE_INT_LIMIT) {
    throw new RangeError(`Integer uniform${uniformLabel(name)} rounds outside |value| < 2^24`)
  }
  const canonical = rounded === 0 ? 0 : rounded
  if (unsigned) {
    if (canonical < 0) {
      throw new RangeError(`Unsigned integer uniform${uniformLabel(name)} must be non-negative`)
    }
    return canonical >>> 0
  }
  return canonical
}

/**
 * Binder-level integer uniform rounding mirroring WebGL2Backend._setUniform:
 * never throws at draw time (refusal of non-finite / |x| >= 2^24 belongs to
 * the validator), uses WebIDL ToInt32 truncation only under legacy 1.x shaders,
 * otherwise rounds with JS Math.round and canonicalizes -0 to +0.
 */
export function roundDiscreteIntForUpload(value, options = {}) {
  const truncate = Boolean(ownOption(options, 'truncate'))
  const unsigned = Boolean(ownOption(options, 'unsigned'))
  if (typeof value === 'boolean') return value ? 1 : 0
  const raw = truncate ? (value | 0) : Math.round(value)
  const canonical = raw === 0 ? 0 : raw
  return unsigned ? (canonical >>> 0) : canonical
}

/**
 * Canonicalize -0 to +0 on scalar or array float uniform values.
 */
export function canonicalizeFloat(value) {
  if (typeof value === 'number') return Object.is(value, -0) ? 0 : value
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (typeof value[i] === 'number' && Object.is(value[i], -0)) {
        return value.map((item) => (typeof item === 'number' && Object.is(item, -0) ? 0 : item))
      }
    }
  }
  return value
}

/**
 * Collect `uniform <type> <declarator>[, <declarator>]*;` statements from GLSL source
 * into [{ type, name, isArray }], one entry per declarator.
 *
 * GLSL lets one statement declare several names (`uniform int seed, frame;`), so
 * scanning for a single `uniform <type> <name>;` silently dropped every comma-separated
 * one — an `int`/`uint` there lost its classification and reached the driver unrounded.
 *
 * The scan is linear: the head regex takes the keyword, the type, and the first
 * declarator, then a sticky continuation consumes each `, <name>` starting from the
 * current offset (no rescan of the statement per declarator). A statement only counts
 * when a `;` follows the list, so a struct/UBO block head or a truncated declaration
 * is rejected as a whole instead of contributing bogus names.
 */
function scanUniformDeclarations(source) {
  const body = stripShaderComments(source)
  const declarations = []
  // Fresh regex objects per call: `lastIndex` is mutable scan state.
  const head = /\buniform\s+(?:(?:highp|mediump|lowp)\s+)?(\w+)\s+(\w+)\s*(\[[^\[\]]*\])?/g
  const tail = /\s*,\s*(\w+)\s*(\[[^\[\]]*\])?/y
  const terminator = /\s*;/y
  let m
  while ((m = head.exec(body))) {
    const type = m[1]
    const declarators = [{ name: m[2], isArray: Boolean(m[3]) }]
    let end = m.index + m[0].length
    for (;;) {
      tail.lastIndex = end
      const more = tail.exec(body)
      if (!more) break
      declarators.push({ name: more[1], isArray: Boolean(more[2]) })
      end += more[0].length
    }
    terminator.lastIndex = end
    if (!terminator.test(body)) {
      // Not a declaration statement: resume the keyword search after the list we just
      // walked, so a rejected run is never re-scanned from its start (keeps O(n)).
      head.lastIndex = end
      continue
    }
    for (const declarator of declarators) declarations.push({ type, ...declarator })
  }
  return declarations
}

/**
 * Parse `uniform vecN <name>;` declarations from GLSL source into {name: components}.
 *
 * Load-bearing for color params: the graph resolves `type: color` to a 4-element RGBA
 * array `[r,g,b,1]`, but most color uniforms are `vec3`. `gl.uniform3fv` requires the
 * array length to be a multiple of 3, so a length-4 array raises INVALID_VALUE and the
 * uniform silently stays 0 (black) — the reference avoids this by copying into a fixed
 * vec3 buffer. We coerce array values to this declared length to match (see fitVec).
 *
 * Skips samplers (not in the map), array uniforms (`vec3 k[9]` — legitimately multi-),
 * and UBO block members (matched only at file scope by the leading `uniform`). Comments
 * are stripped first so a commented-out `// uniform vec4 ghost;` is never reported, for
 * LF, CRLF, and bare-CR sources alike.
 */
export function parseUniformSizes(source) {
  // `__proto__` is an own key here, not a prototype edit: plain assignment on an
  // object literal goes through the prototype setter, so a declared uniform named
  // `__proto__` was silently dropped. The result stays an ordinary object literal
  // because callers compare it to `{}` and spread it into program records.
  const sizes = {}
  // Commas separate declarators; each one is classified independently (see
  // scanUniformDeclarations). Arrays stay skipped: a `vec3 k[9]` uniform is uploaded
  // whole, not fitted to three components.
  for (const { type, name, isArray } of scanUniformDeclarations(source)) {
    if (isArray) continue
    const c = GLSL_UNIFORM_COMPONENTS[type]
    // defineProperty, not `sizes[name] =`: keeps a `__proto__` uniform as an own key.
    if (c) Object.defineProperty(sizes, name, { value: c, enumerable: true, writable: true, configurable: true })
  }
  return sizes
}

/**
 * Parse `uniform <type> <name>[, <name>]*;` declarations from GLSL source into
 * {name: glslType}. Skips samplers and array uniforms, matching parseUniformSizes
 * (comments stripped first).
 *
 * Shares scanUniformDeclarations with parseUniformSizes: this map is what makes
 * `coerceTypedUniformValue` round an int/uint at all, so a declarator this scan misses
 * reaches the driver unrounded. The previous single-declarator regex required `;`
 * directly after the first name, so `uniform int seed, frame;` contributed *no* types
 * at all — and a name the sizes map knows stayed unclassified in the types map.
 */
export function parseUniformTypes(source) {
  // Same own-key discipline as parseUniformSizes.
  const types = {}
  for (const { type, name, isArray } of scanUniformDeclarations(source)) {
    if (isArray) continue
    if (GLSL_UNIFORM_COMPONENTS[type]) {
      Object.defineProperty(types, name, { value: type, enumerable: true, writable: true, configurable: true })
    }
  }
  return types
}
