#!/usr/bin/env bash
# check-drift.sh — the engine exists in two forms by design (src/ files and
# the inlined copies inside docs/index.html; the extension carries a third
# copy). this is NOT a build step: it fails loudly when any copy drifts from
# the canonical src/ so a human re-syncs (tools/rebuild-demo.py for the demo,
# a plain cp for the extension) instead of the copies silently diverging.
set -euo pipefail
cd "$(dirname "$0")/.."

FILES="vendor/diff.js redline-core.js overlay.js"
status=0

# 1) inlined demo copies (between // @redline-src-begin/-end markers)
for f in $FILES; do
  tmp="$(mktemp)"
  awk -v f="$f" '
    $0 == "// @redline-src-begin " f { on = 1; next }
    $0 == "// @redline-src-end " f   { on = 0 }
    on { print }
  ' docs/index.html > "$tmp"
  if ! diff -u "src/$f" "$tmp" > /dev/null; then
    echo "DRIFT: docs/index.html inlined copy of src/$f differs:"
    diff -u "src/$f" "$tmp" | head -40 || true
    status=1
  else
    echo "ok: docs/index.html <> src/$f"
  fi
  rm -f "$tmp"
done

# 2) extension copies (plain files; skipped until the extension ships)
if [ -d extension ]; then
  for f in $FILES watchdog.js; do
    [ -f "src/$f" ] || continue
    ext="extension/$(basename "$f")"
    if [ ! -f "$ext" ]; then
      echo "DRIFT: $ext missing (src/$f exists)"
      status=1
    elif ! diff -u "src/$f" "$ext" > /dev/null; then
      echo "DRIFT: $ext differs from src/$f:"
      diff -u "src/$f" "$ext" | head -40 || true
      status=1
    else
      echo "ok: $ext <> src/$f"
    fi
  done
fi

if [ "$status" -ne 0 ]; then
  echo "drift check FAILED — re-sync from src/ (tools/rebuild-demo.py / cp to extension/)"
else
  echo "drift check passed"
fi
exit "$status"
