const ALPHA_MODE = Object.freeze({
  straight: 0,
  opaque: 1,
  premultiplied: 2,
})

const NO_ERROR = Symbol('no-error')

// WebGL2 / OpenGL ES 3.0 only guarantee MAX_TEXTURE_SIZE >= 2048 (the ES 3.0
// table minimum), so an unprobed backend falls back to that floor rather than a
// larger guess. A live ThreeBackend records its real value in
// `capabilities.maxTextureSize` during init().
const MIN_TEXTURE_SIZE = 2048

// createSlot allocates a Uint8Array staging buffer and a pixel-pack buffer of
// the same size, so an unbounded request would fail as a process-level OOM
// instead of a clean RangeError. 256 MiB of RGBA8 covers 8192x8192.
const MAX_EXPORT_BYTES = 256 * 1024 * 1024

// The axis bound comes from the device, not a fixed constant: a backend that
// reports a smaller MAX_TEXTURE_SIZE must reject the request up front, or the
// failure surfaces later as a driver-specific incomplete framebuffer.
function textureSizeLimit (backend) {
  const reported = backend?.capabilities?.maxTextureSize
  return Number.isSafeInteger(reported) && reported > 0 ? reported : MIN_TEXTURE_SIZE
}

function firstError (current, error) {
  return current !== NO_ERROR ? current : error
}

const RESOLVE_VERTEX_SHADER = `#version 300 es
precision highp float;
void main() {
  const vec2 positions[3] = vec2[3](
    vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0)
  );
  gl_Position = vec4(positions[gl_VertexID], 0.0, 1.0);
}
`

const RESOLVE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D u_texture;
uniform int u_alphaMode;
out vec4 fragColor;
void main() {
  ivec2 sourceSize = textureSize(u_texture, 0);
  ivec2 sourceCoord = ivec2(
    int(gl_FragCoord.x),
    sourceSize.y - 1 - int(gl_FragCoord.y)
  );
  vec4 color = texelFetch(u_texture, sourceCoord, 0);
  if (u_alphaMode == 1) {
    color.a = 1.0;
  } else if (u_alphaMode == 2) {
    color.rgb *= color.a;
  }
  fragColor = color;
}
`

// Matches upstream shaders/src/runtime/display-p3-conversion.js (EXPORT_DISPLAY_P3_GLSL).
const EXPORT_DISPLAY_P3_GLSL = `
const mat3 NM_SRGB_TO_DISPLAY_P3 = mat3(
    0.8224621, 0.0331941, 0.0170827,
    0.177538, 0.9668058, 0.0723974,
    0.0, 0.0, 0.9105199);
vec3 nmDecodeSrgb(vec3 v) {
    vec3 m = abs(v);
    vec3 lo = m / 12.92;
    vec3 hi = pow((m + 0.055) / 1.055, vec3(2.4));
    return sign(v) * mix(hi, lo, lessThanEqual(m, vec3(0.04045)));
}
vec3 nmEncodeSrgb(vec3 v) {
    vec3 m = abs(v);
    vec3 lo = m * 12.92;
    vec3 hi = 1.055 * pow(m, vec3(1.0 / 2.4)) - 0.055;
    return sign(v) * mix(hi, lo, lessThanEqual(m, vec3(0.0031308)));
}
vec4 nmExportDisplayP3Straight(vec4 c, bool clampToSrgb) {
    float a = clamp(c.a, 0.0, 1.0);
    vec3 premultiplied = clampToSrgb ? clamp(c.rgb, 0.0, 1.0) : c.rgb;
    if (a <= 0.0) {
        return vec4(clamp(nmEncodeSrgb(NM_SRGB_TO_DISPLAY_P3 * nmDecodeSrgb(premultiplied)), 0.0, 1.0), 0.0);
    }
    vec3 rgb = nmEncodeSrgb(NM_SRGB_TO_DISPLAY_P3 * nmDecodeSrgb(premultiplied / a));
    return vec4(clamp(rgb, 0.0, 1.0), a);
}
vec4 nmExportDisplayP3Premultiplied(vec4 c, bool clampToSrgb) {
    float a = clamp(c.a, 0.0, 1.0);
    vec3 premultiplied = clampToSrgb ? clamp(c.rgb, 0.0, 1.0) : c.rgb;
    if (a <= 0.0) {
        return vec4(clamp(nmEncodeSrgb(NM_SRGB_TO_DISPLAY_P3 * nmDecodeSrgb(premultiplied)), 0.0, 1.0), 0.0);
    }
    vec3 rgb = nmEncodeSrgb(NM_SRGB_TO_DISPLAY_P3 * nmDecodeSrgb(premultiplied / a));
    return vec4(clamp(rgb * a, 0.0, 1.0), a);
}
`

// A display-p3 descriptor reads the stored surface value as premultiplied,
// matching canvas presentation: clamped to sRGB first unless the program
// declares `gamut p3` (u_clampToSrgb false), unpremultiplied for the curves,
// then resolved to straight, premultiplied, or opaque (canvas over black).
const DISPLAY_P3_RESOLVE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D u_texture;
uniform int u_alphaMode;
uniform bool u_clampToSrgb;
out vec4 fragColor;
${EXPORT_DISPLAY_P3_GLSL}
void main() {
  ivec2 sourceSize = textureSize(u_texture, 0);
  ivec2 sourceCoord = ivec2(
    int(gl_FragCoord.x),
    sourceSize.y - 1 - int(gl_FragCoord.y)
  );
  vec4 color = texelFetch(u_texture, sourceCoord, 0);
  if (u_alphaMode == 0) {
    fragColor = nmExportDisplayP3Straight(color, u_clampToSrgb);
  } else {
    vec4 premultiplied = nmExportDisplayP3Premultiplied(color, u_clampToSrgb);
    fragColor = u_alphaMode == 1 ? vec4(premultiplied.rgb, 1.0) : premultiplied;
  }
}
`

function validateDescriptor (descriptor, axisLimit) {
  if (!descriptor || typeof descriptor !== 'object') {
    throw new TypeError('Frame export descriptor must be an object')
  }
  if (!Number.isSafeInteger(descriptor.width) || descriptor.width <= 0) {
    throw new RangeError('Frame export width must be a positive integer')
  }
  if (!Number.isSafeInteger(descriptor.height) || descriptor.height <= 0) {
    throw new RangeError('Frame export height must be a positive integer')
  }
  if (descriptor.format !== 'rgba8unorm') {
    throw new TypeError("Three frame export format must be 'rgba8unorm'")
  }
  if (descriptor.colorSpace !== 'srgb' && descriptor.colorSpace !== 'display-p3') {
    throw new TypeError("Three frame export colorSpace must be 'srgb' or 'display-p3'")
  }
  if (typeof descriptor.alphaMode !== 'string' || !Object.hasOwn(ALPHA_MODE, descriptor.alphaMode)) {
    throw new TypeError("Three frame export alphaMode must be 'opaque', 'straight', or 'premultiplied'")
  }
  if (!Number.isFinite(descriptor.fps) || descriptor.fps <= 0) {
    throw new RangeError('Frame export fps must be finite and positive')
  }
  // A texture wider or taller than this device's MAX_TEXTURE_SIZE cannot be
  // created to render into, and the failure would surface later as a
  // driver-specific framebuffer error. Reject it here as a dimension error
  // instead. The byte cap catches the requests that fit the axis but would
  // still allocate an unreasonably large staging array.
  if (descriptor.width > axisLimit || descriptor.height > axisLimit) {
    throw new RangeError(
      `Frame export dimensions exceed the texture size limit of ${axisLimit}`,
    )
  }
  const byteLength = descriptor.width * descriptor.height * 4
  if (!Number.isSafeInteger(byteLength) || byteLength > MAX_EXPORT_BYTES) {
    throw new RangeError('Frame export dimensions are too large')
  }
  return byteLength
}

function deleteIfPresent (gl, method, value) {
  if (value) gl[method](value)
}

export class ThreeFrameExportAdapter {
  constructor (backend) {
    if (!backend?.gl || !(backend.textures instanceof Map) || !backend.renderer) {
      throw new TypeError('Three frame export requires a ThreeBackend')
    }
    this.backend = backend
    this.gl = backend.gl
    this.program = null
    this.displayP3Program = null
    this.vao = null
    this.slotCount = 0
  }

  createSlot (index, descriptor) {
    const byteLength = validateDescriptor(descriptor, textureSizeLimit(this.backend))
    const gl = this.gl
    const data = new Uint8Array(byteLength)
    const slot = {
      index,
      width: descriptor.width,
      height: descriptor.height,
      colorSpace: descriptor.colorSpace,
      alphaMode: ALPHA_MODE[descriptor.alphaMode],
      texture: null,
      framebuffer: null,
      pbo: null,
      fence: null,
      ready: false,
      destroyed: false,
      registered: false,
      data,
      frame: {
        width: descriptor.width,
        height: descriptor.height,
        rowStride: descriptor.width * 4,
        data,
        colorSpace: descriptor.colorSpace,
      },
    }

    try {
      if (slot.colorSpace === 'display-p3') this.ensureDisplayP3Program()
      else this.ensureProgram()

      slot.texture = gl.createTexture()
      if (!slot.texture) throw new Error('Failed to create Three frame export resolve texture')
      gl.bindTexture(gl.TEXTURE_2D, slot.texture)
      gl.texImage2D(
        gl.TEXTURE_2D, 0, gl.RGBA8, slot.width, slot.height, 0,
        gl.RGBA, gl.UNSIGNED_BYTE, null,
      )
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

      slot.framebuffer = gl.createFramebuffer()
      if (!slot.framebuffer) throw new Error('Failed to create Three frame export framebuffer')
      gl.bindFramebuffer(gl.FRAMEBUFFER, slot.framebuffer)
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, slot.texture, 0,
      )
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error('Three frame export framebuffer is incomplete')
      }

      slot.pbo = gl.createBuffer()
      if (!slot.pbo) throw new Error('Failed to create Three frame export pixel buffer')
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo)
      gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLength, gl.STREAM_READ)
      this.resetState()
      slot.registered = true
      this.slotCount++
      return slot
    } catch (error) {
      try {
        this.destroyResources(slot)
      } catch {
        // Preserve the allocation or renderer-state failure.
      }
      if (this.slotCount === 0) {
        try {
          this.destroyProgram()
        } catch {
          // Preserve the allocation or renderer-state failure.
        }
      }
      try {
        this.resetState()
      } catch {
        // Preserve the allocation or renderer-state failure.
      }
      throw error
    }
  }

  begin (slot, textureId) {
    this.assertUsableSlot(slot)
    if (slot.fence) throw new Error('Three frame export slot is already pending')

    const source = this.backend.textures.get(textureId)
    if (!source) {
      throw new Error(`Three frame export texture ${String(textureId)} not found`)
    }
    const sourceHandle = source.externalGL ??
      this.backend.renderer.properties.get(source.texture)?.__webglTexture
    if (!sourceHandle) {
      throw new Error(`Three frame export texture ${String(textureId)} not found`)
    }
    if (source.width !== slot.width || source.height !== slot.height) {
      throw new Error(
        `Three frame export source extent ${String(source.width)}x${String(source.height)} ` +
        `does not match configured extent ${slot.width}x${slot.height}`,
      )
    }

    const gl = this.gl
    const displayP3 = slot.colorSpace === 'display-p3'
    const program = displayP3 ? this.displayP3Program : this.program
    slot.ready = false
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, slot.framebuffer)
      gl.viewport(0, 0, slot.width, slot.height)
      gl.disable(gl.BLEND)
      gl.disable(gl.DEPTH_TEST)
      gl.disable(gl.SCISSOR_TEST)
      gl.disable(gl.CULL_FACE)
      gl.useProgram(program.handle)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, sourceHandle)
      gl.uniform1i(program.textureLocation, 0)
      gl.uniform1i(program.alphaModeLocation, slot.alphaMode)
      if (displayP3) {
        gl.uniform1i(program.clampToSrgbLocation, this.backend.gamutOf?.() === 'p3' ? 0 : 1)
      }
      gl.bindVertexArray(this.vao)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo)
      gl.readPixels(0, 0, slot.width, slot.height, gl.RGBA, gl.UNSIGNED_BYTE, 0)
      slot.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
      if (!slot.fence) throw new Error('Failed to create Three frame export fence')
      gl.flush()
      this.resetState()
    } catch (error) {
      try {
        this.deleteFence(slot)
      } catch {
        // Preserve the GPU operation or renderer-state failure.
      }
      try {
        this.resetState()
      } catch {
        // Preserve the GPU operation or renderer-state failure.
      }
      throw error
    }
  }

  poll (slot) {
    this.assertUsableSlot(slot)
    if (!slot.fence) throw new Error('Three frame export slot has no pending fence')
    if (slot.ready) return true

    let status
    try {
      status = this.gl.clientWaitSync(slot.fence, 0, 0)
    } catch (error) {
      try {
        this.deleteFence(slot)
      } catch {
        // Preserve the original fence wait failure.
      }
      throw error
    }
    if (status === this.gl.TIMEOUT_EXPIRED) return false
    if (status === this.gl.ALREADY_SIGNALED || status === this.gl.CONDITION_SATISFIED) {
      slot.ready = true
      return true
    }
    try {
      this.deleteFence(slot)
    } catch {
      // Preserve the wait status failure below; fence state is already cleared.
    }
    if (status === this.gl.WAIT_FAILED) {
      throw new Error('Three frame export fence wait failed')
    }
    throw new Error(`Unexpected Three frame export fence status: ${String(status)}`)
  }

  read (slot) {
    this.assertUsableSlot(slot)
    if (!slot.fence || !slot.ready) {
      throw new Error('Three frame export slot is not ready after a signaled poll')
    }
    const gl = this.gl
    let frame
    let cleanupError = NO_ERROR
    try {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo)
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, slot.data)
      frame = slot.frame
    } finally {
      try {
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
      } catch (error) {
        cleanupError = firstError(cleanupError, error)
      }
      try {
        this.deleteFence(slot)
      } catch (error) {
        cleanupError = firstError(cleanupError, error)
      }
    }
    if (cleanupError !== NO_ERROR) throw cleanupError
    return frame
  }

  destroySlot (slot) {
    if (!slot || slot.destroyed) return
    slot.destroyed = true
    let error = NO_ERROR
    try {
      this.destroyResources(slot)
    } catch (resourceError) {
      error = firstError(error, resourceError)
    }
    if (slot.registered) {
      slot.registered = false
      this.slotCount--
    }
    if (this.slotCount === 0) {
      try {
        this.destroyProgram()
      } catch (programError) {
        error = firstError(error, programError)
      }
    }
    try {
      this.resetState()
    } catch (resetError) {
      error = firstError(error, resetError)
    }
    if (error !== NO_ERROR) throw error
  }

  assertUsableSlot (slot) {
    if (!slot || slot.destroyed || !slot.registered) {
      throw new Error('Three frame export slot is not usable')
    }
  }

  compileShader (type, source) {
    const gl = this.gl
    const shader = gl.createShader(type)
    if (!shader) throw new Error('Failed to create Three frame export shader')
    try {
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const message = gl.getShaderInfoLog(shader) || 'unknown compile error'
        throw new Error(`Failed to compile Three frame export shader: ${message}`)
      }
      return shader
    } catch (error) {
      try {
        gl.deleteShader(shader)
      } catch {
        // Preserve the original shader compilation failure.
      }
      throw error
    }
  }

  ensureVao () {
    if (this.vao) return
    this.vao = this.gl.createVertexArray()
    if (!this.vao) throw new Error('Failed to create Three frame export vertex array')
  }

  linkProgram (fragmentSource) {
    const gl = this.gl
    let vertexShader = null
    let fragmentShader = null
    let handle = null
    let program
    let cleanupError = NO_ERROR
    try {
      vertexShader = this.compileShader(gl.VERTEX_SHADER, RESOLVE_VERTEX_SHADER)
      fragmentShader = this.compileShader(gl.FRAGMENT_SHADER, fragmentSource)
      handle = gl.createProgram()
      if (!handle) throw new Error('Failed to create Three frame export program')
      gl.attachShader(handle, vertexShader)
      gl.attachShader(handle, fragmentShader)
      gl.linkProgram(handle)
      if (!gl.getProgramParameter(handle, gl.LINK_STATUS)) {
        const message = gl.getProgramInfoLog(handle) || 'unknown link error'
        throw new Error(`Failed to link Three frame export program: ${message}`)
      }
      program = {
        handle,
        textureLocation: gl.getUniformLocation(handle, 'u_texture'),
        alphaModeLocation: gl.getUniformLocation(handle, 'u_alphaMode'),
      }
    } catch (error) {
      try {
        deleteIfPresent(gl, 'deleteProgram', handle)
      } catch {
        // Preserve the original link failure.
      }
      throw error
    } finally {
      try {
        deleteIfPresent(gl, 'deleteShader', vertexShader)
      } catch (error) {
        cleanupError = firstError(cleanupError, error)
      }
      try {
        deleteIfPresent(gl, 'deleteShader', fragmentShader)
      } catch (error) {
        cleanupError = firstError(cleanupError, error)
      }
    }
    if (cleanupError !== NO_ERROR) {
      try {
        deleteIfPresent(gl, 'deleteProgram', handle)
      } catch {
        // Preserve the shader cleanup failure.
      }
      throw cleanupError
    }
    return program
  }

  ensureProgram () {
    if (this.program && this.vao) return
    const program = this.program || this.linkProgram(RESOLVE_FRAGMENT_SHADER)
    try {
      this.ensureVao()
    } catch (error) {
      if (!this.program) {
        try {
          this.gl.deleteProgram(program.handle)
        } catch {
          // Preserve the VAO creation failure.
        }
      }
      throw error
    }
    this.program = program
  }

  ensureDisplayP3Program () {
    if (this.displayP3Program && this.vao) return
    const program = this.displayP3Program || this.linkProgram(DISPLAY_P3_RESOLVE_FRAGMENT_SHADER)
    try {
      if (!this.displayP3Program) {
        program.clampToSrgbLocation = this.gl.getUniformLocation(program.handle, 'u_clampToSrgb')
      }
      this.ensureVao()
    } catch (error) {
      if (!this.displayP3Program) {
        try {
          this.gl.deleteProgram(program.handle)
        } catch {
          // Preserve the original uniform or VAO failure.
        }
      }
      throw error
    }
    this.displayP3Program = program
  }

  deleteFence (slot) {
    const fence = slot.fence
    slot.fence = null
    slot.ready = false
    if (fence) this.gl.deleteSync(fence)
  }

  destroyResources (slot) {
    const pbo = slot.pbo
    const framebuffer = slot.framebuffer
    const texture = slot.texture
    slot.pbo = null
    slot.framebuffer = null
    slot.texture = null
    let error = NO_ERROR
    try {
      this.deleteFence(slot)
    } catch (fenceError) {
      error = firstError(error, fenceError)
    }
    try {
      deleteIfPresent(this.gl, 'deleteBuffer', pbo)
    } catch (bufferError) {
      error = firstError(error, bufferError)
    }
    try {
      deleteIfPresent(this.gl, 'deleteFramebuffer', framebuffer)
    } catch (framebufferError) {
      error = firstError(error, framebufferError)
    }
    try {
      deleteIfPresent(this.gl, 'deleteTexture', texture)
    } catch (textureError) {
      error = firstError(error, textureError)
    }
    if (error !== NO_ERROR) throw error
  }

  destroyProgram () {
    const vao = this.vao
    const program = this.program
    const displayP3Program = this.displayP3Program
    this.vao = null
    this.program = null
    this.displayP3Program = null
    let error = NO_ERROR
    try {
      deleteIfPresent(this.gl, 'deleteVertexArray', vao)
    } catch (vaoError) {
      error = firstError(error, vaoError)
    }
    for (const entry of [program, displayP3Program]) {
      if (!entry) continue
      try {
        this.gl.deleteProgram(entry.handle)
      } catch (programError) {
        error = firstError(error, programError)
      }
    }
    if (error !== NO_ERROR) throw error
  }

  resetState () {
    const gl = this.gl
    let error = NO_ERROR
    for (const step of [
      () => gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null),
      () => gl.bindVertexArray(null),
      () => gl.bindTexture(gl.TEXTURE_2D, null),
      () => gl.useProgram(null),
      () => gl.bindFramebuffer(gl.FRAMEBUFFER, null),
      () => this.backend.renderer.resetState(),
    ]) {
      try {
        step()
      } catch (stepError) {
        error = firstError(error, stepError)
      }
    }
    if (error !== NO_ERROR) throw error
  }
}
