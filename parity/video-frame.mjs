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
const FRAME_TIME_TOLERANCE = 0.001

export function presentVideoFrame (video, { seek, frameTime, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!Number.isFinite(seek) || !Number.isFinite(frameTime)) {
      reject(new Error('a fixed video frame needs a finite seek and frameTime'))
      return
    }
    const presented = []
    let seeked = false
    let current = null
    let handle = null
    let timer = null
    const settle = (error) => {
      clearTimeout(timer)
      video.cancelVideoFrameCallback(handle)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('error', onError)
      if (error) reject(error)
      else resolve()
    }
    const check = () => {
      if (seeked && current !== null && Math.abs(current - frameTime) <= FRAME_TIME_TOLERANCE) settle()
    }
    const onFrame = (_now, { mediaTime }) => {
      current = mediaTime
      presented.push(mediaTime)
      handle = video.requestVideoFrameCallback(onFrame)
      check()
    }
    const onSeeked = () => {
      if (Math.abs(video.currentTime - seek) > FRAME_TIME_TOLERANCE) {
        settle(new Error(`video seek to ${seek} landed at ${video.currentTime}`))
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
    // Registered before the seek, so the frame cannot be presented unseen.
    handle = video.requestVideoFrameCallback(onFrame)
    video.currentTime = seek
  })
}
