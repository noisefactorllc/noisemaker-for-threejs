// Red/green tests for the explicit blocked-cases exception in
// scripts/verify-shards.mjs: a recorded blocked case is optional coverage
// (absent ledgers are fine, a rendered ledger counts), everything else must
// still be covered exactly once.
//
// The script is spawned against a self-contained root rather than the checkout:
// currentPrograms' DEFAULT catalog is the vendored manifest, a fetched
// submodule that is absent in an offline run. Copying the script and its
// current-programs.mjs sibling into <root>/scripts (and beside it under
// <root>/parity), and writing
// <root>/vendor/noisemaker/effects/manifest.json makes the default resolve to a
// checked-in-here catalog, so the expected set is the fixture list below and no
// environment variable has to reach the spawned process.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { spawnSync } from 'node:child_process'

// octaveWarp additionally exercises the blocked-case exception; it must be a
// real fixture name so the ledger content matches the shipped naming.
const FIXTURES = ['adjust', 'octaveWarp', 'vignette']
const BLOCKED = 'octaveWarp'

function verifyRoot () {
  const root = mkdtempSync(join(tmpdir(), 'verify-shards-test-'))
  for (const dir of ['parity/programs', 'scripts', 'vendor/noisemaker/effects']) mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, 'vendor/noisemaker/effects/manifest.json'), '{}\n')
  for (const name of FIXTURES) writeFileSync(join(root, 'parity/programs', `${name}.dsl`), 'noise().write(o0)\n')
  writeFileSync(join(root, 'scripts/verify-shards.mjs'), readFileSync(new URL('../scripts/verify-shards.mjs', import.meta.url)))
  writeFileSync(join(root, 'scripts/current-programs.mjs'), readFileSync(new URL('../parity/current-programs.mjs', import.meta.url)))
  writeFileSync(join(root, 'parity/current-programs.mjs'), readFileSync(new URL('../parity/current-programs.mjs', import.meta.url)))
  return root
}

function ledgerWith (names) {
  return JSON.stringify(Object.fromEntries(names.map((n) => [n, { pass: true }])))
}

function runWith (root, env, ledgers) {
  return spawnSync(process.execPath, [join(root, 'scripts/verify-shards.mjs'), ...ledgers], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...env },
  })
}

test('a ledger covering every current fixture passes with no blocked cases', () => {
  const root = verifyRoot()
  const ledgerPath = join(root, 'full.json')
  writeFileSync(ledgerPath, ledgerWith(FIXTURES))

  const ok = runWith(root, {}, [ledgerPath])
  assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`)
  assert.match(ok.stdout, new RegExp(`SHARD COVERAGE OK: ${FIXTURES.length}/${FIXTURES.length} fixtures`))
})

test('a blocked case may be absent, and its absence is announced', () => {
  const root = verifyRoot()
  const ledgerPath = join(root, 'minus-octaveWarp.json')
  writeFileSync(ledgerPath, ledgerWith(FIXTURES.filter((n) => n !== BLOCKED)))

  const blocked = runWith(root, { NM_BLOCKED_CASES: BLOCKED }, [ledgerPath])
  assert.equal(blocked.status, 0, `${blocked.stdout}\n${blocked.stderr}`)
  assert.match(blocked.stdout, /BLOCKED \(recorded, not rendered on this platform\): octaveWarp/)
  assert.match(blocked.stdout, new RegExp(`SHARD COVERAGE OK: ${FIXTURES.length - 1}/${FIXTURES.length} fixtures`))

  // Red: the same ledger without the blocked-case env fails on the missing fixture.
  const strict = runWith(root, {}, [ledgerPath])
  assert.notEqual(strict.status, 0)
  assert.match(strict.stdout + strict.stderr, /fixtures missing from the shard ledgers: octaveWarp/)
})

test('a blocked case that IS rendered still counts toward full coverage', () => {
  const root = verifyRoot()
  const ledgerPath = join(root, 'full.json')
  writeFileSync(ledgerPath, ledgerWith(FIXTURES))

  const rendered = runWith(root, { NM_BLOCKED_CASES: BLOCKED }, [ledgerPath])
  assert.equal(rendered.status, 0, `${rendered.stdout}\n${rendered.stderr}`)
  assert.doesNotMatch(rendered.stdout, /BLOCKED/)
  assert.match(rendered.stdout, /SHARD COVERAGE OK: 3\/3 fixtures/)
})

test('a blocked name that is not a current fixture cannot shrink the denominator', () => {
  // NM_BLOCKED_CASES is free text from a job definition; a stale or typo'd name
  // must not count as "optional coverage" and leave the gate comparing against
  // fewer fixtures than the corpus. The union is still checked against the full
  // expected set, so full coverage passes and the name is never consulted.
  const root = verifyRoot()
  const ledgerPath = join(root, 'full.json')
  writeFileSync(ledgerPath, ledgerWith(FIXTURES))

  const stale = runWith(root, { NM_BLOCKED_CASES: 'zzz_not_a_fixture' }, [ledgerPath])
  assert.equal(stale.status, 0, `${stale.stdout}\n${stale.stderr}`)
  assert.match(stale.stdout, new RegExp(`SHARD COVERAGE OK: ${FIXTURES.length}/${FIXTURES.length} fixtures`))

  // And with a genuinely missing fixture, the stale blocked name does not
  // excuse it: the miss is still reported.
  const missingPath = join(root, 'missing.json')
  writeFileSync(missingPath, ledgerWith(FIXTURES.filter((n) => n !== 'adjust')))
  const run = runWith(root, { NM_BLOCKED_CASES: 'zzz_not_a_fixture' }, [missingPath])
  assert.notEqual(run.status, 0)
  assert.match(run.stdout + run.stderr, /fixtures missing from the shard ledgers: adjust/)
})

test('a fixture rendered twice across ledgers fails, naming the duplicate', () => {
  const root = verifyRoot()
  const dup = FIXTURES[0]
  const a = join(root, 'a.json')
  const b = join(root, 'b.json')
  writeFileSync(a, ledgerWith([dup]))
  writeFileSync(b, ledgerWith([dup]))

  const run = runWith(root, {}, [a, b])
  assert.notEqual(run.status, 0)
  assert.match(run.stdout + run.stderr, new RegExp(`fixture rendered twice across shards: ${dup}`))
})

test('an empty ledger set is a usage error, not a vacuous pass', () => {
  const root = verifyRoot()
  const run = runWith(root, {}, [])
  assert.notEqual(run.status, 0)
  assert.match(run.stdout + run.stderr, /usage: verify-shards\.mjs/)
})
