#!/usr/bin/env bash
# parity/fetch-legacy.sh — vendor the pinned 1.x archive for the legacy-edition lane.
#
# The legacy-edition fixtures (parity/fixture-routing.json) render their golden on
# the published 1.x reference engine, and their candidate through the port's
# `shaders 1` path on the same 1.x effect bundles. Both read this archive, so the
# lane never depends on the moving /1/ CDN alias. The bytes stay ignored.
#
#   bash parity/fetch-legacy.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(node -p "require(process.argv[1]).legacyEdition.version" "$ROOT/parity/fixture-routing.json")"
BASE="https://shaders.noisedeck.app/${VERSION}"
OUT="$ROOT/vendor/noisemaker-legacy"
EFFECTS="$OUT/effects"

# A transient network error on one file is retried a bounded number of times.
# Any file still missing after that fails the fetch.
FETCH=(curl -fsSL --retry 4 --retry-delay 2 --retry-all-errors)

mkdir -p "$EFFECTS"
echo "[legacy] engine $BASE -> $OUT"
"${FETCH[@]}" --max-time 60 "$BASE/noisemaker-shaders-core.esm.js" -o "$OUT/noisemaker-shaders-core.esm.js"
"${FETCH[@]}" --max-time 30 "$BASE/deployment-meta.json" -o "$OUT/deployment-meta.json"
node -e 'const m = require(process.argv[1]); if (m.version !== process.argv[2]) { console.error(`[legacy] archive version ${m.version} != ${process.argv[2]}`); process.exit(1) }' "$OUT/deployment-meta.json" "$VERSION"
"${FETCH[@]}" --max-time 30 "$BASE/effects/manifest.json" -o "$EFFECTS/manifest.json"
codes=$(node -e 'console.log(Object.keys(require(process.argv[1])).join("\n"))' "$EFFECTS/manifest.json")
n=0; ok=0
for id in $codes; do
  n=$((n+1))
  ns="${id%%/*}"; eff="${id##*/}"
  mkdir -p "$EFFECTS/$ns"
  if "${FETCH[@]}" --max-time 30 "$BASE/effects/$ns/$eff.js" -o "$EFFECTS/$ns/$eff.js"; then ok=$((ok+1)); else echo "[legacy]   MISS $id"; fi
done
if [ "$ok" -ne "$n" ]; then echo "[legacy] fetched $ok/$n mini-bundles"; exit 1; fi
echo "$VERSION" > "$OUT/VERSION"
echo "[legacy] done: core + manifest + $ok/$n mini-bundles (version $VERSION)"
