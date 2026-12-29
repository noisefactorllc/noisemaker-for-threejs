import assert from 'node:assert/strict'
import test from 'node:test'
import { kitConsumerPassed } from '../parity/kit-consumer-verdict.mjs'

const success = () => ({
  steps: ['kit-inventory', 'engine-source', 'engine-bundles', 'valid-render', 'valid-leg-clean', 'invalid-diagnostic', 'removal']
    .map(name => ({ name, ok: true })),
  gate: [],
})

test('a complete consumer run passes, while any recorded failure remains a failure', () => {
  assert.equal(kitConsumerPassed(success()), true)
  const failed = success()
  failed.gate.push('driver error: navigation timed out')
  assert.equal(kitConsumerPassed(failed), false)
})

test('a leg counts only when its ok flag is strictly boolean true', () => {
  for (const value of [1, 'true', {}, [], undefined, null]) {
    const truthy = success()
    truthy.steps.find(step => step.name === 'valid-leg-clean').ok = value
    assert.equal(kitConsumerPassed(truthy), false, String(value))
  }
  const extra = success()
  extra.steps.push({ name: 'retried-leg', ok: 'yes' })
  assert.equal(kitConsumerPassed(extra), false, 'unexpected leg with a non-boolean ok')
})

test('a required leg that fails once stays failed when it appears twice', () => {
  const replayed = success()
  replayed.steps.push({ name: 'invalid-diagnostic', ok: false })
  assert.equal(kitConsumerPassed(replayed), false)
  const clean = success()
  clean.steps.push({ name: 'invalid-diagnostic', ok: true })
  assert.equal(kitConsumerPassed(clean), true)
})

test('each consumer leg is required even when preceding setup and removal passed', () => {
  for (const { name } of success().steps) {
    const incomplete = success()
    incomplete.steps = incomplete.steps.filter(step => step.name !== name)
    assert.equal(kitConsumerPassed(incomplete), false, name)
    const failed = success()
    failed.steps.find(step => step.name === name).ok = false
    assert.equal(kitConsumerPassed(failed), false, name)
  }
})
