# `agent/` 模块改动日志（采集端）

> **模块职责**：运行在 Windows / Linux（MinerOS）矿机上的采集端守护进程，负责 GPU/系统遥测上报、主/副矿工双进程生命周期管理、看门狗保活、显卡超频、在线热更新与远程 SSH 启用。
> **协作规范**：后续修改 `agent/` 下任何文件时，请在此文件顶部追加记录，并在根目录 `../CHANGELOG.md` 同步摘要。

## v1.5.0 (2026-12-07)

- **`activate-linux.sh`、`agent.js`（Linux 原子热升级自动回滚 & 配置回执校验）**：
  - 新增 `activate-linux.sh`：Linux / MinerOS 采集端自更新时以独立进程持有 `flock` 锁，基于 `releases/` 与 `current` 符号链接原子切换版本，重启 `mineros-agent.service` 后执行 8 秒存活与 PID 稳定性校验，失败立即切回上一版本。
  - 采集端拉取内置升级包时强制校验服务端下发的 `SHA-256`；心跳同步上报当前已确认生效的主/副飞行表修订号（`revision`），支撑控制台配置生效回执与一键回退。
- **`platform/linux.js`**：完善 Linux 进程与平台状态识别细节。

## v1.4.6 (2026-12-01)

- **`agent.js`（弱网抗丢包优化）**：
  - `api()` 支持对大于 512B 的 `POST /api/agent/heartbeat` 请求自动启用 `gzip` 压缩（旧服务端返回 400/415 时自动回退明文 JSON）。
  - `buildStats()` 仅在首次、内容哈希变化或每 5 分钟全量对齐时携带 `logs`、`secondaryLogs` 与 `availableUpdates`，将常规心跳体积压入单个 TCP 分段以内。

## v1.4.5 (2026-12-01)

- **`agent.js`（Windows 历史挖矿启动项一次性自动清理）**：
  - 新增 `cleanupLegacyWindowsMiners()`：在 Windows 采集端首次启动 `v1.4.5` 时（`applyServerConfig` 之前）自动扫描所有用户及公共 `Startup` 目录下的 `.bat/.cmd/.vbs/.lnk/.ps1`，匹配挖矿关键词并排除 `MinerMonitor` 自身，将命中文件隔离备份至 `<workDir>\backup\legacy-startup\<timestamp>\`，同步禁用非 `MinerMonitor*` 旧挖矿计划任务并结束工作目录外的残留矿工进程。
  - 通过 `state.legacyCleanupV1Done` 保证单次执行，结果自动上报至 `/api/agent/event` 并在控制台「事件日志」可见；同时支持 `cleanup_legacy` 远程命令手动复跑。

## v1.4.2 (2026-12-01)

- **`updater.js`（国内镜像源全面切换）**：
  - `download()` 对外部 GitHub 链接自动调用 `expandGithubMirrors()` 依次轮询国内镜像源（`ghfast.top`、`ghproxy.net`），拦截 HTML 错误页并校验最小体积，消除直连 `github.com` 超时问题。
  - `resolveGithubLatest()` 将 GitHub API 探测超时收敛至 4.5s，不可达时立即切换至 Windows / Linux 国内镜像预设包（`download` / `downloadLinux`）。
- **`agent.js`（Windows OpenSSH 国内镜像兜底 & 安全加固）**：
  - `enableWindowsSsh()` 在系统更新源 `Add-WindowsCapability` 失败时，自动从国内镜像拉取 `Win32-OpenSSH`（`OpenSSH-Win64.zip`）解压安装并启用 `sshd`。
  - 公钥写入 `administrators_authorized_keys` 统一采用无 BOM UTF-8；自定义命令执行开关收敛为默认需显式开启（`allowRun: config.allowRun === true`）。
- **`miner.js`、`platform/windows.js`、`platform/linux.js`（双挖同内核防误杀）**：
  - `MinerRunner` 新增 `getExcludedPids` 与 `apiPort` 命令行精确匹配，双挖运行同一矿工不同实例时互相排除对方 PID，防止误认与反杀。

## v1.4.1 (2026-12-01)

- **`miner.js`**：`xmrig` 启动自动注入 `--log-file <logFile>`，修复 Windows 下 stdout 缓冲导致副矿工日志空白的问题。

## v1.4.0 (2026-12-01)

- **`agent.js`、`miner.js`**：支持主/副双飞行表双挖（独立 `MinerRunner`、独立看门狗、API 端口防冲突自动 `+1`、独立日志 `miner-secondary.log`）。
