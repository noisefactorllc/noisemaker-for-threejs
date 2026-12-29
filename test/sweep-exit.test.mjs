import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

for (const sweep of ['stateful', 'corpus']) {
  for (const scenario of ['pass', 'mismatch', 'missing', 'child-exit', 'failed-sample']) {
    test(`${sweep} sweep ${scenario} preserves the child gate verdict`, () => {
      const root = mkdtempSync(join(tmpdir(), 'nm-sweep-exit-'))
      try {
        for (const dir of ['parity', 'parity/out', 'parity/programs', 'parity/corpus']) mkdirSync(join(root, dir), { recursive: true })
        const script = join(root, 'parity', `sweep-${sweep}.sh`)
        writeFileSync(script, readFileSync(new URL(`../parity/sweep-${sweep}.sh`, import.meta.url)))
        writeFileSync(join(root, 'parity/programs/probe.dsl'), 'noise().write(o0)\n')
        writeFileSync(join(root, 'parity/corpus/probe.dsl'), 'noise().write(o0)\n')
        const delta = scenario === 'mismatch' ? 3 : 0
        writeFileSync(join(root, 'parity/timeseries.mjs'), scenario === 'missing' ? '' : [
          `console.log('[${scenario === 'failed-sample' || delta ? 'FAIL' : 'PASS'}] probe@f15: max-abs-diff=${delta} mean-abs-diff=0 ssim=1')`,
          `console.log('[ts] probe: worst max-abs-diff across 1 samples = ${delta}')`,
          `process.exit(${scenario === 'child-exit' ? 7 : 0})`,
        ].join('\n'))
        const run = spawnSync('bash', [script, ...(sweep === 'stateful' ? ['probe'] : [])], { encoding: 'utf8', timeout: 10000 })
        assert.equal(run.error, undefined)
        if (scenario === 'pass') assert.equal(run.status, 0, run.stdout + run.stderr)
        else assert.notEqual(run.status, 0, run.stdout + run.stderr)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  }
}
function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'nm-sweep-exit-'))
  for (const dir of ['parity', 'parity/out', 'parity/programs', 'parity/corpus']) mkdirSync(join(root, dir), { recursive: true })
  return root
}

// A summary whose value is empty (`= `) or that covers zero samples is not
// evidence of parity; the gate must count it as ERR, not PASS.
for (const [scenario, summary] of [
  ['valueless-summary', '[ts] probe: worst max-abs-diff across 1 samples = '],
  ['zero-sample-summary', '[ts] probe: worst max-abs-diff across 0 samples = 0'],
]) {
  test(`stateful sweep refuses ${scenario} as passing coverage`, () => {
    const root = scratch()
    try {
      writeFileSync(join(root, 'parity', 'sweep-stateful.sh'), readFileSync(new URL('../parity/sweep-stateful.sh', import.meta.url)))
      writeFileSync(join(root, 'parity/programs/probe.dsl'), 'noise().write(o0)\n')
      writeFileSync(join(root, 'parity/timeseries.mjs'), `console.log(${JSON.stringify(summary)})\n`)
      const run = spawnSync('bash', [join(root, 'parity', 'sweep-stateful.sh'), 'probe'], { encoding: 'utf8', timeout: 10000 })
      assert.equal(run.error, undefined)
      assert.notEqual(run.status, 0, run.stdout + run.stderr)
      assert.match(run.stdout, /ERR {2}probe \| child exit=0; valid summary required/)
      assert.match(run.stdout, /PASS=0 FAIL=0 ERR=1/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

// The corpus sweep reads the same `across <n> samples = <v>` summary, so it
// needs the same rule: a summary covering zero samples, or carrying no value,
// is ERR, never PASS.
for (const [scenario, summary] of [
  ['valueless-summary', '[ts] probe: worst max-abs-diff across 1 samples = '],
  ['zero-sample-summary', '[ts] probe: worst max-abs-diff across 0 samples = 0'],
]) {
  test(`corpus sweep refuses ${scenario} as passing coverage`, () => {
    const root = scratch()
    try {
      writeFileSync(join(root, 'parity', 'sweep-corpus.sh'), readFileSync(new URL('../parity/sweep-corpus.sh', import.meta.url)))
      writeFileSync(join(root, 'parity/corpus/probe.dsl'), 'noise().write(o0)\n')
      writeFileSync(join(root, 'parity/timeseries.mjs'), `console.log(${JSON.stringify(summary)})\n`)
      const run = spawnSync('bash', [join(root, 'parity', 'sweep-corpus.sh'), '1', '1', '8'], { encoding: 'utf8', timeout: 10000 })
      assert.equal(run.error, undefined)
      assert.notEqual(run.status, 0, run.stdout + run.stderr)
      assert.match(run.stdout, /ERR {2}probe \| no valid summary; child exit=0/)
      assert.match(run.stdout, /PASS=0 FAIL=0 ERR=1/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

// Index-based sharding: N shards must exist for every i in 0..N-1, and a shard
// that selects no program covers nothing — it cannot exit 0 as a clean gate.
test('corpus sweep accepts a single-shard partition (0/1)', () => {
  const root = scratch()
  try {
    writeFileSync(join(root, 'parity', 'sweep-corpus.sh'), readFileSync(new URL('../parity/sweep-corpus.sh', import.meta.url)))
    writeFileSync(join(root, 'parity/corpus/probe.dsl'), 'noise().write(o0)\n')
    writeFileSync(join(root, 'parity/timeseries.mjs'), 'console.log("[ts] probe: worst max-abs-diff across 1 samples = 0")\n')
    const run = spawnSync('bash', [join(root, 'parity', 'sweep-corpus.sh'), '1', '1', '8', '--shard', '0/1'], { encoding: 'utf8', timeout: 10000 })
    assert.equal(run.error, undefined)
    assert.equal(run.status, 0, run.stdout + run.stderr)
    assert.match(run.stdout, /PASS=1 FAIL=0 ERR=0/)
    assert.match(run.stdout, /shard=0 of 1/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('corpus sweep fails a shard that selects no program', () => {
  const root = scratch()
  try {
    writeFileSync(join(root, 'parity', 'sweep-corpus.sh'), readFileSync(new URL('../parity/sweep-corpus.sh', import.meta.url)))
    writeFileSync(join(root, 'parity/corpus/probe.dsl'), 'noise().write(o0)\n')
    writeFileSync(join(root, 'parity/timeseries.mjs'), 'console.log("[ts] probe: worst max-abs-diff across 1 samples = 0")\n')
    const run = spawnSync('bash', [join(root, 'parity/sweep-corpus.sh'), '1', '1', '8', '--shard', '1/2'], { encoding: 'utf8', timeout: 10000 })
    assert.equal(run.error, undefined)
    assert.notEqual(run.status, 0, run.stdout + run.stderr)
    assert.match(run.stdout + run.stderr, /ERR {2}shard 1\/2 selects no corpus program/)
    assert.doesNotMatch(run.stdout, /PASS=[1-9]/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Corpus-only: a compile failure on either side fails the gate, including for
// the programs whose golden side once failed to compile (4bm9AA).
for (const scenario of ['golden-err-former-exception', 'golden-err', 'candidate-err']) {
  test(`corpus sweep ${scenario} preserves the child gate verdict`, () => {
    const root = mkdtempSync(join(tmpdir(), 'nm-sweep-exit-'))
    try {
      for (const dir of ['parity', 'parity/out', 'parity/corpus']) mkdirSync(join(root, dir), { recursive: true })
      const script = join(root, 'parity', 'sweep-corpus.sh')
      writeFileSync(script, readFileSync(new URL('../parity/sweep-corpus.sh', import.meta.url)))
      const name = scenario === 'golden-err-former-exception' ? '4bm9AA' : 'probe'
      writeFileSync(join(root, `parity/corpus/${name}.dsl`), 'noise().write(o0)\n')
      writeFileSync(join(root, 'parity/timeseries.mjs'), [
        `console.error('[${scenario === 'candidate-err' ? 'candidate' : 'golden'}] ERROR: {"code":"ERR_COMPILATION_FAILED","diagnostics":[{"code":"S001"}]}')`,
        'process.exit(1)',
      ].join('\n'))
      const run = spawnSync('bash', [script, '1', '1', '8'], { encoding: 'utf8', timeout: 10000 })
      assert.equal(run.error, undefined)
      assert.notEqual(run.status, 0, run.stdout + run.stderr)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}
