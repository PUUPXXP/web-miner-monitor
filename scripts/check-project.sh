#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
git ls-files -z -- '*.js' '*.mjs' | xargs -0 -n1 node --check
node --test tests/*.test.mjs tests/fleet-reliability.mjs
node tests/os-verify.mjs

test_data=$(mktemp -d)
export MM_HOST=127.0.0.1 MM_PORT=18787 MM_ADMIN_USER=local-ci
export MM_ADMIN_PASSWORD=local-ci-isolated-test MM_DATA_DIR="$test_data" MM_LOG_DIR="$test_data/logs"
base="http://$MM_HOST:$MM_PORT"
node server/app.js > "$test_data/server.log" 2>&1 &
server_pid=$!
cleanup() {
  kill "$server_pid" 2>/dev/null || true
  wait "$server_pid" 2>/dev/null || true
  node -e 'require("node:fs").rmSync(process.env.MM_DATA_DIR, {recursive:true,force:true})'
}
trap cleanup EXIT
if ! curl -fsS --retry 10 --retry-connrefused --retry-delay 1 "$base/api/health" >/dev/null; then
  cat "$test_data/server.log"
  exit 1
fi
node tests/e2e.mjs "$base"
node tests/update-e2e.mjs "$base"
