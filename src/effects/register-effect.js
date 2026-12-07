// register-effect.js — platform-neutral effect registration (no I/O, no DOM).
//
// Registers one effect mini-bundle instance into the engine's global registry, exactly as the
// reference canvas.js does at load time: 4 lookup aliases + op + starter flag + enums. Shared by
// the Node loader (vendor/engine.mjs) and the browser loader (src/engine-browser.js) so the two
// can never drift. Each mini-bundle instance carries its GLSL inline (instance.shaders), so nothing
// else needs attaching — the compiled graph is self-contained.
//
// `core` is the evaluated noisemaker-shaders-core ESM (registerEffect/registerOp/… exports).

export const PORTABLE_FORMAT = 'noisemaker-portable-effect'
export const PORTABLE_VERSION = 2

const PIPELINE_INPUTS = [
  'inputTex', 'inputTex3d', 'inputGeo',
  'inputXyz', 'inputVel', 'inputRgba',
  'selfTex', 'feedback', 'src',
  'o0', 'o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7',
]

function buildOpArgs (core, ns, func, globals, allChoices) {
  return Object.entries(globals || {}).map(([key, spec]) => {
    let enumPath = spec.enum || spec.enumPath
    if (spec.choices && !enumPath) {
      enumPath = `${ns}.${func}.${key}`
      allChoices[ns] = allChoices[ns] || {}
      allChoices[ns][func] = allChoices[ns][func] || {}
      allChoices[ns][func][key] = allChoices[ns][func][key] || {}
      for (const [nm, val] of Object.entries(spec.choices)) {
        if (typeof nm === 'string' && nm.endsWith(':')) continue
        allChoices[ns][func][key][nm] = { type: 'Number', value: val }
        const san = core.sanitizeEnumName ? core.sanitizeEnumName(nm) : nm
        if (san && san !== nm) allChoices[ns][func][key][san] = { type: 'Number', value: val }
      }
    }
    const arg = {
      name: key,
      type: spec.type === 'vec4' ? 'color' : spec.type,
      default: spec.default,
      enum: enumPath,
      enumPath,
      min: spec.min,
      max: spec.max,
      uniform: spec.uniform,
      choices: spec.choices,
    }
    if (spec.inheritsSeed !== undefined) arg.inheritsSeed = spec.inheritsSeed
    if (spec.unset !== undefined) arg.unset = spec.unset
    if (spec.displayOrder !== undefined) arg.displayOrder = spec.displayOrder
    if (spec.ui !== undefined) arg.ui = spec.ui
    return arg
  })
}

/** Check if a `search user` program can call `name()` as an effect. Keywords,
 * surface references (o1, s1, vol2, ...) and the calls that the parser turns
 * into other nodes (osc, midi, audio, read, read3d, from) cannot be called. */
export function parsesAsUserEffectCall (core, name) {
  let chain
  try {
    chain = core.parse(core.lex(`search user\n${name}()`)).plans?.[0]?.chain
  } catch {
    return false
  }
  return chain?.length === 1 && chain[0].type === 'Call' && chain[0].name === name
}

// One-time engine boot: standard enums + starter ops (write/render/blend/…), before any effect.
export async function bootCore (core) {
  if (core.mergeIntoEnums && core.stdEnums) await core.mergeIntoEnums(core.stdEnums)
  if (core.registerStarterOps) core.registerStarterOps()
}

export async function registerEffectInstance (core, ns, eff, instance, allChoices) {
  if (!instance) return
  // Most effects export `new Effect({...})` (an instance); a few (media, meshLoader) export a
  // class `extends Effect` — instantiate those so .globals/.passes exist. The mini-bundle attaches
  // GLSL as a STATIC `.shaders` on the class (instance fields land on the instance, but the static
  // does not), so copy it onto the instance — else the compiled graph has no shader source
  // (ERR_PROGRAM_SPEC_MISSING).
  if (typeof instance === 'function') {
    const Cls = instance
    instance = new Cls()
    if (!instance.shaders && Cls.shaders) instance.shaders = Cls.shaders
  }
  if (!instance.namespace) instance.namespace = ns
  const func = instance.func || eff

  core.registerEffect(func, instance)
  core.registerEffect(`${ns}.${func}`, instance)
  core.registerEffect(`${ns}/${eff}`, instance)
  core.registerEffect(`${ns}.${eff}`, instance)

  const args = buildOpArgs(core, ns, func, instance.globals, allChoices)
  // NOTE: the served engine bundle enforces the parameter-alias retirement (upstream a1a3fa2):
  // its CanvasRenderer.registerPortableEffect fails any definition carrying paramAliases with
  // "paramAliases is no longer supported", so this adapter accepts CANONICAL param names only
  // (the names the noisedeck UI emits). Hand-authored alias names fail the same way they do in
  // the bundle. (Bundle generations roll at the pinned VERSION=1 URL: 0cb2c16 mirrored a
  // generation whose probe still showed the alias registry; the currently served bundle —
  // sha256 3619b0ab4e5fe69b23f20dd6825a7cc19fedb1fbc6b3475f265f46a25d2dc57f, 929281 bytes —
  // fails paramAliases outright, and that contract is the one mirrored here.)
  if (core.registerOp) core.registerOp(`${ns}.${func}`, { name: func, args })

  // Built-in effects may carry paramAliases (upstream 27a2b58..d0ed94ae restores
  // `fieldTex -> heightTex` on points/flow, points/physarum and points/dla, with an S007
  // deprecation warning until 2027-06-01) and hidden/deprecatedBy aliases. The bundle's
  // bare registerEffect does NOT register those — only CanvasRenderer.registerEffectWithRuntime
  // does (registerParamAliases / registerEffectAlias are unexported). So when the instance
  // carries alias metadata, run it through the bundle's own runtime registrar too. The
  // lookups and op it re-registers are plain map sets (idempotent), and its returned
  // choices are ignored here — this function collects choices into allChoices itself.
  // Portable definitions keep the opposite contract (registerPortableEffect rejects
  // paramAliases with the bundle's message); that path is untouched.
  const runtimeRegistrar = core.CanvasRenderer?.prototype?.registerEffectWithRuntime
  if (runtimeRegistrar && instance.func &&
      (instance.paramAliases || (instance.hidden && instance.deprecatedBy))) {
    runtimeRegistrar.call(null, { namespace: ns, name: eff, instance })
  }

  const isStarter = typeof instance.starter === 'boolean'
    ? instance.starter
    : !((instance.passes || []).some((p) =>
      p.inputs && Object.values(p.inputs).some((v) => PIPELINE_INPUTS.includes(v))))
  if (isStarter && core.registerStarterOps) core.registerStarterOps([`${ns}.${func}`])

  if (instance.enums && core.mergeIntoEnums) await core.mergeIntoEnums(instance.enums)
}

// Merge accumulated choice-enums once, after all effects are registered.
export async function finalizeEnums (core, allChoices) {
  if (core.mergeIntoEnums && Object.keys(allChoices).length) await core.mergeIntoEnums(allChoices)
}

// registerPortableEffect — port of upstream CanvasRenderer.registerPortableEffect
// (noisemaker cb22a05e, shaders/src/renderer/canvas.js). Registers a raw Portable definition
// (Portable JSON + already-loaded shaders[program].glsl/wgsl) into the user.* namespace with the
// same validation contract: DSL-identifier func, prototype-key poisoning guards, nonempty passes
// naming loaded programs, per-language shader completeness, globals/choices shapes,
// and duplicate-name rejection. Registration mirrors upstream registerEffectWithRuntime scoped to
// user.*: 4 lookup aliases (bare name restored/unregistered afterwards so a Portable effect never
// shadows an existing bare built-in), registerOp args from globals with choice-enum collection,
// starter inference over the full pipeline-input list with explicit override, and choice-enum
// merge. paramAliases follow the served bundle's contract: it enforces the parameter-alias
// retirement (upstream a1a3fa2), so ANY definition carrying paramAliases fails with the same
// message the bundle emits, regardless of shape. (Bundle probe:
// vendor/noisemaker/noisemaker-shaders-core.esm.js, registerPortableEffect block.)
export async function registerPortableEffect (core, definition) {
  const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  const fail = (message) => { throw new Error(`Portable effect: ${message}`) }
  if (!isRecord(definition)) fail('expected a definition object')
  // Enforce Portable format and version fail-closed before mutating any registry.
  if (typeof core.normalizePortableDefinition === 'function') {
    const normalized = core.normalizePortableDefinition(definition, { loadedShaders: true })
    if (normalized?.diagnostics?.length > 0) {
      const error = new Error(`Portable effect: ${normalized.diagnostics.map((entry) => entry.code === 'invalid-declaration' || !entry.path
        ? entry.message : `${entry.message} (${entry.path})`).join('; ')}`)
      error.diagnostics = normalized.diagnostics
      throw error
    }
    if (normalized?.definition) definition = normalized.definition
  } else {
    if (definition.format !== undefined && definition.format !== PORTABLE_FORMAT) {
      fail(`unsupported Portable format ${definition.format}; expected ${PORTABLE_FORMAT}`)
    }
    if (definition.format === PORTABLE_FORMAT && definition.version !== PORTABLE_VERSION) {
      fail(`unsupported Portable format version ${definition.version}; supported version is ${PORTABLE_VERSION}`)
    }
    if (definition.format === undefined && definition.version !== undefined && definition.version !== PORTABLE_VERSION) {
      fail(`unsupported Portable format version ${definition.version}; supported version is ${PORTABLE_VERSION}`)
    }
  }
  const { namespace, shaders, globals, starter } = definition
  const passes = Array.isArray(definition.passes)
    ? definition.passes
    : (definition.format === PORTABLE_FORMAT && isRecord(definition.passes)
      ? Object.entries(definition.passes).map(([name, pass]) => (isRecord(pass) ? { name, ...pass } : pass))
      : definition.passes)
  const func = definition.func ?? definition.name
  if (typeof func !== 'string' || !(core.isValidIdentifier ? core.isValidIdentifier(func) : /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(func))) {
    fail('func must be a DSL identifier')
  }
  // The DSL lexer reads surface references (o1, vol2, …) and the parser turns reserved calls
  // (osc, midi, audio, read, read3d, from) into other nodes; a `search user` program cannot
  // call them as effects.
  if (!parsesAsUserEffectCall(core, func)) fail(`reserved func ${func}`)
  // The shared operator/enum registries use object trees. JSON keys that control their
  // prototypes must never reach those registration paths.
  const reserved = [...Object.getOwnPropertyNames(Object.prototype), 'prototype']
  if (reserved.includes(func)) fail(`reserved func ${func}`)
  const pending = [definition]
  const visited = new Set()
  while (pending.length) {
    const value = pending.pop()
    if (!value || typeof value !== 'object' || visited.has(value)) continue
    visited.add(value)
    for (const [key, child] of Object.entries(value)) {
      if (reserved.includes(key)) fail(`reserved metadata key ${key}`)
      if (child && typeof child === 'object') pending.push(child)
    }
  }
  if (namespace !== undefined && namespace !== 'user') fail('namespace must be user')
  if (starter !== undefined && typeof starter !== 'boolean') fail('starter must be boolean')
  if (!Array.isArray(passes) || passes.length === 0) fail('passes must be a nonempty array')
  if (!isRecord(shaders)) fail('loaded shaders are required')
  const hasSource = (source) => typeof source === 'string' && source.trim().length > 0
  for (const pass of passes) {
    if (!isRecord(pass) || typeof pass.program !== 'string' || !pass.program) fail('each pass must name a program')
    for (const field of ['inputs', 'outputs']) {
      if (pass[field] !== undefined && (!isRecord(pass[field]) || Object.values(pass[field]).some((value) => !hasSource(value)))) {
        fail(`pass ${field} must map names to nonempty texture references`)
      }
    }
    const source = shaders[pass.program]
    if (!isRecord(source) || ![source.glsl, source.wgsl].some(hasSource)) {
      fail(`missing shader source for ${pass.program}`)
    }
  }
  for (const language of ['glsl', 'wgsl']) {
    if (passes.some((pass) => hasSource(shaders[pass.program][language]))) {
      for (const pass of passes) {
        if (!hasSource(shaders[pass.program][language])) fail(`missing ${language} shader source for ${pass.program}`)
      }
    }
  }
  if (globals !== undefined && (!isRecord(globals) || Object.values(globals).some((spec) => !isRecord(spec)))) {
    fail('globals must contain parameter objects')
  }
  for (const [key, spec] of Object.entries(globals || {})) {
    if (spec.choices !== undefined && (!isRecord(spec.choices) || Object.values(spec.choices).some((value) =>
      value !== null && (spec.type === 'string' ? typeof value !== 'string' : !Number.isFinite(value))))) {
      fail(`choices for ${key} must map names to ${spec.type === 'string' ? 'strings' : 'numbers'} or null`)
    }
  }
  // Under 1.x bundles (without normalizePortableDefinition), paramAliases are retired on Portable
  // definitions; on 2.x bundles, normalizePortableDefinition owns the admission rule.
  if (typeof core.normalizePortableDefinition !== 'function' && definition.paramAliases !== undefined) {
    fail('paramAliases is no longer supported')
  }
  for (const field of ['outputTex', 'outputTex3d', 'outputGeo', 'outputXyz', 'outputVel', 'outputRgba']) {
    if (definition[field] !== undefined && !hasSource(definition[field])) fail(`${field} must be a nonempty texture name`)
  }
  if (core.getEffect(`user.${func}`) || core.getEffect(`user/${func}`)) fail(`user.${func} is already registered`)

  const instance = new core.Effect({ ...definition, passes, func, namespace: 'user' })
  instance.shaders = shaders
  for (const field of ['cooperatingGroups', 'tiling', 'tilingReason', 'samplingRadius', 'loopLevel', 'includes', 'outputTex3d', 'outputGeo']) {
    if (definition[field] !== undefined && instance[field] === undefined) instance[field] = definition[field]
  }
  instance.starter = starter ?? !passes.some((pass) =>
    Object.values(pass.inputs || {}).some((input) => PIPELINE_INPUTS.includes(input)))
  const effect = { namespace: 'user', name: func, instance }

  // Portable effects belong to user.*; preserve a built-in's bare lookup. Registration goes
  // through the published bundle's own CanvasRenderer.registerEffectWithRuntime when available
  // (it registers the lookup aliases, the op, and hidden/deprecatedBy aliases), with the manual
  // equivalent below kept as fallback if a future bundle stops exposing it.
  const previousBare = core.getEffect(func)
  let choices
  const runtimeRegistrar = core.CanvasRenderer?.prototype?.registerEffectWithRuntime
  try {
    if (runtimeRegistrar) {
      choices = runtimeRegistrar.call(null, effect)
    } else {
      const allChoices = {}
      const args = buildOpArgs(core, 'user', func, instance.globals, allChoices)
      core.registerEffect(func, instance)
      core.registerEffect(`user.${func}`, instance)
      core.registerEffect(`user/${func}`, instance)
      if (core.registerOp) core.registerOp(`user.${func}`, { name: func, args })
      choices = Object.keys(allChoices).length ? allChoices : null
    }
  } catch (error) {
    // A registrar failure after the aliases landed would leave a half-registered effect whose
    // duplicate-name guard then blocks every retry; roll the user.* aliases back and rethrow.
    try {
      core.unregisterEffect(`user.${func}`)
      core.unregisterEffect(`user/${func}`)
    } catch { /* best effort */ }
    throw error
  } finally {
    if (previousBare === undefined) {
      if (core.unregisterEffect) core.unregisterEffect(func)
    } else {
      core.registerEffect(func, previousBare)
    }
  }
  if (choices && core.mergeIntoEnums) await core.mergeIntoEnums(choices)
  if (instance.starter && core.registerStarterOps) core.registerStarterOps([`user.${func}`])
  return effect
}
