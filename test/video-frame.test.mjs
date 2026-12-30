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

// Partial and hostile elements: each has real frame callbacks and listeners but
// is missing or breaks one method presentVideoFrame calls.
class NoCancel extends FakeVideo {
  cancelVideoFrameCallback = undefined
}

class NoUnlisten extends FakeVideo {
  removeEventListener = undefined
}

class ThrowingTeardown extends FakeVideo {
  cancelVideoFrameCallback (_handle) { throw new Error('cannot cancel') }
  removeEventListener (_type, _listener) { throw new Error('cannot unlisten') }
}

class RefusesSecondRequest extends FakeVideo {
  requests = 0
  requestVideoFrameCallback (callback) {
    if (this.requests++ > 0) throw new Error('frame callback refused')
    return super.requestVideoFrameCallback(callback)
  }
}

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

test('a seek that reads back NaN has not landed', async () => {
  // A not-yet-seekable element reports NaN; |NaN - seek| > tol is false, so an
  // unchecked read would pass the landing gate and stall until the timeout.
  class StuckAtNaN extends FakeVideo {
    get currentTime () { return NaN }
    set currentTime (_value) {}
  }
  const video = new StuckAtNaN()
  const frame = presentVideoFrame(video, { ...target, timeoutMs: 1000 })
  video.seeked()
  await assert.rejects(frame, /landed at NaN/)
  assert.equal(video.callbacks.size, 0)
})

test('an unusable timeout is rejected instead of running unbounded', async () => {
  await assert.rejects(presentVideoFrame(new FakeVideo(), { ...target, timeoutMs: -5 }), /timeoutMs, got -5/)
  await assert.rejects(presentVideoFrame(new FakeVideo(), { ...target, timeoutMs: Infinity }), /timeoutMs, got Infinity/)
  await assert.rejects(presentVideoFrame(new FakeVideo(), { ...target, timeoutMs: NaN }), /timeoutMs, got NaN/)
})

test('a video without frame callbacks or a throwing seek rejects and leaves nothing behind', async () => {
  await assert.rejects(presentVideoFrame(null, target), /frame callbacks/)
  await assert.rejects(presentVideoFrame({}, target), /frame callbacks/)
  class ThrowingSeek extends FakeVideo {
    set currentTime (value) { throw new Error('seek refused') }
  }
  const video = new ThrowingSeek()
  await assert.rejects(presentVideoFrame(video, target), /seek refused/)
  assert.equal(video.callbacks.size, 0)
  // A cleared listener set means a later event cannot wake the settled wait.
  video.dispatchEvent(new Event('seeked'))
  video.dispatchEvent(new Event('error'))
  assert.equal(video.callbacks.size, 0)
})

test('a partial element without either teardown call rejects instead of hanging', async () => {
  // The card-carrying elements here have frame callbacks and listeners but not
  // every method settle() calls. A guard that only asks for rVFC and
  // addEventListener lets these through, and settle() throws after clearing its
  // timer, so the promise would never settle at all.
  await assert.rejects(presentVideoFrame(new NoCancel(), target), /frame callbacks/)
  await assert.rejects(presentVideoFrame(new NoUnlisten(), target), /frame callbacks/)
})

test('a teardown call that throws still delivers the frame result', async () => {
  // Teardown runs once the timer is gone and the outcome is fixed; a throw in
  // cancel/removeEventListener must not turn a resolved (or rejected) wait into
  // one that never settles.
  const video = new ThrowingTeardown()
  const frame = presentVideoFrame(video, target)
  video.seeked()
  video.present(target.frameTime)
  await frame
  // The same element on a path that rejects: the timeout error must win.
  const missed = new ThrowingTeardown()
  const wait = presentVideoFrame(missed, { ...target, timeoutMs: 10 })
  missed.seeked()
  await assert.rejects(wait, /no frame at 0\.479 presented within 10ms/)
})

test('a frame callback invoked without a media time names no frame', async () => {
  // A callback called with no metadata passes `undefined` to Number, which is
  // NaN; NaN must not be recorded as the presented frame nor match the target.
  const video = new FakeVideo()
  const frame = presentVideoFrame(video, { ...target, timeoutMs: 20 })
  video.seeked()
  video.present(undefined)
  await assert.rejects(frame, /presented: undefined/)
})

test('a failed frame re-registration ends the wait instead of watching nothing', async () => {
  // After a frame is handled the wait re-registers; if the element refuses, no
  // further frame can be seen, so the wait must fail rather than run to the
  // timeout with no way to observe the frame it is waiting for.
  const video = new RefusesSecondRequest()
  const frame = presentVideoFrame(video, { ...target, timeoutMs: 1000 })
  video.seeked()
  video.present(0)
  await assert.rejects(frame, /frame callback refused/)
})

test('a throwing currentTime getter fails the wait instead of stranding it', async () => {
  // currentTime is read once, inside onSeeked. If the read throws, the event
  // handler throws, so the wait must still settle rather than run to timeout.
  class ThrowingRead extends FakeVideo {
    get currentTime () { throw new Error('currentTime unavailable') }
    set currentTime (_value) {}
  }
  const video = new ThrowingRead()
  const frame = presentVideoFrame(video, { ...target, timeoutMs: 30 })
  video.seeked()
  await assert.rejects(frame, /currentTime unavailable/)
})

test('a null or non-numeric timeout is rejected', async () => {
  // Number.isFinite is false for null and for a numeric string; both would
  // otherwise reach setTimeout, which reads them as 0 or 0ms.
  await assert.rejects(presentVideoFrame(new FakeVideo(), { ...target, timeoutMs: null }), /timeoutMs, got null/)
  await assert.rejects(presentVideoFrame(new FakeVideo(), { ...target, timeoutMs: '20' }), /timeoutMs, got 20/)
  await assert.rejects(presentVideoFrame(new FakeVideo()), /finite seek and frameTime/)
})

test('the frame tolerance is inclusive at exactly 0.001', async () => {
  // Times that are exact in binary (1/1024 steps) so the comparison itself, not
  // decimal rounding, decides: 0.5 + 1/1024 is 0.0009765625 off and lands.
  const inside = new FakeVideo()
  const frame = presentVideoFrame(inside, { seek: 0.5, frameTime: 0.5 })
  inside.seeked()
  inside.present(0.5 + 1 / 1024)
  await frame
  // 0.5 + 2/1024 is 0.001953125 off, outside tolerance; it must not resolve.
  const outside = new FakeVideo()
  const miss = presentVideoFrame(outside, { seek: 0.5, frameTime: 0.5, timeoutMs: 20 })
  outside.seeked()
  outside.present(0.5 + 2 / 1024)
  await assert.rejects(miss, /no frame at 0\.5 presented within 20ms/)
  assert.equal(outside.callbacks.size, 0)
})

test('a timeout cannot be followed by a stray resolve', async () => {
  const video = new FakeVideo()
  const frame = presentVideoFrame(video, { ...target, timeoutMs: 10 })
  video.seeked()
  await assert.rejects(frame, /within 10ms/)
  // The wait already settled; a late frame must not re-enter the callback chain.
  video.present(target.frameTime)
  video.seeked()
  assert.equal(video.callbacks.size, 0)
})

test('the live video fixture names its frame and the page waits for it', () => {
  const { videoLive } = JSON.parse(readFileSync(new URL('../parity/assets/live-video.inject.json', import.meta.url), 'utf8'))
  assert.equal(videoLive.seek, 0.5)
  assert.equal(videoLive.frameTime, 0.479)
  const page = readFileSync(new URL('../parity/page-timeseries.html', import.meta.url), 'utf8')
  assert.match(page, /await presentVideoFrame\(video, inject\.videoLive\)/)
  assert.match(page, /setUniform\('imageSize', \[video\.videoWidth, video\.videoHeight\]\)/)
})
