/**
 * NoisemakerTexture — run a DSL program into an offscreen render target exposed as a
 * stable THREE.Texture, for use on materials / scene.background / env sources.
 *
 * Shares the caller's WebGLRenderer (no second GL context, no per-frame CPU upload).
 * Renders the noisemaker pipeline offscreen (presentToScreen:false) and blits the
 * current render surface into a STABLE output target each update, so consumers can set
 * `material.map = nmTex.texture` once and it stays valid across ping-pong frames.
 */
import * as THREE from 'three'
import { withRendererState } from '../backend/three-backend.js'
import { compileDsl } from '../engine-browser.js'
import { createThreePipeline } from '../runtime/create-three-pipeline.js'
import { sanitizeSize } from '../runtime/sanitize-size.js'

export class NoisemakerTexture {
  constructor(renderer, opts = {}) {
    this.renderer = renderer
    // An explicit 0x0 target would read back an empty buffer and a NaN/negative
    // size would poison the pipeline extent; clamp to a usable default instead.
    const size = sanitizeSize(opts.width ?? 256, opts.height ?? 256)
    this.width = size.width
    this.height = size.height
    this.pipeline = null
    this._lifecycleGeneration = 0
    this._legacyShadersOrigin = opts.legacyShadersOrigin ?? null
    this._legacyShadersProvider = opts.legacyShadersProvider ?? null
    this._legacyEditions = new Map()
    // Stable output the pipeline result is blitted into each frame.
    this.outputRT = new THREE.WebGLRenderTarget(this.width, this.height, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      depthBuffer: false,
      stencilBuffer: false,
      magFilter: THREE.LinearFilter,
      minFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      generateMipmaps: false,
    })
    this.outputRT.texture.colorSpace = THREE.NoColorSpace
  }

  async compile(dsl) {
    const generation = ++this._lifecycleGeneration
    let graph
    let pipeline
    try {
      graph = await compileDsl(dsl, {
        legacyShadersOrigin: this._legacyShadersOrigin,
        legacyShadersProvider: this._legacyShadersProvider,
        legacyEditions: this._legacyEditions,
      })
      if (generation !== this._lifecycleGeneration) return null
      pipeline = await createThreePipeline(graph, {
        renderer: this.renderer,
        width: this.width,
        height: this.height,
        presentToScreen: false,
      })
    } catch (error) {
      if (generation !== this._lifecycleGeneration) return null
      throw error
    }
    if (generation !== this._lifecycleGeneration) {
      try {
        pipeline.dispose()
      } catch (error) {
        console.warn('Failed to dispose a stale NoisemakerTexture pipeline', error)
      }
      return null
    }
    const previousPipeline = this.pipeline
    this.pipeline = pipeline
    if (previousPipeline && previousPipeline !== pipeline) {
      try {
        previousPipeline.dispose()
      } catch (error) {
        console.warn('Failed to dispose previous NoisemakerTexture pipeline', error)
      }
    }
    return graph
  }

  /** Advance one frame at normalized time t (0..1) and refresh the output texture. */
  update(t = 0) {
    // Before compile() or after dispose() there is nothing to advance; callers drive
    // update() from an animation loop that outlives the pipeline.
    if (!this.pipeline) return
    // A NaN/Infinity time from a stalled clock would stick in the program's uniforms;
    // a non-number (a string, an object) is not a time at all. Draw at t=0 instead.
    const time = typeof t === 'number' && Number.isFinite(t) ? t : 0
    withRendererState(this.renderer, () => {
      this.pipeline.render(time)
      const src = this.pipeline.backend.getPresentedTexture()
      if (src) this.pipeline.backend.blitToTarget(src, this.outputRT)
    })
  }

  /** Stable THREE.Texture holding the latest frame. */
  get texture() {
    return this.outputRT.texture
  }

  /** Read back the output texture as linear float (for parity verification). */
  readPixels() {
    const gl = this.renderer.getContext()
    const data = new Float32Array(this.width * this.height * 4)
    withRendererState(this.renderer, () => {
      this.renderer.setRenderTarget(this.outputRT)
      gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.FLOAT, data)
    })
    return { width: this.width, height: this.height, data }
  }

  /** State key for one named resource of a keyed (`_id:`) element, or null. */
  keyOf(elementId, name) {
    const keys = this.pipeline?.graph?.elementKeys
    if (!keys || !Object.hasOwn(keys, elementId)) return null
    const state = keys[elementId]?.state
    // An entry without state, or one holding an undefined slot, has no key to report.
    if (!state || typeof state !== 'object' || !Object.hasOwn(state, name)) return null
    return state[name] ?? null
  }

  /** Own state keys for one compiled step index (`step.temp`), or null. */
  stateKeysOf(stepIndex) {
    const keys = this.pipeline?.graph?.stepStateKeys
    if (!keys || !Object.hasOwn(keys, stepIndex)) return null
    const state = keys[stepIndex]?.state
    return state && typeof state === 'object' ? { ...state } : null
  }

  /** Move live state from one key to another in the running pipeline. */
  moveState(fromKey, toKey) {
    return this.pipeline?.moveState?.(fromKey, toKey) ?? false
  }

  dispose() {
    this._lifecycleGeneration++
    const pipeline = this.pipeline
    this.pipeline = null
    let firstError
    try {
      pipeline?.dispose?.()
    } catch (error) {
      firstError = error
    }
    try {
      this.outputRT.dispose()
    } catch (error) {
      if (!firstError) firstError = error
    }
    if (firstError) throw firstError
  }
}
