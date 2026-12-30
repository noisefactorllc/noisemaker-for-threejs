// Segment-safe request→file resolution for the qualification drivers.
//
// The drivers all serve their document root by joining the decoded request path
// onto it. Two properties matter and both are easy to get wrong inline:
//
//   * Containment must compare path *segments*. A bare `path.startsWith(root)`
//     admits a sibling directory whose name extends the root's name
//     (`<base>/root-sibling` for root `<base>/root`), so such a sibling is
//     served from outside the root. Comparing against the separator-terminated
//     root admits only the root itself and paths beneath it.
//   * The decode must not throw. `decodeURIComponent` raises URIError on a
//     malformed escape (`/%zz`, `/%%`), and the throw happens inside the
//     request handler, so a single bad request would abort the whole driver.
//
// resolveRequestFile() returns the absolute path for a request that stays
// inside root, or null for anything else. Callers 404 on null; existence and
// file-vs-directory checks stay with the caller so each driver keeps its own
// status/body behaviour.
import { join, sep } from 'node:path'

export function contained (root, path) {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
}

export function resolveRequestFile (root, url) {
  let decoded
  try {
    decoded = decodeURIComponent(String(url || '').split('?')[0])
  } catch {
    return null
  }
  // A decoded NUL is never a servable file, and it is the one byte the fs
  // calls disagree about (existsSync says false, statSync throws
  // ERR_INVALID_ARG_VALUE). Refuse it here so callers cannot trip on it.
  if (decoded.includes('\0')) return null
  const path = join(root, decoded)
  return contained(root, path) ? path : null
}
