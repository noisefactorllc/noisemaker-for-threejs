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

export async function createThreePipeline(graph, { renderer, width = 800, height = 600, presentToScreen = true }) {
  const backend = new ThreeBackend(renderer, { presentToScreen })
  let pipeline = null
  try {
    pipeline = new Pipeline(graph, backend)
    await pipeline.init(width, height)
    return pipeline
  } catch (error) {
    let pipelineDisposed = false
    try {
      if (typeof pipeline?.dispose === 'function') {
        pipeline.dispose()
        pipelineDisposed = true
      }
    } catch (disposeError) {
      console.warn('Failed to dispose the pipeline after pipeline.init failure', disposeError)
    }
    // A completed pipeline dispose already tears the backend down; otherwise
    // (dispose absent or throwing) the backend still owns constructor-allocated
    // resources (geometry, present and media materials, default texture) and
    // must be destroyed here.
    if (!pipelineDisposed) {
      try {
        backend.destroy()
      } catch (destroyError) {
        console.warn('Failed to destroy ThreeBackend after pipeline.init failure', destroyError)
      }
    }
    throw error
  }
}
