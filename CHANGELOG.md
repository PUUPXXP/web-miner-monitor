# 更新日志（Changelog）

本文件记录 `web-miner-monitor`（矿机监控中心与采集端）的全局版本变更。

> **模块化日志规范（供开发者与 AI 协作）**：本项目采用模块化演进，**每次修改某个子模块时，必须同步在该模块的 `CHANGELOG.md` 顶部记录具体变更**，并在本文件汇总里程碑版本：
> - 服务端模块：[server/CHANGELOG.md](server/CHANGELOG.md)
> - 采集端模块：[agent/CHANGELOG.md](agent/CHANGELOG.md)
> - 公共协议与矿工/镜像目录：[shared/CHANGELOG.md](shared/CHANGELOG.md)
> - 前端控制台：[web/CHANGELOG.md](web/CHANGELOG.md)
> - 运维与下载脚本：[scripts/CHANGELOG.md](scripts/CHANGELOG.md)
> - MinerOS 镜像构建：[os/CHANGELOG.md](os/CHANGELOG.md)
> - 服务器部署配置：[deploy/CHANGELOG.md](deploy/CHANGELOG.md)

## v1.5.0 (2026-12-07)

### 新增与架构升级
- **分批灰度升级与自动熔断暂停**（`server/rollouts.js`、`server/registerUpdateRoutes.js`、`web/js/pages/updates.js`）：
  - 支持先选择试升设备、配置每批台数与健康观察时长；仅当活跃批次矿机全部回报目标版本、保持在线且预期挖矿状态恢复正常满观察期后才放行下一批；遇超时、异常或掉线自动暂停后续批次并保留逐机原因。
- **批量操作幂等防重与失败重试**（`server/db.js`、`server/registerRigRoutes.js`、`web/js/pages/dashboard.js`）：
  - 新增 `batch_requests` 幂等记录，重复提交不会产生重复命令；展示成功/失败/未下发明细，支持一键仅对失败或未下发矿机发起重试。
- **飞行表配置快照、三态确认与一键回退**（`server/db.js`、`server/collector.js`、`server/registerRigRoutes.js`、`web/js/pages/flight-sheets.js`）：
  - 新增 `sheet_history`、`sheet_deliveries`、`sheet_receipts`，区分「已保存 → 已下发 → 设备已确认生效」，支持预览变更影响范围并一键回退至上一份已确认生效快照。
- **历史曲线全场景重构与单机统一故障时间线**（`server/history.js`、`web/js/chart.js`、`web/js/pages/rig.js`）：
  - 新增 `rig_samples` 整机历史表，纯 CPU 矿机无 GPU 也可展示完整算力/温度曲线，双挖按币种/算法独立绘图，并严格区分「实测 0 / 传感器缺测 / 离线断联」。
  - 矿机详情页整合遥测中断、配置变更、命令下发与回执、升级、告警及离线至同一条故障时间轴。
- **内置升级包 SHA-256 固化校验与 Linux 原子自更新回滚**（`server/os-image.js`、`agent/activate-linux.sh`、`agent/agent.js`）：
  - 固化内置采集端包 `tar.gz` 的体积与 `SHA-256` 摘要，安装前强制核验；Linux / MinerOS 改由独立 `activate-linux.sh` 通过 `releases/current` 符号链接原子切换，8 秒存活校验失败自动切回旧版。
- **MinerOS 系统盘持久化加固与服务端路由模块化**（`os/live-build/.../configure.mjs`、`server/api.js`、`server/register*Routes.js`、`tests/fleet-reliability.mjs`）：
  - 用 Node 脚本 `configure.mjs` 安全解析 U 盘 `rig.conf`（兼容特殊字符，重刷保留设备身份与独立本地控制台密码，默认关闭高危 `allowRun`）；将 `server/api.js` 按职责拆分为 `registerRigRoutes.js`、`registerUpdateRoutes.js`、`registerAgentRoutes.js`、`rollouts.js`，并新增无外网依赖的可靠性单测套件。

---

## v1.4.6 (2026-12-01)

### 优化与修复
- **弱网抗丢包：心跳 `gzip` 压缩 + 增量瘦身**（`agent/agent.js`、`server/http.js`、`server/collector.js`）：
  - 采集端 `POST /api/agent/heartbeat` 请求体超过 512B 时自动启用 `Content-Encoding: gzip` 压缩（兼容旧版服务端自动回退明文 JSON），并仅在首次、内容变化或每 5 分钟全量对齐时携带 `logs`、`secondaryLogs`、`availableUpdates`，将常规心跳压至单 TCP 包（< 1 KB）以内，显著缓解 PPPoE/路由器 MTU 黑洞与高丢包线路下的误判离线。
  - 服务端 `readBody()` 新增 `gzip` 解压支持（带解压体积上限防炸弹），`collector.js` 在增量心跳省略日志/升级清单时自动保留上次缓存，离线判定超时改为读取系统设置 `offlineAfterSec`（默认 45s）。
- **修复 MinerOS 镜像构建自检误报 15 项缺失**（`os/build/verify-image.sh`）：
  - 剥离 `unsquashfs -l` 输出行首的 `squashfs-root` 前缀后再执行关键文件存在性匹配，消除全部 15 个关键文件被误报缺失的问题。
- **MinerOS 镜像构建无特权触发加固（同步线上服务器补丁）**（`deploy/mineros-build.path`、`deploy/mineros-build.service`、`deploy/install.sh`、`server/os-image.js`、`os/build/build-iso-server.sh`）：
  - 移除 `sudoers` 放行与 `NoNewPrivileges=false`，改为新增 `systemd.path` 监听 `/var/lib/mineros-build/requests/build` 原子请求文件来触发构建，构建结束由 `ExecStopPost` 自动清理。
  - 开启镜像构建时将 `/opt/web-miner-monitor` 代码属主收紧为 `root:root`（仅 `updates/` 目录归 `minermon` 可写），并在 `build-iso-server.sh` 同步源码时排除 `updates/` 缓存目录；对齐 `package.json` 版本号至 `1.4.6`。

---

## v1.4.5 (2026-12-01)

### 新增
- **Windows 历史挖矿启动项与残留进程一键自动清理**（`agent/agent.js`、`shared/version.js`）：
  - 采集端升级至 `v1.4.5` 首次启动时（接管矿工前）自动执行一次清理，并通过 `agent-state.json` 的 `legacyCleanupV1Done` 标记确保仅执行一次（也支持远程命令 `cleanup_legacy` 按需复跑）。
  - **全量扫描 + 精准防误伤**：扫描所有用户及公共 Windows 开机启动文件夹（`Startup`）下的 `.bat/.cmd/.vbs/.lnk/.ps1`，读取脚本正文或快捷方式目标/参数，仅匹配包含挖矿内核/矿池关键词的项，并严格排除 `MinerMonitor` 自身组件。
  - **隔离备份不硬删**：命中的启动项移入 `<workDir>\backup\legacy-startup\<timestamp>\`；同步禁用（不删除）非 `MinerMonitor*` 的旧版挖矿计划任务，并结束工作目录之外的残留挖矿进程，随后上报摘要至控制台「事件日志」。

---

## v1.4.4 (2026-12-01)

### 新增
- **CPU 封装功耗采集 + 服务器/家用机分级整机功耗检测**（`agent/gpu.js`、`agent/agent.js`、`server/db.js`、`server/collector.js`、`server/api.js`、`web/js/pages/rig.js`、`web/js/pages/settings.js`）：
  - 采集端在同一次传感器轮询中同步读取 **CPU 封装功耗（W）**（Windows 复用 `LibreHardwareMonitorLib.dll` / LHM WMI，Linux 读 RAPL `energy_uj`）。
  - 自动识别服务器平台（EPYC / Xeon / `/dev/ipmi0`）：服务器优先读取 **IPMI / BMC 整机电源真测功率**（`ipmitool dcmi power reading` / `Win32_PowerMeter`）；普通家用机或无 IPMI 时自动按 **`GPU 功耗 + CPU 功耗 + 平台基础功耗偏移量`** 汇总整机功耗。
  - 新增可自定义的 **平台基础功耗偏移量**：系统「设置」页可配置全局默认值（默认 `50W`），每台矿机「设置」页可单独覆盖单机偏移量；矿机详情页 `CPU 0` 卡片新增 `⚡ xxxW` 功耗显示，顶部功耗悬停显示来源与拆解。

---

## v1.4.3 (2026-12-01)

### 新增与修复
- **看门狗温控解耦槽位，改为按币种 + 算力设备类型独立限温**（`shared/miners.js`、`agent/watchdog.js`、`agent/agent.js`、`server/app.js`、`web/js/pages/flight-sheets.js`）：
  - 新增 `minerDeviceType(profile)`，依据挖矿币种/矿工/算法自动区分 CPU 与 GPU 挖矿，不再按主/副槽位硬绑定温度。
  - 默认限温阈值调整为 **GPU 92°C**、**CPU 90°C**；双挖场景下 CPU 矿工（如 XMRig）只受 CPU 温度保护，GPU 矿工（如 PeakMiner）只受 GPU 温度保护，彻底解决主槽位 XMR 被副槽位 GPU 高温误停锁死的问题。
- **矿机详情页新增 CPU / 内存监控卡片与 Windows 全平台 CPU 测温**（`agent/gpu.js`、`agent/sys.js`、`agent/sys-linux.js`、`server/collector.js`、`server/updates.js`、`server/api.js`、`web/js/pages/rig.js`）：
  - 采集端补充物理核心数（`cpuPhysicalCores`）与内存使用率（`memPercent`）；服务端 `collector.js` 透传 `cpuTemp`、`cpuPhysicalCores`、`memPercent`。
  - Windows 端实现三级 CPU 温度采集：优先读已有 LibreHardwareMonitor/OpenHardwareMonitor WMI → 自动经服务端 `/api/tools/lhm` 中转缓存轻量 `LibreHardwareMonitorLib.dll` 读硬件传感器（覆盖 AMD EPYC/Ryzen 与 Intel）→ 原生 ACPI WMI 兜底。
  - 矿机详情页在 GPU 卡片上方新增「CPU / 内存」卡片，展示 CPU 型号、物理核/逻辑线程数、CPU 温度、CPU 使用率进度条、内存使用率与已用/总容量进度条及 CPU 挖矿算力。

---

## v1.4.2 (2026-12-01)

### 修复与优化
- **采集端与插件全面切换国内镜像源**（`server/bundle.js`、`shared/miners.js`、`agent/updater.js`、`server/updates.js`、`agent/agent.js`、`scripts/miner-download.ps1`、`os/live-build/.../0150-nodejs.hook.chroot`）：
  - Windows 安装脚本下载 Node.js LTS 改为自动轮询 5 个国内镜像源（npmmirror CDN、阿里云、清华 TUNA、华为云、中科大），并关闭 `Invoke-WebRequest` 进度条渲染大幅提速。
  - Windows OpenSSH 组件在系统更新源不可用时，自动回退从国内 GitHub 镜像（`ghfast.top` / `ghproxy.net`）下载 `Win32-OpenSSH` 安装。
  - 所有挖矿内核/插件默认下载地址与自动拉取链路（含服务端缓存、采集端直拉、`miner-download.ps1` 及 Linux 端包）统一优先走国内加速镜像（`ghfast.top`、`ghproxy.net`），剔除已失效的镜像节点。
- **彻底解决 Windows 安装脚本右键 PowerShell 运行红字闪退问题**（`server/bundle.js`、`server/api.js`、`web/js/pages/os.js`、`web/js/pages/rig.js`、`web/js/pages/dashboard.js`）：
  - `.ps1` 下载响应补充标准 UTF-8 BOM（`\uFEFF`）与 CRLF 换行，解决 Windows PowerShell 5.1 按 GBK 解析 UTF-8 中文引发的语法红字报错。
  - `.ps1` 内置 `Unblock-File` 解锁、非管理员运行自动触发 UAC 提权重启窗口、顶层 `try/catch/finally` 异常捕获、安装日志落盘（`%TEMP%\miner-agent-install.log`）以及结束/报错强制 `Read-Host` 停窗。
  - 新增免 PowerShell `ExecutionPolicy` 拦截的 `.bat` 一键双击安装器（`/api/agent/install.bat` 与 `/api/rigs/:id/install.bat`），解决新装 Windows 默认禁止运行 `.ps1` 导致的未进脚本即红字闪退问题。
- **双挖同内核防误杀、安全加固与模块化日志体系**（`agent/miner.js`、`agent/platform/`、`server/alerts.js`、`deploy/install.sh` 及各模块 `CHANGELOG.md`）：
  - 双挖运行相同矿工内核时按 PID 排除列表与 API 端口精确识别进程，防止误杀；Webhook 通知增加异步 DNS 防 SSRF；服务端与采集端版本号统一对齐为 `v1.4.2`；建立 7 个核心模块独立 `CHANGELOG.md`。

---

## v1.4.1 (2026-12-01)

### 修复
- **副矿工日志窗口常驻与 XMRig 实时落盘**（`web/js/pages/rig.js`、`agent/miner.js`）：
  - 矿机详情页只要配置了副飞行表，就始终展示「副矿工日志」窗口（日志为空时显示明确提示，不再隐藏整个窗口）。
  - 启动 `xmrig` 时自动补充 `--log-file <logFile>`，解决 Windows 下 stdout 缓冲导致 `miner-secondary.log` 长时间为空的问题。
- **示例钱包占位符保存拦截**（`server/api.js`）：
  - 保存飞行表时自动校验并拦截包含 `YOUR_MONERO_WALLET` / `YOUR_PEARL_WALLET` / `REPLACE_ME` 的占位符钱包，避免误与真实地址拼接导致矿池拒登。

---

## v1.4.0 (2026-12-01)

### 新增
- **矿机双挖（Dual Mining）**：一台矿机可同时运行主/副两个挖矿程序（例如 GPU 挖 PRL + CPU 挖 XMR），两个槽位各自绑定飞行表、独立进程、独立日志、独立看门狗与独立份额统计。
  - **数据库层**（`server/db.js`）：`rigs` 表自动迁移新增 `secondary_flight_sheet_id`、`secondary_coin`、`secondary_hashrate`、`secondary_miner_name`、`secondary_miner_state`、`secondary_pool_url`、`secondary_accepted`、`secondary_rejected` 8 列；`updateRig()` 同步放行。
  - **服务端采集与 API**（`server/collector.js`、`server/api.js`）：配置下发新增 `secondaryFlightSheet`；遥测新增 `secondaryMiner`（含币种）与 `secondaryLogs`；副矿工份额独立增量累计，离线时副矿工状态置 `unknown`；`/api/overview` 将副币种算力与份额并入对应 `byCoin`，日预估收益自动合并主+副，功耗仍只算在主币种避免电费重复扣除；矿机详情返回 `secondaryFlightSheet`，`PATCH /api/rigs/:id`、`POST /api/rigs/bulk` 支持 `secondaryFlightSheetId`，删除飞行表同时清理主/副槽位引用。
  - **采集端双进程引擎**（`agent/miner.js`、`agent/agent.js`）：`MinerRunner` 支持自定义日志名，副矿工写入 `miner-secondary.log`；主/副飞行表分别比对哈希，改副表不中断主矿工；副矿工同样自动中转下载缺失矿工；副矿工 API 端口与主矿工冲突时自动 +1 并重新生成启动参数；`start`/`stop`/`restart` 命令支持 `payload.slot`（`primary`/`secondary`/缺省双槽位）；心跳并行刷新主/副矿工与看门狗并上报 `secondaryMiner`/`secondaryLogs`；退出时同时停止两个矿工。
  - **前端控制台**（`web/js/store.js`、`web/js/pages/dashboard.js`、`web/js/pages/rig.js`、`web/js/pages/flight-sheets.js`）：机群按币种统计纳入副币种算力（在线矿机按 ID 去重，功耗不重复计）；矿机卡片/列表显示 `+ 副币种` 标签与副算力；币种筛选支持主/副币种；矿机详情显示副矿工信息卡、副算力与独立的重启/停止副矿工按钮，并可分开查看主/副日志；设置页新增「副飞行表（双挖，可选）」；飞行表使用数统计主/副槽位，分配弹窗支持选择主/副飞行表槽位。
- 采集端版本号升级至 **v1.4.0**。

### 兼容
- 100% 向后兼容单挖矿机：未配置副飞行表时不下发、不启动副矿工，相关字段保持 `null`/`0`，旧版控制台与采集端交互不受影响。

---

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
