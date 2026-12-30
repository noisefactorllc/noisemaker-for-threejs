// The Safari WebDriver shim behind NM_BROWSER=safari (parity/safari-webdriver.mjs).
// A stand-in safaridriver serves the W3C endpoints the shim uses and runs each
// script it receives in Node against a fake window, so the shim's request,
// evaluate, console relay and session lifecycle are exercised without Safari.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import { startLoopbackServer } from '../parity/loopback-server.mjs'
import { CONSOLE_RECORDER, safari, webdriverCommand } from '../parity/safari-webdriver.mjs'

const FAKE_DRIVER = `
import { createServer } from 'node:http'
const port = Number(process.argv[process.argv.indexOf('--port') + 1])
let active = null
let opened = 0
const visited = []
globalThis.window = { __nm_console: [{ type: 'error', text: 'boom' }, { type: 'warning', text: 'careful' }, { type: 'pageerror', text: 'uncaught' }] }
const send = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ value })) }
createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    const json = body ? JSON.parse(body) : {}
    const parts = req.url.split('/').filter(Boolean)
    if (req.method === 'GET' && req.url === '/status') return send(res, 200, { ready: true })
    if (req.method === 'GET' && req.url === '/visited') return send(res, 200, { visited, opened })
    if (req.method === 'POST' && req.url === '/session') {
      if (active) return send(res, 500, { error: 'session not created', message: 'one session at a time' })
      if (json.capabilities?.alwaysMatch?.browserName !== 'safari') return send(res, 400, { error: 'invalid argument', message: 'browserName' })
      active = 'session-' + (++opened)
      return send(res, 200, { sessionId: active, capabilities: { browserName: 'Safari', browserVersion: '26.0' } })
    }
    if (parts[0] !== 'session' || parts[1] !== active) return send(res, 404, { error: 'invalid session id', message: req.url })
    const command = parts.slice(2).join('/')
    if (req.method === 'DELETE' && command === '') { active = null; return send(res, 200, null) }
    if (command === 'timeouts') return send(res, 200, null)
    if (command === 'url') { visited.push(json.url); return send(res, 200, null) }
    if (command === 'execute/sync') return send(res, 200, new Function(json.script)(...json.args))
    if (command === 'execute/async') {
      return new Function(json.script)(...json.args, (value) => send(res, 200, value))
    }
    send(res, 404, { error: 'unknown command', message: command })
  })
}).listen(port, '127.0.0.1')
`

test('the Safari shim runs a page through WebDriver and relays the recorded console', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'threejs-safaridriver-'))
  const driver = join(dir, 'fake-safaridriver.mjs')
  writeFileSync(driver, FAKE_DRIVER)
  const browser = await safari.launch({ executable: process.execPath, driverArgs: [driver], timeout: 20000 })
  try {
    const page = await browser.newPage()
    assert.equal(browser.version(), '26.0')
    const msgs = []
    page.on('console', (m) => msgs.push(`[${m.type()}] ${m.text()}`))
    page.on('pageerror', (e) => msgs.push(`[pageerror] ${e.message}`))
    await page.goto('http://127.0.0.1:1/parity/page-timeseries.html', { timeout: 5000 })
    assert.equal(await page.waitForFunction(() => true, { timeout: 5000 }), true)
    assert.deepEqual(await page.evaluate(async (a) => ({ doubled: a.n * 2 }), { n: 21 }), { doubled: 42 })
    await assert.rejects(page.evaluate(async () => { throw new Error('render failed') }), /render failed/)
    await page.close()
    assert.deepEqual(msgs, ['[error] boom', '[warning] careful', '[pageerror] uncaught'])

    // Safari takes one session at a time: a closed page frees it for the next.
    const second = await browser.newPage()
    await second.close()
  } finally {
    await browser.close()
    rmSync(dir, { recursive: true, force: true })
  }
  await exitsWithin(browser)
})

test('a page without the console recorder reports a pageerror instead of zero errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'threejs-safaridriver-'))
  const driver = join(dir, 'fake-safaridriver.mjs')
  writeFileSync(driver, FAKE_DRIVER.replace(/globalThis\.window = .*\n/, 'globalThis.window = {}\n'))
  const browser = await safari.launch({ executable: process.execPath, driverArgs: [driver], timeout: 20000 })
  try {
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.close()
    assert.deepEqual(errors, ['console recorder absent: console output was not observed'])
  } finally {
    await browser.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the console recorder keeps console errors, warnings and uncaught errors', () => {
  const window = new EventTarget()
  const seen = []
  const console = { error: (...a) => seen.push(['error', ...a]), warn: (...a) => seen.push(['warn', ...a]) }
  runInNewContext(CONSOLE_RECORDER, { window, console, JSON, String })
  console.error('bad', { message: 'thing' })
  console.warn('soft')
  const error = new Event('error')
  Object.defineProperty(error, 'message', { value: 'uncaught' })
  window.dispatchEvent(error)
  const rejection = new Event('unhandledrejection')
  Object.defineProperty(rejection, 'reason', { value: new Error('rejected') })
  window.dispatchEvent(rejection)
  // A JSON copy: the entries are objects of the recorder's own realm.
  assert.deepEqual(JSON.parse(JSON.stringify(window.__nm_console)), [
    { type: 'error', text: 'bad thing' },
    { type: 'warning', text: 'soft' },
    { type: 'pageerror', text: 'uncaught' },
    { type: 'pageerror', text: 'rejected' },
  ])
  assert.equal(seen.length, 2, 'the original console methods still run')
})

// The same stand-in driver, parameterised so each failure edge is reachable on
// its own. The mode rides in argv (`--mode`), which launch passes through
// driverArgs, so the shim's option surface is untouched; every reply keeps the
// W3C { value } envelope.
const EDGE_DRIVER = `
import { createServer } from 'node:http'
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > -1 ? process.argv[i + 1] : fallback }
const port = Number(arg('port'))
const mode = arg('mode', 'ok')
const delay = Number(arg('delay', 0))
const seen = []
let active = null
let opened = 0
const log = [{ type: 'error', text: 'closing' }]
const send = (res, status, value, raw) => {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(raw === undefined ? JSON.stringify({ value }) : raw)
}
createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    const json = body ? JSON.parse(body) : {}
    // /status is launch's readiness poll and /seen is this test's readback;
    // only the session traffic is interesting to an assertion.
    if (req.url !== '/status' && req.url !== '/seen') seen.push(req.method + ' ' + req.url)
    const parts = req.url.split('/').filter(Boolean)
    if (mode === 'slow' && req.url !== '/status' && req.url !== '/seen') return setTimeout(() => send(res, 200, null), delay)
    if (mode === 'garbage' && req.url !== '/status' && req.url !== '/seen') return send(res, 200, null, '<html>not json</html>')
    if (req.method === 'GET' && req.url === '/status') return send(res, 200, { ready: true })
    if (req.method === 'GET' && req.url === '/seen') return send(res, 200, { seen })
    if (req.method === 'POST' && req.url === '/session') {
      if (mode === 'no-session') return send(res, 200, { capabilities: { browserName: 'Safari', browserVersion: '26.0' } })
      if (mode === 'held') return send(res, 500, { error: 'session not created', message: 'one session at a time' })
      active = 'session-' + (++opened)
      return send(res, 200, { sessionId: active, capabilities: {} })
    }
    if (parts[0] !== 'session' || parts[1] !== active) return send(res, 404, { error: 'invalid session id', message: req.url })
    const command = parts.slice(2).join('/')
    if (req.method === 'DELETE' && command === '') { active = null; return send(res, 200, null) }
    if (command === 'timeouts') return send(res, 200, null)
    if (command === 'url') return send(res, 200, null)
    if (command === 'execute/sync') {
      if (String(json.script).includes('__nm_console')) {
        if (mode === 'no-recorder') return send(res, 200, null)
        if (mode === 'readback-error') return send(res, 500, { error: 'javascript error', message: 'page torn down' })
        return send(res, 200, log)
      }
      return send(res, 200, mode !== 'falsy')
    }
    if (command === 'execute/async') {
      if (mode === 'no-result') return send(res, 200, null)
      if (mode === 'eval-error') return send(res, 200, { error: 'render failed' })
      return send(res, 200, { ok: false, error: 'render failed' })
    }
    send(res, 404, { error: 'unknown command', message: command })
  })
}).listen(port, '127.0.0.1')
`

// browser.close() only asks the driver to stop with SIGTERM. A child that
// ignored it would otherwise hang the whole run, so every teardown waits under
// a bound and a stubborn driver fails one test instead of the suite.
function exitsWithin (browser, ms = 5000) {
  const child = browser.process()
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit)
      reject(new Error(`safaridriver did not exit within ${ms}ms of browser.close()`))
    }, ms)
    function onExit () {
      clearTimeout(timer)
      resolve()
    }
    child.once('exit', onExit)
  })
}

async function launchEdgeDriver (mode, extra = []) {
  const dir = mkdtempSync(join(tmpdir(), 'threejs-safaridriver-'))
  const driver = join(dir, 'edge-safaridriver.mjs')
  writeFileSync(driver, EDGE_DRIVER)
  const browser = await safari.launch({
    executable: process.execPath,
    driverArgs: [driver, '--mode', mode, ...extra],
    timeout: 20000,
  })
  return { browser, dir }
}

test('a driver that exits at once is reported as an exit, not a timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'threejs-safaridriver-'))
  const driver = join(dir, 'exiting-safaridriver.mjs')
  writeFileSync(driver, "import { writeSync } from 'node:fs'\nwriteSync(2, 'no automation permission')\nprocess.exit(3)\n")
  try {
    await assert.rejects(
      safari.launch({ executable: process.execPath, driverArgs: [driver], timeout: 5000 }),
      /safaridriver exited with 3: no automation permission/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a driver that never listens gives up at its launch timeout and is killed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'threejs-safaridriver-'))
  const driver = join(dir, 'silent-safaridriver.mjs')
  writeFileSync(driver, 'setInterval(() => {}, 1000)\n')
  const started = Date.now()
  try {
    await assert.rejects(
      safari.launch({ executable: process.execPath, driverArgs: [driver], timeout: 700 }),
      /safaridriver did not answer on port \d+ within 700ms/,
    )
    // A 700 ms deadline with 250 ms polls must give up near the deadline.
    assert.ok(Date.now() - started < 4000, `launch gave up after ${Date.now() - started}ms`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a session reply without a sessionId is a capability failure, not an empty page', async () => {
  const { browser, dir } = await launchEdgeDriver('no-session')
  try {
    await assert.rejects(browser.newPage(), /safaridriver created no session/)
    assert.equal(browser.pages.size, 0, 'no half-built page is retained')
    assert.equal(browser.version(), '', 'capabilities without a session are not adopted')
  } finally {
    await browser.close()
    rmSync(dir, { recursive: true, force: true })
  }
  await exitsWithin(browser)
})

test('an occupied session surfaces as HTTP 500 with the driver message', async () => {
  const { browser, dir } = await launchEdgeDriver('held')
  try {
    await assert.rejects(
      browser.newPage(),
      /^Error: safaridriver POST \/session: HTTP 500 session not created one session at a time$/,
    )
  } finally {
    await browser.close()
    rmSync(dir, { recursive: true, force: true })
  }
  await exitsWithin(browser)
})

test('close relays the log once, ends the session, and a second close is a no-op', async () => {
  const { browser, dir } = await launchEdgeDriver('ok')
  try {
    const page = await browser.newPage()
    const seen = []
    const errors = []
    page.on('console', (m) => seen.push(`${m.type()}:${m.text()}`))
    page.on('pageerror', (e) => errors.push(e.message))
    await page.close()
    assert.deepEqual(seen, ['error:closing'])
    assert.equal(errors.length, 0, 'reading a live recorder is not a pageerror')
    assert.equal(page.closed, true)
    assert.equal(browser.pages.size, 0)
    // One DELETE ends the session; a second close must not replay the console,
    // report a readback failure against the dead session, or DELETE again.
    await page.close()
    assert.deepEqual(seen, ['error:closing'], 'a second close must not replay the console')
    assert.deepEqual(errors, [], 'a second close must not re-read a dead session')
    const { seen: commands } = await webdriverCommand(browser.port, 'GET', '/seen', undefined, 5000)
    assert.equal(
      commands.filter((s) => s === 'DELETE /session/session-1').length,
      1,
      'the session was ended exactly once',
    )
    await assert.rejects(
      page.command('POST', '/execute/sync', { script: 'return 1', args: [] }, 5000),
      /HTTP 404 invalid session id/,
    )
  } finally {
    await browser.close()
    rmSync(dir, { recursive: true, force: true })
  }
  await exitsWithin(browser)
})

test('browser.close drains an open page so its console is not lost', async () => {
  const { browser, dir } = await launchEdgeDriver('ok')
  const seen = []
  let page
  try {
    page = await browser.newPage()
    page.on('console', (m) => seen.push(`${m.type()}:${m.text()}`))
    await browser.close()
    assert.deepEqual(seen, ['error:closing'])
    assert.equal(browser.pages.size, 0)
    // The session is gone with the drained page: the channel is closed too.
    await assert.rejects(
      page.command('DELETE', '', undefined, 5000),
      /HTTP 404 invalid session id|ECONNRESET/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  await exitsWithin(browser)
})

test('a console readback HTTP error becomes one pageerror and still deletes the session', async () => {
  const { browser, dir } = await launchEdgeDriver('readback-error')
  try {
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.close()
    assert.equal(errors.length, 1)
    assert.equal(
      errors[0],
      'console readback failed: safaridriver POST /session/session-1/execute/sync: HTTP 500 javascript error page torn down',
    )
    // close() must not leak the session even though the readback failed.
    await assert.rejects(page.command('DELETE', '', undefined, 5000), /HTTP 404 invalid session id/)
  } finally {
    await browser.close()
    rmSync(dir, { recursive: true, force: true })
  }
  await exitsWithin(browser)
})

test('a null console readback reports the recorder as absent', async () => {
  const { browser, dir } = await launchEdgeDriver('no-recorder')
  try {
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.close()
    assert.deepEqual(errors, ['console recorder absent: console output was not observed'])
  } finally {
    await browser.close()
    rmSync(dir, { recursive: true, force: true })
  }
  await exitsWithin(browser)
})

test('waitForFunction keeps polling a false reply and stops at its deadline', async () => {
  const { browser, dir } = await launchEdgeDriver('falsy')
  try {
    const page = await browser.newPage()
    const started = Date.now()
    await assert.rejects(page.waitForFunction(() => true, { timeout: 250 }), /waitForFunction timed out after 250ms/)
    assert.ok(Date.now() - started >= 200, `gave up after ${Date.now() - started}ms`)
    const { seen } = await webdriverCommand(browser.port, 'GET', '/seen', undefined, 5000)
    const polls = seen.filter((s) => s === 'POST /session/session-1/execute/sync').length
    assert.ok(polls >= 2, `expected repeated polls, saw ${polls}`)
  } finally {
    await browser.close()
    rmSync(dir, { recursive: true, force: true })
  }
  await exitsWithin(browser)
})

test('evaluate surfaces the page-side failure and an empty reply', async () => {
  // A rejected page script comes back as a protocol-shaped value.error.
  const failed = await launchEdgeDriver('eval-error')
  try {
    const page = await failed.browser.newPage()
    await assert.rejects(
      page.evaluate(async () => { throw new Error('render failed') }),
      /^Error: safaridriver POST \/session\/session-1\/execute\/async: HTTP 200 render failed$/,
    )
  } finally {
    await failed.browser.close()
    rmSync(failed.dir, { recursive: true, force: true })
  }
  await exitsWithin(failed.browser)

  // An async reply without the ok/value envelope is not a page value.
  const empty = await launchEdgeDriver('no-result')
  try {
    const page = await empty.browser.newPage()
    await assert.rejects(page.evaluate(async () => 1), /^Error: evaluate returned no result$/)
  } finally {
    await empty.browser.close()
    rmSync(empty.dir, { recursive: true, force: true })
  }
  await exitsWithin(empty.browser)
})

test('a command timeout names the method, path and bound', async () => {
  const { browser, dir } = await launchEdgeDriver('slow', ['--delay', '1500'])
  try {
    // /session is swallowed by the slow branch, so newPage() hits its own bound.
    await assert.rejects(
      webdriverCommand(browser.port, 'POST', '/session', { capabilities: {} }, 150),
      /^Error: safaridriver POST \/session: no response after 150ms$/,
    )
  } finally {
    await browser.close()
    rmSync(dir, { recursive: true, force: true })
  }
  await exitsWithin(browser)
})

test('a non-JSON reply reports invalid JSON with its HTTP status', async () => {
  const { browser, dir } = await launchEdgeDriver('garbage')
  try {
    // /session answers HTML, so a real launch of this driver cannot parse it.
    await assert.rejects(
      browser.newPage(),
      /^Error: safaridriver POST \/session: invalid JSON \(HTTP 200\)$/,
    )
  } finally {
    await browser.close()
    rmSync(dir, { recursive: true, force: true })
  }
  await exitsWithin(browser)
})

test('a refused connection rejects instead of resolving a fabricated value', async () => {
  const picked = await startLoopbackServer(() => createServer())
  await new Promise((resolve) => picked.server.close(resolve))
  let error
  await assert.rejects(webdriverCommand(picked.port, 'GET', '/status', undefined, 2000), (thrown) => {
    error = thrown
    return thrown instanceof Error
  })
  assert.match(String(error.code || error.message), /ECONNREFUSED|connect/)
})

test('goto posts the caller timeout once, then the URL', async () => {
  const { browser, dir } = await launchEdgeDriver('ok')
  try {
    const page = await browser.newPage()
    await page.goto('http://127.0.0.1:1/parity/page-timeseries.html', { timeout: 1000 })
    const { seen } = await webdriverCommand(browser.port, 'GET', '/seen', undefined, 5000)
    assert.equal(seen.filter((s) => s === 'POST /session/session-1/timeouts').length, 1)
    assert.equal(seen.filter((s) => s === 'POST /session/session-1/url').length, 1)
    assert.deepEqual(seen.slice(-2), ['POST /session/session-1/timeouts', 'POST /session/session-1/url'])
  } finally {
    await browser.close()
    rmSync(dir, { recursive: true, force: true })
  }
  await exitsWithin(browser)
})
