# `os/` 模块改动日志（MinerOS 系统镜像构建）

> **模块职责**：基于 Debian 12 `live-build` 的即插即跑矿机 U 盘系统镜像构建配置、chroot 钩子与 Windows 刷盘工具。
> **协作规范**：后续修改 `os/` 下任何文件时，请在此文件顶部追加记录，并在根目录 `../CHANGELOG.md` 同步摘要。

## v1.4.2 (2026-12-01)

- **`live-build/config/hooks/0150-nodejs.hook.chroot`、`live-build/custom/overlay/hooks/0150-nodejs.hook.chroot`、`build/build-iso-server.sh`**：
  - 移除 `nodejs.org` 官方源，将镜像构建阶段的 Node.js 二进制包与 `SHASUMS256.txt` 校验文件全部改为轮询国内镜像源（npmmirror CDN、阿里云、清华 TUNA、中科大）。
