# `server/` 模块改动日志（服务端）

> **模块职责**：HTTP/WebSocket 监控中心后端，负责矿机注册与鉴权、采集端一键安装脚本动态打包、遥测与历史曲线存储（`node:sqlite`）、在线升级包与矿工中转缓存、MinerOS 镜像管理及多渠道告警。
> **协作规范**：后续修改 `server/` 下任何文件时，请在此文件顶部追加记录，并在根目录 `../CHANGELOG.md` 同步摘要。

## v1.5.0 (2026-12-07)

- **路由模块化拆分（`api.js`、`registerRigRoutes.js`、`registerUpdateRoutes.js`、`registerAgentRoutes.js`、`rollouts.js`）**：
  - 将原单文件 `api.js` 拆分为矿机管理路由、在线升级/灰度路由、采集端通信路由与分批灰度推进状态机，大幅降低耦合度。
- **数据模型与可靠性能力（`db.js`、`collector.js`、`history.js`、`os-image.js`、`updates.js`、`app.js`）**：
  - 新增 `batch_requests`（批量幂等与重试）、`job_artifacts`（升级包摘要留存）、`rollout_members`（分批灰度与观察期熔断）、`rig_samples`（纯 CPU 整机与多币种历史采样）、`sheet_history` / `sheet_deliveries` / `sheet_receipts`（飞行表快照、投递与矿机生效回执）。
  - `os-image.js` 新增 `builtinArtifact()`，生成确定性 `tar.gz` 并固化 `SHA-256` 摘要供采集端强校验。

## v1.4.6 (2026-12-01)

- **`os-image.js`（同步线上构建无特权触发加固）**：`startBuild()` 移除 `sudo systemctl start`，改为通过 `wx` 原子写入 `/var/lib/mineros-build/requests/build` 触发 `mineros-build.path`；`buildStatus().supported` 改为检查 `requests` 目录是否存在。
- **`http.js`**：`readBody()` 新增 `Content-Encoding: gzip` 解压支持（带解压体积上限防护），兼容采集端压缩心跳。
- **`collector.js`**：增量心跳省略 `logs`、`secondaryLogs` 或 `availableUpdates` 时自动保留上次内存缓存；离线超时读取系统设置 `offlineAfterSec`（默认 45s）。

## v1.4.3 (2026-12-01)

- **`collector.js`**：`sanitizeStats()` 补齐透传 `system.cpuTemp`、`system.cpuPhysicalCores`、`system.memPercent`。
- **`updates.js`、`api.js`**：新增 `ensureLhmPackage()` 与 `GET /api/tools/lhm`（加入 `RIG_TOKEN_PATHS`），为 Windows 采集端提供 `LibreHardwareMonitorLib.dll` 中转缓存以读取 EPYC/Ryzen/Intel CPU 温度。
- **`app.js`**：内置默认飞行表看门狗限温更新为 XMR(CPU) `90°C`、PRL(GPU) `92°C`。

## v1.4.2 (2026-12-01)

- **`bundle.js`（Windows 安装脚本国内镜像 + 防红字闪退重构）**：
  - `installScript()` 移除国外 `nodejs.org` 直链，改为自动轮询 5 个国内镜像源（npmmirror CDN、阿里云、清华 TUNA、华为云、中科大）下载 Node.js LTS v22.14.0，并关闭 `Invoke-WebRequest` 进度条渲染提速。
  - OpenSSH 组件在系统源不可达时自动从国内镜像拉取 `Win32-OpenSSH` 安装。
  - 下载 `.ps1` 支持输出标准 **UTF-8 BOM (`\uFEFF`) + CRLF**，解决 Windows PowerShell 5.1 按 GBK 解析中文报错的问题；内置 `Unblock-File`、非管理员自动触发 UAC 提权重启窗口、全局 `try/catch/finally`、安装日志写入 `%TEMP%\miner-agent-install.log` 及强制 `Read-Host` 停窗。
  - 新增 `installBatScript()`：生成内嵌 Base64 脚本的纯 ASCII `.bat` 一键双击安装器，彻底绕过新装 Windows 默认 `ExecutionPolicy = Restricted` 拦截 `.ps1` 导致的瞬间红字闪退。
  - `buildAgentZip()` 过滤 `.md` 文档，保持采集端下发包精简。
- **`api.js`**：
  - 新增 `GET /api/agent/install.bat` 与 `GET /api/rigs/:id/install.bat` 双击安装器下载路由；`.ps1` 下载路由默认开启 `withBom: true`。
  - 完善接口输入校验与安全防护。
- **`updates.js`（服务端矿工中转缓存镜像更新）**：
  - `_downloadViaMirrors()` 统一接入 `expandGithubMirrors()`（`ghfast.top`、`ghproxy.net`），剔除失效返回 403/超时的旧代理；修复镜像包装 URL 的归档文件名提取，并补齐 Linux 平台预设镜像回退。
- **`alerts.js`、`auth.js`、`db.js`、`history.js`、`http.js`、`collector.js`、`app.js`、`os-image.js`**：
  - Webhook 通知增加异步 DNS 解析防内网 SSRF 与禁止重定向；历史表查询与采样清理优化；`agentTarball()` 排除 `.md` 文件。

## v1.4.1 (2026-12-01)

- **`api.js`**：保存飞行表时拦截 `YOUR_MONERO_WALLET` / `YOUR_PEARL_WALLET` / `REPLACE_ME` 等占位符钱包地址。

## v1.4.0 (2026-12-01)

- **`db.js`、`collector.js`、`api.js`**：新增双挖（主/副飞行表）8 个数据表字段、遥测入库与收益合并计算。
