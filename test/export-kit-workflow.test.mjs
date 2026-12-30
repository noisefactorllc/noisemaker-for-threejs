import { test } from 'node:test'
import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// fileURLToPath, not URL.pathname: pathname keeps the leading slash of a
// Windows drive path (`/D:/a/...`) and percent-encodes spaces, either of which
// makes bash exit 127 instead of the command's status. The Windows parity jobs
// run `npm test` without skip-unit-tests, so this file runs on windows-2022.
import { fileURLToPath } from 'node:url'

// The export-kit workflow must run the installed-package and served-kit consumer gates on every
// platform the parity matrix covers (Linux, macOS, Windows), and the kit dispatch must wait for
// every installed-package gate. Reads the YAML text: the repository has no YAML parser.
const text = readFileSync(new URL('../.github/workflows/export-kit.yml', import.meta.url), 'utf8')

// The workflow's meaningful lines: full-line and trailing comments removed, so
// a commented-out gate can never satisfy a check below.
function meaningful (source) {
  const out = []
  for (let line of source.split('\n')) {
    line = line.replace(/\s+#[^'"]*$/, '')
    if (line.trim() && !line.trimStart().startsWith('#')) out.push(line)
  }
  return out
}

function jobs (source = text) {
  const lines = meaningful(source)
  const start = lines.indexOf('jobs:')
  const out = {}
  let name = null
  for (const line of lines.slice(start + 1)) {
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line)
    if (m) { name = m[1]; out[name] = []; continue }
    if (name && line.trim()) out[name].push(line)
  }
  return out
}

function runnersOf (body) {
  const joined = body.join('\n')
  const matrix = /matrix:\s*\n\s*os:\s*\[([^\]]+)\]/.exec(joined)
  if (matrix && /runs-on:\s*\$\{\{\s*matrix\.os\s*\}\}/.test(joined)) return matrix[1].split(',').map((s) => s.trim())
  const fixed = /runs-on:\s*([^\s#]+)/.exec(joined)
  return fixed ? [fixed[1]] : []
}

function platformsRunning (script, source = text) {
  const platforms = new Set()
  for (const body of Object.values(jobs(source))) {
    if (!body.some((line) => line.includes(script))) continue
    for (const runner of runnersOf(body)) platforms.add(runner.split('-')[0])
  }
  return [...platforms].sort()
}

test('the installed-package consumer gate runs on Linux, macOS and Windows', () => {
  assert.deepEqual(platformsRunning('parity/installed-consumer.mjs'), ['macos', 'ubuntu', 'windows'])
})

test('the served-kit consumer gate runs on Linux, macOS and Windows', () => {
  assert.deepEqual(platformsRunning('parity/kit-consumer.mjs'), ['macos', 'ubuntu', 'windows'])
})

test('the Safari leg enables safaridriver on hosted macOS and renders through NM_BROWSER=safari', () => {
  const safariJobs = Object.entries(jobs()).filter(([, body]) => body.some((line) => /NM_BROWSER:\s*safari/.test(line)))
  assert.deepEqual(safariJobs.map(([name]) => name), ['parity-safari'])
  const body = safariJobs[0][1]
  assert.deepEqual(runnersOf(body).map((runner) => runner.split('-')[0]), ['macos'])
  assert.ok(body.some((line) => line.includes('sudo /usr/bin/safaridriver --enable')), 'Safari automation must be enabled on the runner')
  assert.ok(body.some((line) => line.includes('scripts/parity-summary noise')), 'the Safari leg must render a sweep case')
})

test('the kit dispatch waits for every installed-package consumer gate', () => {
  const all = jobs()
  const needs = /needs:\s*\[([^\]]+)\]/.exec(all.dispatch.join('\n'))[1].split(',').map((s) => s.trim())
  const consumerJobs = Object.entries(all)
    .filter(([, body]) => body.some((line) => line.includes('parity/installed-consumer.mjs')))
    .map(([name]) => name)
  assert.ok(consumerJobs.length >= 2, `consumer jobs: ${consumerJobs}`)
  for (const name of consumerJobs) assert.ok(needs.includes(name), `dispatch must need ${name}`)
})


// The steps of a job body (from jobs()): each `      - ` line with the lines
// indented under it.
function stepsOf (body) {
  const steps = []
  for (const line of body) {
    if (line.startsWith('      - ')) steps.push([line])
    else if (steps.length && line.startsWith('        ')) steps[steps.length - 1].push(line)
  }
  return steps.map((step) => step.join('\n'))
}

// These checks guard against accidental regressions (a deleted gate, a soft
// fail, a dropped argument). They do not pin the job's text, so a reviewed
// edit such as an action pin bump still passes.
test('the live-input sweep and the live-stream probe gate the Linux and macOS parity job', () => {
  const body = jobs().parity
  assert.ok(body, 'no parity job')
  assert.ok(!body.some((line) => line.includes('continue-on-error')), 'neither the parity job nor a step may soft-fail')
  const steps = stepsOf(body)
  for (const [script, log] of [['parity/sweep-live-inputs.mjs', 'live-inputs'], ['parity/probe-live-streams.mjs', 'live-streams']]) {
    assert.deepEqual(platformsRunning(script), ['macos', 'ubuntu'], script)
    const gate = steps.filter((step) => step.includes(script))
    assert.equal(gate.length, 1, `${script} runs once in the parity job`)
    assert.match(gate[0], new RegExp(`\\n {8}run: bash scripts/gate-step\\.sh parity/out/${log}\\.log node ${script.replace('.', '\\.')}`))
    assert.doesNotMatch(gate[0], /\|\|\s*true/, `${script} must not ignore its exit status`)
  }
})

// A gate step is a `gate-step.sh` wrapper that keeps the command's exit status.
// `tee` alone returns tee's status, so a piped gate reads green after a render
// failure — measured: `bash -e -c 'bash f.sh 2>&1 | tee /dev/null'` exits 0
// for a script that exits 3, and 3 with `set -o pipefail`. Actions adds
// `-eo pipefail` only to a `shell: bash` default, so a tee'd step needs either
// that job default or its own `set -o pipefail`.
test('every step that tees a gate runs under a piped-safe shell', () => {
  const guarded = Object.entries(jobs()).flatMap(([name, body]) => {
    const bashDefault = body.some((line) => /^\s+shell: bash\s*$/.test(line))
    return stepsOf(body)
      .filter((step) => /\|\s*tee\b/.test(step))
      .map((step) => [name, step, bashDefault || /set -o pipefail/.test(step)])
  })
  assert.ok(guarded.length >= 3, `expected several tee'd gate steps, found ${guarded.length}`)
  const lost = guarded.filter(([, , safe]) => !safe).map(([name, step]) => `${name}: ${step.split('\n')[0].trim()}`)
  assert.deepEqual(lost, [], `tee'd steps without pipefail: ${lost.join('; ')}`)
})

// scripts/gate-step.sh emits at most ten ::error annotations per step and exits
// with the command's status (measured: rc=7 for a command that exits 7, rc=0 on
// success, and ten annotations with the summary line first for a command that
// prints twenty FAIL lines and exits 5). Both are what the workflow relies on.
test('the gate wrapper propagates the command status and annotates a failure', () => {
  const script = readFileSync(new URL('../scripts/gate-step.sh', import.meta.url), 'utf8')
  assert.match(script, /^set -uo pipefail$/m, 'gate-step.sh must not run the command with an unset-status shell')
  assert.match(script, /rc=\$\{PIPESTATUS\[0\]\}/, 'gate-step.sh must read the command status, not tee\'s')
  assert.match(script, /exit "\$rc"/, 'gate-step.sh must exit with the command status')
  // fileURLToPath, so the absolute path is one bash can open on every platform
  // (windows-2022 runs this file through the parity job's npm test).
  const wrapper = fileURLToPath(new URL('../scripts/gate-step.sh', import.meta.url))
  const failed = spawnSync('bash', [wrapper, join(tmpdir(), `nm-gate-${process.pid}.log`), 'bash', '-c', 'echo "FAIL  case-a"; exit 7'], { encoding: 'utf8' })
  assert.equal(failed.status, 7, `gate-step.sh did not exit 7: ${failed.stdout}${failed.stderr}`)
  assert.match(failed.stdout + failed.stderr, /::error::FAIL {2}case-a/)
  const passed = spawnSync('bash', [wrapper, join(tmpdir(), `nm-gate-ok-${process.pid}.log`), 'true'], { encoding: 'utf8' })
  assert.equal(passed.status, 0, `gate-step.sh did not exit 0: ${passed.stdout}${passed.stderr}`)
  assert.doesNotMatch(passed.stdout + passed.stderr, /::error::/)
})

// The annotation budget is a hard cap: GitHub keeps the first ~10 annotations
// per step, so an uncapped loop would push the summary line out. The log file
// is the diagnostic location the rendered-parity artifact uploads, so it must
// hold the command's whole output even when the annotations are truncated.
test('the gate wrapper caps annotations at ten and keeps the full log', () => {
  const wrapper = fileURLToPath(new URL('../scripts/gate-step.sh', import.meta.url))
  const log = join(tmpdir(), `nm-gate-cap-${process.pid}.log`)
  const command = 'i=0; echo "==== sweep summary"; while [ $i -lt 20 ]; do i=$((i+1)); echo "FAIL  case-$i"; done; exit 5'
  const run = spawnSync('bash', [wrapper, log, 'bash', '-c', command], { encoding: 'utf8' })
  assert.equal(run.status, 5, `gate-step.sh did not exit 5: ${run.stdout}${run.stderr}`)
  const annotations = (run.stdout + run.stderr).split('\n').filter((line) => line.startsWith('::error::'))
  assert.equal(annotations.length, 10, `annotations: ${annotations.length}`)
  assert.match(annotations[0], /::error::==== sweep summary/, 'the summary line must survive the cap')
  assert.ok(readFileSync(log, 'utf8').includes('FAIL  case-20'), 'the log must keep the whole output')
})

test('every served-kit consumer job runs behind a main-only condition', () => {
  const all = jobs()
  const served = Object.entries(all).filter(([, body]) => body.some((line) => line.includes('parity/kit-consumer.mjs')))
  assert.ok(served.length >= 2, `served-kit jobs: ${served.map(([name]) => name)}`)
  for (const [name, body] of served) {
    const condition = body.find((line) => /^ {4}if:/.test(line)) ?? ''
    assert.match(condition, /github\.ref == 'refs\/heads\/main'/, `${name} must run only for main: ${condition}`)
    assert.match(condition, /github\.event_name != 'push'/, `${name} must not run on a push: ${condition}`)
    assert.ok(!body.some((line) => line.includes('continue-on-error')), `${name} must not soft-fail`)
    assert.equal(stepsOf(body).filter((step) => step.includes('parity/kit-consumer.mjs')).length, 1, `${name} runs the served-kit gate once`)
  }
})

// A gate that is only mentioned in a comment must not count as a gate: the
// reader drops comments, so this passes on the workflow as written and fails
// the moment the real step is commented out.
test('the workflow readers ignore commented-out gates', () => {
  const disabled = text
    .replace(/^(\s*)run: bash scripts\/gate-step\.sh parity\/out\/live-inputs\.log.*$/m, '$1# run: bash scripts/gate-step.sh parity/out/live-inputs.log node parity/sweep-live-inputs.mjs')
    .replace(/^(\s*)run: node parity\/kit-consumer\.mjs.*$/gm, '$1# run: node parity/kit-consumer.mjs parity/out/kit-consumer')
  assert.notEqual(disabled, text, 'the probe did not disable a gate')
  assert.deepEqual(platformsRunning('parity/kit-consumer.mjs', disabled), [], 'a commented-out served-kit gate still counted')
  assert.ok(!Object.values(jobs(disabled)).some((body) => body.some((line) => line.includes('parity/sweep-live-inputs.mjs'))), 'a commented-out live-input gate still counted')
})

test('the kit dispatch waits for the parity job', () => {
  const needs = /needs:\s*\[([^\]]+)\]/.exec(jobs().dispatch.join('\n'))
  assert.ok(needs, 'dispatch has no needs list')
  assert.ok(needs[1].split(',').map((name) => name.trim()).includes('parity'), 'dispatch must need parity')
})

test('the 2.x kit dispatch waits for parity and every installed-package consumer gate', () => {
  const all = jobs()
  const needsMatch = /needs:\s*\[([^\]]+)\]/.exec(all['dispatch-2x'].join('\n'))
  assert.ok(needsMatch, 'dispatch-2x has no needs list')
  const needs = needsMatch[1].split(',').map((name) => name.trim())
  assert.ok(needs.includes('parity'), 'dispatch-2x must need parity')
  const consumerJobs = Object.entries(all)
    .filter(([, body]) => body.some((line) => line.includes('parity/installed-consumer.mjs')))
    .map(([name]) => name)
  assert.ok(consumerJobs.length >= 2, `consumer jobs: ${consumerJobs}`)
  for (const name of consumerJobs) assert.ok(needs.includes(name), `dispatch-2x must need ${name}`)
})

// `needs` alone does not gate a release: a job that soft-fails reports success,
// so the dispatch would wait for a red consumer gate and still ship. Neither
// the gate, the steps inside it, nor the dispatch that consumes it may swallow
// a failure.
test('no installed-package consumer gate and no kit dispatch soft-fails', () => {
  const all = jobs()
  const gated = Object.entries(all)
    .filter(([, body]) => body.some((line) => line.includes('parity/installed-consumer.mjs')))
    .map(([name]) => name)
  assert.ok(gated.length >= 2, `consumer jobs: ${gated}`)
  for (const name of [...gated, 'dispatch', 'dispatch-2x']) {
    const body = all[name]
    assert.ok(body, `no ${name} job`)
    assert.ok(!body.some((line) => line.includes('continue-on-error')), `${name} must not soft-fail`)
    for (const step of stepsOf(body)) {
      assert.doesNotMatch(step, /\|\|\s*true/, `${name} must not ignore an exit status`)
    }
  }
})
