# 更新日志（Changelog）

本文件记录 `web-miner-monitor`（矿机监控中心与采集端）的所有版本变更。

## v1.3.4 (2026-12-01)

### 修复
- **PRL 行情/全网算力双源修复**（`server/network.js`）：移除失效的 `gateTicker('PRL_USDT')` 与返回 403 的 `miningpoolstats.stream/data/pearl.js`，改为并行请求 WhatToMine（`coins/469.json`）与 Kryptex（`prl/api/v1/pool/stats`、`api/v1/rates`）。全网算力优先取 WhatToMine `nethash`、Kryptex `net_hashrate` 互备；价格优先取 Kryptex rates 中的真实 PRL USD 价格，否则回退 WhatToMine `exchange_rate`（BTC 计价时按 Kryptex 或 CoinLore `id=90` 的 BTC USD 价格换算）。
- **PRL 收益计算与实时出块数据对齐**（`server/api.js`）：`estimateEarnings()` 的 PRL 分支优先使用实时 `net.PRL.blockTime` 与 `net.PRL.blockReward` 计算 `coinPerDay`，缺失时回退配置 `blockTimeSec` 与 `pearlSubsidy(height)`。
- **消除 XMR 告警刷屏**（`server/network.js`）：XMR 价格改为 CoinLore 优先、CoinGecko 兜底，仅在两者均失败时才记录告警，避免 CoinGecko 超时导致每 5 分钟重复刷屏。

---

## v1.3.3 (2026-12-01)

### 修复
- **Windows 采集端自更新防掉线重构**（`agent/agent.js`）：
  - 改为三层隔离拉起策略：首选一次性独立计划任务 `MinerMonitorAgentUpdater`（独立 Session 0 Job Object + `SYSTEM` 权限，更新后自动注销），次选完整路径 `WMI Win32_Process.Create`，兜底 `detached spawn` 时传入 `-InSameJob` 跳过 `Stop-ScheduledTask`，彻底消除更新脚本自杀问题。
  - 新增重启后 8 秒双阶段存活校验（4s + 4s）；若新版本启动失败或闪退，自动从备份目录回滚旧版 `agent/` 与 `shared/` 并拉起旧版。
  - 更新前兜底检查并补齐 `package.json`（`type: module`）。
- **Windows 解压与打包加固**（`agent/updater.js`、`server/os-image.js`）：
  - Windows 下解压 `.tar.gz` 优先使用 `C:\Windows\System32\tar.exe`，避免 Git for Windows 的 GNU `tar` 将盘符路径误判为远程主机。
  - `agentTarball()` 内置 `package.json`，保证在线自更新包 ESM 自洽。

### 新增
- **Windows 采集端 OpenSSH 调试支持**（`server/bundle.js`、`agent/agent.js`、`server/api.js`）：
  - `install.ps1` 自动安装并启用 `OpenSSH.Server~~~~0.0.1.0`（`sshd` 开机自启）、放行防火墙 TCP 22 端口；支持通过 `MM_SSH_PUBKEY`、系统设置 `sshPubKey` 或 `?sshPubKey=...` 自动写入 `C:\ProgramData\ssh\administrators_authorized_keys` 并配置合规 ACL 权限。
  - 新增远程命令 `enable_ssh`，支持对已有 Windows 矿机远程开启 `sshd` 并注入管理员公钥。

---

## v1.3.2 (2026-12-01)

### 修复
- 修复 Windows PowerShell 5.1 解析 UTF-8 中文自更新脚本报错问题（改用纯 ASCII + UTF-8 BOM）。
- 尝试通过 WMI `Win32_Process.Create` 脱离计划任务 Job Object。

---

## v1.3.1 (2026-12-01)

### 新增
- 服务端新增矿工中转缓存（`/api/miners/auto/:id`），支持通过 GitHub 国内加速镜像回退拉取矿工发布包并缓存后中转给采集端。

---

## v1.3.0 (2026-12-01)

### 新增
- 采集端支持在本地缺少矿工二进制时自动从 GitHub Releases 拉取最新版本并落盘。
- 系统镜像页新增 Windows 一键安装脚本卡片，MinerOS ISO 构建切换为手动按需触发以节省服务器算力。

### 修复
- 修复 Windows 自更新重启校验与 `Start-Process` 回退逻辑，修复内置版本更新任务结单判定。
- 修复 Windows PowerShell 反引号转义、TLS 1.2 及 `MM_PUBLIC_URL` 端口保留问题。
