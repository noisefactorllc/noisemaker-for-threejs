// The installed-consumer gate's test that a readback is a live image: every
// sample present, a full-range peak, a real spread and a non-black mean. A
// constant image (no spread) and an all-zero image (no peak, black mean) fail.
// It sets no floor on the darkest sample: the engine's own output reaches 0 in
// part of a noise field, so a floor would reject a correct render.
//
// "Every sample present" needs a usable count. A stats object that carries no
// count of its own, a non-positive or fractional count, and a readback whose
// min, max or mean is not finite (an empty reduction, a divide by zero) all
// fail. An infinite extreme would otherwise satisfy both `max >= 1` and the
// spread gate; NaN already fails every comparison, and the finiteness gate
// keeps that true if the gates are ever reordered or loosened.
export function isLiveImage(stats, samples) {
  if (!stats) return false
  if (!Number.isInteger(samples) || samples <= 0) return false
  if (stats.samples !== samples) return false
  const { min, max, mean } = stats
  if (!Number.isFinite(min) || !Number.isFinite(max) || !Number.isFinite(mean)) return false
  return max >= 1 && max - min > 0.5 && mean > 0.1
}
