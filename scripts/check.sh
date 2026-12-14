#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

if [ ! -d desktop/node_modules ]; then
  echo "== Installing desktop dependencies"
  npm ci --prefix desktop
fi
if [ ! -d e2e/node_modules ]; then
  echo "== Installing e2e dependencies"
  npm ci --prefix e2e
fi

echo "== Go tests"
(cd server && go test ./...)

echo "== Desktop build"
(cd desktop && npm run build)

echo "== Desktop unit tests"
(cd desktop && npm run test:app && npm run test:policy)

echo "== Specification coverage"
(cd e2e && npm run check:spec)

echo "== Preparing E2E"
if command -v pgrep >/dev/null 2>&1 && pgrep -f 'buddy-e2e-.*/buddy-server' >/dev/null 2>&1; then
  echo "Removing stale E2E Buddy servers from an interrupted run."
  pkill -f 'buddy-e2e-.*/buddy-server' 2>/dev/null || true
  sleep 1
fi
if command -v ss >/dev/null 2>&1; then
  if ss -ltn 2>/dev/null | grep -q '127\.0\.0\.1:8080'; then
    echo "Port 8080 is already in use. Stop the running Buddy app (Ctrl+C) and rerun npm run check." >&2
    ss -ltnp 2>/dev/null | grep '127\.0\.0\.1:8080' >&2 || true
    exit 1
  fi
elif command -v lsof >/dev/null 2>&1; then
  if lsof -nP -iTCP:8080 -sTCP:LISTEN >/dev/null 2>&1; then
    echo "Port 8080 is already in use. Stop the running Buddy app (Ctrl+C) and rerun npm run check." >&2
    lsof -nP -iTCP:8080 -sTCP:LISTEN >&2
    exit 1
  fi
fi

echo "== End-to-end tests"
if [ "$(uname -s)" = "Darwin" ]; then
  (cd e2e && npm test)
elif command -v xvfb-run >/dev/null 2>&1; then
  if [ -n "${CI:-}" ]; then
    (cd e2e && xvfb-run -a npm test)
  else
    # Local Linux containers may lack the Electron sandbox and may expose a
    # Wayland session that ignores Xvfb. CI keeps the sandbox enabled.
    (cd e2e && ELECTRON_DISABLE_SANDBOX=1 WAYLAND_DISPLAY= XDG_SESSION_TYPE=x11 ELECTRON_OZONE_PLATFORM_HINT=x11 xvfb-run -a npm test)
  fi
else
  echo "xvfb-run not found; running E2E against the current display."
  (cd e2e && npm test)
fi
