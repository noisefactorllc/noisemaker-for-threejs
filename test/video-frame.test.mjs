import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { presentVideoFrame } from '../parity/video-frame.mjs'

// A <video> stand-in whose seek and frame presentation the test drives by hand.
class FakeVideo extends EventTarget {
  time = 0
  error = null
  callbacks = new Map()
  nextHandle = 1
  constructor ({ seekable = true } = {}) { super(); this.canSeek = seekable }
  get currentTime () { return this.time }
  set currentTime (value) { this.time = this.canSeek ? value : 0 }
  requestVideoFrameCallback (callback) { this.callbacks.set(this.nextHandle, callback); return this.nextHandle++ }
  cancelVideoFrameCallback (handle) { this.callbacks.delete(handle) }
  seeked () { this.dispatchEvent(new Event('seeked')) }
  present (mediaTime) {
    const pending = [...this.callbacks.values()]
    this.callbacks.clear()
    for (const callback of pending) callback(0, { mediaTime })
  }
}

const target = { seek: 0.5, frameTime: 0.479, timeoutMs: 1000 }
const settled = async (promise) => {
  let state = 'pending'
  promise.then(() => { state = 'resolved' }, () => { state = 'rejected' })
  await new Promise((resolve) => setImmediate(resolve))
  return state
}

test('the seeked event alone does not make a frame drawable', async () => {
  const video = new FakeVideo()
  const frame = presentVideoFrame(video, target)
  video.seeked()
  assert.equal(await settled(frame), 'pending')
  video.present(0.479)
  await frame
})

test('a frame presented before the seeked event still counts', async () => {
  const video = new FakeVideo()
  const frame = presentVideoFrame(video, target)
  video.present(0.479)
  assert.equal(await settled(frame), 'pending')
  video.seeked()
  await frame
})

test('a frame at another time is not the fixed frame', async () => {
  const video = new FakeVideo()
  const frame = presentVideoFrame(video, target)
  video.seeked()
  video.present(0)
  video.present(0.521)
  assert.equal(await settled(frame), 'pending')
  video.present(0.479)
  await frame
})

test('a seek that does not land fails', async () => {
  const video = new FakeVideo({ seekable: false })
  const frame = presentVideoFrame(video, target)
  video.seeked()
  video.present(0)
  await assert.rejects(frame, /seek to 0\.5 landed at 0/)
  assert.equal(video.callbacks.size, 0)
})

test('a frame that is never presented fails in bounded time and names what was presented', async () => {
  const video = new FakeVideo()
  const frame = presentVideoFrame(video, { ...target, timeoutMs: 20 })
  video.seeked()
  video.present(0)
  await assert.rejects(frame, /no frame at 0\.479 presented within 20ms \(presented: 0\)/)
  assert.equal(video.callbacks.size, 0)
})

test('a decode error fails', async () => {
  const video = new FakeVideo()
  const frame = presentVideoFrame(video, target)
  video.error = { message: 'decode failed' }
  video.dispatchEvent(new Event('error'))
  await assert.rejects(frame, /decode failed/)
})

test('a fixture without a fixed frame time fails', async () => {
  await assert.rejects(presentVideoFrame(new FakeVideo(), { seek: 0.5 }), /frameTime/)
})

test('the live video fixture names its frame and the page waits for it', () => {
  const { videoLive } = JSON.parse(readFileSync(new URL('../parity/assets/live-video.inject.json', import.meta.url), 'utf8'))
  assert.equal(videoLive.seek, 0.5)
  assert.equal(videoLive.frameTime, 0.479)
  const page = readFileSync(new URL('../parity/page-timeseries.html', import.meta.url), 'utf8')
  assert.match(page, /await presentVideoFrame\(video, inject\.videoLive\)/)
  assert.match(page, /setUniform\('imageSize', \[video\.videoWidth, video\.videoHeight\]\)/)
})
