#!/bin/sh
set -eu
umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cfg=/etc/mineros/agent.json
field() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get(sys.argv[2],""))' "$1" "$2"; }
server=$(field "$cfg" serverUrl)
token=$(field "$cfg" token)
[ -n "$token" ] || token=$(field /var/lib/mineros/agent-state.json token)
curl -fsS --max-time 20 "$server/api/os/manifest" -o "$tmp/manifest"
python3 -c 'import json,sys;json.dump(json.load(open(sys.argv[1]))["agentArtifact"],sys.stdout)' "$tmp/manifest" > "$tmp/artifact"
version=$(field "$tmp/artifact" version)
[ "$version" != "$(cat /opt/mineros/VERSION)" ] || exit 0
url=$(field "$tmp/artifact" url)
case "$url" in /api/agent/bundle.tar.gz\?sha256=*) ;; *) exit 1;; esac
curl -fsS --max-time 120 -H "x-rig-token: $token" "$server$url" -o "$tmp/agent.tgz"
printf '%s  %s\n' "$(field "$tmp/artifact" sha256)" "$tmp/agent.tgz" | sha256sum -c -
tar -xzf "$tmp/agent.tgz" -C "$tmp"
/bin/sh /opt/mineros/agent/activate-linux.sh "$tmp" /opt/mineros "$version"
