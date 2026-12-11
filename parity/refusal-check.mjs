// refusal-check.mjs — the 2.x-lane check of a fixture that the pinned engine refuses.
//
// The port (the stable core) and the reference engine each migrate the original
// source and compile the result. Both outcomes must equal the recorded one: the
// same migrate() revision and report kinds, and the same diagnostic codes. A
// refusal check is never a pixel pass.
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { bootEngine } from '../vendor/engine.mjs'
import { bootCore, registerEffectInstance, finalizeEnums } from '../src/effects/register-effect.js'
import { refusalOutcome } from './fixture-routing.mjs'

let engines = null

async function bootEngines() {
  if (engines) return engines
  const { core: candidate } = await bootEngine()
  const reference = await import('../vendor/noisemaker/noisemaker-shaders-reference.esm.js')
  const manifest = JSON.parse(readFileSync(new URL('../vendor/noisemaker/effects/manifest.json', import.meta.url), 'utf8'))
  await bootCore(reference)
  const choices = {}
  for (const id of Object.keys(manifest)) {
    const [namespace, name] = id.split('/')
    const { default: instance } = await import(new URL(`../vendor/noisemaker/effects/${id}.js`, import.meta.url))
    await registerEffectInstance(reference, namespace, name, instance, choices)
  }
  await finalizeEnums(reference, choices)
  engines = { candidate, reference }
  return engines
}

export async function checkRefusal(name, source, expected) {
  const { candidate, reference } = await bootEngines()
  const outcomes = { candidate: refusalOutcome(candidate, source), reference: refusalOutcome(reference, source) }
  for (const [side, outcome] of Object.entries(outcomes)) {
    if (!isDeepStrictEqual(outcome, expected)) {
      throw new Error(`${name}: ${side} refusal ${JSON.stringify(outcome)} differs from the recorded ${JSON.stringify(expected)}`)
    }
  }
  return { name, ...expected }
}
