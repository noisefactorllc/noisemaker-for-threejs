// Seeks a loaded <video> and resolves once one fixed decoded frame is the frame
// the element presents, the frame a texture upload reads.
//
// The 'seeked' event is not enough. It reports that the seek finished, and the
// decoded frame can reach the presentation side later. An upload in between
// reads a video with no frame, which is a black texture. The frame callback
// reports the presented frame and its media time, so the wait is on the frame
// and not on timing.
//
//   seek       the time to seek to, in seconds
//   frameTime  the media time of the frame that covers it, in seconds
//
// A seek that lands elsewhere, a decode error, and a frame that is not
// presented within timeoutMs each reject.
//
// A seek "lands" only when currentTime reads back finite. A not-yet-seekable
// element can report NaN, and `|NaN - seek| > tolerance` is false, so an
// unchecked NaN would pass the landing test and wait out the whole timeout.
// The landed/failed decision is made once, so a timing-out wait that a late
// 'seeked' event wakes cannot both resolve and reject.
//
// Every method the wait both calls and tears down is checked up front, and the
// teardown itself cannot decide the outcome: a partial element whose
// cancelVideoFrameCallback is missing or throws would otherwise leave the
// promise pending with its timer already cleared.
const FRAME_TIME_TOLERANCE = 0.001

export function presentVideoFrame (video, options = {}) {
  return new Promise((resolve, reject) => {
    const { seek, frameTime, timeoutMs = 30000 } = options ?? {}
    if (!Number.isFinite(seek) || !Number.isFinite(frameTime)) {
      reject(new Error('a fixed video frame needs a finite seek and frameTime'))
      return
    }
    const has = (name) => typeof video?.[name] === 'function'
    if (video == null || !has('requestVideoFrameCallback') || !has('cancelVideoFrameCallback') ||
        !has('addEventListener') || !has('removeEventListener')) {
      reject(new Error('a fixed video frame needs a video element with frame callbacks'))
      return
    }
    // setTimeout clamps a negative delay to 1ms and warns; a non-finite one
    // never fires, so the wait would have no bound at all.
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      reject(new Error(`a fixed video frame needs a finite non-negative timeoutMs, got ${timeoutMs}`))
      return
    }
    const presented = []
    let seeked = false
    let current = null
    let handle = null
    let timer = null
    let done = false
    // Teardown is best effort. It runs after `done` is set and the timer is
    // cleared, so a throw here would strand a promise nothing can settle.
    const attempt = (action) => {
      try {
        action()
      } catch {
        // An element that cannot cancel or unlisten still gets its result.
      }
    }
    const settle = (error) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (handle !== null) attempt(() => video.cancelVideoFrameCallback(handle))
      attempt(() => video.removeEventListener('seeked', onSeeked))
      attempt(() => video.removeEventListener('error', onError))
      if (error) reject(error)
      else resolve()
    }
    const check = () => {
      if (seeked && current !== null && Math.abs(current - frameTime) <= FRAME_TIME_TOLERANCE) settle()
    }
    const onFrame = (_now, metadata = {}) => {
      if (done) return
      const mediaTime = Number(metadata?.mediaTime)
      // A callback invoked without a media time names no frame; it is recorded
      // for the timeout message and never counts as the fixed frame.
      presented.push(Number.isFinite(mediaTime) ? mediaTime : String(metadata?.mediaTime))
      if (Number.isFinite(mediaTime)) current = mediaTime
      check()
      if (done) return
      // Registered again before returning, so the frame cannot be presented
      // unseen; a re-registration that throws ends the wait instead of it
      // silently watching nothing until the timeout.
      try {
        handle = video.requestVideoFrameCallback(onFrame)
      } catch (error) {
        settle(error instanceof Error ? error : new Error(`video frame callback failed: ${String(error)}`))
      }
    }
    const onSeeked = () => {
      // Read currentTime once, and guard the read: a throwing getter (a
      // detached element, a proxy) would otherwise throw out of the event
      // handler before the wait settles, leaving only the timeout to notice.
      let raw
      try {
        raw = video.currentTime
      } catch (error) {
        settle(error instanceof Error ? error : new Error(`video seek to ${seek} could not read currentTime: ${String(error)}`))
        return
      }
      const landedAt = Number(raw)
      if (!Number.isFinite(landedAt) || Math.abs(landedAt - seek) > FRAME_TIME_TOLERANCE) {
        settle(new Error(`video seek to ${seek} landed at ${raw}`))
        return
      }
      seeked = true
      check()
    }
    const onError = () => settle(new Error(`video failed: ${video.error?.message || 'unknown error'}`))
    timer = setTimeout(() => settle(new Error(
      `no frame at ${frameTime} presented within ${timeoutMs}ms (presented: ${presented.join(', ') || 'none'})`
    )), timeoutMs)
    video.addEventListener('seeked', onSeeked)
    video.addEventListener('error', onError)
    // Registered before the seek, so the frame cannot be presented unseen. If
    // the seek itself throws, the listeners must not outlive the failed call.
    try {
      handle = video.requestVideoFrameCallback(onFrame)
      video.currentTime = seek
    } catch (error) {
      settle(error instanceof Error ? error : new Error(`video seek failed: ${String(error)}`))
    }
  })
}
