/**
 * Canvas/output/atlas size guards shared by the runtime and integration layers.
 *
 * Zero, negative, and non-finite dimensions reach us from user options, DOM
 * client rects, and resize callbacks. They must never become a texture, render
 * target, or atlas dimension: a NaN or negative size produces NaN uniforms,
 * a divide-by-zero aspect, and a GL error instead of a frame. Callers keep the
 * last valid size (or a safe default) rather than throwing.
 */

const DEFAULT_FALLBACK = Object.freeze({ width: 1, height: 1 })

function isUsable (value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
}

/**
 * Read one size component off `source` as a plain data property.
 * Inherited values (Object.prototype pollution, prototype-shaped option objects)
 * and accessors are not sizes the caller supplied: a getter may throw or return
 * a different value per read, and an inherited width must not become a surface.
 */
function ownDimension (source, key) {
  if (source === null || typeof source !== 'object') return undefined
  const descriptor = Object.getOwnPropertyDescriptor(source, key)
  return descriptor && 'value' in descriptor ? descriptor.value : undefined
}

/** One dimension: a positive integer, otherwise `fallback` when it is usable, else 1. */
export function sanitizeDimension (value, fallback) {
  const finite = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : NaN
  if (Number.isFinite(finite) && finite >= 1) return finite
  return isUsable(fallback) ? Math.floor(fallback) : 1
}

/**
 * A width/height pair. Any invalid component falls back independently to the
 * matching component of `fallback` (previous state) so a 0x0 resize preserves
 * the last good size instead of collapsing the surface.
 */
export function sanitizeSize (width, height, fallback = DEFAULT_FALLBACK) {
  const previous = fallback && typeof fallback === 'object' ? fallback : DEFAULT_FALLBACK
  return {
    width: sanitizeDimension(width, ownDimension(previous, 'width')),
    height: sanitizeDimension(height, ownDimension(previous, 'height')),
  }
}

/** True when the pair can size a texture without a GL error. */
export function isUsableSize (width, height) {
  return isUsable(width) && isUsable(height)
}

/** Aspect ratio for a size, never 0/NaN/Infinity. */
export function safeAspect (width, height, fallback = 1) {
  const size = sanitizeSize(width, height)
  const aspect = size.width / size.height
  return Number.isFinite(aspect) && aspect > 0 ? aspect : (Number.isFinite(fallback) && fallback > 0 ? fallback : 1)
}
