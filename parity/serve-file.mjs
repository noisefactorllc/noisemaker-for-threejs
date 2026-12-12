// Streams one file for the harness servers and honors a single byte range.
//
// Chromium can seek a <video> only when its server answers byte ranges. Without
// them the element is not seekable, and a seek quietly lands at 0.
import { createReadStream, statSync } from 'node:fs'

export function serveFile (req, res, path) {
  const size = statSync(path).size
  res.setHeader('Accept-Ranges', 'bytes')
  const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '')
  if (!match || (match[1] === '' && match[2] === '')) {
    res.setHeader('Content-Length', size)
    createReadStream(path).pipe(res)
    return
  }
  const suffix = match[1] === ''
  const start = suffix ? Math.max(0, size - Number(match[2])) : Number(match[1])
  const end = suffix || match[2] === '' ? size - 1 : Math.min(size - 1, Number(match[2]))
  if (start > end) {
    res.statusCode = 416
    res.setHeader('Content-Range', `bytes */${size}`)
    res.end()
    return
  }
  res.statusCode = 206
  res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
  res.setHeader('Content-Length', end - start + 1)
  createReadStream(path, { start, end }).pipe(res)
}
