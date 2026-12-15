#!/usr/bin/env bash
# Renders every board in docs/design/boards/ to docs/design/png/ with headless Chrome, at the size
# the board declares in its "$preview" props. Run it by hand after re-exporting the boards:
#
#   docs/design/render.sh            # 1x
#   SCALE=2 docs/design/render.sh    # 2x, sharper on slides
#
# CHROME overrides the browser binary. Nothing here runs in CI.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
scale="${SCALE:-1}"
chrome="${CHROME:-}"
if [[ -z "$chrome" ]]; then
  for c in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" google-chrome chromium chromium-browser; do
    if command -v "$c" >/dev/null 2>&1 || [[ -x "$c" ]]; then chrome="$c"; break; fi
  done
fi
[[ -n "$chrome" ]] || { echo "no Chrome or Chromium found; set CHROME" >&2; exit 1; }

mkdir -p "$here/png"
for f in "$here"/boards/*.dc.html; do
  name="$(basename "$f" .dc.html)"
  # A component (props with an "editor") is sized by the canvas runtime and does not render alone.
  if grep -q '"editor":' "$f"; then echo "skip $name: component" >&2; continue; fi
  size="$(grep -o '"\$preview":{"width":[0-9]*,"height":[0-9]*}' "$f" | head -n 1 | grep -o '[0-9][0-9]*' | paste -sd, -)"
  [[ -n "$size" ]] || { echo "skip $name: no \$preview size" >&2; continue; }
  "$chrome" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor="$scale" \
    --window-size="$size" --screenshot="$here/png/$name.png" "file://$f" >/dev/null 2>&1
  echo "$name.png ($size, ${scale}x)"
done
