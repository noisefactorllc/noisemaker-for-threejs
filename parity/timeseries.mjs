#!/usr/bin/env node
// timeseries.mjs — deterministic stateful parity over a time series.
//
// Renders a program for N frames advancing normalized time t_i = (i % loopFrames)/loopFrames
// (deltaTime is derived from t deltas — fully deterministic), capturing every `capture`
// frames. Runs BOTH the GOLDEN (vendored reference WebGL2 backend) and the CANDIDATE
// (ThreeBackend) in the same harness with the identical time sequence, then compares each
// captured frame. For chaotic/continuous sims (navierStokes, flow, …) per the 30s/5s tip.
//
// Usage: node timeseries.mjs <program.dsl> [--frames 1800] [--capture 300] [--size 256]
//        [--loop 600] [--py <python>]
//        node timeseries.mjs --batch-manifest <json> [--py <python>]

import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync } from 'node:fs'
import { dirname, resolve, basename, join, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import { deflateSync } from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { parityBrowserConfig } from './launch-args.mjs'
import { startLoopbackServer } from './loopback-server.mjs'
import { serveFile } from './serve-file.mjs'
import { resolveRequestFile } from './static-handler.mjs'
import { captureByte, captureMismatch, expectedCaptures, flatCapture, samplePassed } from './timeseries-captures.mjs'
import { LEGACY_VERSION, legacySource, routeOf } from './fixture-routing.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '..')

const argv = process.argv.slice(2)
const opt = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? Number(argv[i + 1]) : d }
const pyIdx = argv.indexOf('--py')
const PY = pyIdx >= 0 ? argv[pyIdx + 1] : (process.env.NM_PARITY_PYTHON || join(repoRoot, 'parity', '.venv', 'bin', 'python'))
const batchIdx = argv.indexOf('--batch-manifest')

function loadCase(raw) {
  const dslPath = resolve(raw.dslPath)
  const injectSidecar = dslPath.replace(/\.dsl$/, '.inject.json')
  let inject = raw.inject || null
  if (!inject && raw.injectPath) inject = JSON.parse(readFileSync(raw.injectPath, 'utf8'))
  else if (!inject && existsSync(injectSidecar)) inject = JSON.parse(readFileSync(injectSidecar, 'utf8'))
  // A shared program that calls user.* effects carries their published Portable
  // definitions in <name>.effects.json (parity/fetch-corpus.mjs). Both modes
  // register them before compiling: the golden through the reference engine's
  // CanvasRenderer.registerPortableEffect, the candidate through the adapter.
  const effectsSidecar = dslPath.replace(/\.dsl$/, '.effects.json')
  const effects = existsSync(effectsSidecar) ? JSON.parse(readFileSync(effectsSidecar, 'utf8')).effects : []
  if (!Array.isArray(effects)) throw new Error(`${effectsSidecar}: effects must be an array`)
  const frames = Number(raw.frames ?? 1800)
  const capture = Number(raw.capture ?? 300)
  const captures = expectedCaptures(frames, capture)
  if (captures < 1) throw new Error(`${basename(dslPath)}: ${frames} frames with a capture every ${capture} frames capture no frame`)
  const name = basename(dslPath).replace(/\.dsl$/, '')
  const dsl = readFileSync(dslPath, 'utf8')
  // The fixture's lane at the pinned engine (parity/fixture-routing.mjs).
  const route = routeOf(name)
  if (route.lane === 'legacy') {
    const pinned = join(repoRoot, 'vendor', 'noisemaker-legacy', 'VERSION')
    const have = existsSync(pinned) ? readFileSync(pinned, 'utf8').trim() : null
    if (have !== LEGACY_VERSION) throw new Error(`${name}: the legacy-edition lane needs the ${LEGACY_VERSION} archive (run: bash parity/fetch-legacy.sh)`)
  }
  return {
    dslPath,
    name,
    dsl,
    route,
    candidateDsl: route.lane === 'legacy' ? legacySource(dsl) : dsl,
    frames,
    capture,
    captures,
    size: Number(raw.size ?? 256),
    loopFrames: Number(raw.loopFrames ?? 600),
    inject,
    effects
  }
}

let cases
try {
  if (batchIdx >= 0) {
    const manifest = JSON.parse(readFileSync(argv[batchIdx + 1], 'utf8'))
    cases = manifest.cases.map(loadCase)
  } else {
    const dslPath = argv[0]
    if (!dslPath) { process.stderr.write('usage: node timeseries.mjs <program.dsl> [--frames N] [--capture K] [--size S] [--loop L]\n'); process.exit(2) }
    const injectIdx = argv.indexOf('--inject')
    cases = [loadCase({
      dslPath,
      frames: opt('--frames', 1800),
      capture: opt('--capture', 300),
      size: opt('--size', 256),
      loopFrames: opt('--loop', 600),
      injectPath: injectIdx >= 0 ? argv[injectIdx + 1] : null
    })]
  }
  // A run that compares nothing must fail, never pass.
  if (cases.length === 0) throw new Error('the manifest lists no cases')
} catch (error) {
  process.stderr.write(`[ts] FAILED: ${error?.message || error}\n`)
  process.exit(1)
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.glsl': 'text/plain', '.vert': 'text/plain', '.frag': 'text/plain', '.wgsl': 'text/plain', '.png': 'image/png', '.wav': 'audio/wav', '.webm': 'video/webm' }
// Bind through the shared loopback helper: NM_TS_PORT first, then ephemeral,
// then the sandbox's fixed range — each attempt time-bounded so a wedged or
// refused bind falls through (same convention as installed-consumer.mjs and
// kit-consumer.mjs).
// pageInitScript: a browser without a console channel (Safari over WebDriver)
// gets its console recorder as the first script of the harness page.
const harnessPage = join(repoRoot, 'parity', 'page-timeseries.html')
function startServer(pageInitScript) {
  return startLoopbackServer(() => createServer((req, rq) => {
    if (req.url === '/favicon.ico') { rq.statusCode = 204; rq.end(); return }
    const p = resolveRequestFile(repoRoot, req.url)
    if (p === null || !existsSync(p) || !statSync(p).isFile()) { rq.statusCode = 404; rq.end('nf'); return }
    rq.setHeader('Content-Type', MIME[extname(p)] || 'application/octet-stream')
    if (pageInitScript && p === harnessPage) {
      const html = readFileSync(p, 'utf8')
      if (!html.includes('<head>')) { rq.statusCode = 500; rq.end('harness page has no <head>'); return }
      rq.end(html.replace('<head>', `<head>\n    <script>${pageInitScript}</script>`))
      return
    }
    serveFile(req, rq, p)
  }))
}

function crc32(b){let c=0xffffffff;for(let i=0;i<b.length;i++){c^=b[i];for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1}return(c^0xffffffff)>>>0}
function chunk(t,d){const l=Buffer.alloc(4);l.writeUInt32BE(d.length,0);const b=Buffer.concat([Buffer.from(t,'ascii'),d]);const c=Buffer.alloc(4);c.writeUInt32BE(crc32(b),0);return Buffer.concat([l,b,c])}
function encodePng(w,h,rgba){const sig=Buffer.from([137,80,78,71,13,10,26,10]);const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(w,0);ihdr.writeUInt32BE(h,4);ihdr[8]=8;ihdr[9]=6;const raw=Buffer.alloc((w*4+1)*h);for(let y=0;y<h;y++){raw[y*(w*4+1)]=0;rgba.copy(raw,y*(w*4+1)+1,y*w*4,(y+1)*w*4)}return Buffer.concat([sig,chunk('IHDR',ihdr),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))])}

function toPng(flat, size) {
  const rgba8 = new Uint8Array(size * size * 4)
  for (let i = 0; i < flat.length; i++) rgba8[i] = captureByte(flat[i])
  const top = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const s = ((size - 1 - y) * size + x) * 4, d = (y * size + x) * 4
    top[d] = rgba8[s]; top[d + 1] = rgba8[s + 1]; top[d + 2] = rgba8[s + 2]; top[d + 3] = rgba8[s + 3]
  }
  return encodePng(size, size, top)
}

async function runMode(browser, port, mode, testCase) {
  const { size, frames, capture, loopFrames, inject, effects } = testCase
  const dsl = mode === 'candidate' ? testCase.candidateDsl : testCase.dsl
  const lane = testCase.route.lane
  // newPage is the last unbounded browser call: a wedged browser (poisoned
  // Windows SwiftShader GPU process, shard 47of48 runner losses) can hang it
  // forever — beyond the evaluate watchdog, the launch/goto timeouts, and the
  // chunk spawn backstop, so the job hung until the runner died. Race it with
  // 60 s; on timeout the caller restarts the browser and marks the case ERR.
  // Race newPage with a 60 s bound; the timer is cleared on settlement so it
  // never holds the chunk child alive past its last page creation.
  const msgs = []
  let newPageTimer
  const page = await Promise.race([
    browser.newPage(),
    new Promise((resolve, reject) => {
      newPageTimer = setTimeout(() => reject(new Error(`${mode}: browser.newPage timed out after 60000ms`)), 60000)
    }),
  ])
  clearTimeout(newPageTimer)
  page.on('console', (m) => msgs.push(`[${m.type()}] ${m.text()}`))
  page.on('pageerror', (e) => msgs.push(`[pageerror] ${e.message}`))
  await page.goto(`http://127.0.0.1:${port}/parity/page-timeseries.html`, { timeout: 60000 })
  try {
    await page.waitForFunction(() => window.__nm_ts_ready === true, { timeout: 30000 })
  } catch (error) {
    process.stderr.write(`${msgs.join('\n')}\n`)
    throw error
  }
  // Per-mode watchdog: a case that never finishes must not hang the whole
  // batched run (an earlier windows CI leg lost its runner after ~55 minutes
  // with no timeout in place). The timeout marks the case ERR, not a pass.
  // octaveWarp legitimately renders ~75 s per mode locally and slower on CI
  // (its golden took > 600 s per mode on windows SwiftShader, run
  // 36570469321), so the default is generous.
  const evalTimeoutMs = Number(process.env.NM_TS_TIMEOUT_MS || 1200000)
  const timeoutMsgs = () => msgs.slice(-8).join('\n')
  let timer
  let res
  try {
    res = await Promise.race([
      page.evaluate(
        async (a) => { try { return await window.__nm_timeseries(a) } catch (e) { return { error: (e && e.message) || JSON.stringify(e) || String(e), stack: e && e.stack } } },
        { dsl, mode, lane, size, frames, captureEvery: capture, loopFrames, inject, effects }
      ),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${mode}: timed out after ${evalTimeoutMs}ms\n${timeoutMsgs()}`)), evalTimeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
    await page.close()
    // Console evidence per mode: counts only (message text stays out of the
    // parsed output). Recorded, not graded: the comparison decides the case.
    const count = (prefix) => msgs.filter((m) => m.startsWith(prefix)).length
    process.stdout.write(`PARITY-CONSOLE ${JSON.stringify({
      name: testCase.name, mode, browser: browserName, version: browser.version(),
      errors: count('[error] '), pageErrors: count('[pageerror] '), warnings: count('[warning] '),
    })}\n`)
  }
  if (res?.error || !Array.isArray(res)) {
    const why = res?.error || `${mode}: no captures returned`
    process.stderr.write(`[${mode}] ERROR: ${why}\n${res?.stack || ''}\n${msgs.slice(-8).join('\n')}\n`)
    throw new Error(why)
  }
  return res
}

async function runCase(browser, port, testCase) {
    const { name, frames, capture, size, loopFrames, route } = testCase
    // An excluded-experimental case needs an experimental input: it renders
    // nothing and is not a pass.
    if (route.lane === 'excluded') {
      process.stdout.write(`[ts] ${name}: EXCLUDED-EXPERIMENTAL ${route.reason}\n`)
      return true
    }
    // A refused program renders nothing: the port must refuse it as the
    // reference does. A mismatch throws and fails the case.
    if (route.lane === 'refusal') {
      const { checkRefusal } = await import('./refusal-check.mjs')
      process.stdout.write(`PARITY-REFUSAL ${JSON.stringify(await checkRefusal(name, testCase.dsl, route.refusal))}\n`)
      process.stdout.write(`[ts] ${name}: REFUSAL-CHECK passed\n`)
      return true
    }
    const outDir = join(repoRoot, 'parity', 'out', `ts_${name}`)
    mkdirSync(outDir, { recursive: true })
    process.stderr.write(`[ts] ${name}: ${frames} frames, capture every ${capture}, size ${size}, loop ${loopFrames}, lane ${route.lane}\n`)
    const golden = await runMode(browser, port, 'golden', testCase)
    process.stderr.write(`[ts] ${name} golden: ${golden.length} captures\n`)
    const candidate = await runMode(browser, port, 'candidate', testCase)
    process.stderr.write(`[ts] ${name} candidate: ${candidate.length} captures\n`)
    const mismatch = captureMismatch(testCase.captures, golden, candidate)
    if (mismatch) {
      process.stdout.write(`[FAIL] ${name}: ${mismatch}\n`)
      return false
    }
    const flat = (testCase.inject?.imageLive || testCase.inject?.videoLive) ? flatCapture(golden) : null
    if (flat !== null) {
      process.stdout.write(`[FAIL] ${name}@f${flat}: the golden capture is one flat color\n`)
      return false
    }

    let worst = 0
    let failed = false
    for (let k = 0; k < golden.length; k++) {
      const fr = golden[k].frame
      const gPng = join(outDir, `f${fr}.golden.png`)
      const cPng = join(outDir, `f${fr}.candidate.png`)
      writeFileSync(gPng, toPng(golden[k].data, size))
      writeFileSync(cPng, toPng(candidate[k].data, size))
      const r = spawnSync(PY, [join(repoRoot, 'parity', 'compare.py'), gPng, cPng, `--name=${name}@f${fr}`, '--tolerance', '0', '--ssim-min', '1', '--json'], { encoding: 'utf8' })
      const line = (r.stdout || r.stderr || '').trim()
      process.stdout.write(line + '\n')
      if (!samplePassed(r.status, line, `${name}@f${fr}`)) {
        failed = true
        if (r.status === 0) process.stdout.write(`[FAIL] ${name}@f${fr}: parity/compare.py exited 0 without a verdict\n`)
      }
      const m = /max-abs-diff=([0-9.]+)/.exec(line)
      if (m) worst = Math.max(worst, Number(m[1]))
    }
    process.stdout.write(`[ts] ${name}: worst max-abs-diff across ${golden.length} samples = ${worst}\n`)
    return !failed
}

// Bounded browser teardown: after a wedged case (e.g. a poisoned Windows
// SwiftShader GPU process), browser.close() itself can hang forever — that
// hung the whole chunked run until the runner died (runs 36536453382,
// 36542869365, shard 47of48). Race close() with 30 s, then SIGKILL the
// browser process so the next case starts clean.
async function closeBrowser(browser) {
  let closeTimer
  try {
    await Promise.race([
      browser.close(),
      new Promise((resolve) => { closeTimer = setTimeout(resolve, 30000) }),
    ])
  } catch {
    // fall through to the SIGKILL below
  } finally {
    clearTimeout(closeTimer)
  }
  try {
    browser.process()?.kill('SIGKILL')
  } catch {
    // already gone
  }
}

let browserName = 'chromium'

async function main() {
  const { browserType, launchOptions, pageInitScript } = parityBrowserConfig()
  browserName = browserType.name()
  const { server, port } = await startServer(pageInitScript)
  // launch timeout: a hung chromium launch must fail fast (it previously hung
  // a windows gate until the runner died at ~55-68 min; run 36536453382,
  // shard 47of48, died with 7 cases) instead of hanging past the spawnSync
  // backstop and the hosted VM's observed ~55-minute survival ceiling.
  // A long-lived chromium also accumulates memory across hundreds of page
  // loads (SIGKILL/hang, runs 36477534981+), so it restarts every 25 cases.
  const BROWSER_RESTART_EVERY = 25
  let browser = await browserType.launch(launchOptions)
  try {
    let failed = 0
    for (const [index, testCase] of cases.entries()) {
      // Restart the browser on the periodic schedule AND after any failed case:
      // a wedged case can poison the shared browser/GPU process, and the next
      // case must not inherit it.
      if (index > 0 && index % BROWSER_RESTART_EVERY === 0) {
        await closeBrowser(browser)
        browser = await browserType.launch(launchOptions)
      }
      let ok = false
      try {
        ok = await runCase(browser, port, testCase)
      } catch (error) {
        process.stderr.write(`[ts] ${testCase.name}: ERROR ${error?.stack || error}\n`)
      }
      if (!ok) {
        failed++
        await closeBrowser(browser)
        browser = await browserType.launch(launchOptions)
      }
    }
    if (failed > 0) process.exitCode = 1
  } finally {
    await closeBrowser(browser)
    server.close()
  }
}
main().catch((e) => { process.stderr.write(`[ts] FAILED: ${e?.stack || e}\n`); process.exit(1) })
