# `os/` 模块改动日志（MinerOS 系统镜像构建）

> **模块职责**：基于 Debian 12 `live-build` 的即插即跑矿机 U 盘系统镜像构建配置、chroot 钩子与 Windows 刷盘工具。
> **协作规范**：后续修改 `os/` 下任何文件时，请在此文件顶部追加记录，并在根目录 `../CHANGELOG.md` 同步摘要。

## v1.5.0 (2026-12-07)

- **`live-build/.../opt/mineros/tools/configure.mjs`、`mineros-firstboot.sh`、`mineros-update.sh`、`lan-console.js`**：
  - 新增 `configure.mjs` 安全解析 U 盘 `rig.conf`（支持 BOM、CRLF 与含引号矿机名），重复引导或移除 `rig.conf` 均保留既有设备身份与服务器配置；首次初始化自动生成独立本地 `:4000` 控制台管理密码并默认设 `allowRun: false`。
  - `mineros-update.sh` 对接原子发布目录与校验流程；`build-iso-server.sh` 发布前强制调用 `verify-image.sh` 自检；同步加固 `tools/flash-usb.ps1` 与 `provision-usb.ps1`。

## v1.4.6 (2026-12-01)

- **`build/build-iso-server.sh`**：`rsync` 同步源码进 chroot 时新增 `--exclude 'updates'` 避免拷贝服务端矿工缓存大包，并移除末尾对 `os/dist` 的 `minermon` 改属主操作。
- **`build/verify-image.sh`**：剥离 `unsquashfs -l` 输出行首的 `squashfs-root` 前缀后再执行 `check_file` 整行精确匹配，彻底消除 15 个关键文件全部误报缺失的问题。

## v1.4.2 (2026-12-01)

- **`live-build/config/hooks/0150-nodejs.hook.chroot`、`live-build/custom/overlay/hooks/0150-nodejs.hook.chroot`、`build/build-iso-server.sh`**：
  - 移除 `nodejs.org` 官方源，将镜像构建阶段的 Node.js 二进制包与 `SHASUMS256.txt` 校验文件全部改为轮询国内镜像源（npmmirror CDN、阿里云、清华 TUNA、中科大）。
