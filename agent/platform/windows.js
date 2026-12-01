// Windows 平台实现
import path from 'node:path';
import { runCmd } from '../proc.js';

export function createPlatform() {
  return {
    osName: 'windows',

    async killTree(pid) {
      const r = await runCmd('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 10000 });
      return r.ok;
    },

    async isPidAlive(pid) {
      if (!pid) return false;
      const r = await runCmd('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], { timeout: 6000 });
      if (!r.ok) return false;
      return new RegExp(`"${pid}"`).test(r.stdout);
    },

    async findProcessByExe(exePath, { excludePids = [], apiPort = null } = {}) {
      if (!exePath) return null;
      const base = path.basename(exePath).toLowerCase();
      const safeBase = base.replace(/'/g, "''");
      const excluded = new Set((excludePids || []).map(Number).filter(Boolean));
      const ps = `Get-CimInstance Win32_Process -Filter "Name='${safeBase}'" -ErrorAction SilentlyContinue | Select-Object ProcessId,CreationDate,CommandLine | ConvertTo-Json -Compress`;
      const r = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 8000 });
      if (!r.ok || !r.stdout.trim()) return null;
      try {
        const raw = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
        const list = (Array.isArray(raw) ? raw : [raw]).filter((p) => p?.ProcessId && !excluded.has(Number(p.ProcessId)));
        if (!list.length) return null;
        let hit = null;
        if (apiPort) {
          const portRe = new RegExp(`(?:--http-port|--api-port|--api_listen|--api)\\s*[=:]?\\s*(?:127\\.0\\.0\\.1:)?${Number(apiPort)}(?:\\s|$)`, 'i');
          hit = list.find((p) => portRe.test(String(p.CommandLine || '')));
        }
        // 双挖场景下如有排除 PID 且指定了 apiPort，未命中对应端口时不盲认其他实例，避免误杀
        if (!hit && !(excluded.size && apiPort)) hit = list[0];
        if (!hit) return null;
        return { pid: Number(hit.ProcessId), startedAt: parsePsDate(hit.CreationDate) };
      } catch {
        return null;
      }
    },

    async detectMiners() {
      const ps = `Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'xmrig|lolminer|srbminer|teamredminer|gminer|bzminer|phoenixminer|t-rex|trex|miner' -and $_.CommandLine -notmatch 'agent.js' } | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress`;
      const r = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 10000 });
      if (!r.ok || !r.stdout.trim()) return [];
      try {
        const j = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
        const arr = Array.isArray(j) ? j : [j];
        return arr.filter(Boolean).map((p) => ({ pid: p.ProcessId, name: p.Name, cmd: p.CommandLine }));
      } catch {
        return [];
      }
    },

    async reboot() {
      await runCmd('shutdown', ['/r', '/t', '5', '/f'], { timeout: 5000 });
      return { ok: true, message: '矿机将在 5 秒后重启' };
    },

    async shutdown() {
      await runCmd('shutdown', ['/s', '/t', '5', '/f'], { timeout: 5000 });
      return { ok: true, message: '矿机将在 5 秒后关机' };
    },

    serviceHint() {
      return '已注册计划任务 MinerMonitorAgent（SYSTEM，开机自启）';
    },
  };
}

function parsePsDate(v) {
  if (!v) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const s = String(v);
  const m = s.match(/\/Date\((\d+)\)\//);
  if (m) return Number(m[1]);
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}
