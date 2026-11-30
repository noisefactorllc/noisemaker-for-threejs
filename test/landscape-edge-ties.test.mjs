import { test } from 'node:test'
import assert from 'node:assert'
import { createServer } from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { chromiumLaunchArgs } from '../parity/launch-args.mjs'

// Port of the edge-tie legs of upstream shaders/tests/test_landscape_edge_ties.mjs
// (noisemaker 96f336c..3d79815: 3d79815 "Pin isometric voxel ray arithmetic in
// renderLandscape3d for backend parity") onto the PUBLISHED engine bundle through
// this port's own backends. A voxel ray that passes through the edge shared by
// two cell boundaries crosses both at one distance, so a pixel on such an edge
// must show what the pixels beside it show wherever the surface is one
// continuous wall. The pinned-arithmetic isometric path serves that behavior;
// the adapter executes the served bundle verbatim, so this test asserts it on
// the golden (WebGL2Backend) and the candidate (ThreeBackend): the center
// column of the measured program shows the wall its neighbors show, and every
// edge-tie panY offset, the portrait width-fit framing included, renders
// full-frame byte-identical across the two backends.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const mime = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.json': 'application/json',
}

const TEST_PAGE = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Noisemaker for Three.js landscape edge ties</title>
    <script type="importmap">
      { "imports": { "three": "/node_modules/three/build/three.module.js" } }
    </script>
  </head>
  <body>
    <canvas id="c" width="128" height="128"></canvas>
    <script type="module">
      import * as THREE from 'three'
      // Same loaders the parity harness uses: golden = core's createPipeline
      // (WebGL2Backend), candidate = core's Pipeline + ThreeBackend.
      import { compileGraph, createPipeline, loadEffectsForDsl } from '/src/engine-browser.js'
      import { createThreePipeline } from '/src/runtime/create-three-pipeline.js'

      THREE.ColorManagement.enabled = false

      // Read a surface back as bottom-up GL rows, then flip to top-down screen rows
      // (the parity harness's toPng convention) and quantize to 8-bit, so the Node
      // side reads the presented canvas the way a screenshot would.
      function toScreenBytes (flat, width, height) {
        const f = flat instanceof Float32Array ? flat : Float32Array.from(flat)
        const out = new Uint8Array(width * height * 4)
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const s = ((height - 1 - y) * width + x) * 4
            const d = (y * width + x) * 4
            for (let c = 0; c < 4; c++) {
              const v = Math.max(0, Math.min(1, f[s + c]))
              out[d + c] = Math.round(v * 255)
            }
          }
        }
        return out
      }

      function readGolden (pipeline, width, height) {
        const backend = pipeline.backend
        const gl = backend.gl
        const surfName = pipeline.graph?.renderSurface || 'o0'
        const surf = pipeline.surfaces?.get(surfName)
        const info = backend.textures?.get(pipeline.frameReadTextures?.get(surfName) ?? surf.read)
        const fbo = gl.createFramebuffer()
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, info.handle, 0)
        const buf = new Float32Array(width * height * 4)
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, buf)
        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        gl.deleteFramebuffer(fbo)
        return buf
      }

      window.__nm_landscape_ties = async ({ dsl, width, height, backend }) => {
        const canvas = document.getElementById('c')
        canvas.width = width
        canvas.height = height
        await loadEffectsForDsl(dsl)
        const graph = compileGraph(dsl)
        let pipeline
        let readback
        if (backend === 'three') {
          const renderer = new THREE.WebGLRenderer({ canvas, preserveDrawingBuffer: true, alpha: true })
          renderer.setPixelRatio(1)
          renderer.setSize(width, height, false)
          pipeline = await createThreePipeline(graph, { renderer, width, height, presentToScreen: false })
          readback = () => pipeline.backend.readPixels().data
        } else {
          pipeline = await createPipeline(graph, { canvas, width, height, preferWebGPU: false })
          readback = () => readGolden(pipeline, width, height)
        }
        try {
          for (let i = 0; i < 4; i++) pipeline.render(0)
          return { name: pipeline.backend.getName().toLowerCase(), data: Array.from(toScreenBytes(readback(), width, height)) }
        } finally {
          pipeline.backend.destroy()
        }
      }
      window.__nm_ready = true
    </script>
  </body>
</html>`

function requestHandler (request, response) {
  const requestPath = decodeURIComponent(request.url.split('?')[0])
  if (requestPath === '/__landscape_ties_test__.html') {
    response.setHeader('Content-Type', 'text/html')
    response.end(TEST_PAGE)
    return
  }
  const path = join(repoRoot, requestPath)
  if (!path.startsWith(repoRoot) || !existsSync(path) || !statSync(path).isFile()) {
    response.statusCode = 404
    response.end('not found')
    return
  }
  response.setHeader('Content-Type', mime[extname(path)] || 'application/octet-stream')
  createReadStream(path).pipe(response)
}

class EnvironmentUnavailable extends Error {}

function isEnvironmentUnavailable (error) {
  if (error instanceof EnvironmentUnavailable) return true
  const message = String(error?.message || '')
  return message.includes('Executable doesn\'t exist') || message.includes('playwright install')
}

const FIXED_PORTS = [43155, 43156, 43157, 43158, 43159, 43160, 43161, 43162]
const LISTEN_TIMEOUT_MS = 5000

function tryListen (port) {
  return new Promise((resolveBind) => {
    const server = createServer(requestHandler)
    let settled = false
    let timer = null
    const settle = (bound) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      server.removeAllListeners('error')
      if (!bound) server.close()
      resolveBind({ server, bound })
    }
    timer = setTimeout(() => settle(false), LISTEN_TIMEOUT_MS)
    server.once('error', () => settle(false))
    server.listen(port, '127.0.0.1', () => settle(true))
  })
}

async function startServer () {
  const candidates = process.env.NM_TIES_PORT
    ? [Number(process.env.NM_TIES_PORT), 0, ...FIXED_PORTS]
    : [0, ...FIXED_PORTS]
  for (const port of candidates) {
    const { server, bound } = await tryListen(port)
    if (bound) return { server, port: server.address().port }
  }
  throw new EnvironmentUnavailable(`no permitted loopback port (tried ${candidates.join(', ')})`)
}

// The default heightmap3d program at volume size x128 on a 257 by 129 frame, as
// upstream's parity run renders it. The frame is an odd number of pixels wide
// and the program has no horizontal pan, so the rays of its center column cross
// x and z boundaries at one distance. The measured pixel sits on such an edge.
// (Upstream's program, measured pixel and panY offsets, verbatim.)
const measured = {
  width: 257,
  height: 129,
  x: 128,
  y: 82,
  shows: [181, 205, 168],
  panSweep: [
    -0.18000094592571259,
    -0.18000093102455139,
    -0.1800009161233902,
    -0.180000901222229,
    -0.18000002205371857,
    -0.18000000715255737,
    -0.17999999225139618,
    -0.17999997735023499,
    -0.1799999624490738,
    -0.1799999475479126,
  ],
}

const programDsl = panY => `search synth, synth3d, render

noise(scaleX: 90, scaleY: 90, colorMode: mono, speed: 0).write(o1)
gradient(type: fourCorners, color1: #006e94, color2: #24e4ff, color3: #bcff46, color4: #efffff).write(o2)
heightmap3d(heightTex: read(o1), tex: read(o2), volumeSize: x128).renderLandscape3d(panY: ${panY}).write(o0)
render(o0)`

const BACKENDS = ['webgl2', 'three']

function pixelAt (frame, x, y) {
  const o = (y * frame.width + x) * 4
  return Array.from(frame.data.slice(o, o + 4))
}

function framesDiffer (a, b) {
  if (a.width !== b.width || a.height !== b.height) return true
  for (let i = 0; i < a.data.length; i++) {
    if (a.data[i] !== b.data[i]) return true
  }
  return false
}

test('renderLandscape3d edge-tie rays show the wall the neighboring voxels leave exposed, byte-identical on both backends', { timeout: 240000 }, async (t) => {
  let server
  let port
  let browser
  try {
    try {
      ({ server, port } = await startServer())
      browser = await chromium.launch({ headless: true, args: chromiumLaunchArgs(), timeout: 30000 })
    } catch (error) {
      if (!isEnvironmentUnavailable(error)) throw error
      process.stderr.write(`[SKIP] landscape edge-ties browser test: ${error.message}\n`)
      t.skip(error.message)
      return
    }
    const base = `http://127.0.0.1:${port}`
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text())
    })
    await page.goto(`${base}/__landscape_ties_test__.html`)
    await page.waitForFunction('window.__nm_ready === true', null, { timeout: 30000 })

    async function frame ({ panY, width, height, backend }) {
      const result = await page.evaluate(async job => window.__nm_landscape_ties(job), {
        dsl: programDsl(panY), width, height, backend,
      })
      if (backend === 'webgl2') assert.match(result.name, /webgl|opengl|angle/i, 'requested backend must execute')
      else assert.equal(result.name, 'three', 'requested backend must execute')
      return { width, height, data: result.data }
    }

    // Every backend and frame is measured before the verdict, so one run shows
    // each failure. (Upstream's structure, verbatim.)
    const failures = []
    const frames = { webgl2: {}, three: {} }
    for (const backend of BACKENDS) {
      // The measured program. On the rows where the pixels on both sides of the
      // center column show one lit wall, the column shows that wall too.
      const whole = await frame({ panY: -0.18, width: measured.width, height: measured.height, backend })
      frames[backend].whole = whole
      const column = (measured.width - 1) / 2
      const rgb = (x, y) => pixelAt(whole, x, y).slice(0, 3)
      const rows = Array.from({ length: measured.height }, (_, y) => y)
      const wallRows = rows.filter(y => {
        const left = rgb(column - 1, y)
        const right = rgb(column + 1, y)
        return left[1] >= 128 && right[1] >= 128 && left.every((value, c) => Math.abs(value - right[c]) <= 8)
      })
      assert.ok(wallRows.length >= 3, `${backend}: the center column of the measured program must cross a lit wall`)
      const showsWall = y => {
        const left = rgb(column - 1, y)
        const right = rgb(column + 1, y)
        return rgb(column, y).every((value, c) => value >= Math.min(left[c], right[c]) - 2 && value <= Math.max(left[c], right[c]) + 2)
      }
      const offWall = wallRows.filter(y => !showsWall(y))
      if (offWall.length) {
        failures.push(`${backend}: in the measured program the center column looks at a lit wall through voxel edges, and ${offWall.length} of its ${wallRows.length} pixels there show another face, such as ${pixelAt(whole, column, offWall[0]).join(',')}`)
      }
      // The measured pixel is on that wall and shows the face it was measured
      // on. A change to the terrain that moves its edge changes that value and
      // fails here, instead of leaving the pixel unmeasured.
      assert.ok(measured.x === column && wallRows.includes(measured.y),
        `${backend}: the measured pixel ${measured.x},${measured.y} must look at the lit wall`)
      const shown = rgb(measured.x, measured.y)
      if (!shown.every((value, c) => Math.abs(value - measured.shows[c]) <= 2)) {
        failures.push(`${backend}: the measured pixel ${measured.x},${measured.y} looks at the lit wall through a voxel edge, and shows ${shown.join(',')}, not its +z face ${measured.shows.join(',')}`)
      }
      // Portrait framing exercises the width-fit branch of the isometric span.
      frames[backend].portrait = await frame({ panY: -0.18, width: measured.height, height: measured.width, backend })
      // Vertical pan offsets near -0.18 whose isometric rays graze voxel edges;
      // both backends must match across the entire frame.
      frames[backend].sweep = []
      for (const panY of measured.panSweep) {
        frames[backend].sweep.push(await frame({ panY, width: measured.width, height: measured.height, backend }))
      }
    }
    const wholeDiff = framesDiffer(frames.webgl2.whole, frames.three.whole)
    if (wholeDiff) failures.push('measured program full-frame mismatch between the golden and the ThreeBackend')
    const portraitDiff = framesDiffer(frames.webgl2.portrait, frames.three.portrait)
    if (portraitDiff) failures.push('portrait measured program full-frame mismatch between the golden and the ThreeBackend')
    for (let i = 0; i < measured.panSweep.length; i++) {
      if (framesDiffer(frames.webgl2.sweep[i], frames.three.sweep[i])) {
        failures.push(`panY=${measured.panSweep[i]} full-frame mismatch between the golden and the ThreeBackend`)
      }
    }
    assert.deepEqual(errors, [], 'the browser console must be clean')
    assert.deepEqual(failures, [])
    page.close().catch(() => {})
    t.diagnostic(JSON.stringify({ backends: BACKENDS, frames: 2 + measured.panSweep.length }))
  } finally {
    if (browser) await browser.close()
    if (server) await new Promise(resolveClose => server.close(resolveClose))
  }
})
