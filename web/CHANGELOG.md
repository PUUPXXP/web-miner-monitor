# `web/` 模块改动日志（前端控制台）

> **模块职责**：零构建、原生 ES Module 编写的 Hive OS 风格 Web 控制台，包含总览面板、矿机详情、飞行表、在线升级中心、MinerOS 系统镜像与告警设置页。
> **协作规范**：后续修改 `web/` 下任何文件时，请在此文件顶部追加记录，并在根目录 `../CHANGELOG.md` 同步摘要。

## v1.5.0 (2026-12-07)

- **`js/pages/updates.js`**：新增分批灰度升级配置（试升设备、批次大小、观察时长）及暂停批次状态展示与恢复控制。
- **`js/pages/dashboard.js`**：批量操作支持稳定幂等请求 ID、展示逐机投递/执行结果，并支持仅对失败或未下发设备一键重试。
- **`js/pages/flight-sheets.js`**：新增飞行表修改差异预览、受影响矿机列表、「已保存/已下发/已生效」状态区分及历史快照回退入口。
- **`js/pages/rig.js`、`js/chart.js`、`js/api.js`**：矿机详情新增统一故障时间轴（串联遥测中断、配置、命令回执、升级、告警与离线）；图表支持纯 CPU 矿机曲线、双挖分币种曲线，并严格区分实测零值、缺测与离线断点。

## v1.4.2 (2026-12-01)

- **`js/pages/os.js`、`js/pages/rig.js`、`js/pages/dashboard.js`（Windows 安装器体验升级）**：
  - 系统镜像页、矿机详情「安装」标签页及新建矿机安装弹窗同步新增 **「⬇ 下载 install.bat（推荐双击）」** 主按钮，同时保留 `.ps1` 下载与脚本一键复制，引导用户绕开 Windows PowerShell 执行策略拦截与闪退问题。
- **`js/dom.js`、`js/realtime.js`**：
  - DOM 属性安全过滤与 WebSocket 重连稳定性细节增强。

## v1.4.1 (2026-12-01)

- **`js/pages/rig.js`**：配置了副飞行表时常驻展示「副矿工日志」卡片。

## v1.4.0 (2026-12-01)

- **`js/store.js`、`js/pages/dashboard.js`、`js/pages/rig.js`、`js/pages/flight-sheets.js`**：全面支持主/副双挖状态展示、副矿工独立启停控制与双槽位飞行表分配。
