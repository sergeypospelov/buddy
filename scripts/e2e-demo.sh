#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

if [ ! -d e2e/node_modules ]; then
  npm ci --prefix e2e
fi
if [ ! -f desktop/out/index.html ]; then
  npm run build --prefix desktop
fi

# Remove a server left behind by an interrupted E2E run.
if command -v pgrep >/dev/null 2>&1 && pgrep -f 'buddy-e2e-.*/buddy-server' >/dev/null 2>&1; then
  echo "Removing stale E2E Buddy servers."
  pkill -f 'buddy-e2e-.*/buddy-server' 2>/dev/null || true
  sleep 1
fi
if command -v ss >/dev/null 2>&1; then
  if ss -ltn 2>/dev/null | grep -q '127\.0\.0\.1:8080'; then
    echo "Port 8080 is already in use. Stop the running Buddy app (Ctrl+C) and retry." >&2
    ss -ltnp 2>/dev/null | grep '127\.0\.0\.1:8080' >&2 || true
    exit 1
  fi
elif command -v lsof >/dev/null 2>&1; then
  if lsof -nP -iTCP:8080 -sTCP:LISTEN >/dev/null 2>&1; then
    echo "Port 8080 is already in use. Stop the running Buddy app (Ctrl+C) and retry." >&2
    lsof -nP -iTCP:8080 -sTCP:LISTEN >&2
    exit 1
  fi
fi

mkdir -p e2e/test-results/video
rm -f e2e/test-results/video/*.webm
MODE=${1:-}

if [ "$(uname -s)" = "Linux" ] && command -v ffmpeg >/dev/null 2>&1; then
  # Playwright 1.55 has no ffmpeg build for ubuntu26.10. Its video recorder only
  # needs an ffmpeg executable at the expected cache path, so use the system one.
  revision=$(cd e2e && node -p "require('./node_modules/playwright-core/browsers.json').browsers.find((b) => b.name === 'ffmpeg').revision")
  target="$HOME/.cache/ms-playwright/ffmpeg-$revision/ffmpeg-linux"
  if [ ! -x "$target" ]; then
    mkdir -p "$(dirname "$target")"
    ln -sf "$(command -v ffmpeg)" "$target"
    echo "Using system ffmpeg for Playwright video: $target"
  fi
fi

cd e2e
if [ "$(uname -s)" = "Darwin" ]; then
  if [ "$MODE" = "--all" ]; then
    BUDDY_E2E_DEMO=1 BUDDY_E2E_VIDEO_DIR="$PWD/test-results/video" \
      npm test
  else
    BUDDY_E2E_DEMO=1 BUDDY_E2E_VIDEO_DIR="$PWD/test-results/video" \
      npm test -- --grep '\[SD-'
  fi
else
  if [ "$MODE" = "--all" ]; then
    BUDDY_E2E_DEMO=1 BUDDY_E2E_VIDEO_DIR="$PWD/test-results/video" \
      ELECTRON_DISABLE_SANDBOX=1 WAYLAND_DISPLAY= XDG_SESSION_TYPE=x11 \
      ELECTRON_OZONE_PLATFORM_HINT=x11 \
      xvfb-run -a npm test
  else
    BUDDY_E2E_DEMO=1 BUDDY_E2E_VIDEO_DIR="$PWD/test-results/video" \
      ELECTRON_DISABLE_SANDBOX=1 WAYLAND_DISPLAY= XDG_SESSION_TYPE=x11 \
      ELECTRON_OZONE_PLATFORM_HINT=x11 \
      xvfb-run -a npm test -- --grep '\[SD-'
  fi
fi

echo "Videos: $PWD/test-results/video"
