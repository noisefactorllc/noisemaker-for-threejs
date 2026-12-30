// fixture-routing.mjs — the lane each parity fixture renders in at the pinned engine.
//
// A fixture whose original source the pinned engine compiles renders as it is.
// A fixture that the pinned engine refuses takes the route that the engine's own
// migrate() gives it (parity/fixture-routing.json records each one, and
// test/fixture-routing.test.mjs derives them again from the reference engine):
//
//   migrated              both sides render their own engine's migrate() output.
//   legacyEdition         migrate() adds the `shaders 1` pragma. The golden renders
//                         the original on the pinned 1.x archive. The candidate
//                         renders the pragma program through the port's `shaders 1`
//                         path, on the same archive.
//   excludedExperimental  migrate() adds a camera(...) directive, which is
//                         experimental. The case is not rendered and is not a pass.
//   refusals              migrate() leaves a program the pinned engine refuses. The
//                         port must refuse it as the reference does (migrate revision
//                         and report, diagnostic codes). It is a refusal check, never
//                         a pixel pass. The `shaders 1` path compiles with the same
//                         validator and refuses it as well, so it has no legacy run.
//
// The original fixture bytes never change.
import { readFileSync } from 'node:fs'

export const routing = JSON.parse(readFileSync(new URL('./fixture-routing.json', import.meta.url), 'utf8'))
export const LEGACY_VERSION = routing.legacyEdition.version

export function routeOf(name) {
  if (Object.hasOwn(routing.excludedExperimental, name)) return { lane: 'excluded', reason: routing.excludedExperimental[name] }
  if (Object.hasOwn(routing.refusals, name)) return { lane: 'refusal', refusal: routing.refusals[name] }
  if (routing.legacyEdition.cases.includes(name)) return { lane: 'legacy' }
  if (routing.migrated.includes(name)) return { lane: 'migrated' }
  return { lane: 'standard' }
}

// The original source under the `shaders 1` pragma: the directive goes on the
// line after `search`, where migrate() puts it.
export function legacySource(source) {
  // The pragma goes on the line after `search`, matching migrate(): the search
  // line keeps its own terminator (a lone CR becomes LF, as migrate() emits),
  // and the rest of the document is copied byte for byte. Splitting on '\n'
  // alone left a CR-only document unterminated, so `shaders 1` landed after the
  // last statement instead of after `search`.
  const found = /^([\s\S]*?^[ \t]*search[ \t][^\r\n]*?)(\r\n|\r|\n|$)/m.exec(source)
  if (!found) throw new Error('a legacy-edition program needs a search directive')
  // A lone CR is left in place and the inserted line ends with LF, which is
  // exactly what migrate() emits for CR-only input.
  const terminator = found[2] === '\r' ? '\n' : found[2] || '\n'
  const rest = found[2] === '\r' ? '\r' + source.slice(found[0].length) : source.slice(found[0].length)
  return found[1] + terminator + 'shaders 1\n' + rest
}

const codesOf = (error) => (error?.diagnostics ?? []).map((diagnostic) => diagnostic.code)

// The 2.x lane's outcome for a refused program: migrate() revision and report
// kinds, then the diagnostic codes of compiling the migrate() output.
export function refusalOutcome(core, source) {
  const migrated = core.migrate(source)
  let codes = null
  try {
    core.compileGraph(migrated.source)
  } catch (error) {
    codes = codesOf(error)
  }
  return { revision: migrated.revision, report: migrated.report.map((entry) => entry.kind), codes }
}

// The route the reference engine gives one fixture.
export function deriveRoute(core, source) {
  try {
    core.compileGraph(source)
    return { lane: 'standard' }
  } catch {
    // refused at the pin: route by migrate()
  }
  const migrated = core.migrate(source)
  if (migrated.report.some((entry) => entry.kind === 'pragma')) return { lane: 'legacyEdition', source: migrated.source }
  const camera = migrated.source.split(/\r\n|\r|\n/).find((line) => /^camera\(/.test(line))
  if (camera) return { lane: 'excludedExperimental', reason: camera }
  try {
    core.compileGraph(migrated.source)
    return { lane: 'migrated' }
  } catch {
    return { lane: 'refusals', outcome: refusalOutcome(core, source) }
  }
}
