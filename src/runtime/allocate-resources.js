/**
 * Physical-slot allocation for a compiled 2.x graph (the register-allocation analog).
 *
 * The vendored core pools transient textures with a greedy free list keyed on a
 * single `availableAfter` index. That is unsound for feedback: for
 *
 *   noise().feedback(_id:"q").write(o0)
 *
 * the pass `node_1_feedback` samples `node_0_out` (its live input) and
 * `id_q@filter.feedback__selfTex` (its previous-frame state) in the *same* draw,
 * yet the core hands both `phys_0` — the input's slot is released at the pass
 * that still samples it, then reused by the state the next pass writes.
 *
 * `allocateResources` replaces the free list with interval allocation: every
 * non-global texture owns the closed interval [first use, last use] over the
 * pass list, and two textures share a physical slot only when their intervals
 * are disjoint *and* their specs are pooling-compatible. Same-pass readers,
 * a writer and a reader of the pass, and a texture outliving a write therefore
 * cannot collide by construction.
 *
 * Virtual ids are unchanged; only slot numbering may differ from the core's.
 */

// Usage the runtime assumes when a texture spec omits it (see the core's
// `buildTexturePoolingPlan`, which defaults to these four).
const DEFAULT_USAGE = ['render', 'sample', 'copySrc', 'copyDst']

const isGlobal = (id) => typeof id === 'string' && id.startsWith('global')

const names = (map) => Object.values(map || {}).filter((v) => typeof v === 'string')

/**
 * [start, end] interval over the pass list for every non-global texture.
 * A texture is touched by both the passes that read it and the passes that write
 * it, matching the core's liveness rule (reference/04-resources-pipeline.md §1.1).
 */
export function analyzeLiveness (passes) {
  const range = new Map()
  if (!Array.isArray(passes)) return range
  const touch = (id, i) => {
    if (!id || isGlobal(id)) return
    const r = range.get(id)
    if (!r) range.set(id, { start: i, end: i })
    else { r.start = Math.min(r.start, i); r.end = Math.max(r.end, i) }
  }
  passes.forEach((pass, i) => {
    if (!pass || typeof pass !== 'object') return
    for (const id of names(pass.inputs)) touch(id, i)
    for (const id of names(pass.outputs)) touch(id, i)
    for (const id of names(pass.storageTextures)) touch(id, i)
  })
  return range
}

const specKey = (spec) => {
  if (!spec) return null
  const usage = Array.isArray(spec.usage) ? spec.usage : DEFAULT_USAGE
  return JSON.stringify([
    spec.width,
    spec.height,
    spec.format,
    [...new Set(usage)].sort()
  ])
}

/**
 * True when two textures may occupy one physical slot: identical size, format
 * and usage, and no persistent / mipmapped / 3D lifetime class on either side.
 * This is the same test the runtime's `buildTexturePoolingPlan` applies before
 * it aliases two textures.
 */
export function poolingCompatible (a, b) {
  if (!a || !b) return false
  // Lifetime-class checks come first: one shared spec object (a === b) is still
  // a persistent texture, and its slot must never be handed to a transient one.
  if (a.persistent === true || b.persistent === true) return false
  if (a.mipmaps === true || b.mipmaps === true) return false
  if (a.is3D === true || b.is3D === true) return false
  if (a === b) return true
  return specKey(a) === specKey(b)
}

/**
 * Assign a physical slot (`phys_N`) to every non-global texture of the graph.
 *
 * Textures are visited in first-use order; a slot is reused only when none of
 * its current occupants' intervals overlap the incoming interval and every
 * occupant is spec-compatible with the incoming spec.
 *
 * @param {Array<object>} passes compiled pass list
 * @param {Map<string,object>} [textures] the graph's virtual texture specs
 * @returns {Map<string,string>} virtualId -> physicalId
 */
export function allocateResources (passes, textures = null) {
  const allocations = new Map()
  if (!Array.isArray(passes)) return allocations

  const lifetime = analyzeLiveness(passes)
  const specOf = (id) => (textures instanceof Map ? textures.get(id) : null) ?? null
  const order = [...lifetime.entries()].sort((a, b) => a[1].start - b[1].start || (a[0] < b[0] ? -1 : 1))

  // physical slot -> [{ interval, spec }]
  const slots = new Map()
  let physicalCount = 0

  for (const [id, interval] of order) {
    const spec = specOf(id)
    let assigned = null
    for (const [slot, occupants] of slots) {
      const overlaps = occupants.some((o) => o.interval.start <= interval.end && interval.start <= o.interval.end)
      if (overlaps) continue
      if (!occupants.every((o) => poolingCompatible(o.spec, spec))) continue
      assigned = slot
      break
    }
    if (!assigned) {
      assigned = `phys_${physicalCount++}`
      slots.set(assigned, [])
    }
    slots.get(assigned).push({ interval, spec })
    allocations.set(id, assigned)
  }

  return allocations
}

/**
 * Recompute a compiled graph's `allocations` in place so that no physical slot
 * is shared by textures any single pass samples together, or by a pass's input
 * and output. Idempotent; leaves graphs without a pass list untouched.
 */
export function applyAllocationPlan (graph) {
  if (!graph || !Array.isArray(graph.passes) || !(graph.allocations instanceof Map)) return graph
  const next = allocateResources(graph.passes, graph.textures)
  if (next.size === 0 && graph.allocations.size === 0) return graph
  graph.allocations = next
  return graph
}
