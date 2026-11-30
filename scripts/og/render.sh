#!/usr/bin/env bash
# Renders scripts/og/og.html to site/assets/og.png (1200x630) with headless Chrome.
set -euo pipefail
root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
chrome="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
"$chrome" --headless=new --hide-scrollbars --force-device-scale-factor=1 \
  --window-size=1200,630 --virtual-time-budget=4000 \
  --screenshot="$root/site/assets/og.png" "file://$root/scripts/og/og.html"
