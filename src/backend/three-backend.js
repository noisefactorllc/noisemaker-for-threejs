/**
 * ThreeBackend — implements the reference `Backend` interface on three.js.
 *
 * This is the ONLY substantial new code in the port. The reused, vendored
 * `Pipeline` drives it: it calls createTexture/compileProgram during init, then
 * per frame beginFrame → executePass×N (with ping-pong surface resolution via
 * `state`) → endFrame → present. We mirror the behavior of the reference
 * runtime/backends/webgl2.js exactly so pixel-parity is automatic.
 *
 * Scope (MVP→Phase3): single-output + blit passes, global-surface ping-pong,
 * uniform/texture binding, float readback. MRT, points/billboards, blend, repeat,
 * 3D/cube, and external media are staged (clearly marked) for later phases.
 */
import * as THREE from 'three'
import { Backend, FrameExportQueue, WebGL2Backend } from '../engine-browser.js'
import {
  formatToType,
  fullscreenTriangle,
  stripVersion,
  parseUniformSizes,
  parseUniformTypes,
  roundDiscreteIntForUpload,
  DEFAULT_VERTEX_SHADER,
} from './three-resources.js'
import { ThreeFrameExportAdapter } from './three-frame-export.js'
import { sanitizeDimension } from '../runtime/sanitize-size.js'

// Parity + integration require pure-linear pixels everywhere: no sRGB decode on
// textures, no encode on output. Disabling ColorManagement globally is the simplest
// guarantee (covers NoisemakerCanvas, NoisemakerTexture, NoisemakerPass).
THREE.ColorManagement.enabled = false

const PRESENT_FRAGMENT = `precision highp float;
in vec2 v_texCoord;
uniform sampler2D tex;
out vec4 fragColor;
void main() { fragColor = texture(tex, v_texCoord); }
`

// Three.js leaves the last texture's unpack settings active. Restore the
// host binding and pixel store directly so its renderer cache stays valid.
function withUnpackState(gl, action) {
  const binding = gl.getParameter(gl.TEXTURE_BINDING_2D)
  const flip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL)
  const premultiply = gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL)
  const alignment = gl.getParameter(gl.UNPACK_ALIGNMENT)
  const conversion = gl.getParameter(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL)
  try {
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4)
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL)
    return action()
  } finally {
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flip)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiply)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, alignment)
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, conversion)
    gl.bindTexture(gl.TEXTURE_2D, binding)
  }
}

function uploadTexture2D(gl, handle, filter, flipY, ...image) {
  withUnpackState(gl, () => {
    gl.bindTexture(gl.TEXTURE_2D, handle)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flipY)
    gl.texImage2D(gl.TEXTURE_2D, 0, ...image)
  })
}

// The pinned media converter draws with raw GL on unit zero. Leave the
// renderer's state cache valid, including separate read and draw targets.
function withMediaState(gl, action) {
  const active = gl.getParameter(gl.ACTIVE_TEXTURE)
  const program = gl.getParameter(gl.CURRENT_PROGRAM)
  const vao = gl.getParameter(gl.VERTEX_ARRAY_BINDING)
  const buffer = gl.getParameter(gl.ARRAY_BUFFER_BINDING)
  const unpack = gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING)
  const draw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)
  const read = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)
  const viewport = gl.getParameter(gl.VIEWPORT)
  const mask = gl.getParameter(gl.COLOR_WRITEMASK)
  const enabled = [gl.BLEND, gl.SCISSOR_TEST, gl.DEPTH_TEST, gl.STENCIL_TEST, gl.CULL_FACE,
    gl.RASTERIZER_DISCARD].filter(cap => gl.isEnabled(cap))
  const layout = [gl.UNPACK_ROW_LENGTH, gl.UNPACK_SKIP_PIXELS, gl.UNPACK_SKIP_ROWS]
    .map(key => [key, gl.getParameter(key)])
  gl.activeTexture(gl.TEXTURE0)
  try {
    const sampler = gl.getParameter(gl.SAMPLER_BINDING)
    try {
      gl.bindSampler(0, null)
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null)
      for (const [key] of layout) gl.pixelStorei(key, 0)
      for (const cap of enabled) gl.disable(cap)
      gl.colorMask(true, true, true, true)
      return withUnpackState(gl, action)
    } finally {
      gl.bindSampler(0, sampler)
    }
  } finally {
    gl.activeTexture(active)
    gl.useProgram(program)
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, unpack)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw)
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read)
    gl.viewport(...viewport)
    gl.colorMask(...mask)
    for (const cap of enabled) gl.enable(cap)
    for (const [key, value] of layout) gl.pixelStorei(key, value)
  }
}

function hexToRgb(hex) {
  let h = hex.slice(1)
  if (h.length === 3 || h.length === 4) {
    h = [...h].map((c) => c + c).join('')
  }
  if (h.length === 8) {
    return [
      parseInt(h.slice(0, 2), 16) / 255,
      parseInt(h.slice(2, 4), 16) / 255,
      parseInt(h.slice(4, 6), 16) / 255,
      parseInt(h.slice(6, 8), 16) / 255,
    ]
  }
  const n = parseInt(h, 16)
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}

function toUniformValue(v) {
  if (typeof v === 'boolean') return v ? 1 : 0
  // Color params may default to hex strings (e.g. matteColor "#000000"); three.js needs
  // an [r,g,b] array. (The reference's raw uniform3fv coerces hex->NaN; we resolve correctly.)
  if (typeof v === 'string' && v[0] === '#') return hexToRgb(v)
  return v // numbers, arrays (three handles vecN/array), THREE.Texture
}

// Coerce a uniform value to the shader's declared component count (comps in 2..4),
// mirroring the reference _setUniform: an array is truncated/zero-padded to length comps,
// a scalar is broadcast to [v,v,...]. This is what makes a `vec3` uniform fed a 4-element
// RGBA color array (`[r,g,b,1]`) upload correctly instead of failing gl.uniform3fv's
// multiple-of-3 length check (→ INVALID_VALUE → uniform stuck at 0/black). No-op for
// correct-length arrays, textures, and scalar→float (comps undefined or 1).
function fitVec(value, comps) {
  if (!comps || comps < 2) return value
  if (Array.isArray(value)) {
    if (value.length === comps) return value
    const out = new Array(comps)
    for (let i = 0; i < comps; i++) out[i] = value[i] ?? 0
    return out
  }
  if (typeof value === 'number') return new Array(comps).fill(value)
  return value
}

// --- std140 uniform-block (UBO) packing — mirrors reference webgl2.js exactly ---
// Effects with a `uniformLayout` (e.g. synth/remap's `layout(std140) uniform
// RemapUniforms { vec4 data[267]; }`) pack named values into vec4 slots. three.js
// only manages a UBO when given a UniformsGroup; the reference packs a flat
// `vec4 data[]` array, so we drive the binding by hand on the GL context three owns.
const UBO_COMPONENT_OFFSET = { x: 0, y: 4, z: 8, w: 12 }

// Stand-in for a pass that declares a uniform block but packs no values, so the
// packers emit their zero-filled block instead of reading `uniforms[name]` off
// undefined. Frozen: nothing may write through it.
const EMPTY_UNIFORMS = Object.freeze(Object.create(null))

// media()'s image input: `imageTex_step_<N>` (unkeyed) or `id_<key>@<op>_imageTex`
// (keyed by `_id:`). media() samples it top row first, the way the reference engine's
// media upload passes it (flipY: false), so an upload to it with no flipY option keeps
// the image upright. Every other upload defaults to flipY.
const MEDIA_INPUT_ID = /^(?:imageTex_step_\d+|id_.+_imageTex)$/

// Scope suffix added by the expander (`_chain_N` or element-id `_id_<key>@<op>`).
const UNSCOPED_STATE_SUFFIX = /(?:_chain_\d+|_id_.+)$/

// Surface tables are plain objects, so `table[name]` also finds inherited Object.prototype
// members (toString, constructor, valueOf, ...). A global surface named after one of those
// would then resolve to a function instead of a render target and misbind feedback/global
// writes, so every lookup goes through these own-property guards (mirrors the reference
// webgl2 `state.writeSurfaces[name]` after `Object.hasOwn` filtering of surface names).
function ownKey (table, key) {
  if (!table || typeof key !== 'string') return undefined
  return Object.hasOwn(table, key) ? table[key] : undefined
}

function ownSurface (surfaces, name) {
  const value = ownKey(surfaces, name)
  return value && typeof value === 'object' ? value : undefined
}

// A THREE.Texture keeps its bottom row first (uv v = 0 at the bottom, as three draws it
// on a mesh). Bound to media()'s input, it is copied top row first once per frame, so
// media() shows it the way three.js draws it.
const MEDIA_TOP_DOWN_FRAGMENT = `precision highp float;
uniform sampler2D tex;
out vec4 fragColor;
void main() {
  ivec2 size = textureSize(tex, 0);
  ivec2 p = ivec2(gl_FragCoord.xy);
  fragColor = texelFetch(tex, ivec2(p.x, size.y - 1 - p.y), 0);
}
`

function normalizePackedUniformLayout(layout) {
  if (Array.isArray(layout)) return layout.filter((item) => item && typeof item === 'object')
  if (!layout || typeof layout !== 'object') return []
  const out = []
  for (const [name, spec] of Object.entries(layout)) {
    if (!spec || typeof spec !== 'object') continue
    out.push({ name, slot: spec.slot, components: spec.components, type: spec.type })
  }
  return out
}

function coerceTypedUniformValue(value, glslType, _name, truncateInt = false) {
  if (!glslType) return value
  if (glslType === 'int' || glslType === 'uint') {
    return roundDiscreteIntForUpload(value, { truncate: truncateInt, unsigned: glslType === 'uint' })
  }
  if (glslType === 'ivec2' || glslType === 'ivec3' || glslType === 'ivec4' ||
      glslType === 'uvec2' || glslType === 'uvec3' || glslType === 'uvec4') {
    const unsigned = glslType.startsWith('u')
    if (Array.isArray(value)) {
      return value.map((item) => roundDiscreteIntForUpload(item, { truncate: truncateInt, unsigned }))
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      return roundDiscreteIntForUpload(value, { truncate: truncateInt, unsigned })
    }
  }
  if (glslType === 'bool') {
    if (typeof value === 'boolean') return value ? 1 : 0
    if (typeof value === 'number') return Math.round(value) ? 1 : 0
  }
  return value
}

function writePackedScalar(view, offset, value, type) {
  if (type === 'int' || type === 'i32') {
    view.setInt32(offset, roundDiscreteIntForUpload(value), true)
  } else if (type === 'uint' || type === 'u32') {
    view.setUint32(offset, roundDiscreteIntForUpload(value, { unsigned: true }), true)
  } else {
    view.setFloat32(offset, value, true)
  }
}

function getPackedUniformLayoutSize(layout) {
  if (layout && !Array.isArray(layout) && layout.type === 'byte' && Array.isArray(layout.layout)) {
    let totalSize = layout.layout.structSize || layout.structSize || 0
    if (!totalSize) {
      for (const entry of layout.layout) {
        if (!entry || typeof entry !== 'object') continue
        if (!Number.isFinite(entry.offset) || !Number.isFinite(entry.size)) continue
        totalSize = Math.max(totalSize, entry.offset + entry.size)
      }
    }
    return Math.max(Math.ceil(totalSize / 16) * 16, 16)
  }
  let maxSlot = 0
  for (const e of normalizePackedUniformLayout(layout)) {
    if (Number.isFinite(e.slot) && e.slot >= 0) maxSlot = Math.max(maxSlot, e.slot)
  }
  return (maxSlot + 1) * 16
}

// Reference _resolveUniformAlias: width/height/channels fall back from resolution.
function resolveUniformAlias(name, uniforms) {
  if (uniforms[name] !== undefined) return uniforms[name]
  if (name === 'width' && uniforms.resolution) return uniforms.resolution[0]
  if (name === 'height' && uniforms.resolution) return uniforms.resolution[1]
  if (name === 'channels') return 4.0
  return undefined
}

// Only synchronous draws and reads belong here. Never hold host state across an await.
export function withRendererState(renderer, action) {
  const target = renderer.getRenderTarget?.() ?? null
  const face = renderer.getActiveCubeFace?.() ?? 0
  const mip = renderer.getActiveMipmapLevel?.() ?? 0
  const xr = renderer.xr
  const enabled = xr?.enabled
  try {
    if (xr) xr.enabled = false
    return action()
  } finally {
    if (xr) xr.enabled = enabled
    renderer.setRenderTarget(target, face, mip)
  }
}

export class ThreeBackend extends Backend {
  constructor(renderer, options = {}) {
    super({})
    this.renderer = renderer
    // Canvas presents the render surface to the screen; Texture/Pass keep it offscreen
    // (presenting would clobber the caller's framebuffer).
    this.presentToScreen = options.presentToScreen !== false
    this.gl = renderer.getContext()
    this.scene = new THREE.Scene()
    this.camera = new THREE.Camera()
    this.geometry = fullscreenTriangle()
    this.mesh = new THREE.Mesh(this.geometry, new THREE.RawShaderMaterial())
    this.mesh.frustumCulled = false // VS writes gl_Position directly; no bounds
    this.scene.add(this.mesh)
    this.presentMaterial = null
    this.presentedTextureId = null
    // Reusable std140 packing buffer (grown on demand) — mirrors reference.
    this._packedUniformBuffer = new ArrayBuffer(512)
    this._packedUniformView = new DataView(this._packedUniformBuffer)
    this._packedUniformBytes = new Uint8Array(this._packedUniformBuffer)
  }

  async init() {
    const gl = this.gl
    const maxDrawBuffers = gl.getParameter(gl.MAX_DRAW_BUFFERS)
    const maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE)
    this.capabilities = {
      ...this.capabilities,
      maxDrawBuffers,
      maxTextureSize,
      maxColorBytesPerSample: this.probeColorBytesPerSample(maxDrawBuffers),
    }
    this.presentMaterial = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: DEFAULT_VERTEX_SHADER,
      fragmentShader: PRESENT_FRAGMENT,
      uniforms: { tex: { value: null } },
      depthTest: false,
      depthWrite: false,
    })
    this.mediaTopDownMaterial = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: DEFAULT_VERTEX_SHADER,
      fragmentShader: MEDIA_TOP_DOWN_FRAGMENT,
      uniforms: { tex: { value: null } },
      depthTest: false,
      depthWrite: false,
    })
    // 1x1 transparent black texture — mirrors the reference webgl2
    // createDefaultTexture. Three.js material uniforms need a THREE texture
    // object, so a DataTexture stands in for the reference's raw GL texture;
    // the sampled value (0,0,0,0) is identical.
    this.defaultTexture = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1)
    this.defaultTexture.minFilter = THREE.NearestFilter
    this.defaultTexture.magFilter = THREE.NearestFilter
    this.defaultTexture.wrapS = THREE.ClampToEdgeWrapping
    this.defaultTexture.wrapT = THREE.ClampToEdgeWrapping
    this.defaultTexture.needsUpdate = true
  }

  /**
   * Measure the usable aggregate MRT color-attachment size. The renderer owns
   * this WebGL context, so probe with the draw binding only and restore every
   * binding touched before returning control to three.js.
   */
  probeColorBytesPerSample(maxDrawBuffers = this.gl.getParameter(this.gl.MAX_DRAW_BUFFERS)) {
    const gl = this.gl
    // A lost/mocked context can report null, NaN, or a non-number here. Comparing
    // `formats.length > maxDrawBuffers` against NaN is false for every combo, which
    // would attempt all of them and report 64 on a device that may only support 1
    // draw buffer. Treat anything not a finite count as zero so only the
    // verified floor survives.
    const drawBufferLimit = Number.isFinite(maxDrawBuffers) ? Math.max(0, Math.floor(maxDrawBuffers)) : 0
    const combos = [
      [64, [gl.RGBA32F, gl.RGBA32F, gl.RGBA32F, gl.RGBA32F]],
      [48, [gl.RGBA32F, gl.RGBA32F, gl.RGBA32F]],
      [40, [gl.RGBA32F, gl.RGBA32F, gl.RGBA16F]],
      [32, [gl.RGBA32F, gl.RGBA16F, gl.RGBA16F]],
    ]
    const previousReadFramebuffer = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)
    const previousDrawFramebuffer = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)
    const previousTexture = gl.getParameter(gl.TEXTURE_BINDING_2D)
    const framebuffer = gl.createFramebuffer()
    let budget = 16
    const drainErrors = () => {
      let error = gl.getError()
      while (error !== gl.NO_ERROR) error = gl.getError()
    }

    if (!framebuffer) {
      drainErrors()
      return budget
    }

    try {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, framebuffer)
      for (const [bytes, formats] of combos) {
        if (formats.length > drawBufferLimit) continue

        const textures = []
        const buffers = []
        let complete = false
        let allocationFailed = false
        try {
          for (let i = 0; i < formats.length; i++) {
            const texture = gl.createTexture()
            if (!texture) {
              allocationFailed = true
              break
            }
            textures.push(texture)
            gl.bindTexture(gl.TEXTURE_2D, texture)
            const internalFormat = formats[i]
            const type = internalFormat === gl.RGBA32F ? gl.FLOAT : gl.HALF_FLOAT
            gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, 2, 2, 0, gl.RGBA, type, null)
            const attachment = gl.COLOR_ATTACHMENT0 + i
            gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, attachment, gl.TEXTURE_2D, texture, 0)
            buffers.push(attachment)
          }
          if (!allocationFailed) {
            gl.drawBuffers(buffers)
            complete = gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE
          }
        } finally {
          for (const attachment of buffers) {
            gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, attachment, gl.TEXTURE_2D, null, 0)
          }
          for (const texture of textures) gl.deleteTexture(texture)
        }

        if (complete) {
          budget = bytes
          break
        }
      }
    } finally {
      gl.deleteFramebuffer(framebuffer)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, previousReadFramebuffer)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, previousDrawFramebuffer)
      gl.bindTexture(gl.TEXTURE_2D, previousTexture)
      drainErrors()
    }

    return budget
  }

  getName() {
    return 'three'
  }

  static isAvailable() {
    return true
  }

  createFrameExportQueue(options = {}) {
    return new FrameExportQueue(new ThreeFrameExportAdapter(this), options)
  }

  // --- texture management ---
  createTexture(id, spec = {}) {
    if (this.textures.has(id)) this.destroyTexture(id)
    // A missing or non-object spec (a caller that measured the surface elsewhere)
    // must not crash on `spec.width`; fall through to the 1x1 default below.
    if (spec === null || typeof spec !== 'object') spec = {}
    // Pipeline sizes come from uniforms/canvas measurements; a 0 or non-finite value
    // would build a 0x0 (or NaN) render target and log2(NaN) mip levels. Allocate 1x1
    // instead of throwing so the frame still runs.
    const width = sanitizeDimension(spec.width | 0)
    const height = sanitizeDimension(spec.height | 0)
    const mipLevels = spec.mipmaps === true ? 1 + Math.floor(Math.log2(Math.max(1, width, height))) : 1
    const rt = new THREE.WebGLRenderTarget(width, height, {
      type: formatToType(spec.format),
      format: THREE.RGBAFormat,
      depthBuffer: false,
      stencilBuffer: false,
      // Reference 2D textures are NEAREST + CLAMP_TO_EDGE (webgl2.js). Parity-critical.
      magFilter: THREE.NearestFilter,
      minFilter: mipLevels > 1 ? THREE.LinearMipmapLinearFilter : THREE.NearestFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      generateMipmaps: false,
    })
    rt.texture.colorSpace = THREE.NoColorSpace
    // Three allocates and disposes one framebuffer per explicit level, including
    // level zero. Keep automatic box filtering off, especially on float targets.
    if (mipLevels > 1) {
      rt.texture.mipmaps = Array.from({ length: mipLevels }, (_, level) => ({
        width: Math.max(1, width >> level), height: Math.max(1, height >> level),
      }))
    }
    const info = { target: rt, texture: rt.texture, width, height, format: spec.format, handle: rt,
      mipLevels, mipmaps: mipLevels > 1 }
    this.textures.set(id, info)
    // Initialize to transparent black, like the reference webgl2 createTexture/createFBO.
    // three.js leaves new RTs uninitialized; state sims (e.g. cellularAutomata) would
    // diverge from garbage initial contents.
    this.clearTargetTransparent(rt)
    return info
  }

  /**
   * Clear a render target to transparent black and leave the renderer's clear
   * color as it was. NoisemakerTexture and NoisemakerPass draw through the
   * caller's renderer, so a clear color left behind would change every later
   * clear that renderer performs. three.js keeps the clear color (and its alpha)
   * on the renderer, so both are saved and restored around the clear; restoring
   * through setClearColor also keeps three's cached GL clear color in step.
   */
  clearTargetTransparent(target) {
    this._withTarget(target, () => this._clearPassColor())
  }

  // Match the portable WebGL2 nearest chain. Only borrow framebuffer bindings;
  // leave Three's active target, texture units and viewport untouched.
  generateMipmaps(ids) {
    const gl = this.gl
    // Only an array names textures; a missing or malformed list is a no-op instead
    // of a TypeError before the first blit.
    if (!Array.isArray(ids)) return
    for (const id of ids) {
      const info = this.textures.get(id)
      if (!info?.mipmaps || !info.target || info.is3D) continue
      const levels = info.texture.mipmaps
      const fbos = this.renderer.properties.get(info.target).__webglFramebuffer
      if (!Array.isArray(fbos) || fbos.length !== info.mipLevels || fbos.some(fbo => !fbo)) {
        throw new Error(`Missing mip framebuffers for ${id}`)
      }
      const read = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)
      const draw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)
      const scissor = gl.isEnabled(gl.SCISSOR_TEST)
      try {
        if (scissor) gl.disable(gl.SCISSOR_TEST)
        for (let i = 1; i < levels.length; i++) {
          const src = levels[i - 1], dst = levels[i]
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbos[i - 1])
          gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbos[i])
          gl.blitFramebuffer(0, 0, src.width, src.height, 0, 0, dst.width, dst.height, gl.COLOR_BUFFER_BIT, gl.NEAREST)
        }
      } finally {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read)
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw)
        if (scissor) gl.enable(gl.SCISSOR_TEST)
      }
    }
  }

  _baseFramebuffer(target) {
    const fbo = this.renderer.properties.get(target).__webglFramebuffer
    return Array.isArray(fbo) ? fbo[0] : fbo
  }

  createTexture3D(id, _spec) {
    // Staged: synth3d/filter3d (Phase 5.5). Throw loudly so it is never silently wrong.
    throw new Error(`ThreeBackend.createTexture3D not yet implemented (${id})`)
  }

  destroyTexture(id) {
    const info = this.textures.get(id)
    if (info?.target) info.target.dispose()
    if (info?.dataTexture) info.dataTexture.dispose()
    if (info?.topDownTarget) info.topDownTarget.dispose()
    // Free a raw GL handle WE created for an HTML/canvas source (updateTextureFromSource);
    // never the caller's bound GPU texture (setExternalTexture) — that's owned elsewhere.
    if (info?.externalGL) this._releaseUpload(info)
    if (info?.target) this._releaseMeshDepth(info.target)
    this.textures.delete(id)
  }

  // A meshRender target's DEPTH_COMPONENT24 renderbuffer lives only as long as its render
  // target. Without this, the pipeline's resize path (destroyTexture → createTexture for
  // every surface) abandons each old FBO's renderbuffer and GPU memory accumulates.
  _releaseMeshDepth(rt) {
    const rec = this._meshDepth?.get(rt)
    if (!rec) return
    this._meshDepth.delete(rt)
    this.gl.deleteRenderbuffer(rec.buffer)
  }

  clearTexture(id) {
    const info = this.textures.get(id)
    if (!info) return
    this.clearTargetTransparent(info.target)
  }

  // --- shader compilation ---
  async compileProgram(id, spec) {
    const source = spec.glsl || spec.source || spec.fragment
    if (!source) throw new Error(`compileProgram: no GLSL source for ${id}`)
    // Match the reference webgl2 injectDefines EXACTLY: prepend precision + defines
    // as `#define KEY value` (stringified, so booleans stay `true`/`false` — GLSL ES
    // `if (X)` needs a bool, not an int). Do NOT use three.js material.defines: it
    // coerces/omits values (false is dropped) and would diverge from the reference.
    // three.js (glslVersion: GLSL3) still prepends `#version 300 es`, giving the
    // reference order: #version, precision, defines, source.
    let definesBlock = 'precision highp float;\nprecision highp int;\n'
    for (const [k, v] of Object.entries(spec.defines || {})) {
      definesBlock += `#define ${k} ${v}\n`
    }
    const fragmentShader = definesBlock + stripVersion(source)
    // A custom vertex stage (points/billboards drawMode) needs the same defines block as
    // the fragment stage — e.g. pointsRender/pointsBillboardRender's per-viewMode deposit
    // clones (reference 0ed489ec) reference VIEW_MODE/BLEND_MODE/BLUR_LAYER from BOTH stages.
    const vertexShader = spec.vertex
      ? definesBlock + stripVersion(spec.vertex)
      : DEFAULT_VERTEX_SHADER
    const material = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader,
      fragmentShader,
      uniforms: {},
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
    })
    const program = {
      material,
      spec,
      uniformSizes: {
        ...(spec.vertex ? parseUniformSizes(spec.vertex) : {}),
        ...parseUniformSizes(source),
      },
      uniformTypes: {
        ...(spec.vertex ? parseUniformTypes(spec.vertex) : {}),
        ...parseUniformTypes(source),
      },
    }
    this.releaseProgram(this.programs.get(id))
    this.programs.set(id, program)
    return program
  }

  /**
   * Delete a compiled program that no graph renders with (upstream
   * WebGL2Backend.releaseProgram). The engine's Pipeline.compilePrograms calls
   * this for programs compiled since a rejected compile began, so a failed
   * candidate never leaves its GPU programs behind.
   * @param {object} program - An entry of this.programs
   */
  releaseProgram(program) {
    if (!program) return
    if (program.uniformBlocks) {
      for (const block of program.uniformBlocks) {
        if (block?.buffer) this.gl?.deleteBuffer?.(block.buffer)
      }
      program.uniformBlocks = null
    }
    program.material?.dispose?.()
  }

  // --- surface name resolution (mirrors webgl2.parseGlobalName) ---
  parseGlobalName(texId) {
    if (typeof texId !== 'string') return null
    if (texId.startsWith('global_')) return texId.replace('global_', '')
    if (texId.startsWith('global') && texId.length > 6) {
      const suffix = texId.slice(6)
      if (/^[A-Z0-9]/.test(suffix)) return suffix.charAt(0).toLowerCase() + suffix.slice(1)
    }
    return null
  }

  resolveInputTexture(texId, state) {
    const globalName = this.parseGlobalName(texId)
    if (globalName) {
      const scoped = this.textures.get(texId)
      if (scoped) return scoped.texture
      // Externally-uploaded surfaces (mesh data) register under the UNSCOPED id, but the
      // expander hands passes chain- or element-id-scoped ids (e.g.
      // global_mesh0_positions_chain_0 or global_mesh0_positions_id_...@render.meshLoader).
      // Strip the scope suffix to find them (mirrors the reference webgl2 lookup).
      const unscoped = texId.replace(UNSCOPED_STATE_SUFFIX, '')
      if (unscoped !== texId) {
        const u = this.textures.get(unscoped)
        if (u) return u.texture
      }
      const surf = ownSurface(state?.surfaces, globalName)
      if (surf) return surf.texture
      return null
    }
    const info = this.textures.get(texId)
    if (info?.mediaTopDown && info.topDownTarget) return info.topDownTarget.texture
    return info?.texture ?? null
  }

  resolveOutputTarget(pass, state) {
    let outputId = pass.outputs?.color ?? Object.values(pass.outputs || {})[0]
    const globalName = this.parseGlobalName(outputId)
    if (globalName) {
      const remap = ownKey(state?.writeSurfaces, globalName)
      if (remap) outputId = remap
    }
    return this.textures.get(outputId)?.target ?? null
  }

  setUniform(material, name, value, sizes, types, truncateInt = false) {
    let u = material.uniforms[name]
    if (!u) {
      u = { value: null }
      material.uniforms[name] = u
    }
    const fitted = fitVec(toUniformValue(value), sizes?.[name])
    u.value = coerceTypedUniformValue(fitted, types?.[name], name, truncateInt)
  }

  // --- std140 uniform blocks (UBO) ---

  // Extract the raw GL program three compiled for this material (version-tolerant).
  getGLProgram(material) {
    const props = this.renderer.properties.get(material)
    let wrapper = props?.currentProgram
    if (!wrapper && props?.programs?.size) wrapper = props.programs.values().next().value
    return wrapper?.program ?? null
  }

  // Create + bind a GL buffer for each uniform block (once per program). Mirrors
  // reference extractUniformBlocks; sizes to max(declared, packed-layout) bytes.
  extractUniformBlocks(glProgram, spec) {
    const gl = this.gl
    const blocks = []
    const count = gl.getProgramParameter(glProgram, gl.ACTIVE_UNIFORM_BLOCKS)
    if (!count || !spec.uniformLayout) return blocks
    const layoutSize = getPackedUniformLayoutSize(spec.uniformLayout)
    for (let i = 0; i < count; i++) {
      const name = gl.getActiveUniformBlockName(glProgram, i)
      if (!name) continue
      const declaredSize = gl.getActiveUniformBlockParameter(glProgram, i, gl.UNIFORM_BLOCK_DATA_SIZE)
      const size = Math.max(declaredSize || 0, layoutSize)
      const bindingPoint = blocks.length // per-program; rebound before each draw
      const buffer = gl.createBuffer()
      gl.bindBuffer(gl.UNIFORM_BUFFER, buffer)
      gl.bufferData(gl.UNIFORM_BUFFER, size, gl.DYNAMIC_DRAW)
      gl.bindBuffer(gl.UNIFORM_BUFFER, null)
      gl.uniformBlockBinding(glProgram, i, bindingPoint)
      blocks.push({ name, index: i, bindingPoint, buffer, size, layout: spec.uniformLayout })
    }
    return blocks
  }

  // Compile the program (so its blocks are queryable) and set up its UBOs once.
  ensureUniformBlocks(prog, material) {
    if (prog.uniformBlocks) return // already attempted (may be [])
    this.mesh.material = material
    this.renderer.compile(this.scene, this.camera)
    const glProgram = this.getGLProgram(material)
    prog.uniformBlocks = glProgram ? this.extractUniformBlocks(glProgram, prog.spec) : []
  }

  // Extract the declared sampler2D uniforms from the compiled GL program (once
  // per program), mirroring the reference webgl2 extractUniforms. bindMaterial
  // binds the default texture to samplers the pass lists no input for.
  ensureSamplers(prog, material) {
    if (prog.samplers) return prog.samplers
    this.mesh.material = material
    this.renderer.compile(this.scene, this.camera)
    const glProgram = this.getGLProgram(material)
    const samplers = []
    if (glProgram) {
      const gl = this.gl
      const count = gl.getProgramParameter(glProgram, gl.ACTIVE_UNIFORMS)
      for (let i = 0; i < count; i++) {
        const info = gl.getActiveUniform(glProgram, i)
        if (info.type === gl.SAMPLER_2D && info.size === 1 && !info.name.endsWith(']')) {
          samplers.push(info.name)
        }
      }
    }
    prog.samplers = samplers
    return samplers
  }

  // Pack `merged` into std140 slots (or byte offsets) and upload + bind each block (every draw).
  packUniformsWithLayout(uniforms, layout, minSize = 0) {
    // A pass with no uniforms (an empty/generated pass) must still produce a
    // zero-filled block of the declared size instead of throwing on lookup.
    uniforms = uniforms ?? EMPTY_UNIFORMS
    if (layout && !Array.isArray(layout) && layout.type === 'byte' && Array.isArray(layout.layout)) {
      return this.packUniformsWithByteLayout(uniforms, layout.layout, minSize, layout.structSize || 0)
    }
    const layoutArray = normalizePackedUniformLayout(layout)
    let maxSlot = 0
    for (const e of layoutArray) {
      if (Number.isFinite(e.slot) && e.slot >= 0) maxSlot = Math.max(maxSlot, e.slot)
    }
    const bufferSize = Math.max(minSize, (maxSlot + 1) * 16)
    if (bufferSize > this._packedUniformBuffer.byteLength) {
      this._packedUniformBuffer = new ArrayBuffer(bufferSize)
      this._packedUniformView = new DataView(this._packedUniformBuffer)
      this._packedUniformBytes = new Uint8Array(this._packedUniformBuffer)
    }
    const view = this._packedUniformView
    this._packedUniformBytes.fill(0, 0, bufferSize)
    for (const entry of layoutArray) {
      if (!Number.isFinite(entry.slot) || entry.slot < 0 || typeof entry.components !== 'string') continue
      let value = resolveUniformAlias(entry.name, uniforms)
      if (value === undefined || value === null) continue
      value = toUniformValue(value) // hex color -> [r,g,b], bool -> 0/1
      const slotOffset = entry.slot * 16
      const comps = entry.components
      const isArrayLike = Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView))
      if (comps.length === 1) {
        const offset = slotOffset + UBO_COMPONENT_OFFSET[comps]
        if (typeof value === 'number') writePackedScalar(view, offset, value, entry.type, entry.name)
      } else {
        const base = slotOffset + UBO_COMPONENT_OFFSET[comps[0]]
        if (isArrayLike) {
          for (let i = 0; i < Math.min(value.length, comps.length); i++) {
            writePackedScalar(view, base + i * 4, value[i], entry.type, entry.name)
          }
        } else if (typeof value === 'number') {
          writePackedScalar(view, base, value, entry.type, entry.name)
        }
      }
    }
    return this._packedUniformBytes.subarray(0, bufferSize)
  }

  // Byte-offset std140 UBO packing — mirrors reference WebGL2Backend.packUniformsWithByteLayout.
  packUniformsWithByteLayout(uniforms, layout, minSize = 0, structSize = 0) {
    uniforms = uniforms ?? EMPTY_UNIFORMS
    if (!Array.isArray(layout)) {
      const bufferSize = Math.max(minSize, 16)
      if (bufferSize > this._packedUniformBuffer.byteLength) {
        this._packedUniformBuffer = new ArrayBuffer(bufferSize)
        this._packedUniformView = new DataView(this._packedUniformBuffer)
        this._packedUniformBytes = new Uint8Array(this._packedUniformBuffer)
      }
      this._packedUniformBytes.fill(0, 0, bufferSize)
      return this._packedUniformBytes.subarray(0, bufferSize)
    }

    let totalSize = layout.structSize || structSize || 0
    if (!totalSize) {
      for (const entry of layout) {
        if (!entry || typeof entry !== 'object') continue
        if (!Number.isFinite(entry.offset) || !Number.isFinite(entry.size)) continue
        totalSize = Math.max(totalSize, entry.offset + entry.size)
      }
    }

    const bufferSize = Math.max(minSize, Math.ceil(totalSize / 16) * 16, 16)
    if (bufferSize > this._packedUniformBuffer.byteLength) {
      this._packedUniformBuffer = new ArrayBuffer(bufferSize)
      this._packedUniformView = new DataView(this._packedUniformBuffer)
      this._packedUniformBytes = new Uint8Array(this._packedUniformBuffer)
    }

    const bytes = this._packedUniformBytes
    const view = this._packedUniformView
    bytes.fill(0, 0, bufferSize)

    for (const entry of layout) {
      if (!entry || typeof entry !== 'object') continue
      let value = resolveUniformAlias(entry.name, uniforms)
      if (value === undefined || value === null) continue
      if (typeof value === 'string' && value[0] === '#') value = hexToRgb(value)

      const { offset, type } = entry
      if (!Number.isFinite(offset) || offset < 0) continue
      const isMat3 = type === 'mat3' || type === 'mat3x3' || type === 'mat3x3f' || type === 'mat3x3<f32>'
      const components = Number.isInteger(entry.components) && entry.components > 0
        ? entry.components
        : (type === 'vec2' || type === 'vec2f' || type === 'vec2i' || type === 'vec2u' || type === 'ivec2' || type === 'uvec2'
            ? 2
            : type === 'vec3' || type === 'vec3f' || type === 'vec3i' || type === 'vec3u' || type === 'ivec3' || type === 'uvec3'
              ? 3
              : type === 'vec4' || type === 'vec4f' || type === 'vec4i' || type === 'vec4u' || type === 'ivec4' || type === 'uvec4' || type === 'mat2' || type === 'mat2x2' || type === 'mat2x2f'
                ? 4
                : isMat3
                  ? 12
                  : type === 'mat4' || type === 'mat4x4' || type === 'mat4x4f' || type === 'mat4x4<f32>'
                    ? 16
                    : Math.max(1, Math.floor((entry.size || 4) / 4)))
      const isInt = type === 'int' || type === 'i32' || type === 'ivec2' || type === 'ivec3' || type === 'ivec4' || type === 'vec2i' || type === 'vec3i' || type === 'vec4i'
      const isUint = type === 'uint' || type === 'u32' || type === 'uvec2' || type === 'uvec3' || type === 'uvec4' || type === 'vec2u' || type === 'vec3u' || type === 'vec4u'
      const isArrayLike = Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView))

      if (components === 1) {
        if (typeof value === 'boolean') {
          if (isInt) view.setInt32(offset, value ? 1 : 0, true)
          else if (isUint) view.setUint32(offset, value ? 1 : 0, true)
          else view.setFloat32(offset, value ? 1.0 : 0.0, true)
        } else if (typeof value === 'number') {
          if (isInt) view.setInt32(offset, Math.round(value), true)
          else if (isUint) view.setUint32(offset, Math.round(value), true)
          else view.setFloat32(offset, value, true)
        }
      } else if (isMat3 && isArrayLike && value.length <= 9) {
        for (let col = 0; col < 3; col++) {
          for (let row = 0; row < 3; row++) {
            const idx = col * 3 + row
            if (idx >= value.length) break
            view.setFloat32(offset + col * 16 + row * 4, value[idx], true)
          }
        }
      } else if (isArrayLike) {
        for (let i = 0; i < Math.min(value.length, components); i++) {
          const compOffset = offset + i * 4
          if (isInt) view.setInt32(compOffset, Math.round(value[i]), true)
          else if (isUint) view.setUint32(compOffset, Math.round(value[i]), true)
          else view.setFloat32(compOffset, value[i], true)
        }
      } else if (typeof value === 'boolean') {
        if (isInt) view.setInt32(offset, value ? 1 : 0, true)
        else if (isUint) view.setUint32(offset, value ? 1 : 0, true)
        else view.setFloat32(offset, value ? 1.0 : 0.0, true)
      } else if (typeof value === 'number') {
        if (isInt) view.setInt32(offset, Math.round(value), true)
        else if (isUint) view.setUint32(offset, Math.round(value), true)
        else view.setFloat32(offset, value, true)
      }
    }

    return bytes.subarray(0, bufferSize)
  }

  updateUniformBlocks(prog, merged) {
    const gl = this.gl
    for (const block of prog.uniformBlocks) {
      const data = this.packUniformsWithLayout(merged, block.layout, block.size)
      gl.bindBuffer(gl.UNIFORM_BUFFER, block.buffer)
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, data)
      gl.bindBufferBase(gl.UNIFORM_BUFFER, block.bindingPoint, block.buffer)
    }
    gl.bindBuffer(gl.UNIFORM_BUFFER, null)
  }

  // Indexed bindings must stay live through the draw. Both bindBufferBase and
  // bindBufferRange also change the generic binding, so restore it last.
  withUniformBlocks(pass, state, material, draw) {
    const prog = this.programs.get(pass.program)
    if (!prog?.spec?.uniformLayout) return draw()
    const gl = this.gl
    const previous = gl.getParameter(gl.UNIFORM_BUFFER_BINDING)
    const saved = []
    try {
      this.ensureUniformBlocks(prog, material)
      for (const { bindingPoint } of prog.uniformBlocks) {
        const buffer = gl.getIndexedParameter(gl.UNIFORM_BUFFER_BINDING, bindingPoint)
        const size = buffer ? gl.getIndexedParameter(gl.UNIFORM_BUFFER_SIZE, bindingPoint) : 0
        const offset = size ? gl.getIndexedParameter(gl.UNIFORM_BUFFER_START, bindingPoint) : 0
        saved.push({ bindingPoint, buffer, size, offset })
      }
      if (saved.length) this.updateUniformBlocks(prog, { ...state.globalUniforms, ...pass.uniforms })
      return draw()
    } finally {
      for (const { bindingPoint, buffer, size, offset } of saved) {
        if (size) gl.bindBufferRange(gl.UNIFORM_BUFFER, bindingPoint, buffer, offset, size)
        else gl.bindBufferBase(gl.UNIFORM_BUFFER, bindingPoint, buffer)
      }
      gl.bindBuffer(gl.UNIFORM_BUFFER, previous)
    }
  }

  _withTarget(target, action) {
    return withRendererState(this.renderer, () => {
      this.renderer.setRenderTarget(target)
      return action()
    })
  }

  // Scope autoClear to the draw. A failed pass may never reach endFrame.
  _renderScene(scene) {
    const renderer = this.renderer
    const autoClear = renderer.autoClear
    try {
      renderer.autoClear = false
      renderer.render(scene, this.camera)
    } finally {
      renderer.autoClear = autoClear
    }
  }

  // --- frame ---
  beginFrame(_state) {
    for (const info of this.textures.values()) {
      if (info.mediaTopDown) this._copyMediaTopDown(info)
    }
  }

  // Copy a bound THREE.Texture into media()'s top-row-first layout (see
  // MEDIA_TOP_DOWN_FRAGMENT). Runs every frame, so a live texture stays current.
  // The copy is sized from the texture itself at copy time, so a caller's width and
  // height, or an image that arrives after the bind, cannot misplace its rows.
  _copyMediaTopDown(info) {
    const image = info.texture?.image
    const w = image?.videoWidth || image?.naturalWidth || image?.displayWidth || image?.width || info.width
    const h = image?.videoHeight || image?.naturalHeight || image?.displayHeight || image?.height || info.height
    if (!info.texture || !this.mediaTopDownMaterial || !w || !h) return
    if (!info.topDownTarget) {
      info.topDownTarget = new THREE.WebGLRenderTarget(w, h, {
        type: THREE.HalfFloatType,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        depthBuffer: false,
      })
    } else if (info.topDownTarget.width !== w || info.topDownTarget.height !== h) {
      info.topDownTarget.setSize(w, h)
    }
    this.mediaTopDownMaterial.uniforms.tex.value = info.texture
    this.mesh.material = this.mediaTopDownMaterial
    this._withTarget(info.topDownTarget, () => this._renderScene(this.scene))
  }

  endFrame() {}

  waitForIdle() {
    return WebGL2Backend.prototype.waitForIdle.call(this)
  }

  // Bind globals, pass uniforms (override), input textures, and blend state onto a
  // pass's material. Shared by all draw paths (single / MRT / points).
  bindMaterial(pass, state) {
    const prog = this.programs.get(pass.program)
    if (!prog) throw new Error(`ThreeBackend: program not found: ${pass.program} (pass ${pass.id})`)
    const material = prog.material
    const sizes = prog.uniformSizes
    const types = prog.uniformTypes
    const legacy1x = Boolean(state?.graph?.shaders)
    if (state.globalUniforms) {
      for (const [k, v] of Object.entries(state.globalUniforms)) this.setUniform(material, k, v, sizes, types, legacy1x)
    }
    if (pass.uniforms) {
      for (const [k, v] of Object.entries(pass.uniforms)) {
        const truncateInt = legacy1x && !pass.uniformSpecs?.[k]?.legacyRound
        this.setUniform(material, k, v, sizes, types, truncateInt)
      }
    }
    if (pass.inputs) {
      for (const [samplerName, texId] of Object.entries(pass.inputs)) {
        this.setUniform(material, samplerName, this.resolveInputTexture(texId, state) ?? this.defaultTexture ?? null)
      }
    }
    // A declared sampler that the pass lists no input for gets the default
    // texture (transparent black), as WebGPU binds its dummy texture. Left
    // alone it would keep unit 0 and sample the first input instead.
    const inputs = pass.inputs || {}
    for (const name of this.ensureSamplers(prog, material)) {
      if (name in inputs) continue
      this.setUniform(material, name, this.defaultTexture)
    }
    // Blend state for deposit/accumulation passes. `blend: true` (or any non-array truthy)
    // is additive gl.blendFunc(ONE,ONE) — the bare deposit. `blend: ['SRC','DST']` is a
    // per-pass custom blend func (e.g. pointsBillboardRender's alpha deposit_alpha pass uses
    // ['ONE','ONE_MINUS_SRC_ALPHA']); mirror the reference webgl2 resolveBlendFactor mapping.
    if (pass.blend) {
      material.blending = THREE.CustomBlending
      material.blendEquation = THREE.AddEquation
      if (Array.isArray(pass.blend)) {
        material.blendSrc = this._blendFactor(pass.blend[0])
        material.blendDst = this._blendFactor(pass.blend[1])
      } else {
        material.blendSrc = THREE.OneFactor
        material.blendDst = THREE.OneFactor
      }
      material.transparent = true
    } else if (material.blending !== THREE.NoBlending) {
      material.blending = THREE.NoBlending
      material.transparent = false
    }
    return material
  }

  // Map a reference blend-factor name (e.g. 'ONE', 'ONE_MINUS_SRC_ALPHA') to a THREE factor.
  _blendFactor(name) {
    if (name === 0) return THREE.ZeroFactor
    switch (String(name).toLowerCase()) {
      case 'zero': return THREE.ZeroFactor
      case 'one': return THREE.OneFactor
      case 'src': case 'src-color': case 'src_color': return THREE.SrcColorFactor
      case 'one-minus-src': case 'one_minus_src_color': return THREE.OneMinusSrcColorFactor
      case 'dst': case 'dst-color': case 'dst_color': return THREE.DstColorFactor
      case 'one-minus-dst': case 'one_minus_dst_color': return THREE.OneMinusDstColorFactor
      case 'src-alpha': case 'src_alpha': return THREE.SrcAlphaFactor
      case 'one-minus-src-alpha': case 'one_minus_src_alpha': return THREE.OneMinusSrcAlphaFactor
      case 'dst-alpha': case 'dst_alpha': return THREE.DstAlphaFactor
      case 'one-minus-dst-alpha': case 'one_minus_dst_alpha': return THREE.OneMinusDstAlphaFactor
      default: return THREE.OneFactor
    }
  }

  // Apply an authored pass viewport (pipeline-resolved numbers take precedence) through
  // three's WebGLState cache when available so subsequent setRenderTarget calls restore
  // the full target viewport without pixelRatio distortion.
  _applyPassViewport(pass) {
    const vp = pass.viewportResolved || pass.viewport
    if (!vp) return
    if (this.renderer.state?.viewport) {
      ;(this._passViewport ||= new THREE.Vector4()).set(vp.x, vp.y, vp.w, vp.h)
      this.renderer.state.viewport(this._passViewport)
    } else if (typeof this.gl?.viewport === 'function') {
      this.gl.viewport(vp.x, vp.y, vp.w, vp.h)
    } else if (typeof this.renderer.setViewport === 'function') {
      this.renderer.setViewport(vp.x, vp.y, vp.w, vp.h)
    }
  }

  // Clear bound color attachments to transparent black (0, 0, 0, 0), restoring the
  // caller's renderer clear color/alpha when getters are available.
  _clearPassColor() {
    const hasClearGetters =
      typeof this.renderer.getClearColor === 'function' &&
      typeof this.renderer.getClearAlpha === 'function'
    let prevColor = null
    let prevAlpha = 1
    if (hasClearGetters) {
      prevColor = (this._savedClearColor ||= new THREE.Color())
      this.renderer.getClearColor(prevColor)
      prevAlpha = this.renderer.getClearAlpha()
    }
    try {
      this.renderer.setClearColor(0x000000, 0)
      this.renderer.clear(true, false, false)
    } finally {
      if (hasClearGetters) this.renderer.setClearColor(prevColor, prevAlpha)
    }
  }

  executePass(pass, state) {
    if (pass.storageTextures || (pass.outputs && pass.outputs.outputBuffer)) {
      pass = WebGL2Backend.prototype.convertComputeToRender.call(this, pass)
    }
    const outputKeys = Object.keys(pass.outputs || {})
    const isMRT = pass.drawBuffers > 1 || outputKeys.length > 1
    const material = this.bindMaterial(pass, state)
    return this.withUniformBlocks(pass, state, material, () => {
      if (isMRT) return this.executeMRT(pass, state, outputKeys, material)
      if (pass.drawMode === 'points' || pass.drawMode === 'billboards') {
        return this.executePoints(pass, state, material)
      }
      if (pass.drawMode === 'triangles') {
        return this.executeTriangles(pass, state, material)
      }

      this.mesh.material = material
      this._withTarget(this.resolveOutputTarget(pass, state), () => {
        this._applyPassViewport(pass)
        if (pass.clear) this._clearPassColor()
        this._renderScene(this.scene)
      })
    })
  }

  // Resolve an output id (handling global-surface write resolution) to its texture info.
  resolveOutputInfo(outputId, state) {
    const globalName = this.parseGlobalName(outputId)
    if (globalName) {
      const remap = ownKey(state?.writeSurfaces, globalName)
      if (remap) outputId = remap
    }
    return this.textures.get(outputId)
  }

  // Cached host count:N WebGLRenderTarget (three owns its FBO + sets drawBuffers[0..N-1]).
  // One host per attachment count: when the surface size changes (pipeline resize) the
  // out-of-size host is disposed rather than accumulated in a size-keyed map.
  getMRTHost(n, w, h) {
    let host = (this._mrtHosts ||= new Map()).get(n)
    if (!host) {
      host = new THREE.WebGLRenderTarget(w, h, { count: n, depthBuffer: false, stencilBuffer: false })
      this._mrtHosts.set(n, host)
    } else if (host.width !== w || host.height !== h) {
      host.dispose()
      host = new THREE.WebGLRenderTarget(w, h, { count: n, depthBuffer: false, stencilBuffer: false })
      this._mrtHosts.set(n, host)
    }
    return host
  }

  /**
   * Mixed-format MRT: three.js WebGLRenderTarget{count:N} forces one format for all
   * attachments, but agent state mixes formats (rgba32f xyz/vel + rgba8 rgba). So we
   * drive a host count:N RT (for three's FBO + drawBuffers[0..N-1] + viewport), then
   * re-attach OUR separate per-format textures to that FBO before rendering.
   */
  executeMRT(pass, state, outputKeys, material) {
    const gl = this.gl
    const outInfos = outputKeys.map((k) => this.resolveOutputInfo(pass.outputs[k], state))
    if (outInfos.some((i) => !i)) throw new Error(`ThreeBackend MRT: missing output texture (pass ${pass.id})`)
    const n = outInfos.length
    const { width: w, height: h } = outInfos[0]
    const host = this.getMRTHost(n, w, h)

    this.mesh.material = material
    this._withTarget(host, () => {
      const fbo = this.renderer.properties.get(host).__webglFramebuffer
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      for (let i = 0; i < n; i++) {
        const glTex = this.renderer.properties.get(outInfos[i].texture).__webglTexture
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, glTex, 0)
      }
      this._applyPassViewport(pass)
      if (pass.clear) this._clearPassColor()
      this._renderScene(this.scene) // writes to our re-attached textures
    })
  }

  // Points / billboards draw: agents scatter to an accumulation target. The VS reads
  // agent-state textures by gl_VertexID and sets gl_Position + gl_PointSize.
  executePoints(pass, state, material) {
    const count = this.resolvePointCount(pass, state)
    const verts = pass.drawMode === 'billboards' ? count * 6 : count
    let geo = this._pointGeoCache?.get(verts)
    if (!geo) {
      geo = new THREE.BufferGeometry()
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts * 3), 3))
      geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6)
      ;(this._pointGeoCache ||= new Map()).set(verts, geo)
    }
    const drawObj =
      pass.drawMode === 'billboards'
        ? (this._billboardMesh ||= new THREE.Mesh(geo, material))
        : (this._points ||= new THREE.Points(geo, material))
    drawObj.geometry = geo
    drawObj.material = material
    drawObj.frustumCulled = false
    const scene = (this._drawScene ||= new THREE.Scene())
    scene.clear()
    scene.add(drawObj)
    this._withTarget(this.resolveOutputTarget(pass, state), () => {
      this._applyPassViewport(pass)
      if (pass.clear) this._clearPassColor()
      this._renderScene(scene)
    })
  }

  resolvePointCount(pass, state) {
    let count = pass.count ?? 1000
    if (count === 'auto' || count === 'screen' || count === 'input') {
      let refTex = null
      if (count === 'input' && pass.inputs) {
        const stateInputId = pass.inputs.xyzTex || pass.inputs.inputTex
        if (stateInputId) {
          const g = this.parseGlobalName(stateInputId)
          refTex = g ? (ownSurface(state?.surfaces, g) || this.textures.get(stateInputId)) : this.textures.get(stateInputId)
        }
      } else {
        const outId = pass.outputs?.color ?? Object.values(pass.outputs || {})[0]
        refTex = this.resolveOutputInfo(outId, state)
      }
      const sw = state.screenWidth || this.renderer.getContext().drawingBufferWidth
      const sh = state.screenHeight || this.renderer.getContext().drawingBufferHeight
      count = refTex?.width && refTex?.height ? refTex.width * refTex.height : sw * sh
    }
    return count | 0
  }

  present(textureId) {
    this.presentedTextureId = textureId
    if (!this.presentToScreen) return // offscreen mode (Texture/Pass): expose RT, don't blit
    const info = this.textures.get(textureId)
    if (!info || !this.presentMaterial) return
    // On-screen blit for live use (NOT on the parity path; readback reads the RT).
    this.presentMaterial.uniforms.tex.value = info.texture
    this.mesh.material = this.presentMaterial
    this._withTarget(null, () => this._renderScene(this.scene))
  }

  /** The texture last presented by the pipeline (current render-surface read buffer). */
  getPresentedTexture() {
    return this.textures.get(this.presentedTextureId)?.texture ?? null
  }

  /** Copy a source texture into an arbitrary render target (for NoisemakerTexture's stable output). */
  blitToTarget(srcTexture, dstTarget) {
    if (!srcTexture || !this.presentMaterial) return
    this.presentMaterial.uniforms.tex.value = srcTexture
    this.mesh.material = this.presentMaterial
    this._withTarget(dstTarget, () => this._renderScene(this.scene))
  }

  /**
   * Read back a render-surface texture as LINEAR FLOAT, matching the golden's
   * gl.readPixels(RGBA, FLOAT) on the o0 surface (parity/timeseries.mjs). Returns a
   * bottom-up Float32Array; the harness quantizes round(v*255) and flips to top-down,
   * identical to the golden encoder.
   */
  readPixels(textureId) {
    const id = textureId ?? this.presentedTextureId
    const info = this.textures.get(id)
    if (!info) throw new Error(`readPixels: no texture ${id}`)
    const { target, width, height } = info
    const gl = this.gl
    const buf = new Float32Array(width * height * 4)
    this._withTarget(target, () => gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, buf))
    return { width, height, data: buf }
  }

  // --- staged (later phases) ---
  copyTexture(srcId, dstId) {
    const src = this.textures.get(srcId)
    const dst = this.textures.get(dstId)
    if (!src || !dst || !this.presentMaterial) return
    this.presentMaterial.uniforms.tex.value = src.texture
    this.mesh.material = this.presentMaterial
    this._withTarget(dst.target, () => this._renderScene(this.scene))
  }

  // Move a texture record to a new key (mirrors reference webgl2.moveTexture),
  // updating media top-down copy metadata when the target key changes kind.
  moveTexture(fromId, toId) {
    const info = this.textures.get(fromId)
    if (!info || fromId === toId) return false
    if (this.textures.has(toId)) this.destroyTexture(toId)
    const mediaTopDown = Boolean(info.external && !info.externalGL && MEDIA_INPUT_ID.test(toId))
    if (info.topDownTarget && !mediaTopDown) {
      info.topDownTarget.dispose()
      info.topDownTarget = null
    }
    info.mediaTopDown = mediaTopDown
    this.textures.set(toId, info)
    this.textures.delete(fromId)
    return true
  }

  // Bind an already-resident GPU texture (e.g. an EffectComposer readBuffer, or a
  // NoisemakerTexture) under `id` so resolveInputTexture finds it as a pass input.
  // Marked external so destroyTexture never disposes the caller-owned texture.
  setExternalTexture(id, texture, width, height) {
    const existing = this.textures.get(id)
    if (existing && !existing.external) this.destroyTexture(id) // replace an owned RT
    else if (existing?.externalGL) this._releaseUpload(existing)
    const w = sanitizeDimension(width ?? texture?.image?.width ?? this.width ?? 0)
    const h = sanitizeDimension(height ?? texture?.image?.height ?? this.height ?? 0)
    const mediaTopDown = MEDIA_INPUT_ID.test(id)
    // Keep the top-down copy across rebinds (NoisemakerPass rebinds every frame; the copy
    // resizes itself); release it when the id stops being media's.
    let topDownTarget = existing?.external ? (existing.topDownTarget ?? null) : null
    if (topDownTarget && !mediaTopDown) {
      topDownTarget.dispose()
      topDownTarget = null
    }
    this.textures.set(id, {
      texture,
      external: true,
      width: w,
      height: h,
      mediaTopDown,
      topDownTarget,
    })
  }

  // Reuse the engine's native P3 upload, tagged photo fallback and signed
  // conversion shader. Key by wrapper UUID so moveTexture can rename the input.
  _uploadMedia(id, source, options) {
    const gl = this.gl
    const previous = this.textures.get(id)
    const texture = previous?.mediaUpload ? previous.texture : new THREE.Texture()
    const media = this._mediaBackend ??= new WebGL2Backend(gl)
    const size = withMediaState(gl, () => {
      if (!media.fullscreenVAO) {
        media.fullscreenVAO = media.createFullscreenVAO()
        media.gamutOf = () => 'p3'
      }
      return media.updateTextureFromSource(texture.uuid, source, options)
    })
    const record = media.textures.get(texture.uuid)
    if (!record) return size
    if (previous && !previous.mediaUpload) this.destroyTexture(id)
    const props = this.renderer.properties.get(texture)
    props.__webglTexture = record.handle
    props.__webglInit = true
    this.textures.set(id, {
      texture, external: true, isExternal: true, externalGL: record.handle,
      mediaUpload: true, width: record.width, height: record.height, format: record.format,
    })
    return size
  }

  _releaseUpload(info) {
    if (info.mediaUpload) this._mediaBackend.destroyTexture(info.texture.uuid)
    else this.gl.deleteTexture(info.externalGL)
  }

  // Upload an HTML video/image/canvas/ImageBitmap/VideoFrame as a sampleable input (Canvas2D
  // overlays like fibers/scratches/strayHair, media effects, NoisemakerPass non-RT
  // sources). We do the raw-GL upload OURSELVES — byte-identical to the reference
  // webgl2 backend (LINEAR/CLAMP, UNPACK_FLIP_Y, and crucially the DEFAULT
  // UNPACK_COLORSPACE_CONVERSION = BROWSER_DEFAULT) — instead of letting three upload
  // it, because three forces UNPACK_COLORSPACE_CONVERSION = NONE for NoColorSpace
  // textures, which shifts canvas pixels and breaks parity on the overlay effects. The
  // raw handle is injected into a THREE.Texture (version 0 ⇒ three never re-uploads,
  // just binds our handle).
  updateTextureFromSource(id, source, opts = {}) {
    const gl = this.gl
    if (!gl) return { width: 0, height: 0 }
    const flipY = opts.flipY === undefined ? !MEDIA_INPUT_ID.test(id) : opts.flipY !== false

    let width, height
    let domSource = true
    if (typeof VideoFrame === 'function' && source instanceof VideoFrame) {
      domSource = false
      width = source.displayWidth
      height = source.displayHeight
      const rect = source.visibleRect
      const rotated = source.rotation === 90 || source.rotation === 270
      if (!rect || width !== (rotated ? rect.height : rect.width) ||
          height !== (rotated ? rect.width : rect.height)) {
        return { width: 0, height: 0 }
      }
    } else if (typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement) {
      width = source.videoWidth
      height = source.videoHeight
    } else if (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) {
      width = source.naturalWidth || source.width
      height = source.naturalHeight || source.height
    } else if ((typeof HTMLCanvasElement !== 'undefined' && source instanceof HTMLCanvasElement) ||
               (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap)) {
      width = source.width
      height = source.height
    } else if (source && typeof source.width === 'number' && typeof source.height === 'number') {
      domSource = false
      width = source.width
      height = source.height
    } else {
      console.warn(`[updateTextureFromSource] Unknown source type for ${id}`)
      return { width: 0, height: 0 }
    }

    if (!width || !height) {
      return { width: 0, height: 0 }
    }

    if (domSource && this.gamutOf?.() === 'p3' && gl.getExtension('EXT_color_buffer_float')) {
      return this._uploadMedia(id, source, { ...opts, flipY })
    }

    let info = this.textures.get(id)
    if (info?.mediaUpload) {
      this.destroyTexture(id)
      info = null
    }
    // Replacing an owned record (RT or data texture) releases the old GPU resource —
    // same contract as setExternalTexture; overwriting silently would leak it.
    if (info?.target && !info.external) this.destroyTexture(id)
    else if (info?.dataTexture) info.dataTexture.dispose()
    if (info?.topDownTarget) info.topDownTarget.dispose()
    if (!info?.externalGL || info.width !== width || info.height !== height) {
      if (info?.externalGL) gl.deleteTexture(info.externalGL)
      const handle = gl.createTexture()
      const tex = new THREE.Texture() // version stays 0 → three binds our handle, never uploads
      if (this.renderer?.properties?.get) {
        const props = this.renderer.properties.get(tex)
        props.__webglTexture = handle
        props.__webglInit = true
      }
      info = {
        texture: tex,
        external: true,
        isExternal: true,
        externalGL: handle,
        width,
        height,
        format: 'rgba8'
      }
      this.textures.set(id, info)
    }
    uploadTexture2D(gl, info.externalGL, gl.LINEAR, flipY, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source)
    if (this.renderer?.properties?.get) {
      const props = this.renderer.properties.get(info.texture)
      props.__webglTexture = info.externalGL
      props.__webglInit = true
    }
    return { width, height }
  }

  uploadDataTexture(id, data, width, height) {
    // Float32 RGBA data texture (e.g. the MIDI note grid 128x16). Sampled as a normal
    // input via resolveInputTexture(id).
    let info = this.textures.get(id)
    if (info?.dataTexture && info.width === width && info.height === height) {
      info.dataTexture.image.data = data
      info.dataTexture.needsUpdate = true
      return
    }
    // Replacing an owned record releases the old GPU resource (RT or raw handle).
    if (info?.target && !info.external) this.destroyTexture(id)
    else if (info?.externalGL) this._releaseUpload(info)
    else if (info?.dataTexture) info.dataTexture.dispose()
    if (info?.topDownTarget) info.topDownTarget.dispose()
    const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType)
    tex.colorSpace = THREE.NoColorSpace
    tex.magFilter = THREE.NearestFilter
    tex.minFilter = THREE.NearestFilter
    tex.wrapS = THREE.ClampToEdgeWrapping
    tex.wrapT = THREE.ClampToEdgeWrapping
    tex.needsUpdate = true
    this.textures.set(id, { texture: tex, dataTexture: tex, width, height, format: 'rgba32f' })
  }

  // --- mesh (OBJ) upload + triangle rasterization (meshLoader / meshRender) ---

  // Upload one mesh-surface texture as a raw-GL RGBA float texture (NEAREST/CLAMP), wrapped
  // in a THREE.Texture by injecting the GL handle — mirrors the reference webgl2
  // _uploadMeshTexture so the VS's texelFetch sampling is byte-identical.
  _uploadMeshTexture(texId, data, width, height, internalFormat, formatName) {
    const gl = this.gl
    let info = this.textures.get(texId)
    // Replacing an owned record releases the old GPU resources (mirrors updateTextureFromSource).
    if (info?.target && !info.external) {
      this.destroyTexture(texId)
      info = null
    } else if (info?.dataTexture) {
      info.dataTexture.dispose()
    }
    if (info?.topDownTarget) {
      info.topDownTarget.dispose()
      info.topDownTarget = null
    }
    if (!info?.externalGL || info.mediaUpload || info.width !== width || info.height !== height) {
      if (info?.externalGL) this._releaseUpload(info)
      const handle = gl.createTexture()
      const tex = new THREE.Texture()
      const props = this.renderer.properties.get(tex)
      props.__webglTexture = handle
      props.__webglInit = true
      info = { texture: tex, external: true, externalGL: handle, width, height, format: formatName }
      this.textures.set(texId, info)
    }
    uploadTexture2D(gl, info.externalGL, gl.NEAREST, false, internalFormat, width, height, 0, gl.RGBA, gl.FLOAT, data)
    const props = this.renderer.properties.get(info.texture)
    props.__webglTexture = info.externalGL
    props.__webglInit = true
  }

  // Populate global_<meshId>_{positions,normals,uvs} from parsed OBJ data (positions/normals
  // RGBA32F, uvs RGBA16F) — mirrors the reference webgl2 uploadMeshData.
  uploadMeshData(meshId, positionData, normalData, uvData, width, height, vertexCount) {
    const gl = this.gl
    this._uploadMeshTexture(`global_${meshId}_positions`, positionData, width, height, gl.RGBA32F, 'rgba32f')
    this._uploadMeshTexture(`global_${meshId}_normals`, normalData, width, height, gl.RGBA32F, 'rgba32f')
    this._uploadMeshTexture(`global_${meshId}_uvs`, uvData, width, height, gl.RGBA16F, 'rgba16f')
    return { success: true, vertexCount }
  }

  // Look up a (possibly chain- or element-id-scoped / externally-uploaded) texture's info for sizing.
  resolveMeshTexInfo(texId, state) {
    // Texture ids are strings; a null/numeric id from a malformed pass would
    // otherwise throw in `texId.replace` instead of resolving to "no surface".
    if (typeof texId !== 'string') return null
    let info = this.textures.get(texId)
    if (info) return info
    const unscoped = texId.replace(UNSCOPED_STATE_SUFFIX, '')
    if (unscoped !== texId && (info = this.textures.get(unscoped))) return info
    const g = this.parseGlobalName(texId)
    if (g) {
      const surf = ownSurface(state?.surfaces, g)
      if (surf) return surf
    }
    return null
  }

  resolveTriangleCount(pass, state) {
    let count = pass.count || 3
    if (pass.countUniform) {
      const local = pass.uniforms?.[pass.countUniform]
      const uniform = local === undefined ? state.globalUniforms?.[pass.countUniform] : local
      if (typeof uniform === 'number' && uniform > 0) count = uniform
    }
    const capacity = () => {
      const id = pass.inputs?.meshPositions || pass.inputs?.inputTex
      const tex = id ? this.resolveMeshTexInfo(id, state) : null
      return tex?.width && tex?.height ? tex.width * tex.height : 3
    }
    if (count === 'auto' || count === 'screen' || count === 'input') {
      count = capacity()
    } else {
      // Any count reaching this branch is truthy (0 and NaN take the `|| 3` default above), so
      // it is only usable when it coerces to a positive finite number: a negative or unparsable
      // value ('-3', 'abc') would size an invalid position buffer in executeTriangles, so it
      // falls back to mesh capacity like the dynamic modes. (The reference WebGPU resolver
      // guards `count <= 0` only and returns unparsable strings unchanged; this is stricter.)
      const numeric = Number(count)
      if (!Number.isFinite(numeric) || numeric < 0) count = capacity()
    }
    return count | 0
  }

  // Attach a cached DEPTH_COMPONENT24 renderbuffer to three's FBO for `rt` (three RTs are
  // created depthBuffer:false). Mirrors the reference webgl2 ensureDepthBuffer.
  ensureMeshDepth(rt) {
    const gl = this.gl
    const fbo = this._baseFramebuffer(rt)
    // Keyed by the render target (not the raw FBO handle) so _releaseMeshDepth can
    // retire the renderbuffer when destroyTexture disposes the target.
    let rec = this._meshDepth?.get(rt)
    if (!rec) {
      rec = { buffer: gl.createRenderbuffer(), width: 0, height: 0 }
      ;(this._meshDepth ||= new Map()).set(rt, rec)
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    if (rec.width !== rt.width || rec.height !== rt.height) {
      gl.bindRenderbuffer(gl.RENDERBUFFER, rec.buffer)
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, rt.width, rt.height)
      gl.bindRenderbuffer(gl.RENDERBUFFER, null)
      rec.width = rt.width
      rec.height = rt.height
    }
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rec.buffer)
    return fbo
  }

  // meshRender 'render' pass: rasterize triangles whose vertices the VS (render.vert) fetches
  // from the mesh textures by gl_VertexID. 3D state mirrors the reference webgl2 triangles
  // path — depth test LESS, back-face cull (CCW front), depth cleared per pass; color was
  // already written by the preceding 'clear' pass (so we clear depth only).
  executeTriangles(pass, state, material) {
    const gl = this.gl
    const count = this.resolveTriangleCount(pass, state)
    if (!count) return
    const target = this.resolveOutputTarget(pass, state)
    let geo = this._triGeoCache?.get(count)
    if (!geo) {
      geo = new THREE.BufferGeometry()
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3))
      geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6)
      ;(this._triGeoCache ||= new Map()).set(count, geo)
    }
    material.depthTest = true
    material.depthWrite = true
    material.depthFunc = THREE.LessDepth // gl.LESS
    material.side = pass.cullMode === 'none'
      ? THREE.DoubleSide
      : pass.cullMode === 'front'
        ? THREE.BackSide
        : THREE.FrontSide // cull BACK (three frontFace is CCW)
    const mesh = (this._triMesh ||= new THREE.Mesh(geo, material))
    mesh.geometry = geo
    mesh.material = material
    mesh.frustumCulled = false
    const scene = (this._triScene ||= new THREE.Scene())
    scene.clear()
    scene.add(mesh)
    this._withTarget(target, () => {
      try {
        if (target) this.ensureMeshDepth(target)
        this._applyPassViewport(pass)
        if (pass.clear) this._clearPassColor()
        gl.depthMask(true)
        gl.clear(gl.DEPTH_BUFFER_BIT)
        this._renderScene(scene)
      } finally {
        if (target) {
          const fbo = this._baseFramebuffer(target)
          gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
          gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, null)
        }
        this.renderer.resetState()
      }
    })
  }

  destroy() {
    for (const id of Array.from(this.textures.keys())) this.destroyTexture(id)
    this._mediaBackend?.destroy()
    this._mediaBackend = null
    for (const program of this.programs.values()) this.releaseProgram(program)
    this.programs.clear()
    // Release what the per-frame paths accumulate; without this, disposing a pipeline
    // (NoisemakerCanvas/Texture/Pass) leaks hosts, geometries, and depth renderbuffers
    // until the context is lost.
    if (this._mrtHosts) {
      for (const host of this._mrtHosts.values()) host.dispose()
      this._mrtHosts.clear()
    }
    if (this._meshDepth) {
      for (const rec of this._meshDepth.values()) this.gl.deleteRenderbuffer(rec.buffer)
      this._meshDepth.clear()
    }
    if (this._pointGeoCache) {
      for (const geo of this._pointGeoCache.values()) geo.dispose()
      this._pointGeoCache.clear()
    }
    if (this._triGeoCache) {
      for (const geo of this._triGeoCache.values()) geo.dispose()
      this._triGeoCache.clear()
    }
    this.geometry?.dispose?.()
    this.presentMaterial?.dispose?.()
    this.mediaTopDownMaterial?.dispose?.()
    this.defaultTexture?.dispose?.()
  }
}
