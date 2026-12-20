#!/usr/bin/env bash
set -euo pipefail

# Full user-style live verification in OpenCode:
# real Electron + Go server + MediaRecorder fake microphone + Playwright actions.
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="/tmp/opencode/xvfb/usr/bin:/tmp/opencode/tools/go/bin:$PATH"
export NEXT_TELEMETRY_DISABLED=1

if ! command -v xvfb-run >/dev/null 2>&1; then
  echo "xvfb-run is required. In this environment it is under /tmp/opencode/xvfb/usr/bin." >&2
  exit 1
fi

echo "== Buddy live verification =="
echo "Project: $ROOT"
echo "The Electron window runs on a virtual display; Playwright performs real UI actions."

(
  cd "$ROOT/server"
  go vet ./...
  go test ./...
  go test -tags e2e ./...
)

(
  cd "$ROOT/desktop"
  npm run build
  npm run test:policy
)

(
  cd "$ROOT/e2e"
  node --test spec-coverage.test.mjs
  npm run check:spec
  xvfb-run -a npm test
)

echo
echo "LIVE CHECK PASSED"
echo "For the full narrated user demonstration, open:"
echo "  $ROOT/submission/videos/buddy-full-demo.mp4"
