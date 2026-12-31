/**
 * Construct a reused Pipeline driven by ThreeBackend.
 *
 * Mirrors the vendored runtime/compiler.js `createPipeline`/`createRuntime` init
 * sequence, but injects ThreeBackend instead of selecting WebGL2/WebGPU. Pipeline
 * does the rest (program compilation, texture/surface allocation) via the backend
 * interface — see runtime/pipeline.js init().
 */
import { Pipeline } from '../engine-browser.js'
import { ThreeBackend } from '../backend/three-backend.js'
import { sanitizeSize } from './sanitize-size.js'

function warnCleanupFailure (disposeError) {
  console.warn('Failed to dispose ThreeBackend after pipeline.init failure', disposeError)
}

/**
 * Read one option as the caller supplied it: an own data property. An inherited
 * value (a polluted Object.prototype, or an options bag built on a prototype) and
 * an accessor are not caller input — a getter can throw or return a different
 * value per read — so the documented default applies. An explicit `undefined`
 * also means "not supplied", matching a destructuring default.
 */
function readOption (options, key, fallback) {
  if (options === null || typeof options !== 'object') return fallback
  const descriptor = Object.getOwnPropertyDescriptor(options, key)
  if (!descriptor || !('value' in descriptor) || descriptor.value === undefined) return fallback
  return descriptor.value
}

/**
 * True when the value exposes a callable `getContext` through a read the guard
 * can make safely. Reading the property is arbitrary caller code: an accessor
 * may throw (or return a different value per read), so a failure here means
 * "not a renderer" and the named TypeError below is what the caller sees.
 */
function hasGetContext (value) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false
  try {
    return typeof value.getContext === 'function'
  } catch {
    return false
  }
}

/**
 * Find the pipeline's cleanup hook by walking its prototype chain descriptors.
 *
 * Reading `pipeline.dispose` would run an accessor (arbitrary code during
 * cleanup), let a shadowing non-callable win, and accept a global pollution of
 * `Object.prototype.dispose` as this instance's hook. The walk stops before
 * `Object.prototype` and takes the first *callable data property*, which is how
 * the engine defines `Pipeline.prototype.dispose`.
 */
function findDispose (pipeline) {
  if (pipeline === null || typeof pipeline !== 'object') return null
  for (let node = pipeline; node !== null && node !== Object.prototype; node = Object.getPrototypeOf(node)) {
    const descriptor = Object.getOwnPropertyDescriptor(node, 'dispose')
    if (descriptor && 'value' in descriptor && typeof descriptor.value === 'function') return descriptor.value
  }
  return null
}

/**
 * Destroy the backend and swallow (but report) a destroy failure so it can never
 * replace the init error being rethrown.
 */
function destroyBackend (backend) {
  try {
    backend.destroy()
  } catch (destroyError) {
    console.warn('Failed to destroy ThreeBackend after pipeline.init failure', destroyError)
  }
}

/**
 * Release the backend directly, but only while the pipeline still owns it.
 * `Pipeline.dispose()` destroys the backend and only afterwards rethrows the
 * lifecycle error it recorded (it nulls `backend` first), so a throw from a real
 * dispose means the GL objects are already released: destroying them again would
 * double-free. `ThreeBackend.destroy()` is not idempotent-safe in that sense.
 */
function releaseOwnedBackend (pipeline, backend) {
  try {
    if (pipeline && pipeline.backend !== backend) return
  } catch {
    // An unreadable `backend` property leaves ownership unknown. Reporting the
    // cleanup failure without a second destroy is safer than double-freeing.
    return
  }
  destroyBackend(backend)
}

/**
 * Clean up a failed init exactly once, preferring the pipeline's own dispose
 * (it knows about lifecycle effects, sinks, and surfaces) over backend.destroy().
 */
function releaseAfterInitFailure (pipeline, backend) {
  const dispose = findDispose(pipeline)
  if (!dispose) {
    // A constructor failure leaves no pipeline to dispose of.
    destroyBackend(backend)
    return
  }
  let cleanup
  try {
    cleanup = dispose.call(pipeline)
  } catch (disposeError) {
    warnCleanupFailure(disposeError)
    releaseOwnedBackend(pipeline, backend)
    return
  }
  // `dispose` may be async: dropping its promise would surface the cleanup
  // failure as a process-level unhandled rejection instead of a warning, and
  // awaiting it here would replace the init error. Reading and calling `then`
  // is itself caller code, so it gets the same treatment as `dispose`: a
  // throwing `then` accessor or `then` call is reported, never allowed to
  // escape and replace the init error. dispose did return, so the backend is
  // not released again here (it may already be releasing asynchronously).
  try {
    if (cleanup && typeof cleanup.then === 'function') {
      cleanup.then(undefined, warnCleanupFailure)
    }
  } catch (thenError) {
    warnCleanupFailure(thenError)
  }
}

export async function createThreePipeline (graph, options) {
  const renderer = readOption(options, 'renderer')
  // Name the option: an omitted options bag used to surface as a bare
  // destructuring TypeError, and a non-renderer only failed later inside the
  // backend as a `getContext` crash. ThreeBackend needs `renderer.getContext()`.
  if (!hasGetContext(renderer)) {
    throw new TypeError('createThreePipeline requires options.renderer to be a Three.js renderer with a getContext() method')
  }
  const backend = new ThreeBackend(renderer, {
    presentToScreen: readOption(options, 'presentToScreen', true),
  })
  // A 0x0 or non-finite canvas size would allocate zero/NaN render targets and
  // divide by zero for the aspect uniforms; init at a safe size instead.
  const size = sanitizeSize(readOption(options, 'width', 800), readOption(options, 'height', 600))
  let pipeline = null
  try {
    pipeline = new Pipeline(graph, backend)
    await pipeline.init(size.width, size.height)
    return pipeline
  } catch (error) {
    releaseAfterInitFailure(pipeline, backend)
    throw error
  }
}
