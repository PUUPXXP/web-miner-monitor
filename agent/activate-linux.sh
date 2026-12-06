#!/bin/sh
# Run as a separate systemd unit so restarting the agent cannot kill the installer.
set -eu
src=$1
root=$2
version=$3
exec 9>/run/mineros-update.lock
flock -n 9 || { echo "已有升级正在运行" >&2; exit 1; }
[ -s "$src/agent/agent.js" ] && [ -s "$src/shared/version.js" ]
actual=$(sed -n "s/.*AGENT_VERSION = '\([^']*\)'.*/\1/p" "$src/shared/version.js")
[ -n "$actual" ] && [ "$actual" = "${version#builtin-}" ] || { echo "采集端版本不匹配" >&2; exit 1; }
if [ -L /data/current ] && [ "$(readlink "$root/agent")" = /data/current/agent ]; then
  releases=/data/releases
  pointer=/data/current
else
  releases="$root/releases"
  pointer="$root/current"
  mkdir -p "$releases"
  if [ ! -L "$pointer" ]; then
    [ ! -e "$pointer" ] || exit 1
    baseline=$(mktemp -d "$releases/base.XXXXXX")
    cp -a "$root/agent" "$root/shared" "$baseline/"
    ln -s "$baseline" "$pointer"
  fi
  for part in agent shared; do
    if [ ! -L "$root/$part" ]; then mv "$root/$part" "$root/$part.pre-update"; ln -s "$pointer/$part" "$root/$part"; fi
  done
fi
previous=$(readlink -f "$pointer")
next=$(mktemp -d "$releases/agent.XXXXXX")
cp -a "$src/agent" "$src/shared" "$next/"
printf '%s\n' "$actual" > "$next/VERSION"
swap() { ln -sfn "$1" "$pointer.next"; mv -Tf "$pointer.next" "$pointer"; sync; }
swap "$next"
if systemctl restart mineros-agent.service; then
  pid=$(systemctl show -p MainPID --value mineros-agent.service)
  sleep 8
  if [ "$pid" != 0 ] && [ "$pid" = "$(systemctl show -p MainPID --value mineros-agent.service)" ] && systemctl is-active --quiet mineros-agent.service; then exit 0; fi
fi
swap "$previous"
systemctl restart mineros-agent.service
exit 1
