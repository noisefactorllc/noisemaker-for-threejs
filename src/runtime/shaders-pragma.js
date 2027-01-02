/**
 * 1.x `shaders` pragma resolution and isolated edition compilation for Three.js hosts.
 *
 * Mirrors upstream `shaders/src/runtime/shaders-pragma.js` and `CanvasRenderer`
 * (`_ensureLegacyEditionForDsl` / `_loadLegacyEffect`): when a program declares
 * `shaders 1`, `shaders 1.0`, or `shaders 1.0.353`, its 1.x effects load into an
 * isolated edition store so 2.x globals are never mutated. Programs without a
 * `shaders` pragma compile directly through the standard 2.x path.
 */

import { applyAllocationPlan } from './allocate-resources.js'

export const SHADERS_PRAGMA_PATTERN = /^1(?:\.(?:0|[1-9][0-9]*)){0,2}$/
export const DEFAULT_SHADERS_CDN_ORIGIN = 'https://shaders.noisedeck.app'

/**
 * Strip a leading UTF-8 BOM (U+FEFF) from source text.
 *
 * Editors on Windows and several text/JSON dumpers emit the BOM before the
 * first character. The DSL lexer and JSON.parse both reject it (`Unexpected
 * character '\uFEFF' at line 1 col 1`), so a program saved with a BOM would
 * fail before its first real token is read. Only the leading BOM is removed —
 * a U+FEFF anywhere else is still handled (and rejected) as before.
 */
export function stripBom (text) {
  return typeof text === 'string' && text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
}

export function parseShadersPragma(version) {
  // `undefined`/`null` interpolate to the same text as the string "undefined", so
  // name the actual shape instead of reporting a version the caller never passed.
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

/**
 * Rewrite *structural* lone-CR line breaks to LF, leaving quoted spans byte-exact.
 *
 * The engine core splits lines on LF only, so a document authored with classic-Mac
 * endings reaches it as a single line: `1\rperlin()` is read as part of the version
 * and a `//` comment swallows the rest of the program. A blanket
 * `replace(/\r\n?/g, '\n')` is not the answer: a CR inside a string literal is data,
 * and turning it into a raw LF makes the lexer reject the program (L002). CRLF is
 * already split correctly by the core, so only a *lone* CR is touched, and quoted
 * spans and comments are tracked so a quote in prose (`// don't`) is never adopted
 * as the start of a literal.
 */
function normalizeLoneCarriageReturns (text) {
  if (!/\r(?!\n)/.test(text)) return text
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    // A line comment runs to the break; its body is prose, so track it only to
    // find where the structural break is.
    if (ch === '/' && text[i + 1] === '/') {
      out += '//'
      i += 2
      while (i < text.length && text[i] !== '\r' && text[i] !== '\n') out += text[i++]
      i-- // let the outer loop land on the break and normalize it
      continue
    }
    // A block comment is code-adjacent, not prose: a `"` inside it must not open a
    // literal span, or everything after the comment would be treated as quoted.
    if (ch === '/' && text[i + 1] === '*') {
      out += '/*'
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\r' && text[i + 1] !== '\n') { out += '\n'; i++; continue }
        out += text[i++]
      }
      if (i < text.length) { out += '*/'; i += 2 }
      i--
      continue
    }
    // A triple-quoted span is raw text: the core lexer's `"""` scan does no escape
    // processing, so it ends only at the next `"""`. Check it before the single
    // quote branch, or the first `"` would open a one-character span and every
    // CR after it would be rewritten as structural.
    if (ch === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
      out += '"""'
      i += 2
      for (i++; i < text.length; i++) {
        if (text[i] === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
          out += '"""'
          i += 2
          break
        }
        out += text[i]
      }
      continue
    }
    // A quoted span is data: copy it byte-for-byte, honouring backslash escapes.
    if (ch === '"' || ch === "'" || ch === '`') {
      out += ch
      for (i++; i < text.length; i++) {
        const c = text[i]
        out += c
        if (c === '\\' && i + 1 < text.length) { out += text[i + 1]; i++; continue }
        if (c === ch) break
      }
      continue
    }
    if (ch === '\r') {
      out += '\n'
      if (text[i + 1] === '\n') i++ // CRLF is already one break to the core
      continue
    }
    out += ch
  }
  return out
}

/**
 * Extract the 1.x `shaders` pragma version from DSL source, delegating to
 * `core.extractShadersPragma` when the vendored core provides it.
 */
export function extractShadersPragma(dsl, core = null) {
  if (typeof dsl !== 'string') return null
  // A leading UTF-8 BOM would hide the `search`/`shaders` directives from every
  // line-anchored check below; the core extractor rejects it outright.
  const source = stripBom(dsl)
  if (typeof core?.extractShadersPragma === 'function') {
    // A core extractor supplies the text but not the grammar: validate its answer
    // with the same pattern `parseShadersPragma` enforces, so a malformed unit
    // (`9`, `1.`, `latest`) is treated as no pragma instead of failing later with
    // an unhelpful URL error or a bogus `shaders` tag on the graph.
    // The core splits lines on LF only, so a lone-CR document would be read as one
    // line and either misparse (`P014`) or silently drop the pragma (null, i.e. the
    // 2.x lane). Normalizing structural breaks first makes it read exactly as its LF
    // twin — and a genuine refusal still surfaces as P014.
    const fromCore = core.extractShadersPragma(normalizeLoneCarriageReturns(source))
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

/**
 * True when `value` is a provider descriptor itself (it carries its own
 * `manifest`/`loadEffect`/`baseUrl`/`manifestUrl`/`effectBundleUrl`) rather than
 * a map of descriptors keyed by pragma version.
 */
function isProviderDescriptor (value) {
  if (!value || typeof value !== 'object') return false
  return typeof value.loadEffect === 'function' ||
    typeof value.effectBundleUrl === 'function' ||
    typeof value.baseUrl === 'string' ||
    typeof value.manifestUrl === 'string' ||
    value.manifest != null
}

/**
 * Normalize a host-supplied base URL: trim surrounding whitespace and drop trailing
 * slashes. Returns null for anything that is not a usable string, so a blank option
 * (`'   '`, `''`) counts as absent instead of producing `/effects/manifest.json` —
 * a relative URL `fetch` resolves against the page origin.
 *
 * Trimming matters for the manifest and bundle URLs built below: they are
 * string-concatenated, so a padded option would embed whitespace in the URL
 * (`'  https://cdn.example/  /1.0/effects/manifest.json'`), which `fetch` and
 * `import()` reject or percent-encode.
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
 * Resolve manifest and effect-bundle URLs (or host provider) for a 1.x pragma.
 *
 * A supplied provider that cannot be read must fail closed, never fall through to
 * the CDN origin: an unkeyed descriptor or a bare base URL used to be ignored, so
 * an offline host that passed one still made a remote manifest request.
 */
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
    // A host-supplied base is already version-scoped; a blank one cannot name a
    // location, so treat it as absent and fall through to the origin/CDN branch.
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
      // A descriptor that names only `manifest` (a fully in-memory set) has no
      // manifestUrl and must not fabricate one from a missing base URL.
      manifestUrl: normalizeUrlText(supplied.manifestUrl) ?? (baseUrl ? `${baseUrl}/effects/manifest.json` : null),
      loadEffect: typeof supplied.loadEffect === 'function' ? supplied.loadEffect : null,
      effectBundleUrl: typeof supplied.effectBundleUrl === 'function'
        ? supplied.effectBundleUrl
        : (baseUrl ? (namespace, name) => `${baseUrl}/effects/${namespace}/${name}.js` : null),
    }
  }

  const origin = normalizeBaseUrl(legacyShadersOrigin) ?? DEFAULT_SHADERS_CDN_ORIGIN
  const baseUrl = `${origin}/${version}`
  return {
    ...parsed,
    kind: 'cdn',
    baseUrl,
    manifestUrl: `${baseUrl}/effects/manifest.json`,
    effectBundleUrl: (namespace, name) => `${baseUrl}/effects/${namespace}/${name}.js`,
  }
}

function collectReferencedEffectIds(core, dsl, manifest) {
  const toLoad = new Set()
  if (typeof core?.extractEffectNamesFromDsl === 'function') {
    for (const entry of core.extractEffectNamesFromDsl(dsl, manifest) || []) {
      if (entry?.effectId && Object.hasOwn(manifest, entry.effectId)) toLoad.add(entry.effectId)
    }
    if (toLoad.size > 0) return toLoad
  }

  const byNsFunc = new Map()
  for (const [id, entry] of Object.entries(manifest || {})) {
    const slash = id.indexOf('/')
    if (slash < 0) continue
    const ns = id.slice(0, slash)
    const funcName = typeof entry?.func === 'string' && entry.func ? entry.func : id.slice(slash + 1)
    byNsFunc.set(`${ns}/${funcName}`, id)
  }

  let searchNamespaces = []
  const refNames = new Set()
  if (typeof core?.parse === 'function' && typeof core?.lex === 'function') {
    const ast = core.parse(core.lex(dsl))
    searchNamespaces = ast?.namespace?.searchOrder || []
    const visit = (node) => {
      if (!node || typeof node !== 'object') return
      if (node.type === 'Call' && typeof node.name === 'string') {
        if (node.namespace?.name && !node.name.includes('.')) refNames.add(`${node.namespace.name}.${node.name}`)
        else refNames.add(node.name)
      } else if (node.type === 'Ident' && typeof node.name === 'string') {
        refNames.add(node.name)
      }
      for (const val of Object.values(node)) {
        if (Array.isArray(val)) val.forEach(visit)
        else if (val && typeof val === 'object') visit(val)
      }
    }
    visit(ast)
  } else {
    const searchMatch = /^\s*search\s+([^\r\n]+)/m.exec(dsl)
    if (searchMatch) {
      searchNamespaces = searchMatch[1].split(',').map((s) => s.trim()).filter(Boolean)
    }
    for (const match of dsl.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)?)\s*\(/g)) {
      refNames.add(match[1])
    }
  }

  for (const refName of refNames) {
    if (refName.startsWith('user.')) continue
    if (refName.includes('.')) {
      const [ns, name] = refName.split('.')
      const candidate = `${ns}/${name}`
      if (Object.hasOwn(manifest, candidate)) toLoad.add(candidate)
      else if (byNsFunc.has(candidate)) toLoad.add(byNsFunc.get(candidate))
      continue
    }
    for (const ns of searchNamespaces) {
      const candidate = `${ns}/${refName}`
      if (Object.hasOwn(manifest, candidate)) {
        toLoad.add(candidate)
        break
      }
      if (byNsFunc.has(candidate)) {
        toLoad.add(byNsFunc.get(candidate))
        break
      }
    }
  }
  return toLoad
}

async function ensureLegacyEdition(core, version, dsl, { legacyShadersOrigin, legacyShadersProvider, legacyEditions }) {
  const editions = legacyEditions || new Map()
  let edition = editions.get(version)
  if (!edition) {
    const source = typeof core.resolveShadersPragmaSource === 'function'
      ? core.resolveShadersPragmaSource(version, { legacyShadersOrigin, legacyShadersProvider })
      : resolveShadersPragmaSource(version, { legacyShadersOrigin, legacyShadersProvider })
    edition = core.createLegacyEdition(version, source, core.stdEnums)
    editions.set(version, edition)
  }

  if (!edition.manifest) {
    if (!edition.manifestPromise) {
      edition.manifestPromise = (async () => {
        if (edition.source.manifest) {
          edition.manifest = edition.source.manifest
          return edition.manifest
        }
        const url = edition.source.manifestUrl
        if (!url) throw new Error(`No manifest available for shaders ${version}`)
        const res = await fetch(url)
        if (!res.ok) throw new Error(`Failed to fetch 1.x manifest ${url}: HTTP ${res.status}`)
        edition.manifest = await res.json()
        return edition.manifest
      })()
    }
    try {
      await edition.manifestPromise
    } catch (err) {
      edition.manifestPromise = null
      throw err
    }
  }

  if (typeof core.registerLegacyManifestStarterOps === 'function') {
    core.registerLegacyManifestStarterOps(edition)
  }

  const toLoad = collectReferencedEffectIds(core, dsl, edition.manifest || {})
  await Promise.all([...toLoad].map(async (effectId) => {
    if (edition.loadedEffects.has(effectId)) return edition.loadedEffects.get(effectId)
    if (edition.loadingPromises.has(effectId)) return edition.loadingPromises.get(effectId)
    const [namespace, effectName] = effectId.split('/')
    const promise = (async () => {
      try {
        let effect
        if (edition.source.loadEffect) {
          const provided = await edition.source.loadEffect(effectId, { namespace, name: effectName, version: edition.version })
          if (!provided) throw new Error(`Host 1.x provider returned no effect for ${effectId}`)
          const instance = typeof provided === 'function'
            ? new provided()
            : (provided.instance ? provided.instance : provided)
          if (typeof provided === 'function' && provided.shaders && !instance.shaders) instance.shaders = provided.shaders
          effect = { namespace, name: effectName, instance }
        } else {
          if (!edition.source.effectBundleUrl) {
            throw new Error(`No effect loader available for shaders ${edition.version} (${effectId})`)
          }
          const url = edition.source.effectBundleUrl(namespace, effectName)
          const mod = await import(url)
          const exported = mod.default
          if (!exported) throw new Error(`No default export in 1.x bundle ${url}`)
          const instance = typeof exported === 'function' ? new exported() : exported
          if (typeof exported === 'function' && exported.shaders && !instance.shaders) instance.shaders = exported.shaders
          effect = { namespace, name: effectName, instance }
        }
        if (edition.manifest?.[effectId]?.starter === true && effect.instance.starter === undefined) {
          effect.instance.starter = true
        }
        core.registerLegacyEffectInEdition(edition, effect)
        edition.loadedEffects.set(effectId, effect)
        return effect
      } finally {
        edition.loadingPromises.delete(effectId)
      }
    })()
    edition.loadingPromises.set(effectId, promise)
    return promise
  }))

  return edition
}

/**
 * Compile DSL for a Three.js host, routing `shaders 1*` programs through an
 * isolated 1.x edition store so 2.x globals are never mutated.
 */
export async function compileDslForHost(core, dsl, {
  loadEffectsForDsl,
  legacyShadersOrigin = null,
  legacyShadersProvider = null,
  legacyEditions = null,
} = {}) {
  // The core lexer/JSON intake rejects a leading U+FEFF (`Unexpected character
  // '\uFEFF' at line 1 col 1`), so normalize once here: every compile path —
  // 2.x direct, 1.x pragma, and the effect-intake scan — sees BOM-free text.
  // Lone-CR documents are retargeted to LF in the same step, so the text that was
  // *classified* and the text that is *compiled* are the same: normalizing only
  // inside the extractor left `compileGraph` reading a one-line document and failing
  // P014 on a program whose pragma had just been accepted.
  const source = normalizeLoneCarriageReturns(stripBom(dsl))
  const pragmaVersion = extractShadersPragma(source, core)
  if (!pragmaVersion) {
    // The loader is a host callback and keeps seeing the authored text (minus the
    // BOM); the core's effect scan reads CR, CRLF and LF alike. Only the compiler
    // below needs the normalized breaks.
    if (loadEffectsForDsl) await loadEffectsForDsl(stripBom(dsl))
    return applyAllocationPlan(core.compileGraph(source))
  }

  if (typeof core?.createLegacyEdition !== 'function' ||
      typeof core?.withLegacyEdition !== 'function' ||
      typeof core?.registerLegacyEffectInEdition !== 'function') {
    throw new Error(`shaders ${pragmaVersion}: vendored engine core does not support isolated 1.x editions`)
  }

  // Pass the BOM-normalized text, not the raw `dsl`: the 1.x effect scan below hands
  // it to `core.lex`, which rejects a leading U+FEFF outright, so a BOM-prefixed
  // `shaders 1` program would compile the pragma but fail inside the edition scan.
  const edition = await ensureLegacyEdition(core, pragmaVersion, source, {
    legacyShadersOrigin,
    legacyShadersProvider,
    legacyEditions,
  })
  const graph = core.withLegacyEdition(edition, () => core.compileGraph(source))
  if (graph && typeof graph === 'object' && !graph.shaders) {
    graph.shaders = pragmaVersion
  }
  return applyAllocationPlan(graph)
}
