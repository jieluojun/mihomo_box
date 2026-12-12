#!/bin/sh
# Local panel download command smoke/regression checks (no network required).
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
TMP=$(mktemp -d "${TMPDIR:-/tmp}/mihomo-panel-test.XXXXXX")
trap 'rm -rf "$TMP"' EXIT HUP INT TERM
SCRIPT="$ROOT/scripts/mihomo.sh"

out=$(WORKDIR="$TMP" MODDIR="$TMP" sh "$SCRIPT" download-panel-status)
case "$out" in *'"stage":"idle"'*) : ;; *) echo "FAIL: unexpected initial status: $out"; exit 1 ;; esac

if WORKDIR="$TMP" MODDIR="$TMP" sh "$SCRIPT" download-panel file:///tmp/panel.zip ui >/dev/null 2>&1; then
  echo 'FAIL: non-http URL accepted'; exit 1
fi
if WORKDIR="$TMP" MODDIR="$TMP" sh "$SCRIPT" download-panel https://github.com/example/panel.zip ../escape >/dev/null 2>&1; then
  echo 'FAIL: traversal path accepted'; exit 1
fi

# The frontend passes the saved config values; the shell endpoint accepts the URL/path,
# applies configured mirror candidates to GitHub archives, validates the zip, then swaps
# the extracted UI only after confirming its root index.html.
grep -q 'download-panel ${shq(panelUrl)} ${shq(panelDir)}' "$ROOT/webroot/ui/js/pages-core.js"
grep -q 'mirror_candidates' "$SCRIPT"
grep -q 'panel_unzip -t' "$SCRIPT"
grep -q 'index.html' "$SCRIPT"
grep -q 'download-panel-cancel' "$ROOT/webroot/ui/js/pages-core.js"
echo 'panel-download regression: PASS (8 checks)'
