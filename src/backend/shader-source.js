/**
 * Dependency-free GLSL/WGSL shader-source helpers: comment stripping and `#version`
 * removal. Kept free of three.js imports so they can be unit-tested without a backend.
 *
 * Line endings: shader sources reach the backend with LF, CRLF, or — from legacy
 * exporters — bare CR. In all three the `//` form runs to the end of the line, so both
 * helpers treat `\r\n`, `\r`, and `\n` as line terminators. (The DSL lexer is a separate
 * thing and keeps its own LF-only line-break rule.)
 */

/**
 * Remove GLSL/WGSL comments, preserving line structure: every line terminator inside a
 * removed comment is kept, and a `//` comment stops before its terminator. GLSL block
 * comments do not nest; pass `{ nested: true }` for WGSL, where a block comment may
 * contain further block comments. Single pass, so cost stays linear in the source length.
 */
export function stripShaderComments(source, options = {}) {
  if (typeof source !== 'string' || source === '') return source
  // Read the flag from an own property only: a truthy `nested` inherited from
  // Object.prototype (prototype pollution) or from a prototype-supplied options bag
  // must not silently switch a GLSL source to WGSL nesting. Non-object bags (null,
  // strings, numbers) are ignored instead of being dereferenced.
  const nested = options !== null && options !== undefined
    && Object.hasOwn(Object(options), 'nested')
    && Boolean(options.nested)
  const n = source.length
  let out = ''
  let i = 0
  while (i < n) {
    const c = source[i]
    if (c === '/' && source[i + 1] === '/') {
      i += 2
      while (i < n && source[i] !== '\n' && source[i] !== '\r') i++
      continue
    }
    if (c === '/' && source[i + 1] === '*') {
      i += 2
      let depth = 1
      while (i < n && depth > 0) {
        if (nested && source[i] === '/' && source[i + 1] === '*') {
          depth++
          i += 2
          continue
        }
        if (source[i] === '*' && source[i + 1] === '/') {
          depth--
          i += 2
          continue
        }
        if (source[i] === '\n' || source[i] === '\r') out += source[i]
        i++
      }
      // A block comment is a token separator: deleting it outright would glue its
      // neighbours ('uniform/*c*/vec4' -> 'uniformvec4', '1/*c*/0' -> '10'). Only add
      // the space when both sides are non-whitespace, so sources that already space a
      // comment keep their exact layout ('a /* x */ b' stays 'a  b').
      if (out !== '' && i < n && !/\s/.test(out[out.length - 1]) && !/\s/.test(source[i])) out += ' '
      continue
    }
    out += c
    i++
  }
  return out
}

/**
 * Remove the `#version ...` directive so three.js can supply its own for GLSL3.
 * GLSL guarantees `#version` is the first non-comment token, but some effects
 * (e.g. render/render3d) put a doc-comment block ahead of it, so the directive is not
 * on line 1. The `m` flag matches it at the start of any line; without `g` only the
 * first (real) directive goes. The terminator is CRLF, CR, or LF (or absent at EOF).
 *
 * Leading indentation is any horizontal whitespace, not just space and tab: a
 * byte-order mark ahead of `#version` (editors that save UTF-8 with BOM) or a stray
 * form feed / vertical tab would otherwise leave the directive in place, so three.js
 * would prepend a second `#version` and the GLSL3 compile would fail. Line breaks are
 * excluded from that run, so blank lines above the directive are preserved.
 */
export function stripVersion(source) {
  if (typeof source !== 'string') return source
  return source.replace(/^[^\S\r\n]*#version[^\r\n]*(?:\r\n|\r|\n)?/m, '')
}
