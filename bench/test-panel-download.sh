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

# A previously installed panel with a matching remote HTTP fingerprint must short-circuit
# before starting a downloader. Fake curl keeps the check deterministic and offline.
mkdir -p "$TMP/bin" "$TMP/ui" "$TMP/run"
cat > "$TMP/bin/curl" <<'EOF'
#!/bin/sh
printf 'HTTP/2 200\r\nETag: "v1"\r\nContent-Length: 42\r\n\r\n'
EOF
chmod +x "$TMP/bin/curl"
printf 'index' > "$TMP/ui/index.html"
printf '%s\n%s\n%s\n' 'https://example.test/panel.zip' 'ui' 'etag: "v1"||content-length: 42' > "$TMP/run/panel_download.meta"
out=$(PATH="$TMP/bin:$PATH" WORKDIR="$TMP" MODDIR="$TMP" sh "$SCRIPT" download-panel https://example.test/panel.zip ui)
case "$out" in *'PANEL_UPTODATE'*) : ;; *) echo "FAIL: matching panel fingerprint did not short-circuit: $out"; exit 1 ;; esac
status=$(WORKDIR="$TMP" MODDIR="$TMP" sh "$SCRIPT" download-panel-status)
case "$status" in *'"stage":"uptodate"'*) : ;; *) echo "FAIL: no uptodate status: $status"; exit 1 ;; esac

# The frontend passes the saved config values; the shell endpoint accepts the URL/path,
# applies configured mirror candidates to GitHub archives, validates the zip, then swaps
# the extracted UI only after confirming its root index.html.
grep -q 'download-panel ${shq(panelUrl)} ${shq(panelDir)}' "$ROOT/webroot/ui/js/pages-core.js"
grep -q 'mirror_candidates' "$SCRIPT"
grep -q 'panel_unzip -t' "$SCRIPT"
grep -q 'index.html' "$SCRIPT"
grep -q 'download-panel-cancel' "$ROOT/webroot/ui/js/pages-core.js"
echo 'panel-download regression: PASS (8 checks)'
