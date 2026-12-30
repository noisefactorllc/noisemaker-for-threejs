import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { serveFile } from '../parity/serve-file.mjs'
import { startLoopbackServer } from '../parity/loopback-server.mjs'

const path = fileURLToPath(new URL('../parity/assets/live-video.webm', import.meta.url))
const bytes = readFileSync(path)

test('the harness server answers whole files and single byte ranges', async (t) => {
  const { server, port } = await startLoopbackServer(() => createServer((req, res) => serveFile(req, res, path)))
  t.after(() => server.close())
  const get = async (range) => {
    const response = await fetch(`http://127.0.0.1:${port}/`, { headers: { connection: 'close', ...(range && { range }) } })
    return { status: response.status, range: response.headers.get('content-range'), body: Buffer.from(await response.arrayBuffer()) }
  }
  const size = bytes.length
  assert.deepEqual(await get(), { status: 200, range: null, body: bytes })
  assert.deepEqual(await get('bytes=0-'), { status: 206, range: `bytes 0-${size - 1}/${size}`, body: bytes })
  assert.deepEqual(await get('bytes=10-19'), { status: 206, range: `bytes 10-19/${size}`, body: bytes.subarray(10, 20) })
  assert.deepEqual(await get(`bytes=10-${size + 5}`), { status: 206, range: `bytes 10-${size - 1}/${size}`, body: bytes.subarray(10) })
  assert.deepEqual(await get('bytes=-5'), { status: 206, range: `bytes ${size - 5}-${size - 1}/${size}`, body: bytes.subarray(size - 5) })
  assert.deepEqual(await get(`bytes=${size}-`), { status: 416, range: `bytes */${size}`, body: Buffer.alloc(0) })
})

// An occupied NM_TS_PORT falls through to the next candidate port, so a
// malformed one (a value listen() rejects synchronously with
// ERR_SOCKET_BAD_PORT rather than an 'error' event) must fall through too
// instead of rejecting the whole chain and skipping the permitted ports.
test('a malformed NM_TS_PORT falls through instead of rejecting the bind chain', async (t) => {
  const previous = process.env.NM_TS_PORT
  process.env.NM_TS_PORT = 'not-a-port'
  t.after(() => {
    if (previous === undefined) delete process.env.NM_TS_PORT
    else process.env.NM_TS_PORT = previous
  })
  let bound
  try {
    bound = await startLoopbackServer(() => createServer((req, res) => serveFile(req, res, path)), { timeoutMs: 500 })
  } catch (error) {
    assert.doesNotMatch(String(error?.code || error?.message), /ERR_SOCKET_BAD_PORT/)
    return
  }
  t.after(() => bound.server.close())
  const response = await fetch(`http://127.0.0.1:${bound.port}/`, { headers: { connection: 'close', range: 'bytes=-5' } })
  assert.equal(response.status, 206)
  assert.equal(response.headers.get('content-range'), `bytes ${bytes.length - 5}-${bytes.length - 1}/${bytes.length}`)
})

test('the timeseries harness serves its files through it', () => {
  const driver = readFileSync(new URL('../parity/timeseries.mjs', import.meta.url), 'utf8')
  assert.match(driver, /serveFile\(req, rq, p\)/)
})
