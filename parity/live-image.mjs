// The installed-consumer gate's test that a readback is a live image: every
// sample present, a full-range peak, a real spread and a non-black mean. A
// constant image (no spread) and an all-zero image (no peak, black mean) fail.
// It sets no floor on the darkest sample: the engine's own output reaches 0 in
// part of a noise field, so a floor would reject a correct render.
export function isLiveImage(stats, samples) {
  return Boolean(stats) && stats.samples === samples &&
    stats.max >= 1 && stats.max - stats.min > 0.5 && stats.mean > 0.1
}
