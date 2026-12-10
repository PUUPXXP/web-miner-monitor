#!/usr/bin/env bash
set -euo pipefail

archive=${1:?release archive required}
expected_sha=${2:?expected SHA-256 required}
project=${3:-/opt/web-miner-monitor}
health_url=${4:-http://127.0.0.1:32011/api/health}
service=web-miner-monitor

if [[ ! "$expected_sha" =~ ^[0-9a-f]{64}$ ]]; then exit 2; fi
printf '%s  %s\n' "$expected_sha" "$archive" | sha256sum -c -
staging=$(mktemp -d /var/tmp/miner-monitor-release.XXXXXX)
backup="$staging/backup"
payload="$staging/payload"
mkdir "$backup" "$payload"
tar --no-same-owner -xzf "$archive" -C "$payload"
node "$payload/scripts/release.mjs" verify "$payload"
commit=$(node -p 'require(process.argv[1]).commit' "$payload/release.json")
mapfile -d '' -t files < <(node -e '
const m = require(process.argv[1]);
for (const f of [...m.files.map(entry => entry.file), "release.json"]) process.stdout.write(f + "\0");
' "$payload/release.json")

# Schedules and live data use the existing project directory. Back up only release-managed paths.
for file in "${files[@]}"; do
  target="$project/$file"
  if [[ -e "$target" || -L "$target" ]]; then
    mkdir -p "$backup/$(dirname "$file")"
    cp -a "$target" "$backup/$file"
  fi
done
rollback() {
  for file in "${files[@]}"; do
    if [[ -e "$backup/$file" || -L "$backup/$file" ]]; then
      cp -a "$backup/$file" "$project/$file"
    else
      unlink "$project/$file" 2>/dev/null || true
    fi
  done
  systemctl restart "$service"
}
apply() {
  for file in "${files[@]}"; do
    mkdir -p "$project/$(dirname "$file")" || return 1
    cp -p "$payload/$file" "$project/$file" || return 1
  done
  node "$project/scripts/release.mjs" verify "$project" || return 1
  systemctl restart "$service" || return 1
  for attempt in {1..12}; do
    if info=$(curl -fsS --max-time 3 "$health_url") && node -e '
      const [json, commit] = process.argv.slice(1);
      const health = JSON.parse(json);
      if (!health.ok || health.commit !== commit) process.exit(1);
    ' "$info" "$commit"; then
      systemctl is-active "$service"
      return
    fi
    sleep 1
  done
  return 1
}
if ! apply; then
  rollback
  exit 1
fi
printf 'Release %s is active. Rollback files: %s\n' "$commit" "$backup"
