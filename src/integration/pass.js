/**
 * NoisemakerPass — run a DSL program as a three.js EffectComposer post-processing pass.
 *
 * Completes the integration trio (NoisemakerCanvas, NoisemakerTexture, NoisemakerPass),
 * all sharing the caller's WebGLRenderer.
 *
 * Two modes, decided by the program:
 *  - Filter:     the program samples the incoming scene. Wire it with the `media` effect
 *                (`media().<effects>.write(o0)`); the composer's readBuffer is bound to
 *                media's external `imageTex` input each frame (auto-detected `*_step_N`).
 *  - Generative: a self-contained program (`noise().bloom().write(o0)`) ignores the scene
 *                and renders over it. No source binding needed.
 *
 * The program runs offscreen (presentToScreen:false) and its result is blitted into the
 * composer's writeBuffer (or the screen when `renderToScreen`).
 */
import { withRendererState } from '../backend/three-backend.js'
import { compileDsl } from '../engine-browser.js'
import { createThreePipeline } from '../runtime/create-three-pipeline.js'
import { sanitizeSize } from '../runtime/sanitize-size.js'

// Implements three's Pass interface by duck-typing (EffectComposer reads
// enabled/needsSwap/clear/renderToScreen and calls setSize/render/dispose — it never
// does `instanceof Pass`). Avoiding the `three/addons` import keeps this resolvable in
// any environment (browser importmap, bundler, Node) with no extra map entry.
export class NoisemakerPass {
  constructor(renderer, opts = {}) {
    this.renderer = renderer
    // three Pass interface fields.
    this.enabled = true
    this.clear = false
    this.renderToScreen = false
    this.width = opts.width ?? 256
    this.height = opts.height ?? 256
    // EffectComposer measures its renderer, which is 0x0 or NaN while hidden; a pass
    // built at that size would allocate a zero/NaN pipeline surface.
    const size = sanitizeSize(this.width, this.height)
    this.width = size.width
    this.height = size.height
    // Seconds for normalized time to advance 0->1 (animated programs). EffectComposer
    // hands each pass deltaTime; we accumulate it. Set `.time` to drive it manually.
    this.loopDuration = opts.loopDuration ?? 4
    this.time = opts.time ?? null
    // Which external input id(s) the scene binds to. null = auto-detect media `*_step_N`.
    this._explicitSourceIds = opts.sourceId ? [opts.sourceId] : null
    this.sourceIds = this._explicitSourceIds ? [...this._explicitSourceIds] : null
    this.pipeline = null
    this.graph = null
    this._lifecycleGeneration = 0
    this._legacyShadersOrigin = opts.legacyShadersOrigin ?? null
    this._legacyShadersProvider = opts.legacyShadersProvider ?? null
    this._legacyEditions = new Map()
    this._elapsed = 0
    this.needsSwap = true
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
      const { width, height } = this
      pipeline = await createThreePipeline(graph, {
        renderer: this.renderer,
        width,
        height,
        presentToScreen: false,
      })
      // EffectComposer can change the size while the replacement initializes.
      if (generation === this._lifecycleGeneration && (width !== this.width || height !== this.height)) {
        pipeline.resize(this.width, this.height)
      }
    } catch (error) {
      if (pipeline) {
        try {
          pipeline.dispose()
        } catch (disposeError) {
          console.warn('Failed to dispose a NoisemakerPass pipeline after resize failure', disposeError)
        }
      }
      if (generation !== this._lifecycleGeneration) return null
      throw error
    }
    if (generation !== this._lifecycleGeneration) {
      try {
        pipeline.dispose()
      } catch (error) {
        console.warn('Failed to dispose a stale NoisemakerPass pipeline', error)
      }
      return null
    }
    const previousPipeline = this.pipeline
    this.graph = graph
    this.sourceIds = this._explicitSourceIds
      ? [...this._explicitSourceIds]
      : NoisemakerPass.detectSourceIds(graph)
    this.pipeline = pipeline
    if (previousPipeline && previousPipeline !== pipeline) {
      try {
        previousPipeline.dispose()
      } catch (error) {
        console.warn('Failed to dispose previous NoisemakerPass pipeline', error)
      }
    }
    return this.graph
  }

  // External-source inputs are wired by the expander as `<externalTexture>_step_<N>`
  // (e.g. media's `imageTex_step_0`) or `<key>_<externalTexture>` for an element with
  // `_id:`, and enumerated in `graph.mediaSteps`. Those are the ids the host binds each frame.
  static detectSourceIds(graph) {
    const ids = new Set()
    // A compiled graph normally carries arrays here, but a partially built or
    // rehydrated graph can carry a non-iterable or a null entry: skip those
    // rather than throwing out of compile() for the whole program.
    const steps = Array.isArray(graph?.mediaSteps) ? graph.mediaSteps : []
    for (const step of steps) {
      if (typeof step?.textureId === 'string' && step.textureId) ids.add(step.textureId)
    }
    const passes = Array.isArray(graph?.passes) ? graph.passes : []
    for (const pass of passes) {
      for (const texId of Object.values(pass?.inputs || {})) {
        if (typeof texId === 'string' && (/_step_\d+$/.test(texId) || /^id_.+_imageTex$/.test(texId))) {
          ids.add(texId)
        }
      }
    }
    return [...ids]
  }

  setSize(width, height) {
    // EffectComposer forwards the renderer size, which is 0x0 while hidden and can be
    // NaN/negative mid-layout. Keep the last valid size so a collapsed composer never
    // resizes the pipeline to zero (NaN uniforms, divide-by-zero aspect, GL errors).
    const size = sanitizeSize(width, height, { width: this.width, height: this.height })
    this.width = size.width
    this.height = size.height
    if (this.pipeline) this.pipeline.resize(size.width, size.height)
  }

  render(renderer, writeBuffer, readBuffer, deltaTime = 0 /* maskActive */) {
    if (!this.pipeline) return
    // Bind the incoming scene as the program's external source(s) — a no-op for
    // generative programs (sourceIds empty).
    if (readBuffer?.texture && this.sourceIds?.length) {
      // EffectComposer can hand over a hidden/0x0 target, and a NaN size would be
      // uploaded as a NaN sampler scale. Bind the surface at a usable size and tell
      // media() the same size, so the scene keeps the right scale on both sides.
      const size = sanitizeSize(readBuffer.width, readBuffer.height, this)
      for (const id of this.sourceIds) {
        this.pipeline.backend.setExternalTexture(id, readBuffer.texture, size.width, size.height)
      }
      // media() fits the image by imageSize; without it media() assumes its default size
      // and shows the scene at the wrong scale.
      this.pipeline.setUniform('imageSize', [size.width, size.height])
    }
    // A NaN/Infinity deltaTime from a paused or stalled composer clock would stick in
    // `_elapsed` and freeze the program at time NaN. Only a finite, forward delta advances it.
    const loopDuration = this.loopDuration
    if (typeof deltaTime === 'number' && Number.isFinite(deltaTime) && deltaTime > 0) {
      // Only finite deltas are added, yet the SUM can still overflow to Infinity at ~1e308,
      // and Infinity + x is Infinity forever: the phase would read 0 for the rest of the
      // pass's life. Even a finite but huge clock (~2^53) loses the increment to rounding
      // and freezes the same way. Only the phase `elapsed % loopDuration` is ever read, so
      // keep the accumulator bounded by the loop it normalizes against and restart at the
      // current delta if the sum still overflows (an unusable duration is never wrapped).
      let next = this._elapsed + deltaTime
      if (loopDuration > 0 && Number.isFinite(loopDuration) && next >= loopDuration) {
        next %= loopDuration
      }
      this._elapsed = Number.isFinite(next) ? next : deltaTime
    }
    // `.time` drives the program manually; a non-number (NaN, a string, an object)
    // falls back to the accumulated clock instead of uploading garbage.
    const manual = typeof this.time === 'number' && Number.isFinite(this.time)
    // A usable loopDuration must still survive the division: a subnormal duration (5e-324)
    // or a clock accumulated past 1e308 makes `_elapsed / loopDuration` Infinity, and
    // `Infinity % 1` is NaN — the same poisoned time uniform the deltaTime guard avoids.
    // Normalize only a finite quotient, else pin to 0.
    const clock = loopDuration > 0 && Number.isFinite(loopDuration)
      ? (this._elapsed / loopDuration) % 1
      : 0
    const t = manual
      ? this.time
      : Number.isFinite(clock) ? clock : 0
    withRendererState(this.renderer, () => {
      this.pipeline.render(t)
      const out = this.pipeline.backend.getPresentedTexture()
      this.pipeline.backend.blitToTarget(out, this.renderToScreen ? null : writeBuffer)
    })
  }

  /** State key for one named resource of a keyed (`_id:`) element, or null. */
  keyOf(elementId, name) {
    const keys = this.pipeline?.graph?.elementKeys
    if (!keys || !Object.hasOwn(keys, elementId)) return null
    const state = keys[elementId]?.state
    // A graph entry without state, or one holding an undefined slot, has no key to report.
    if (!state || !Object.hasOwn(state, name)) return null
    return state[name] ?? null
  }

  /** Own state keys for one compiled step index (`step.temp`), or null. */
  stateKeysOf(stepIndex) {
    const keys = this.pipeline?.graph?.stepStateKeys
    if (!keys || !Object.hasOwn(keys, stepIndex)) return null
    const state = keys[stepIndex]?.state
    return state ? { ...state } : null
  }

  /** Move live state from one key to another in the running pipeline. */
  moveState(fromKey, toKey) {
    return this.pipeline?.moveState?.(fromKey, toKey) ?? false
  }

  dispose() {
    this._lifecycleGeneration++
    const pipeline = this.pipeline
    this.pipeline = null
    // The compiled graph and its detected inputs belong to the pipeline just
    // released: leaving them reachable would report a program the pass can no
    // longer render. sourceIds reverts to the configured default (the explicit
    // sourceId, else null) exactly as a freshly constructed pass reports it.
    this.graph = null
    this.sourceIds = this._explicitSourceIds ? [...this._explicitSourceIds] : null
    pipeline?.dispose?.()
  }
}
