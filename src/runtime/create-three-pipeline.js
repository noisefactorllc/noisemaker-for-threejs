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

export async function createThreePipeline(graph, { renderer, width = 800, height = 600, presentToScreen = true }) {
  const backend = new ThreeBackend(renderer, { presentToScreen })
  // A 0x0 or non-finite canvas size would allocate zero/NaN render targets and
  // divide by zero for the aspect uniforms; init at a safe size instead.
  const size = sanitizeSize(width, height)
  let pipeline = null
  try {
    pipeline = new Pipeline(graph, backend)
    await pipeline.init(size.width, size.height)
    return pipeline
  } catch (error) {
    try {
      // `dispose` may be async: dropping its promise would surface the cleanup
      // failure as a process-level unhandled rejection instead of a warning,
      // and crashing on a rejected cleanup would replace the init error.
      const cleanup = typeof pipeline?.dispose === 'function' ? pipeline.dispose() : backend.destroy()
      if (cleanup && typeof cleanup.then === 'function') {
        cleanup.then(undefined, (disposeError) => warnCleanupFailure(disposeError))
      }
    } catch (disposeError) {
      warnCleanupFailure(disposeError)
    }
    throw error
  }
}
