import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { startLoopbackServer } from '../parity/loopback-server.mjs'
import { serveFile } from '../parity/serve-file.mjs'
import { contained, resolveRequestFile } from '../parity/static-handler.mjs'

// A stub server whose listen() never calls back and never errors — the
// sandbox pathology the fallback chain exists for (a wedged bind).
function wedgedServer (log) {
  return {
    once () {},
    removeAllListeners () {},
    listen (port, host, callback) {
      log.push(`listen ${port}`)
      // Neither the bind callback nor 'error' ever fires.
      void callback
    },
    close (callback) {
      log.push('close')
      // A close on a server that never bound reports the failure through its
      // callback (real net.Server) — the helper must hand it a no-op.
      if (callback) callback(new Error('ERR_SERVER_NOT_RUNNING'))
    },
    address () { return { port: 0 } },
  }
}

// The harness servers under parity/ share one shape: resolve the request path
// against a document root through parity/static-handler.mjs, 404 anything that
// escapes the root or is not a file, and hand the rest to serveFile. These
// tests pin that contract on a scratch root using the shipped helper, so a
// regression in containment (segment comparison, decode safety) fails here
// rather than only in a browser driver. Requests are issued over a raw socket:
// fetch() and http.request() normalize dot segments and percent-escapes
// client-side, which would hide whether the handler itself contains the path.
function makeHarness (root, seen) {
  return createServer((req, res) => {
    if (seen) seen.push(req.url)
    if (req.url === '/favicon.ico') { res.statusCode = 204; res.end(); return }
    const p = resolveRequestFile(root, req.url)
    if (p === null || !existsSync(p) || !statSync(p).isFile()) {
      res.statusCode = 404
      res.end('nf')
      return
    }
    serveFile(req, res, p)
  })
}

function scratchRoot (t) {
  const base = mkdtempSync(join(tmpdir(), 'nm-loopback-'))
  const root = join(base, 'root')
  mkdirSync(root)
  writeFileSync(join(base, 'outside.txt'), 'TOPSECRET')
  // A sibling directory sharing the root's leading name: the only path that a
  // bare prefix test wrongly admits.
  mkdirSync(join(base, 'root-sibling'))
  writeFileSync(join(base, 'root-sibling', 'leak.txt'), 'SIBLING')
  writeFileSync(join(root, 'ok.txt'), 'ok-0123456789')
  t.after(() => rmSync(base, { recursive: true, force: true }))
  return { root, base }
}

// Wire-exact HTTP/1.1 over node:net. The path reaches the server verbatim.
function raw (port, { method = 'GET', path, headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    let buffer = ''
    socket.setEncoding('latin1')
    socket.setTimeout(2000, () => {
      socket.destroy()
      reject(new Error(`no response for ${method} ${path}`))
    })
    socket.on('connect', () => {
      const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')
      socket.write(`${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n${extra}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    })
    socket.on('data', (chunk) => { buffer += chunk })
    socket.on('error', reject)
    socket.on('end', () => {
      const split = buffer.indexOf('\r\n\r\n')
      const head = split === -1 ? buffer : buffer.slice(0, split)
      const rest = split === -1 ? '' : buffer.slice(split + 4)
      const status = Number(head.split(' ')[1])
      const length = /^content-length:\s*(\d+)$/im.exec(head)
      resolve({
        status,
        head,
        body: length ? rest.slice(0, Number(length[1])) : rest,
      })
    })
  })
}

test('binds on the ephemeral port by default', async () => {
  const { server, port } = await startLoopbackServer(() => createServer(() => {}))
  assert.ok(Number.isInteger(port) && port > 0, `ephemeral port: ${port}`)
  await new Promise((resolve) => server.close(resolve))
})

test('honors NM_TS_PORT as the first candidate', async () => {
  const previous = process.env.NM_TS_PORT
  process.env.NM_TS_PORT = '43125'
  try {
    const { server, port } = await startLoopbackServer(() => createServer(() => {}))
    assert.equal(port, 43125)
    await new Promise((resolve) => server.close(resolve))
  } finally {
    if (previous === undefined) delete process.env.NM_TS_PORT
    else process.env.NM_TS_PORT = previous
  }
})

test('a refused bind falls through to the next candidate', async () => {
  const refused = {
    once (event, handler) { this.errorHandler = event === 'error' ? handler : this.errorHandler },
    removeAllListeners () {},
    listen (port, host, callback) {
      // The sandbox pathology for explicit fixed ports: EPERM surfaces as an
      // 'error' event, not as a thrown exception and not as silence.
      setImmediate(() => this.errorHandler(new Error('listen EPERM')))
      void port; void host; void callback
    },
    close (callback) { if (callback) callback() },
    address () { return { port: 0 } },
  }
  let firstAttempt = true
  const { server, port } = await startLoopbackServer(() => {
    if (firstAttempt) { firstAttempt = false; return refused }
    return createServer(() => {})
  })
  assert.ok(port > 0)
  await new Promise((resolve) => server.close(resolve))
})

test('a wedged bind times out, is torn down, and falls through', async () => {
  const log = []
  const made = []
  const { server, port } = await startLoopbackServer(() => {
    if (made.length === 0) { const s = wedgedServer(log); made.push(s); return s }
    return createServer(() => {})
  }, { timeoutMs: 60 })
  assert.ok(port > 0)
  assert.deepEqual(log, ['listen 0', 'close'],
    'the wedged server must be closed through the hardened teardown path')
  assert.equal(made.length, 1)
  await new Promise((resolve) => server.close(resolve))
})

test('an exhausted candidate chain rejects with the tried ports', async () => {
  const log = []
  await assert.rejects(
    startLoopbackServer(() => wedgedServer(log), { timeoutMs: 30 }),
    (error) => {
      assert.match(error.message, /^no permitted loopback port \(tried /)
      assert.match(error.message, /0, 43117/)
      return true
    },
  )
  assert.equal(log.filter((entry) => entry === 'close').length, 11,
    'every attempted server is torn down')
})

// Containment is a segment comparison, not a string prefix. Pin both halves:
// a bare prefix test must be wrong for the sibling, and the shipped helper
// must be right for it.
test('containment admits the root and its descendants, never a name-prefix sibling', () => {
  const base = join(sep, 'tmp', 'nm-contain')
  const root = join(base, 'root')
  const sibling = join(base, 'root-sibling', 'leak.txt')

  assert.equal(sibling.startsWith(root), true,
    'precondition: a bare prefix test admits the sibling — the bug being pinned')
  assert.equal(contained(root, sibling), false)
  assert.equal(contained(root, join(root, 'ok.txt')), true)
  assert.equal(contained(root, root), true, 'the root itself is inside the root')
  assert.equal(contained(root, join(root, 'a', 'b', 'c.txt')), true)
  assert.equal(contained(join(sep, 'tmp', 'root'), join(sep, 'tmp', 'rootx')), false)
  // A root that already ends in a separator must not demand a doubled one.
  assert.equal(contained(root + sep, join(root, 'ok.txt')), true)
})

test('resolveRequestFile decodes, joins, and refuses everything outside the root', () => {
  const base = join(sep, 'tmp', 'nm-resolve')
  const root = join(base, 'root')

  assert.equal(resolveRequestFile(root, '/ok.txt'), join(root, 'ok.txt'))
  assert.equal(resolveRequestFile(root, '/ok.txt?x=1'), join(root, 'ok.txt'),
    'a query string is stripped before the lookup')
  assert.equal(resolveRequestFile(root, '/sub/%6Fk.txt'), join(root, 'sub', 'ok.txt'),
    'a valid escape is decoded')

  for (const url of [
    '/../outside.txt',
    '/..%2foutside.txt',
    '/..%2Foutside.txt',
    '/%2e%2e/outside.txt',
    '/%2e%2e%2foutside.txt',
    '/sub/../../outside.txt',
    '/..%2f..%2foutside.txt',
    '/..%2froot-sibling/leak.txt',
    '/..%2Froot-sibling%2Fleak.txt',
  ]) {
    assert.equal(resolveRequestFile(root, url), null, `${url} escapes the root`)
  }

  // Malformed or unusable input is refused, never thrown: decodeURIComponent
  // raises URIError on a bad escape, and a throw here would kill the driver.
  for (const url of ['/%zz', '/%', '/%E0%A4%A', '/a%00b.txt']) {
    assert.doesNotThrow(() => resolveRequestFile(root, url), `${url} does not throw`)
    assert.equal(resolveRequestFile(root, url), null, `${url} is refused`)
  }
  assert.equal(resolveRequestFile(root, ''), root, 'an empty path is the root')
})

// Whatever the input, the helper's contract is one of two outcomes: refuse
// (null) or hand back a path inside the root. Pin the invariant itself rather
// than a list of spellings, so a future rewrite that re-introduces a prefix
// test or an unguarded decode fails here.
test('resolveRequestFile only ever returns a path inside the root', () => {
  const base = join(sep, 'tmp', 'nm-invariant')
  const root = join(base, 'root')
  const hostile = [
    '/ok.txt', '/sub/ok.txt', '/./ok.txt', '//ok.txt', '/ok.txt?x=1',
    '/..', '/../', '/%2e%2e', '/%2e%2e%2f', '/..%5coutside.txt',
    '/%252e%252e/outside.txt', '/%c0%ae%c0%ae/outside.txt', '/%zz', '/%',
    '/%%32%65%%32%65/outside.txt', '/a%00b', '/../../../../etc/passwd',
    `/${'../'.repeat(40)}etc/passwd`, '\\\\..\\outside.txt', '/.ssh/id_rsa',
    '', '?x=1', '#frag', '/..%2f..%2f..%2froot-sibling/leak.txt',
  ]
  for (const url of hostile) {
    const resolved = resolveRequestFile(root, url)
    if (resolved === null) continue
    assert.equal(contained(root, resolved), true, `${JSON.stringify(url)} -> ${resolved} stays inside the root`)
    assert.equal(resolved.startsWith(base + sep + 'root-sibling'), false,
      `${JSON.stringify(url)} never reaches the name-prefix sibling`)
  }
  // Single decode only: a double-encoded dot segment is a literal directory
  // name under the root, not a traversal.
  assert.equal(resolveRequestFile(root, '/%252e%252e/outside.txt'), join(root, '%2e%2e', 'outside.txt'),
    'a double-encoded dot segment is not decoded twice')
})

test('every traversal path is refused at the handler, not just normalized away', async (t) => {
  const { root, base } = scratchRoot(t)
  const seen = []
  const { server, port } = await startLoopbackServer(() => makeHarness(root, seen))
  t.after(() => server.close())

  // `..%2f` is the form a client cannot help with: an escaped separator makes
  // the escape part of a single segment, so no client-side dot-segment removal
  // applies and the encoded request is what the handler sees.
  const cases = [
    '/../outside.txt',
    '/..%2foutside.txt',
    '/..%2Foutside.txt',
    '/%2e%2e/outside.txt',
    '/%2e%2e%2foutside.txt',
    '/sub/../../outside.txt',
    '/..%2f..%2foutside.txt',
    '/..%2froot-sibling/leak.txt',
    '/..%2Froot-sibling%2Fleak.txt',
    '/%zz',
  ]
  for (const path of cases) {
    const response = await raw(port, { path })
    assert.equal(response.status, 404, `${path} reached the handler and was refused`)
    assert.equal(response.body, 'nf', `${path} body`)
  }
  // The wire path is what the handler received, verbatim: no client rewrote a
  // `..` segment or decoded an escape before the server saw it.
  assert.deepEqual(seen, cases, 'each request reached the handler with its exact wire path')

  // The requests above are only meaningful if they really were escapes: prove
  // the same decoded paths exist on disk outside root, so a 404 above cannot
  // come from a missing target.
  assert.equal(readFileSync(join(base, 'outside.txt'), 'utf8'), 'TOPSECRET')
  assert.equal(readFileSync(join(base, 'root-sibling', 'leak.txt'), 'utf8'), 'SIBLING')

  const served = await raw(port, { path: '/ok.txt' })
  assert.equal(served.status, 200)
  assert.equal(served.body, 'ok-0123456789')

  // The malformed escape left the server running and answering.
  const after = await raw(port, { path: '/ok.txt' })
  assert.equal(after.status, 200, 'a refused decode did not wedge the server')
})

test('a missing file, a directory, and the root all answer 404', async (t) => {
  const { root } = scratchRoot(t)
  mkdirSync(join(root, 'dir'))
  const { server, port } = await startLoopbackServer(() => makeHarness(root))
  t.after(() => server.close())

  for (const path of ['/nope.txt', '/dir', '/dir/', '/', '/nope.txt?x=1']) {
    const response = await raw(port, { path })
    assert.equal(response.status, 404, `${path} is not a servable file`)
    assert.equal(response.body, 'nf', `${path} body`)
  }
  // A query string is stripped before the lookup: it neither creates a file nor
  // hides an existing one.
  const withQuery = await raw(port, { path: '/ok.txt?x=1' })
  assert.equal(withQuery.status, 200)
  assert.equal(withQuery.body, 'ok-0123456789')
})

test('the favicon is answered 204 before the file lookup', async (t) => {
  const { root } = scratchRoot(t)
  const { server, port } = await startLoopbackServer(() => makeHarness(root))
  t.after(() => server.close())
  const response = await raw(port, { path: '/favicon.ico' })
  assert.equal(response.status, 204)
  assert.equal(response.body, '')
})

test('a non-GET read returns the file but never modifies it', async (t) => {
  const { root } = scratchRoot(t)
  const target = join(root, 'ok.txt')
  const { server, port } = await startLoopbackServer(() => makeHarness(root))
  t.after(() => server.close())

  // The handler dispatches on path only, so a method encoded as state-changing
  // is still answered as a read. What must hold either way is that no request
  // changes the file on disk and none is answered 405.
  for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
    const response = await raw(port, { method, path: '/ok.txt', body: method === 'GET' ? '' : 'overwrite' })
    assert.equal(response.status, 200, `${method} /ok.txt is answered, not 405`)
    assert.equal(response.body, 'ok-0123456789', `${method} streams the file`)
    assert.equal(readFileSync(target, 'utf8'), 'ok-0123456789', `${method} left the file untouched`)
  }

  const head = await raw(port, { method: 'HEAD', path: '/ok.txt' })
  assert.equal(head.status, 200, 'HEAD is answered with headers')
  assert.match(head.head, /content-length: 13/i, 'HEAD reports the full length')
  assert.equal(head.body, '', 'HEAD carries no body')

  // A method that would delete a missing path is still a 404, not a 405.
  const missing = await raw(port, { method: 'DELETE', path: '/nope.txt' })
  assert.equal(missing.status, 404)
})

test('a server closes cleanly and stops accepting, with no leaked handles', async () => {
  const { server, port } = await startLoopbackServer(() => createServer((req, res) => res.end('ok')))
  const first = await raw(port, { path: '/' })
  assert.equal(first.status, 200)
  assert.equal(first.body, 'ok')

  const error = await new Promise((resolve) => server.close(resolve))
  assert.equal(error, undefined, 'close reports no error for a bound server')
  assert.equal(server.listening, false)
  assert.equal(server.address(), null, 'the port is released')

  // A second close is reported through the callback (ERR_SERVER_NOT_RUNNING),
  // not thrown and not silent: the teardown path in loopback-server.mjs hands
  // close a callback for exactly this case.
  const second = await new Promise((resolve) => server.close(resolve))
  assert.equal(second?.code, 'ERR_SERVER_NOT_RUNNING', 'closing twice reports, never throws')

  // The released port refuses new connections; the attempt must reject, not
  // hang until the raw helper's own timeout.
  await assert.rejects(raw(port, { path: '/' }), /ECONNREFUSED|no response/)
})

// The drivers can be torn down while the browser still has a request in
// flight. close() must let that response finish, must not leave the port
// bound, and must not hang. No sleeps are used here: the handler parks the
// response on a deferred until this test releases it, so the ordering is
// decided by the test, not by how fast the machine is. (Measured separately:
// close() does not resolve until the open connection is gone, and
// http.Server's default keep-alive timeout is 5s — so a peer that never
// closes holds teardown ~5s, which is why the socket is closed as soon as the
// body lands.)
test('a close mid-response flushes that response and still releases the port', async () => {
  let entered
  const requestSeen = new Promise((resolve) => { entered = resolve })
  let unpark
  const parked = new Promise((resolve) => { unpark = resolve })
  const { server, port } = await startLoopbackServer(() =>
    createServer((req, res) => { entered(); parked.then(() => res.end('late')) }))
  const surface = connect(port, '127.0.0.1')
  let wire = ''
  let settle
  const responseDone = new Promise((resolve, reject) => { settle = resolve
    surface.setEncoding('latin1')
    surface.on('connect', () => surface.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'))
    surface.on('data', (chunk) => {
      wire += chunk
      if (wire.endsWith('late')) { surface.destroy(); settle() }
    })
    surface.on('error', reject)
  })

  await requestSeen // the request is in the handler and its response is parked
  assert.equal(server.listening, true, 'the server is still serving when close is called')
  const closed = new Promise((resolve) => server.close(resolve))
  let closedYet = false
  closed.then(() => { closedYet = true })
  // One macrotask is enough for an immediate close to settle; nothing here
  // waits on a timer, so a loaded machine cannot turn this into a false pass.
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(closedYet, false, 'close waits for the in-flight response instead of cutting it off')

  unpark()
  const error = await closed
  assert.equal(error, undefined, 'close then reports no error')
  await responseDone
  assert.equal(server.address(), null, 'the port is released after the flush')

  assert.match(wire, /^HTTP\/1\.1 200 /, 'the pending response was written out')
  assert.ok(wire.endsWith('late'), `the pending body completed: ${JSON.stringify(wire.slice(-32))}`)
  await assert.rejects(raw(port, { path: '/' }), /ECONNREFUSED|no response/)
})

// The behaviour above is pinned against the shipped helper, but the helper is
// only worth anything if the harness drivers actually route through it. The
// drivers need a browser, so they cannot run here; what can be checked is that
// none of them went back to joining the raw request path onto its document
// root, which is the exact form the containment and decode guards exist for.
test('every harness driver resolves static requests through the shared helper', () => {
  const drivers = ['pass-test.mjs', 'screenshot.mjs', 'timeseries.mjs', 'probe-live-streams.mjs']
  const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
  // Any join-of-the-request onto a root, with or without a prefix test.
  const unguarded = /join\(\s*\w*[Rr]oot\s*,\s*decodeURIComponent\(/
  // Precondition: the pattern really does match the pre-hardening spelling, so
  // the doesNotMatch assertions below cannot pass vacuously. Spelled out here
  // rather than read from git so the check does not depend on history.
  assert.match("const p = join(repoRoot, decodeURIComponent(req.url.split('?')[0]))", unguarded)

  for (const name of drivers) {
    const source = read(`parity/${name}`)
    assert.match(source, /import \{ resolveRequestFile \} from '\.\/static-handler\.mjs'/,
      `${name} imports the shared resolver`)
    assert.match(source, /resolveRequestFile\(repoRoot, req\.url\)/,
      `${name} resolves request paths through the helper`)
    assert.doesNotMatch(source, unguarded,
      `${name} no longer joins the raw request path onto its document root`)
  }
  assert.doesNotMatch(read('parity/static-handler.mjs'), unguarded)
})
