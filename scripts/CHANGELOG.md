# `scripts/` 模块改动日志（运维与辅助脚本）

> **模块职责**：开发联调、离线包制作与 Windows 矿机矿工预下载等独立脚本工具。
> **协作规范**：后续修改 `scripts/` 下任何文件时，请在此文件顶部追加记录，并在根目录 `../CHANGELOG.md` 同步摘要。

## v1.4.2 (2026-12-01)

- **`miner-download.ps1`**：
  - 将全部矿工下载源从 `github.com` 切换为国内镜像前缀轮询（`ghfast.top`、`ghproxy.net`），新增 `teamredminer` 与 `gminer` 条目，同步 `wildrig` 版本至 `0.52.3`。
  - 文件编码规范化为 **UTF-8 with BOM + CRLF**，并增加 `try/catch/finally` 与交互式窗口 `Read-Host` 停窗防闪退（支持 `-NoPause` 静默调用）。
