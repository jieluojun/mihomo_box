#!/bin/sh
# Geo freshness must hash the actual local files, never trust the legacy .geo_hash cache.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
SCRIPT="$ROOT/scripts/mihomo.sh"

if grep -q 'GEO_CACHE=\|_go_cached\|_go_cache_lines' "$SCRIPT"; then
  echo 'FAIL: legacy .geo_hash cache is still used'; exit 1
fi
grep -q 'rm -f "$WORKDIR/.geo_hash"' "$SCRIPT" || { echo 'FAIL: legacy cache is not cleaned up'; exit 1; }
grep -q '_go_local=$(sha256_of "$_go_final")' "$SCRIPT" || { echo 'FAIL: local Geo file is not hashed directly'; exit 1; }
grep -q '\[ "$_go_hash" = "$_go_local" \]' "$SCRIPT" || { echo 'FAIL: freshness is not decided by local-vs-remote hash'; exit 1; }
echo 'geo-local-hash regression: PASS (4 checks)'
