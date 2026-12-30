// Replaced when this kit was built.
//
// Exported Three.js kits run offline and carry no external CDN origin.
// 1.x `shaders` pragma programs require a host-supplied local provider or
// origin; otherwise compilation fails closed rather than fetching remotely.

export const SHADERS_PRAGMA_PATTERN = /^1(?:\.(?:0|[1-9][0-9]*)){0,2}$/
export const DEFAULT_SHADERS_CDN_ORIGIN = null

/**
 * Strip a leading UTF-8 BOM (U+FEFF) from source text.
 *
 * Editors on Windows and several text/JSON dumpers emit the BOM before the
 * first character. The DSL lexer and JSON.parse both reject it (`Unexpected
 * character '\uFEFF' at line 1 col 1`), so a program saved with a BOM fails
 * before its first real token is read. Only the leading BOM is removed.
 */
export function stripBom (text) {
  return typeof text === 'string' && text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
}

/**
 * Normalize a host-supplied base URL: trim surrounding whitespace and drop trailing
 * slashes. Returns null for anything unusable, so a blank option counts as absent
 * instead of producing `/effects/manifest.json` (a page-relative URL).
 */
function normalizeBaseUrl (value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().replace(/\/+$/, '')
  return trimmed || null
}

/** Trim a host-supplied URL string; null when it is blank or not a string. */
function normalizeUrlText (value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed || null
}

/**
 * True when `value` names a provider itself rather than being a version-keyed map
 * of providers. Without this the shipped overlay (whose CDN origin is null) refused
 * a host that passed `{ manifestUrl }` or `{ loadEffect }` with "without a local
 * provider", even though it had supplied exactly that.
 */
function isProviderDescriptor (value) {
  if (!value || typeof value !== 'object') return false
  return typeof value.loadEffect === 'function' ||
    typeof value.effectBundleUrl === 'function' ||
    typeof value.baseUrl === 'string' ||
    typeof value.manifestUrl === 'string' ||
    value.manifest != null
}

export function parseShadersPragma(version) {
  // `undefined`/`null` must not be reported as the string 'undefined': name the shape.
  if (version === undefined || version === null) {
    throw new Error(`Missing shaders pragma version: expected 1, 1.0, or 1.0.353`)
  }
  if (typeof version !== 'string' || !SHADERS_PRAGMA_PATTERN.test(version)) {
    throw new Error(`Invalid shaders pragma version '${version}': expected 1, 1.0, or 1.0.353`)
  }
  const parts = version.split('.')
  const precision = parts.length === 1 ? 'major' : parts.length === 2 ? 'minor' : 'patch'
  return { version, precision, pathSegment: `/${version}/` }
}

/**
 * Replace `//` and `/*...*\/` comments with a single space each, left to right.
 *
 * A comment is a token separator, so it must not be deleted: `shaders/*c*\/1`
 * has to read as `shaders 1`, never `shaders1`. Line breaks inside a block
 * comment are preserved so a multi-line comment cannot join two directive
 * lines. Quoted strings are copied verbatim so `"http://x"` is not a comment.
 */
function stripComments (dsl) {
  let out = ''
  for (let i = 0; i < dsl.length; i++) {
    const ch = dsl[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      out += ch
      for (i++; i < dsl.length; i++) {
        const c = dsl[i]
        if (c === '\\' && i + 1 < dsl.length) {
          out += c + dsl[i + 1]
          i++
          continue
        }
        out += c
        if (c === ch) break
      }
      continue
    }
    if (ch === '/' && dsl[i + 1] === '/') {
      while (i < dsl.length && dsl[i] !== '\n' && dsl[i] !== '\r') i++
      if (i < dsl.length) out += dsl[i]
      continue
    }
    if (ch === '/' && dsl[i + 1] === '*') {
      for (i += 2; i < dsl.length && !(dsl[i] === '*' && dsl[i + 1] === '/'); i++) {
        if (dsl[i] === '\n' || dsl[i] === '\r') out += dsl[i]
      }
      i++
      out += ' '
      continue
    }
    out += ch
  }
  return out
}

export function extractShadersPragma(dsl, core = null) {
  if (typeof dsl !== 'string') return null
  // A leading UTF-8 BOM would hide the `search`/`shaders` directives from every
  // line-anchored check below; the core extractor rejects it outright.
  const source = stripBom(dsl)
  if (typeof core?.extractShadersPragma === 'function') {
    // The core supplies text, not the grammar: a malformed unit (`9`, `1.`, `latest`)
    // has to read as "no pragma", exactly as the runtime copy and the scan below do.
    // Returning it unvalidated sent a bogus version into source resolution and tagged
    // the compiled graph with a `shaders` value the grammar never allows.
    const fromCore = core.extractShadersPragma(source)
    if (typeof fromCore !== 'string') return null
    return SHADERS_PRAGMA_PATTERN.test(fromCore) ? fromCore : null
  }
  // Split on CRLF, lone CR, or LF: `shaders` pragma programs authored on classic Mac
  // line endings (or produced by tools that emit bare `\r`) must still be recognized,
  // otherwise the whole document is one "line" and the pragma is missed.
  const lines = stripComments(dsl).split(/\r\n|\r|\n/)
  let sawSearch = false
  for (const rawLine of lines) {
    const line = rawLine.replace(/\/\/.*$/, '').trim()
    if (!line) continue
    if (!sawSearch) {
      if (/^search\b/.test(line)) {
        sawSearch = true
        continue
      }
      return null
    }
    if (/^(?:seed|gamut|camera|migration)\b/.test(line)) continue
    if (/^shaders\b/.test(line)) {
      // A stripped block comment leaves a space, so `shaders 1/*c*/;` arrives as
      // `shaders 1 ;`: allow whitespace between the version and the semicolon.
      const m = /^shaders\s+(\S+?)\s*;*$/.exec(line)
      return m && SHADERS_PRAGMA_PATTERN.test(m[1]) ? m[1] : null
    }
    return null
  }
  return null
}

export function resolveShadersPragmaSource(version, { legacyShadersOrigin, legacyShadersProvider } = {}) {
  const parsed = parseShadersPragma(version)
  let supplied = null
  if (typeof legacyShadersProvider === 'function') {
    supplied = legacyShadersProvider(version, parsed)
  } else if (typeof legacyShadersProvider === 'string') {
    supplied = legacyShadersProvider.trim() ? legacyShadersProvider : null
  } else if (legacyShadersProvider instanceof Map) {
    supplied = legacyShadersProvider.get(version) ?? legacyShadersProvider.get('*') ?? null
  } else if (legacyShadersProvider && typeof legacyShadersProvider === 'object') {
    if (Object.hasOwn(legacyShadersProvider, version)) supplied = legacyShadersProvider[version]
    else if (Object.hasOwn(legacyShadersProvider, '*')) supplied = legacyShadersProvider['*']
    else if (isProviderDescriptor(legacyShadersProvider)) supplied = legacyShadersProvider
  }

  if (typeof supplied === 'string') {
    // Trim a padded base so the concatenated URLs below carry no whitespace; a
    // blank one names no location, so keep looking instead of building `/effects/...`.
    const baseUrl = normalizeBaseUrl(supplied)
    if (baseUrl) {
      return {
        ...parsed,
        kind: 'host-url',
        baseUrl,
        manifestUrl: `${baseUrl}/effects/manifest.json`,
        effectBundleUrl: (namespace, name) => `${baseUrl}/effects/${namespace}/${name}.js`,
      }
    }
    supplied = null
  }
  if (supplied && typeof supplied === 'object') {
    const baseUrl = normalizeBaseUrl(supplied.baseUrl)
    return {
      ...parsed,
      kind: 'host-provider',
      baseUrl,
      manifest: supplied.manifest ?? null,
      manifestUrl: normalizeUrlText(supplied.manifestUrl) ?? (baseUrl ? `${baseUrl}/effects/manifest.json` : null),
      loadEffect: typeof supplied.loadEffect === 'function' ? supplied.loadEffect : null,
      effectBundleUrl: typeof supplied.effectBundleUrl === 'function'
        ? supplied.effectBundleUrl
        : (baseUrl ? (namespace, name) => `${baseUrl}/effects/${namespace}/${name}.js` : null),
    }
  }
  const hostOrigin = normalizeBaseUrl(legacyShadersOrigin)
  if (hostOrigin) {
    const baseUrl = `${hostOrigin}/${version}`
    return {
      ...parsed,
      kind: 'host-url',
      baseUrl,
      manifestUrl: `${baseUrl}/effects/manifest.json`,
      effectBundleUrl: (namespace, name) => `${baseUrl}/effects/${namespace}/${name}.js`,
    }
  }
  throw new Error(`Offline export kit cannot fetch 1.x shaders for 'shaders ${version}' without a local provider`)
}

export async function compileDslForHost(core, dsl, {
  loadEffectsForDsl,
  legacyShadersOrigin = null,
  legacyShadersProvider = null,
  legacyEditions = null,
} = {}) {
  // The core lexer rejects a leading U+FEFF (`Unexpected character '\uFEFF' at
  // line 1 col 1`), so normalize once: every compile path sees BOM-free text.
  const text = stripBom(dsl)
  const pragmaVersion = extractShadersPragma(text, core)
  if (!pragmaVersion) {
    if (loadEffectsForDsl) await loadEffectsForDsl(text)
    return core.compileGraph(text)
  }

  const source = resolveShadersPragmaSource(pragmaVersion, { legacyShadersOrigin, legacyShadersProvider })
  if (typeof core?.createLegacyEdition !== 'function' ||
      typeof core?.withLegacyEdition !== 'function' ||
      typeof core?.registerLegacyEffectInEdition !== 'function') {
    throw new Error(`shaders ${pragmaVersion}: vendored engine core does not support isolated 1.x editions`)
  }
  const editions = legacyEditions || new Map()
  let edition = editions.get(pragmaVersion)
  if (!edition) {
    edition = core.createLegacyEdition(pragmaVersion, source, core.stdEnums)
    editions.set(pragmaVersion, edition)
  }
  if (!edition.manifest) {
    if (edition.source.manifest) {
      edition.manifest = edition.source.manifest
    } else if (edition.source.manifestUrl) {
      const res = await fetch(edition.source.manifestUrl)
      if (!res.ok) throw new Error(`Failed to fetch 1.x manifest ${edition.source.manifestUrl}: HTTP ${res.status}`)
      edition.manifest = await res.json()
    } else {
      throw new Error(`No manifest available for shaders ${pragmaVersion}`)
    }
  }
  if (typeof core.registerLegacyManifestStarterOps === 'function') {
    core.registerLegacyManifestStarterOps(edition)
  }
  const graph = core.withLegacyEdition(edition, () => core.compileGraph(text))
  if (graph && typeof graph === 'object' && !graph.shaders) {
    graph.shaders = pragmaVersion
  }
  return graph
}
