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

const TILING_MODES = new Set(['exact', 'overlap', 'none'])
const LOOP_LEVELS = new Set(['noise', 'exact'])
const RADIUS_PX_KEYS = new Set(['px', 'renderScale'])
const RADIUS_PARAM_KEYS = new Set(['param', 'scale', 'add', 'min', 'max', 'abs', 'renderScale'])
const RADIUS_COMBINE_KEYS = new Set(['max', 'sum', 'prod'])

// Object.prototype member names that cannot be safely used as keys of an ordinary object.
const PROTO_KEY_NAMES = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty'])
// Same set, taken from the live prototype: these names may not be effect names, namespaces, or
// metadata keys anywhere a registry object tree is written.
const RESERVED_KEY_NAMES = new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype'])

const PIPELINE_INPUTS = [
  'inputTex', 'inputTex3d', 'inputGeo',
  'inputXyz', 'inputVel', 'inputRgba',
  'src',
  'o0', 'o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7',
]

function isRecordValue (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizePassList (passes) {
  if (Array.isArray(passes)) return passes
  if (isRecordValue(passes)) {
    return Object.entries(passes).map(([name, pass]) => (isRecordValue(pass) ? { name, ...pass } : pass))
  }
  return []
}

function validateSamplingRadius (spec, globals, fail, basePath = 'samplingRadius', depth = 0) {
  if (depth > 8) fail(`${basePath} exceeds maximum nesting depth`)
  if (typeof spec === 'number') {
    if (!Number.isFinite(spec) || spec < 0) fail(`${basePath} must be a non-negative finite number`)
    return
  }
  if (!isRecordValue(spec)) fail(`${basePath} must be a non-negative number or a radius expression object`)
  const keys = Object.keys(spec)
  if (keys.length === 0) fail(`${basePath} must not be empty`)
  const hasPx = Object.hasOwn(spec, 'px')
  const hasParam = Object.hasOwn(spec, 'param')
  const combineKey = (!hasPx && !hasParam) ? keys.find((k) => RADIUS_COMBINE_KEYS.has(k)) : undefined
  const formCount = (hasPx ? 1 : 0) + (hasParam ? 1 : 0) + (combineKey ? 1 : 0)
  if (formCount !== 1) fail(`${basePath} must specify exactly one of px, param, max, sum, or prod`)
  if (hasPx) {
    for (const k of keys) {
      if (!RADIUS_PX_KEYS.has(k)) fail(`${basePath}.${k} is not a recognized pixel-radius field`)
    }
    if (typeof spec.px !== 'number' || !Number.isFinite(spec.px) || spec.px < 0) {
      fail(`${basePath}.px must be a non-negative finite number`)
    }
    if (spec.renderScale !== undefined && typeof spec.renderScale !== 'boolean') {
      fail(`${basePath}.renderScale must be a boolean`)
    }
    return
  }
  if (hasParam) {
    for (const k of keys) {
      if (!RADIUS_PARAM_KEYS.has(k)) fail(`${basePath}.${k} is not a recognized parameter-radius field`)
    }
    if (typeof spec.param !== 'string' || !spec.param) fail(`${basePath}.param must be a non-empty parameter name`)
    // A definition that omits `globals` declares no parameters, so a param-named radius has
    // nothing to bind to — the same fail-closed answer as `globals: {}`, where the name is
    // simply absent. Skipping the check when `globals` is undefined let an undeclared
    // parameter name through the two spellings of the same definition.
    if (!isRecordValue(globals) || !Object.hasOwn(globals, spec.param)) {
      fail(`${basePath}.param names '${spec.param}', which is not declared in globals`)
    }
    for (const numKey of ['scale', 'add', 'min', 'max']) {
      if (spec[numKey] !== undefined && (typeof spec[numKey] !== 'number' || !Number.isFinite(spec[numKey]))) {
        fail(`${basePath}.${numKey} must be a finite number`)
      }
    }
    if (typeof spec.min === 'number' && spec.min < 0) fail(`${basePath}.min must be non-negative`)
    if (typeof spec.max === 'number' && spec.max < 0) fail(`${basePath}.max must be non-negative`)
    if (typeof spec.min === 'number' && typeof spec.max === 'number' && spec.min > spec.max) {
      fail(`${basePath}.min (${spec.min}) must not exceed max (${spec.max})`)
    }
    for (const boolKey of ['abs', 'renderScale']) {
      if (spec[boolKey] !== undefined && typeof spec[boolKey] !== 'boolean') {
        fail(`${basePath}.${boolKey} must be a boolean`)
      }
    }
    return
  }
  for (const k of keys) {
    if (k !== combineKey) fail(`${basePath}.${k} is not allowed alongside '${combineKey}'`)
  }
  const items = spec[combineKey]
  if (!Array.isArray(items) || items.length === 0) {
    fail(`${basePath}.${combineKey} must be a non-empty array of radius expressions`)
  }
  for (let i = 0; i < items.length; i += 1) {
    validateSamplingRadius(items[i], globals, fail, `${basePath}.${combineKey}.${i}`, depth + 1)
  }
}

function validateFallbackTilingAndLoop (definition, fail) {
  const { tiling, tilingReason, samplingRadius, loopLevel, globals } = definition
  if (tiling === undefined) {
    if (tilingReason !== undefined) fail('tilingReason requires tiling: "none"')
    if (samplingRadius !== undefined) fail('samplingRadius requires a tiling declaration')
  } else {
    if (typeof tiling !== 'string' || !TILING_MODES.has(tiling)) {
      fail(`tiling must be one of exact, overlap, none`)
    }
    if (tiling === 'exact') {
      if (tilingReason !== undefined) fail('tilingReason is only allowed when tiling is "none"')
      if (samplingRadius !== undefined && samplingRadius !== 0) {
        fail('samplingRadius must be 0 or omitted when tiling is "exact"')
      }
    } else if (tiling === 'overlap') {
      if (tilingReason !== undefined) fail('tilingReason is only allowed when tiling is "none"')
      if (samplingRadius === undefined) fail('samplingRadius is required when tiling is "overlap"')
      validateSamplingRadius(samplingRadius, globals, fail)
    } else if (tiling === 'none') {
      if (typeof tilingReason !== 'string' || !tilingReason.trim()) {
        fail('tilingReason must be a non-empty string when tiling is "none"')
      }
      if (samplingRadius !== undefined) fail('samplingRadius must be omitted when tiling is "none"')
    }
  }
  if (loopLevel !== undefined && (typeof loopLevel !== 'string' || !LOOP_LEVELS.has(loopLevel))) {
    fail('loopLevel must be one of noise, exact')
  }
}

/** Normalize the three lookup keys of one catalog effect, or report why the definition cannot be
 * registered. `ns`/`func` index object trees inside the engine (enum sinks, starter and alias
 * maps), so a prototype-key name or a bare name the DSL cannot spell would write through the
 * prototype chain or claim a lookup no `search <ns>` program can call. */
function effectIdentity (core, ns, eff, func) {
  const identifier = (value) => typeof value === 'string' && value.length > 0 &&
    (typeof core?.isValidIdentifier === 'function'
      ? core.isValidIdentifier(value)
      : /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value))
  if (typeof ns !== 'string' || !identifier(ns)) {
    return { error: `namespace ${String(ns)} must be a DSL identifier` }
  }
  if (RESERVED_KEY_NAMES.has(ns)) return { error: `namespace ${ns} is reserved` }
  for (const [field, value] of [['name', eff], ['func', func]]) {
    if (!identifier(value)) return { error: `${field} ${String(value)} must be a DSL identifier` }
    if (RESERVED_KEY_NAMES.has(value)) return { error: `${field} ${value} is reserved` }
  }
  return { ns, eff, func }
}

function buildOpArgs (core, ns, func, globals, allChoices) {
  // Object.prototype member names must never be stored in the engine's object trees: writing
  // `tree['__proto__'] = {}` reparents instead of adding a key (and then `Object.prototype[nm]`
  // gets the choice), and `tree['constructor']` reads the inherited function instead of an
  // absent entry. A globals entry named after one is therefore dropped rather than leaking as a
  // bindable parameter, and every collected store is null-prototype so nesting cannot escape.
  // `ns` is checked by effectIdentity, so `allChoices[ns]` can no longer land on the prototype.
  const ownStore = (obj, key) => {
    if (!Object.hasOwn(obj, key) || !isRecordValue(obj[key])) obj[key] = Object.create(null)
    return obj[key]
  }
  return Object.entries(globals || {}).flatMap(([key, spec]) => {
    if (PROTO_KEY_NAMES.has(key)) return []
    let enumPath = spec.enum || spec.enumPath
    // `choices` must be a name->value record. A string/array/primitive here is truthy, so the
    // loop below used to enumerate its indices ("0","1",...) into the enum tree as if they were
    // choice names, publishing a malformed enum instead of failing closed (or ignoring it).
    const choices = isRecordValue(spec.choices) ? spec.choices : undefined
    if (choices && !enumPath) {
      enumPath = `${ns}.${func}.${key}`
      allChoices[ns] = isRecordValue(allChoices[ns]) ? allChoices[ns] : Object.create(null)
      const keyChoices = ownStore(ownStore(allChoices[ns], func), key)
      for (const [nm, val] of Object.entries(choices)) {
        if (PROTO_KEY_NAMES.has(nm)) continue
        if (typeof nm === 'string' && nm.endsWith(':')) continue
        keyChoices[nm] = { type: 'Number', value: val }
        const san = core.sanitizeEnumName ? core.sanitizeEnumName(nm) : nm
        if (san && san !== nm) keyChoices[san] = { type: 'Number', value: val }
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
    // The compiler's arg schema reads numeric/randomness hints off the registered op, and the
    // served bundle's own registrar copies them (its globals loop carries `step`, its second
    // path carries `zero`/`randMin`/`randMax`/`randChance`/`randChoices`). Rebuilding the arg
    // without them silently drops the declared increment for every live effect — life's
    // typeCount/matrixSeed lose their integer step, its radii/speeds/friction their fine steps,
    // and pointsRender's zoom its 0.01 — while the graph still compiles, so only the UI/clamp
    // metadata shows the loss.
    for (const metaKey of ['step', 'zero', 'randMin', 'randMax', 'randChance', 'randChoices']) {
      if (spec[metaKey] !== undefined) arg[metaKey] = spec[metaKey]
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
  // A module that exports a primitive or an array has no .globals/.passes; registering it used to
  // reach the lookups under a bare "n"/"s/n" key and only fail later, inside the compiler.
  if (!isRecordValue(instance)) {
    throw new Error(`Effect ${ns}.${eff}: expected an object or Effect class export`)
  }
  const identity = effectIdentity(core, ns, eff, instance.func || eff)
  if (identity.error) throw new Error(`Effect ${ns}.${eff}: ${identity.error}`)
  const func = identity.func
  // `instance` is usually a module-export singleton, so this write is visible to every later
  // reader. It stays a plain, ENUMERABLE data property: callers spread the definition and
  // ship it through JSON, and both must see the registered namespace like any other field.
  // Test isolation must not be bought by making a production field non-enumerable — a
  // comparison that trips over the extra field normalizes it, not the registration path.
  if (!instance.namespace) instance.namespace = ns

  // Validate every global spec and the choice sink BEFORE any registry mutation. buildOpArgs
  // reads spec.enum, so a non-object spec used to crash it with a bare TypeError after the four
  // lookups had already been installed — leaving a half-registered effect that the duplicate-name
  // guard then blocks from ever being retried. The same is true of a non-record `globals` (an
  // array enumerates as args "0","1",…). Failing closed up front keeps the registry
  // all-or-nothing.
  if (instance.globals !== undefined && !isRecordValue(instance.globals)) {
    throw new Error(`Effect ${ns}.${func}: globals must be a parameter record`)
  }
  for (const [key, spec] of Object.entries(instance.globals || {})) {
    if (!isRecordValue(spec)) {
      throw new Error(`Effect ${ns}.${func}: globals.${key} must be a parameter object`)
    }
  }
  // An omitted/!record choice sink also crashes buildOpArgs; default it instead of trusting
  // the caller.
  if (!isRecordValue(allChoices)) allChoices = Object.create(null)

  // Everything that can reject a definition runs before the first registry mutation, so a
  // rejected effect leaves no aliases behind for the duplicate-name guard to trip over.
  const args = buildOpArgs(core, ns, func, instance.globals, allChoices)

  // Registration is all-or-nothing: a throw from the runtime registrar, the starter registry, or
  // the enum merge used to leave the four lookups behind, and the duplicate-name guard then
  // blocked every retry with a half-registered effect. Roll them back on failure, as
  // registerPortableEffect does for user.*.
  // Snapshot the current holders first: a bare name (or a `${ns}/${eff}` alias) may already
  // belong to another effect, and the rollback below must put that one back rather than delete
  // the lookup — a failed registration used to silently unbind a live built-in's bare name.
  const lookupKeys = [func, `${ns}.${func}`, `${ns}/${eff}`, `${ns}.${eff}`]
  const previous = new Map()
  if (typeof core.getEffect === 'function') {
    for (const key of lookupKeys) {
      const holder = core.getEffect(key)
      if (holder !== undefined) previous.set(key, holder)
    }
  }
  try {
    core.registerEffect(func, instance)
    core.registerEffect(`${ns}.${func}`, instance)
    core.registerEffect(`${ns}/${eff}`, instance)
    core.registerEffect(`${ns}.${eff}`, instance)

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

    const passList = normalizePassList(instance.passes)
    // Upstream CanvasRenderer registers a catalog effect as a starter from its manifest
    // flag or by pass inference (registerStarterOpForEffect, isStarterEffect), so a
    // declared starter: false does not stop inference. Only a Portable definition
    // (registerPortableEffect below) may opt out.
    const isStarter = instance.starter === true ||
      !(passList.some((p) =>
        p?.inputs && Object.values(p.inputs).some((v) => PIPELINE_INPUTS.includes(v))))
    if (isStarter && core.registerStarterOps) core.registerStarterOps([`${ns}.${func}`])

    if (instance.enums && core.mergeIntoEnums) await core.mergeIntoEnums(instance.enums)
  } catch (error) {
    // Only touch lookups this registration put there: a bare name may belong to an existing
    // built-in, and the duplicate-name guard may have rejected the first alias outright. Restore
    // whatever the key held before the attempt instead of blanking it.
    try {
      if (core.unregisterEffect && core.getEffect) {
        for (const key of lookupKeys) {
          if (core.getEffect(key) !== instance) continue
          const prior = previous.get(key)
          if (prior === undefined) core.unregisterEffect(key)
          else core.registerEffect(key, prior)
        }
      }
    } catch { /* the original failure is the one worth reporting */ }
    throw error
  }
}

// Merge accumulated choice-enums once, after all effects are registered.
export async function finalizeEnums (core, allChoices) {
  if (core.mergeIntoEnums && isRecordValue(allChoices) && Object.keys(allChoices).length) {
    await core.mergeIntoEnums(allChoices)
  }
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
    validateFallbackTilingAndLoop(definition, fail)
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
  // paramAliases are retired on every Portable definition (upstream CanvasRenderer
  // registerPortableEffect refuses them after normalization).
  if (definition.paramAliases !== undefined) fail('paramAliases is no longer supported')
  for (const field of ['outputTex', 'outputTex3d', 'outputGeo', 'outputXyz', 'outputVel', 'outputRgba']) {
    if (definition[field] !== undefined && !hasSource(definition[field])) fail(`${field} must be a nonempty texture name`)
  }
  if (core.getEffect(`user.${func}`) || core.getEffect(`user/${func}`)) fail(`user.${func} is already registered`)

  const instance = new core.Effect({ ...definition, passes, func, namespace: 'user' })
  instance.shaders = shaders
  for (const field of ['cooperatingGroups', 'tiling', 'tilingReason', 'samplingRadius', 'loopLevel', 'outputTex3d', 'outputGeo']) {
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
    // Starter flagging and enum merging are part of the same registration: if either fails the
    // name must not stay claimed, or the duplicate guard blocks every retry with a stale
    // half-registered effect. They stay inside this block so the rollback below covers them,
    // and enum merging runs first so no starter name outlives a failed merge.
    if (choices && core.mergeIntoEnums) await core.mergeIntoEnums(choices)
    if (instance.starter && core.registerStarterOps) core.registerStarterOps([`user.${func}`])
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
  return effect
}
