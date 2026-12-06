# `shared/` 模块改动日志（公共目录与协议）

> **模块职责**：服务端与采集端共享的零依赖基础模块，包括版本号单一来源（`version.js`）、币种与矿工启动参数/镜像源目录（`miners.js`、`coins.js`）、通用工具（`util.js`）及自研轻量 WebSocket（`ws.js`）。
> **协作规范**：后续修改 `shared/` 下任何文件时，请在此文件顶部追加记录，并在根目录 `../CHANGELOG.md` 同步摘要；注意本目录文件会被打包进采集端，严禁引入第三方 npm 依赖或仅服务端可用的重型逻辑。

## v1.5.0 (2026-12-07)

- **`version.js`**：`SERVER_VERSION` 与 `AGENT_VERSION` 统一升级至 `1.5.0`。
- **`ws.js`**：连接关闭与异常清理细节加固。

## v1.4.2 (2026-12-01)

- **`miners.js`（国内镜像源体系与全平台预设链接）**：
  - 新增导出 `NODE_MIRRORS`（5 个国内 Node 镜像源）、`GITHUB_MIRRORS`（`ghfast.top`、`ghproxy.net`）、`unwrapGithubUrl()` 与 `expandGithubMirrors()`，防止镜像前缀重复叠加。
  - 将全部内置矿工（`xmrig`、`srbminer`、`teamredminer`、`peakminer`、`bzminer`、`onezerominer`、`wildrig`、`gminer`）的 Windows `download` 切换为国内镜像直链，并补齐全部矿工的 Linux `downloadLinux` 预设包链接；修正 `peakminer` Linux 压缩包正则匹配。
- **`version.js`**：
  - `SERVER_VERSION` 与 `AGENT_VERSION` 统一同步升级至 `1.4.2`。
- **`ws.js`**：
  - 完善帧长度与连接异常边界处理。
