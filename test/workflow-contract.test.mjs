// The 2.x branch's workflow contract.
//
// The test jobs run on every push to 2.x, and every release, notice or
// dispatch job runs only for main. A job runs only for main when its condition
// names refs/heads/main or a workflow_run head branch of main, or when every
// trigger of its workflow is a schedule (which runs only from the default
// branch) or a push or workflow_run filtered to main alone.
//
// Reads the YAML text: the repository has no YAML parser.
import { test } from 'node:test'
import assert from 'node:assert'
import { readFileSync } from 'node:fs'

const WORKFLOWS = new URL('../.github/workflows/', import.meta.url)

// export-kit.yml mixes test jobs and release jobs, so its jobs are checked by
// name. Test jobs must run on every 2.x push (or, for the parity gates, on a
// 2.x dispatch).
const TEST_JOBS = {
  'export-kit.yml': [
    'unit',
    'parity',
    'parity-windows-programs-0of6',
    'parity-windows-programs-1of6',
    'parity-windows-programs-2of6',
    'parity-windows-programs-3of6',
    'parity-windows-programs-4of6',
    'parity-windows-programs-5of12',
    'parity-windows-programs-11of24',
    'parity-windows-programs-23of48',
    'parity-windows-programs-octaveWarp',
    'parity-windows-programs-47of48-no-octaveWarp',
    'parity-windows-stateful',
    'parity-windows-corpus',
    'parity-windows-programs-verify',
    'parity-windows-consumer',
    'parity-consumer',
    'parity-safari'
  ]
}
// Jobs that release, notify or dispatch, or follow the release, and must run
// only for main.
const RELEASE_JOBS = {
  'export-kit.yml': ['dispatch', 'parity-windows-served-kit', 'parity-served-kit']
}
// Manual-only 2.x export-kit dispatch jobs: never triggered by push or schedule,
// gated on refs/heads/2.x + workflow_dispatch + full parity gates, and pinned
// to series=2.0.
const MANUAL_2X_DISPATCH_JOBS = {
  'export-kit.yml': ['dispatch-2x']
}

const MAIN_ONLY_CONDITIONS = [
  /github\.ref\s*==\s*'refs\/heads\/main'/,
  /github\.event\.workflow_run\.head_branch\s*==\s*'main'/
]

const unquote = (s) => s.replace(/^['"]+|['"]+$/g, '')

function partition (text, sep) {
  const at = text.indexOf(sep)
  return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + sep.length)]
}

// Each meaningful line as [indent, text], without full-line or trailing comments.
function readLines (name) {
  const lines = []
  for (let raw of readFileSync(new URL(name, WORKFLOWS), 'utf8').split(/\r?\n/)) {
    raw = raw.replace(/\s+#[^'"]*$/, '')
    if (raw.trim() && !raw.trimStart().startsWith('#')) {
      lines.push([raw.length - raw.replace(/^ +/, '').length, raw.trim()])
    }
  }
  return lines
}

// [key, value, index] for each key one level below lines[start].
function children (lines, start, indent) {
  const found = []
  let child = null
  for (let index = start + 1; index < lines.length; index++) {
    const [depth, text] = lines[index]
    if (depth <= indent) break
    if (child === null) child = depth
    if (depth === child && !text.startsWith('- ')) {
      const [key, value] = partition(text, ':')
      found.push([unquote(key.trim()), value.trim(), index])
    }
  }
  return found
}

// The scalar at lines[index]: inline, or a folded or literal block.
function block (lines, index) {
  const [depth, text] = lines[index]
  const value = partition(text, ':')[1].trim()
  if (!['>', '|'].includes(value.slice(0, 1))) return value
  const parts = []
  for (let later = index + 1; later < lines.length; later++) {
    if (lines[later][0] <= depth) break
    parts.push(lines[later][1])
  }
  return parts.join(' ')
}

function top (lines, key) {
  const index = lines.findIndex(([depth, text]) => depth === 0 && unquote(partition(text, ':')[0].trim()) === key)
  if (index < 0) throw new assert.AssertionError({ message: `no top-level ${key}` })
  return index
}

// Each trigger mapped to its branch filter (null when it has none).
function triggers (name) {
  const lines = readLines(name)
  const start = top(lines, 'on')
  const result = {}
  for (const [event, , index] of children(lines, start, 0)) {
    let branches = null
    for (const [key, inline, child] of children(lines, index, lines[index][0])) {
      if (key !== 'branches') continue
      if (inline.startsWith('[')) {
        branches = inline.replace(/^[[\]]+|[[\]]+$/g, '').split(',').filter((b) => b.trim()).map((b) => unquote(b.trim()))
      } else {
        branches = []
        for (let later = child + 1; later < lines.length; later++) {
          const [depth, text] = lines[later]
          if (depth <= lines[child][0] && !text.startsWith('- ')) break
          if (text.startsWith('- ')) branches.push(unquote(text.slice(2).trim()))
        }
      }
    }
    result[event] = branches
  }
  return result
}

// Each job mapped to its condition ('' when it has none).
function jobs (name) {
  const lines = readLines(name)
  const start = top(lines, 'jobs')
  const result = {}
  for (const [job, , index] of children(lines, start, 0)) {
    let condition = ''
    for (const [key, , child] of children(lines, index, lines[index][0])) {
      if (key === 'if') condition = block(lines, child)
    }
    result[job] = condition
  }
  return result
}

function runsOnlyForMain (name, condition) {
  // A condition with an alternative can hold outside main, so only the
  // triggers can make such a job main-only.
  if (!condition.includes('||') && MAIN_ONLY_CONDITIONS.some((pattern) => pattern.test(condition))) return true
  for (const [event, branches] of Object.entries(triggers(name))) {
    if (event === 'schedule') continue
    if ((event === 'push' || event === 'workflow_run') && branches?.length === 1 && branches[0] === 'main') continue
    return false
  }
  return true
}

for (const [name, names] of Object.entries(TEST_JOBS)) {
  test(`the test jobs of ${name} run on every 2.x push`, () => {
    const found = triggers(name)
    // A push trigger with no branch filter runs on every branch.
    assert.ok('push' in found && (found.push === null || found.push.includes('2.x')), `${name} does not run on a 2.x push`)
    const all = jobs(name)
    for (const job of names) {
      const condition = all[job]
      assert.ok(!condition.includes('refs/heads/main') || condition.includes('refs/heads/2.x'), `${name} job ${job} runs only for main: ${condition}`)
    }
  })
}

for (const [name, names] of Object.entries(RELEASE_JOBS)) {
  test(`every release, notice or dispatch job of ${name} runs only for main`, () => {
    const all = jobs(name)
    assert.ok(Object.keys(all).length, `${name} has no jobs`)
    for (const job of names) assert.ok(runsOnlyForMain(name, all[job]), `${name} job ${job} can run outside main`)
  })
}

// The command lines of one job body: full-line and trailing comments dropped,
// the same way readLines() reads the rest of the workflow, so a commented-out
// flag cannot satisfy a check. Measured: reading the raw file let a commented
// `-f series=2.0` pass.
function liveJobBody (name, job, body = jobBody(name, job)) {
  return body
    .map((line) => line.replace(/\s+#[^'"]*$/, '').trim())
    .filter((line) => line && !line.startsWith('#'))
}

test('manual 2.x export-kit dispatch jobs run only on 2.x workflow_dispatch', () => {
  for (const [name, names] of Object.entries(MANUAL_2X_DISPATCH_JOBS)) {
    const all = jobs(name)
    for (const job of names) {
      assert.ok(job in all, `${name} has no job ${job}`)
      const condition = all[job]
      assert.ok(!condition.includes('||'), `${name} job ${job} condition has alternative: ${condition}`)
      assert.match(condition, /github\.event_name\s*==\s*'workflow_dispatch'/)
      assert.match(condition, /github\.ref\s*==\s*'refs\/heads\/2\.x'/)
      assert.ok(liveJobBody(name, job).includes('-f series=2.0'), `${name} job ${job} dispatches series 2.0`)
    }
  }
})

test('the contract reader finds every workflow trigger and job', () => {
  for (const [name, names] of [...Object.entries(TEST_JOBS), ...Object.entries(RELEASE_JOBS), ...Object.entries(MANUAL_2X_DISPATCH_JOBS)]) {
    assert.ok(Object.keys(triggers(name)).length, `no triggers read from ${name}`)
    const all = jobs(name)
    assert.ok(Object.keys(all).length, `no jobs read from ${name}`)
    for (const job of names) assert.ok(job in all, `${name} has no job ${job}`)
  }
  assert.ok('push' in triggers('export-kit.yml'))
  assert.ok('dispatch' in jobs('export-kit.yml'))
  assert.ok('dispatch-2x' in jobs('export-kit.yml'))
})

// Every job must be classified, or a new job can ship unguarded while the
// three lists above stay green: the reader would never assert anything about
// it. A job listed twice, or a listed job that no longer exists, silently
// weakens the same guarantee.
test('every workflow job is classified exactly once', () => {
  for (const name of new Set([...Object.keys(TEST_JOBS), ...Object.keys(RELEASE_JOBS), ...Object.keys(MANUAL_2X_DISPATCH_JOBS)])) {
    const actual = Object.keys(jobs(name))
    const listed = [
      ...(TEST_JOBS[name] ?? []),
      ...(RELEASE_JOBS[name] ?? []),
      ...(MANUAL_2X_DISPATCH_JOBS[name] ?? [])
    ]
    const duplicates = listed.filter((job, index) => listed.indexOf(job) !== index)
    assert.deepEqual(duplicates, [], `${name} lists a job twice: ${duplicates}`)
    const unclassified = actual.filter((job) => !listed.includes(job))
    assert.deepEqual(unclassified, [], `${name} has unclassified jobs: ${unclassified}`)
    const stale = listed.filter((job) => !actual.includes(job))
    assert.deepEqual(stale, [], `${name} lists jobs that do not exist: ${stale}`)
  }
})

// The raw (comment-preserving) lines of one job body, from its key to the next
// top-level job key.
function jobBody (name, job) {
  const lines = readFileSync(new URL(name, WORKFLOWS), 'utf8').split(/\r?\n/)
  const start = lines.findIndex((line) => line === `  ${job}:`)
  if (start < 0) return []
  const body = []
  for (let index = start + 1; index < lines.length; index++) {
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[index])) break
    body.push(lines[index])
  }
  return body
}

// The reader drops trailing comments, so it must not read `-f series=2.0`
// out of a commented line: measured, commenting the flag out passed while the
// check above read the raw file. The check is now made against live lines; this
// test proves the reader is the thing that distinguishes them, rather than
// pinning the workflow's text (an explanatory comment is still fine).
test('the manual 2.x dispatch pins series 2.0 in a live line, not a comment', () => {
  for (const job of MANUAL_2X_DISPATCH_JOBS['export-kit.yml']) {
    const body = jobBody('export-kit.yml', job)
    assert.ok(body.length, `${job} has no body`)
    const at = body.findIndex((line) => /^\s*-f series=2\.0\s*$/.test(line))
    assert.ok(at >= 0, `${job} must dispatch -f series=2.0`)
    // Mutation check on the reader, not on the file: commenting that one line
    // out must remove it from the live body.
    const disabled = body.map((line, index) => (index === at ? `# ${line.trim()}` : line))
    assert.ok(!liveJobBody('export-kit.yml', job, disabled).includes('-f series=2.0'), 'a commented-out series flag must not count')
  }
})
