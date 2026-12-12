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

test('the timeseries harness serves its files through it', () => {
  const driver = readFileSync(new URL('../parity/timeseries.mjs', import.meta.url), 'utf8')
  assert.match(driver, /serveFile\(req, rq, p\)/)
})
