import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

// The windows programs gate is sharded (--shard i/N, round-robin over the
// sorted fixture list). This suite asserts the partition property with a
// stubbed batched time-series runner (no browser): the shard ledgers must be
// disjoint and together cover every selected fixture exactly once, and the
// per-shard denominators must sum to the fixture count.
const FIXTURES = 12
const SHARDS = 3

// Shapes checked by this suite that the retired set must not prune; a
// regression that retires a fixture would otherwise show up only as a count
// mismatch. 'bc'/'hs'/'colorspace' are retired unless the catalog lists them.
const RETIRED = ['bc', 'hs', 'colorspace']

function stubTimeseries () {
  return `
import { readFileSync } from 'node:fs'
const argv = process.argv.slice(2)
const i = argv.indexOf('--batch-manifest')
const manifest = JSON.parse(readFileSync(argv[i + 1], 'utf8'))
for (const c of manifest.cases) {
  const name = c.dslPath.split(/[\\\\/]/).pop().replace(/\\.dsl$/, '')
  console.log('[PASS] ' + name + '@f1: max-abs-diff=0.000 mean-abs-diff=0.0000 ssim=1.00000 (tol=0.0, ssim_min=1.0)')
  console.log('[ts] ' + name + ': worst max-abs-diff across 1 samples = 0')
}
`
}

// A self-contained root: sweep-programs.mjs and current-programs.mjs are
// copied in, so currentPrograms' DEFAULT catalog resolves to
// <root>/vendor/noisemaker/effects/manifest.json. That path is a fetched
// submodule in the real checkout (absent in an offline run), so the catalog is
// written here instead of being read from the repository — the swept names
// below are never retired, which keeps the expected counts exact.
function sweepRoot (names) {
  const root = mkdtempSync(join(tmpdir(), 'nm-sweep-shard-'))
  for (const dir of ['parity', 'parity/out', 'parity/programs', 'vendor/noisemaker/effects']) mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, 'vendor/noisemaker/effects/manifest.json'), '{}\n')
  for (const name of names) writeFileSync(join(root, 'parity/programs', `${name}.dsl`), 'noise().write(o0)\n')
  writeFileSync(join(root, 'parity/sweep-programs.mjs'), readFileSync(new URL('../parity/sweep-programs.mjs', import.meta.url)))
  writeFileSync(join(root, 'parity/current-programs.mjs'), readFileSync(new URL('../parity/current-programs.mjs', import.meta.url)))
  writeFileSync(join(root, 'parity/timeseries-stub.mjs'), stubTimeseries())
  return root
}

function sweep (root, args) {
  return spawnSync('node', [join(root, 'parity/sweep-programs.mjs'), ...args], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, NM_TIMESERIES_SCRIPT: join(root, 'parity/timeseries-stub.mjs') },
  })
}

const names = Array.from({ length: FIXTURES }, (_, k) => `fx${String(k).padStart(2, '0')}`)

for (const scenario of ['cover', 'disjoint', 'count', 'invalid-shard']) {
  test(`programs sweep shard partition: ${scenario}`, () => {
    const root = sweepRoot(names)
    try {
      const ledgers = []
      for (let i = 0; i < SHARDS; i++) {
        const run = sweep(root, ['--shard', `${i}/${SHARDS}`])
        assert.equal(run.status, 0, run.stdout + run.stderr)
        assert.ok(run.stdout.includes(`shard=${i}/${SHARDS}`), run.stdout)
        ledgers.push(JSON.parse(readFileSync(join(root, 'parity/out', `mode-ledger.shard${i}of${SHARDS}.json`), 'utf8')))
      }
      if (scenario === 'cover') {
        const union = new Set(ledgers.flatMap((l) => Object.keys(l)))
        assert.equal(union.size, FIXTURES)
        for (const name of names) assert.ok(union.has(name))
      }
      if (scenario === 'disjoint') {
        const seen = new Set()
        for (const l of ledgers) {
          for (const name of Object.keys(l)) {
            assert.ok(!seen.has(name), `fixture rendered twice: ${name}`)
            seen.add(name)
          }
        }
      }
      if (scenario === 'count') {
        assert.equal(ledgers.reduce((sum, l) => sum + Object.keys(l).length, 0), FIXTURES)
      }
      if (scenario === 'invalid-shard') {
        const run = sweep(root, ['--shard', `${SHARDS}/${SHARDS}`])
        assert.notEqual(run.status, 0)
        assert.ok(run.stderr.includes('invalid --shard'), run.stderr)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

// A shard that selects nothing covers nothing: exiting 0 there would upload an
// empty ledger as passing gate evidence. Both ways the selection can empty —
// a typo'd --filter (the list is filtered before sharding, so a stale filter
// empties EVERY shard) and an --exclude that eats the shard's only case — must
// fail, and must not write the ledger the verify step would consume.
for (const [scenario, args, ledgerName] of [
  ['filter', ['--shard', '0/1', '--filter', 'zzz_nomatch'], 'mode-ledger.zzz_nomatch.shard0of1.json'],
  // (aa, bb) round-robin over 2 shards: shard 1/2 owns only bb, so excluding
  // bb empties that shard while shard 0/2 still renders aa.
  ['exclude', ['--shard', '1/2', '--exclude', 'bb'], 'mode-ledger.no_bb.shard1of2.json'],
]) {
  test(`a shard emptied by --${scenario} fails and writes no ledger`, () => {
    const root = sweepRoot(['aa', 'bb'])
    try {
      const run = sweep(root, args)
      assert.notEqual(run.status, 0, run.stdout + run.stderr)
      assert.match(run.stderr, /no parity fixtures matched/)
      assert.throws(() => readFileSync(join(root, 'parity/out', ledgerName), 'utf8'), { code: 'ENOENT' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

test('an unsharded sweep still rejects an empty selection', () => {
  // 'z' is retired, so it is pruned by currentPrograms and --exclude then
  // leaves nothing to render: the unsharded sweep must fail, never write a
  // ledger claiming a sweep that rendered no fixture.
  const root = sweepRoot(['bc', 'z'])
  try {
    const run = sweep(root, ['--exclude', 'z'])
    assert.notEqual(run.status, 0)
    assert.match(run.stderr, /no parity fixtures matched/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('retired fixtures are pruned from the shard partition, not rendered', () => {
  const root = sweepRoot([...RETIRED, 'adjust'])
  try {
    const run = sweep(root, ['--shard', '0/1'])
    assert.equal(run.status, 0, run.stdout + run.stderr)
    const ledger = JSON.parse(readFileSync(join(root, 'parity/out', 'mode-ledger.shard0of1.json'), 'utf8'))
    assert.deepEqual(Object.keys(ledger), ['adjust'])
    assert.match(run.stderr, /\[RETIRED\] bc: filter\/bc is absent from the current engine/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
