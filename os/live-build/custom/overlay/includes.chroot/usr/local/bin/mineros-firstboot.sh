#!/bin/sh
# Mount the writable area on the boot USB before starting the agent.
set -eu
umask 077
die() { echo "MinerOS: $*" >&2; exit 1; }
mkdir -p /data /mnt/mineros-usb /var/lib/mineros /etc/mineros /opt/mineros/miners
bootdev=$(findmnt -n -o SOURCE /run/live/medium || findmnt -n -o SOURCE /lib/live/mount/medium) || die "未找到 Live 启动盘"
parent_disk() { lsblk -ndo PKNAME "$1" | head -1; }
bootdisk=$(parent_disk "$bootdev")
[ -n "$bootdisk" ] || bootdisk=$(basename "$(readlink -f "$bootdev")")
dev=""
for label in MINERDATA MINEROS-DATA; do
  for candidate in $(blkid -t "LABEL=$label" -o device); do
    if [ "$(parent_disk "$candidate")" = "$bootdisk" ]; then dev=$candidate; break 2; fi
  done
done
[ -n "$dev" ] || die "启动盘缺少 MINERDATA 数据分区，请运行制盘工具"
case "$(blkid -s TYPE -o value "$dev")" in
  ext4) mount "$dev" /data; media=/data ;;
  exfat|vfat)
    mount -o umask=077 "$dev" /mnt/mineros-usb
    media=/mnt/mineros-usb
    image="$media/mineros-data.ext4"
    if [ ! -e "$image" ]; then
      avail=$(df -Pk "$media" | awk 'END{print int(($4-131072)/1024)}')
      [ "$avail" -ge 256 ] || die "可写空间不足"
      if [ "$(blkid -s TYPE -o value "$dev")" = vfat ] && [ "$avail" -gt 3900 ]; then avail=3900; fi
      tmp=$(mktemp "$media/.mineros-data.XXXXXX")
      trap 'rm -f "$tmp"' EXIT
      truncate -s "${avail}M" "$tmp"
      mkfs.ext4 -q -F -m 1 "$tmp"
      sync "$tmp"; mv "$tmp" "$image"; sync
    fi
    mount -o loop,noatime "$image" /data || die "持久化文件系统挂载失败，请离线检查"
    ;;
  *) die "不支持的数据分区格式" ;;
esac
mkdir -p /data/state /data/etc /data/miners /data/releases
mount --bind /data/state /var/lib/mineros
mount --bind /data/etc /etc/mineros
if [ ! -e /data/.miners-imported ]; then
  cp -an /opt/mineros/miners/. /data/miners/
  if [ "$media" != /data ] && [ -d "$media/miners" ]; then cp -an "$media/miners/." /data/miners/; fi
  touch /data/.miners-imported
fi
mount --bind /data/miners /opt/mineros/miners
if [ ! -e /data/current ]; then
  release=$(mktemp -d /data/releases/base.XXXXXX)
  cp -a /opt/mineros/agent /opt/mineros/shared /opt/mineros/VERSION "$release/"
  if [ -f "$media/mineros-agent.tar.gz" ]; then tar -xzf "$media/mineros-agent.tar.gz" -C "$release"; fi
  [ -s "$release/agent/agent.js" ] && [ -s "$release/shared/version.js" ] || die "采集端缺失"
  sed -n "s/.*AGENT_VERSION = '\([^']*\)'.*/\1/p" "$release/shared/version.js" > "$release/VERSION"
  [ -s "$release/VERSION" ] || die "离线包缺少版本"
  ln -s "$release" /data/current
fi
# /opt is the disposable Live overlay. The persistent release is selected by one symlink.
for part in agent shared VERSION; do
  if [ ! -L "/opt/mineros/$part" ]; then mv "/opt/mineros/$part" "/opt/mineros/$part.image"; fi
  ln -sfn "/data/current/$part" "/opt/mineros/$part"
done
/opt/mineros/node/bin/node /opt/mineros/tools/configure.mjs "$media" /etc/mineros

printf 'MinerOS (Debian 12 amd64)\n' > /etc/mineros-release
