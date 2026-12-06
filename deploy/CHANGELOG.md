# `deploy/` 模块改动日志（服务器部署与运维）

> **模块职责**：Linux 服务器端 `systemd` 一键安装脚本、Nginx HTTPS 反向代理模板、管理员密码重置及镜像自动构建定时任务配置。
> **协作规范**：后续修改 `deploy/` 下任何文件时，请在此文件顶部追加记录，并在根目录 `../CHANGELOG.md` 同步摘要。

## v1.4.6 (2026-12-03)

- **`mineros-build.path`、`mineros-build.service`、`install.sh`（无特权构建触发加固）**：
  - 新增 `mineros-build.path` 监听 `/var/lib/mineros-build/requests/build`，`mineros-build.service` 增加 `ExecStopPost` 自动清理请求文件并移除中文路径 `Documentation=`。
  - `install.sh` 恢复 `NoNewPrivileges=true`，移除 `/etc/sudoers.d/web-miner-monitor-build`；启用构建时创建 `0730 root:minermon` 的 `requests/` 目录并将代码目录属主收紧为 `root:root`（仅 `updates/` 保持 `minermon` 可写）。

## v1.4.2 (2026-12-01)

- **`install.sh`**：
  - 升级幂等保护：检测到已存在 `/etc/web-miner-monitor.env` 时自动保留原有端口、公网地址与环境变量，不再覆盖线上自定义配置。
  - 精确校验 Node.js 版本 `>= 22.5`（`node:sqlite` 最低要求），并将缺失 Node.js 的安装提示链接更换为国内镜像 `https://npmmirror.com/mirrors/node/`。
- **`reset-password.sh`**：
  - 加固参数传递，避免特殊字符密码转义问题。
