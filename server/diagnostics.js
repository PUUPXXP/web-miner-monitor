// AI 只读诊断服务：异常探测、事件合并、脱敏证据快照、主备调度与报告校验
import { now, num, round, randomId, isPlainObject } from '../shared/util.js';

const TICK_SAMPLE_WINDOW_MS = 60 * 60_000;
const DEDUP_WINDOW_MS = 30 * 60_000;
const REANALYZE_COOLDOWN_MS = 15 * 60_000;
const RESOLVE_GRACE_MS = 3 * 60_000;
const FLAP_RECOVERY_MS = 20 * 60_000;
const NETWORK_PROBE_MAX_AGE_MS = 10 * 60_000;
const WORKER_ONLINE_MS = 90_000;
const PRIMARY_GRACE_MS = 45_000;
const DEFAULT_LEASE_MS = 180_000;
const MAX_SNAPSHOT_BYTES = 64 * 1024;

const SENSITIVE_KEY_RE = /^(pooluser|poolpass|password|password_hash|token|token_hash|secret|authorization|bottoken|webhookurl|apikey|api_key|privatekey|totp_secret|cookie)$/i;

const VALID_SLOTS = new Set(['primary', 'secondary', 'both', 'host', 'network', 'unknown']);
const VALID_CATEGORIES = new Set(['pool_error', 'driver_gpu', 'thermal', 'config', 'watchdog_loop', 'network', 'miner_crash', 'unknown']);
const VALID_CONFIDENCE = new Set(['high', 'medium', 'low']);
const VALID_ACTIONS = new Set(['observe', 'restart_primary', 'restart_secondary', 'check_pool', 'check_cooling', 'check_config', 'check_network', 'manual_inspect']);

/** 矿池地址脱敏：仅保留 host:port，去掉 user:pass@ 与路径参数 */
export function sanitizePoolUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  let out = s.replace(/^[a-z0-9+.-]+:\/\//i, '');
  const at = out.lastIndexOf('@');
  if (at >= 0) out = out.slice(at + 1);
  out = out.split('/')[0].split('?')[0];
  return out ? out.slice(0, 120) : null;
}

/** 文本脱敏：屏蔽钱包地址、密钥/密码参数、Bearer Token 与非回环 IPv4 */
export function sanitizeText(raw) {
  if (raw === null || raw === undefined) return '';
  let s = String(raw);
  // Bearer / 内置前缀令牌
  s = s.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
  s = s.replace(/\b(rig|diag|sess|sk|tok)_[A-Za-z0-9_-]{8,}\b/g, '$1_[REDACTED]');
  // 常见矿工命令行凭据参数
  s = s.replace(/(--?(?:user|pass|password|token|api-key|apikey|wallet|rig-id)|(?:^|\s)-[up])(?:\s+|=)([^\s"'`]+)/gi, (m, flag, val) => {
    if (/^x$/i.test(val)) return `${flag} ${val}`;
    return `${flag} [REDACTED]`;
  });
  // URL 内嵌 user:pass@host
  s = s.replace(/([a-z0-9+.-]+:\/\/)([^@\s/]+)@/gi, '$1[REDACTED]@');
  // 0x 钱包 / 十六进制长串（32+）
  s = s.replace(/\b0x[0-9a-fA-F]{32,}\b/g, (m) => `${m.slice(0, 6)}…${m.slice(-4)}`);
  // Base58 长钱包地址（含 Monero 95 位等，>=32 字符且同时含字母和数字）
  s = s.replace(/\b(?=[A-Za-z0-9]{32,}\b)(?=.*[A-Za-z])(?=.*\d)[1-9A-HJ-NP-Za-km-z]{32,}\b/g, (m) => `${m.slice(0, 6)}…${m.slice(-4)}`);
  // IPv4 地址脱敏（保留 127.0.0.1 与 0.0.0.0，避免误伤版本号如 1.5.0）
  s = s.replace(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g, (ip, a, b, c, d) => {
    const nums = [Number(a), Number(b), Number(c), Number(d)];
    if (nums.some((n) => n > 255)) return ip;
    if (ip === '127.0.0.1' || ip === '0.0.0.0') return ip;
    return 'x.x.x.x';
  });
  return s;
}

/** 递归脱敏结构化证据对象，绝不保留原始密钥/钱包/口令 */
export function sanitizeEvidence(value, depth = 0) {
  if (depth > 8) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeEvidence(item, depth + 1));
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else if (/poolurl|pool_url/i.test(k) && typeof v === 'string') {
        out[k] = sanitizePoolUrl(v);
      } else {
        out[k] = sanitizeEvidence(v, depth + 1);
      }
    }
    return out;
  }
  return sanitizeText(String(value));
}

/** 规范化并校验诊断报告 JSON，防止模型输出越界或缺失字段 */
export function validateReportPayload(raw) {
  if (!isPlainObject(raw)) throw new Error('诊断报告必须为 JSON 对象');
  const slot = String(raw.affected_slot || raw.affectedSlot || 'unknown').trim().toLowerCase();
  const category = String(raw.category || 'unknown').trim().toLowerCase();
  const confidence = String(raw.confidence || 'low').trim().toLowerCase();
  const action = String(raw.suggested_action || raw.suggestedAction || 'manual_inspect').trim().toLowerCase();
  const summary = sanitizeText(String(raw.summary || '').trim()).slice(0, 300);
  const rootCause = sanitizeText(String(raw.root_cause || raw.rootCause || '').trim()).slice(0, 2000);
  const actionReason = sanitizeText(String(raw.action_reason || raw.actionReason || '').trim()).slice(0, 600);
  if (!summary && !rootCause) throw new Error('诊断报告缺少 summary 或 root_cause');

  const toStrList = (v, maxItems, maxLen) => {
    if (!Array.isArray(v)) return [];
    return v.map((x) => sanitizeText(String(x || '').trim()).slice(0, maxLen)).filter(Boolean).slice(0, maxItems);
  };

  return {
    affected_slot: VALID_SLOTS.has(slot) ? slot : 'unknown',
    category: VALID_CATEGORIES.has(category) ? category : 'unknown',
    confidence: VALID_CONFIDENCE.has(confidence) ? confidence : 'low',
    summary: summary || rootCause.slice(0, 200),
    root_cause: rootCause || summary,
    evidence: toStrList(raw.evidence, 12, 320),
    missing_data: toStrList(raw.missing_data ?? raw.missingData, 10, 220),
    suggested_action: VALID_ACTIONS.has(action) ? action : 'manual_inspect',
    action_reason: actionReason || '建议人工结合矿池与采集端日志核查',
  };
}

function avg(arr) {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
}

function summarizeSheet(sheet) {
  if (!sheet) return null;
  let cfg = sheet.config;
  if (typeof cfg === 'string') {
    try { cfg = JSON.parse(cfg); } catch { cfg = null; }
  }
  return {
    id: sheet.id,
    name: sheet.name,
    coin: sheet.coin,
    miner: cfg?.miner || null,
    algo: cfg?.algo || null,
    pool: sanitizePoolUrl(cfg?.poolUrl),
    tls: !!cfg?.tls,
    watchdog: cfg?.watchdog ? {
      enabled: cfg.watchdog.enabled !== false,
      maxTempC: cfg.watchdog.maxTempC ?? null,
      minHashratePercent: cfg.watchdog.minHashratePercent ?? null,
      maxRestartsPerHour: cfg.watchdog.maxRestartsPerHour ?? null,
    } : null,
  };
}

export class DiagnosticsService {
  constructor({ db, bus, collector, history = null, log = null, nowFn = now } = {}) {
    this.db = db;
    this.bus = bus;
    this.collector = collector;
    this.history = history;
    this.log = log;
    this.now = nowFn;
    this.windows = new Map();       // rigId -> Sample[]
    this.signalTimers = new Map();  // `${rigId}:${signalType}` -> { since, count }
    this.healthySince = new Map();  // dedupKey -> ts
    this.lastEmitAt = new Map();    // dedupKey -> ts
    this.startedAt = nowFn();
    this.lastNetworkAuditAt = null;
  }

  _settings() {
    const raw = this.db.setting('aiDiagnostics') || {};
    return {
      enabled: raw.enabled !== false,
      gpuTempC: num(raw.gpuTempC) ?? 90,
      gpuHotspotTempC: num(raw.gpuHotspotTempC) ?? 102,
      cpuTempC: num(raw.cpuTempC) ?? 88,
      vrmTempC: num(raw.vrmTempC) ?? 100,
      hashDropPct: num(raw.hashDropPct) ?? 40,
      rejectPct: num(raw.rejectPct) ?? 5,
      minWindowShares: num(raw.minWindowShares) ?? 10,
      poolLossPct: num(raw.poolLossPct) ?? 25,
      networkAuditIntervalMin: Math.max(5, num(raw.networkAuditIntervalMin) ?? 60),
      watchdogRestarts15m: num(raw.watchdogRestarts15m) ?? 3,
      offlineGraceSec: num(raw.offlineGraceSec) ?? 180,
      minerDownSec: num(raw.minerDownSec) ?? 90,
      hashDropSec: num(raw.hashDropSec) ?? 180,
      tempSec: num(raw.tempSec) ?? 60,
      leaseMs: (num(raw.leaseSec) ?? 180) * 1000,
    };
  }

  networkAuditStatus() {
    const cfg = this._settings();
    const intervalMs = cfg.networkAuditIntervalMin * 60_000;
    const lastRunAt = this._getLastNetworkAuditAt();
    const nextRunAt = lastRunAt ? lastRunAt + intervalMs : this.startedAt + 10 * 60_000;
    return { intervalMin: cfg.networkAuditIntervalMin, lastRunAt, nextRunAt };
  }

  _getLastNetworkAuditAt() {
    if (this.lastNetworkAuditAt) return this.lastNetworkAuditAt;
    const stored = num(this.db.setting('lastNetworkAuditAt'));
    if (stored) { this.lastNetworkAuditAt = stored; return stored; }
    const latest = this.db.db.prepare("SELECT created_at FROM diag_incidents WHERE scope = 'network' ORDER BY created_at DESC LIMIT 1").get();
    if (latest?.created_at) { this.lastNetworkAuditAt = latest.created_at; return latest.created_at; }
    return null;
  }

  /** 定期巡检：维护 Worker 状态/超时租约 + 对全网矿机执行异常探针 + 每小时全网网络巡检 */
  tick() {
    const t = this.now();
    this.db.reclaimExpiredDiagLeases(t, 3);
    this.db.skipRecoveredDiagIncidents(t);
    for (const w of this.db.listDiagWorkers()) {
      if (!w.enabled) continue;
      if ((w.status === 'online' || w.status === 'busy') && (!w.last_seen || t - w.last_seen > WORKER_ONLINE_MS)) {
        this.db.db.prepare("UPDATE diag_workers SET status = 'offline', updated_at = ? WHERE id = ?").run(t, w.id);
      }
    }
    const cfg = this._settings();
    if (!cfg.enabled) return [];

    const createdOrUpdated = [];
    for (const rig of this.db.listRigs()) {
      if (!rig.enabled || rig.maintenance) continue;
      const live = this.collector?.live?.get(rig.id) || null;
      const sample = this._recordSample(rig, live, t);
      const signals = this._detectSignals(rig, live, sample, cfg, t);
      const byScope = this._groupByScope(signals);

      for (const scope of ['primary', 'secondary', 'host']) {
        const list = byScope[scope];
        const dedupKey = `${rig.id}:${scope}`;
        if (list.length) {
          this.healthySince.delete(dedupKey);
          const res = this._ingestSignals(rig, scope, list, 'probe', t);
          if (res) createdOrUpdated.push(res);
        } else {
          this._maybeResolve(dedupKey, rig.online, t);
        }
      }
    }

    // 定时全网网络巡检（默认每 60 分钟一次；首次启动 10 分钟后执行）
    const intervalMs = cfg.networkAuditIntervalMin * 60_000;
    const lastAudit = this._getLastNetworkAuditAt();
    const due = lastAudit ? (t - lastAudit >= intervalMs) : (t - this.startedAt >= 10 * 60_000);
    if (due) {
      const netInc = this.runNetworkAudit({ manual: false });
      if (netInc) createdOrUpdated.push(netInc);
    }
    return createdOrUpdated;
  }

  /** 接收 AlertEngine 告警信号并并入去重事件流 */
  onAlertSignal({ rig, rule, value, severity, message }) {
    if (!rig || !rig.enabled || rig.maintenance) return null;
    const t = this.now();
    const metric = String(rule?.metric || '');
    const scope = metric.startsWith('secondary_')
      ? 'secondary'
      : (metric === 'offline' || metric === 'temp' || metric === 'power' ? 'host' : 'primary');
    const signal = {
      type: `alert_${metric || 'rule'}`,
      scope,
      severity: severity === 'critical' ? 'critical' : 'warning',
      message: message || `触发规则 ${rule?.name || metric}`,
      value: num(value),
      ts: t,
    };
    return this._ingestSignals(rig, scope, [signal], 'alert', t);
  }

  _recordSample(rig, live, t) {
    const cpuTemp = num(live?.system?.cpuTemp);
    const vrmTemp = num(live?.system?.vrmTemp);
    const gpus = Array.isArray(live?.gpus) ? live.gpus : [];
    const gpuTemp = gpus.length ? Math.max(...gpus.map((g) => num(g.temp) ?? -Infinity).filter((v) => v > -Infinity), 0) : null;
    const gpuHotspotMax = gpus.length ? Math.max(...gpus.map((g) => num(g.hotspotTemp) ?? -Infinity).filter((v) => v > -Infinity), 0) : null;
    const nh = live?.networkHealth || null;
    const s = {
      t,
      online: !!rig.online,
      primaryHash: num(rig.total_hashrate) ?? 0,
      primaryState: rig.miner_state || 'unknown',
      primaryAccepted: num(rig.accepted) ?? 0,
      primaryRejected: num(rig.rejected) ?? 0,
      secondaryConfigured: !!rig.secondary_flight_sheet_id,
      secondaryHash: num(rig.secondary_hashrate) ?? 0,
      secondaryState: rig.secondary_miner_state || 'unknown',
      secondaryAccepted: num(rig.secondary_accepted) ?? 0,
      secondaryRejected: num(rig.secondary_rejected) ?? 0,
      watchdogRestarts: num(rig.watchdog_restarts) ?? 0,
      watchdogState: live?.watchdog?.state || null,
      tempMax: num(rig.temp_max),
      gpuTemp: gpuTemp && gpuTemp > 0 ? gpuTemp : null,
      gpuHotspotMax: gpuHotspotMax && gpuHotspotMax > 0 ? gpuHotspotMax : null,
      cpuTemp,
      vrmTemp,
      primaryTcpLoss: num(nh?.primary?.tcpLossPct),
      primaryPingLoss: num(nh?.primary?.pingLossPct),
      primaryTcpAvgMs: num(nh?.primary?.tcpAvgMs),
      secondaryTcpLoss: num(nh?.secondary?.tcpLossPct),
      secondaryPingLoss: num(nh?.secondary?.pingLossPct),
    };
    const arr = this.windows.get(rig.id) || [];
    arr.push(s);
    const cutoff = t - TICK_SAMPLE_WINDOW_MS;
    const pruned = arr.filter((x) => x.t >= cutoff);
    this.windows.set(rig.id, pruned);
    return s;
  }

  _sustained(rigId, key, active, minMs, t) {
    const mapKey = `${rigId}:${key}`;
    if (!active) {
      this.signalTimers.delete(mapKey);
      return false;
    }
    let st = this.signalTimers.get(mapKey);
    if (!st) {
      st = { since: t };
      this.signalTimers.set(mapKey, st);
    }
    return t - st.since >= minMs;
  }

  _detectSignals(rig, live, sample, cfg, t) {
    const signals = [];
    const win = this.windows.get(rig.id) || [sample];
    const recent5m = win.filter((x) => x.t >= t - 5 * 60_000);
    const baselineWin = win.filter((x) => x.t < t - 5 * 60_000 && x.t >= t - 60 * 60_000);
    const win10m = win.filter((x) => x.t >= t - 10 * 60_000);
    const win15m = win.filter((x) => x.t >= t - 15 * 60_000);

    // 1. 主机离线 / 频繁掉线
    const offlineDurMs = !rig.online && rig.last_seen ? t - rig.last_seen : 0;
    if (!rig.online && offlineDurMs >= cfg.offlineGraceSec * 1000) {
      signals.push({
        type: 'offline_sustained',
        scope: 'host',
        severity: 'critical',
        message: `矿机持续离线 ${Math.round(offlineDurMs / 1000)} 秒`,
        value: Math.round(offlineDurMs / 1000),
        ts: t,
      });
    }
    let flaps = 0;
    for (let i = 1; i < win15m.length; i++) {
      if (win15m[i - 1].online && !win15m[i].online) flaps++;
    }
    if (flaps >= 3) {
      signals.push({
        type: 'offline_flapping',
        scope: 'host',
        severity: 'warning',
        message: `15 分钟内频繁掉线 ${flaps} 次`,
        value: flaps,
        ts: t,
      });
    }

    if (rig.online) {
      // 2. 主矿工异常（停机或算力骤降）
      const primaryDown = !!rig.flight_sheet_id && (sample.primaryState === 'stopped' || sample.primaryState === 'error');
      if (this._sustained(rig.id, 'primary_down', primaryDown, cfg.minerDownSec * 1000, t)) {
        signals.push({
          type: 'primary_miner_down',
          scope: 'primary',
          severity: 'critical',
          message: `主矿工 (${rig.miner_name || rig.coin}) 状态为 ${sample.primaryState}`,
          value: sample.primaryHash,
          ts: t,
        });
      }
      const pBase = avg(baselineWin.map((x) => x.primaryHash).filter((v) => v > 0));
      const pRec = avg(recent5m.map((x) => x.primaryHash));
      const pDropPct = pBase && pBase > 0 && pRec !== null ? Math.max(0, (1 - pRec / pBase) * 100) : 0;
      if (this._sustained(rig.id, 'primary_drop', pBase > 0 && pDropPct >= cfg.hashDropPct, cfg.hashDropSec * 1000, t)) {
        signals.push({
          type: 'primary_hashrate_drop',
          scope: 'primary',
          severity: pRec === 0 ? 'critical' : 'warning',
          message: `主矿工算力下降 ${round(pDropPct, 1)}%（近 5m 均值 ${round(pRec, 1)} vs 基线 ${round(pBase, 1)}）`,
          value: round(pDropPct, 1),
          ts: t,
        });
      }

      // 3. 副矿工异常（双挖场景，如 XMR 稳定但 GPU PRL 消失）
      if (rig.secondary_flight_sheet_id) {
        const secDown = sample.secondaryState === 'stopped' || sample.secondaryState === 'error';
        if (this._sustained(rig.id, 'secondary_down', secDown, cfg.minerDownSec * 1000, t)) {
          signals.push({
            type: 'secondary_miner_down',
            scope: 'secondary',
            severity: 'critical',
            message: `副矿工 (${rig.secondary_miner_name || rig.secondary_coin}) 状态为 ${sample.secondaryState}`,
            value: sample.secondaryHash,
            ts: t,
          });
        }
        const sBase = avg(baselineWin.filter((x) => x.secondaryConfigured).map((x) => x.secondaryHash).filter((v) => v > 0));
        const sRec = avg(recent5m.filter((x) => x.secondaryConfigured).map((x) => x.secondaryHash));
        const sDropPct = sBase && sBase > 0 && sRec !== null ? Math.max(0, (1 - sRec / sBase) * 100) : 0;
        const sZero = sBase > 0 && sRec === 0;
        if (this._sustained(rig.id, 'secondary_drop', sBase > 0 && (sZero || sDropPct >= cfg.hashDropPct), cfg.hashDropSec * 1000, t)) {
          signals.push({
            type: 'secondary_hashrate_drop',
            scope: 'secondary',
            severity: sZero ? 'critical' : 'warning',
            message: `副矿工 (${rig.secondary_coin}) 算力下降 ${round(sDropPct, 1)}%（近 5m 均值 ${round(sRec, 1)} vs 基线 ${round(sBase, 1)}）`,
            value: round(sDropPct, 1),
            ts: t,
          });
        }
      }

      // 4. 滑动窗口增量拒绝率突增（不被历史大基数稀释）
      if (win10m.length >= 2) {
        const first = win10m[0];
        const last = win10m[win10m.length - 1];
        const dA = Math.max(0, last.primaryAccepted - first.primaryAccepted);
        const dR = Math.max(0, last.primaryRejected - first.primaryRejected);
        if (dA + dR >= cfg.minWindowShares) {
          const pct = (dR / (dA + dR)) * 100;
          if (pct >= cfg.rejectPct) {
            signals.push({
              type: 'window_rejected_spike',
              scope: 'primary',
              severity: pct >= 20 ? 'critical' : 'warning',
              message: `主矿工近 10 分钟拒绝率突增至 ${round(pct, 1)}%（+${dR}/+${dA + dR}）`,
              value: round(pct, 1),
              ts: t,
            });
          }
        }
        if (rig.secondary_flight_sheet_id) {
          const sdA = Math.max(0, last.secondaryAccepted - first.secondaryAccepted);
          const sdR = Math.max(0, last.secondaryRejected - first.secondaryRejected);
          if (sdA + sdR >= cfg.minWindowShares) {
            const spct = (sdR / (sdA + sdR)) * 100;
            if (spct >= cfg.rejectPct) {
              signals.push({
                type: 'secondary_rejected_spike',
                scope: 'secondary',
                severity: spct >= 20 ? 'critical' : 'warning',
                message: `副矿工近 10 分钟拒绝率突增至 ${round(spct, 1)}%（+${sdR}/+${sdA + sdR}）`,
                value: round(spct, 1),
                ts: t,
              });
            }
          }
        }
      }

      // 5. 过热（单机独立温度上限优先 > 诊断默认阈值；GPU 核心 / GPU 热点 / CPU 核心 / VRM 供电 分开判定）
      const rigLimit = num(rig.max_temp_c);
      const gpuLimit = rigLimit ?? cfg.gpuTempC;
      const cpuLimit = rigLimit ?? cfg.cpuTempC;
      const hotGpu = sample.gpuTemp !== null && sample.gpuTemp >= gpuLimit;
      const hotGpuHotspot = sample.gpuHotspotMax !== null && sample.gpuHotspotMax >= cfg.gpuHotspotTempC;
      const hotCpu = sample.cpuTemp !== null && sample.cpuTemp >= cpuLimit;
      const hotVrm = sample.vrmTemp !== null && sample.vrmTemp >= cfg.vrmTempC;
      const wdHot = sample.watchdogState === 'hot' || sample.watchdogState === 'cooling';
      if (this._sustained(rig.id, 'thermal_high', hotGpu || hotGpuHotspot || hotCpu || hotVrm || wdHot, cfg.tempSec * 1000, t)) {
        const parts = [];
        if (hotGpu) parts.push(`GPU ${sample.gpuTemp}°C (上限 ${gpuLimit}°C)`);
        if (hotGpuHotspot) parts.push(`GPU 热点 ${sample.gpuHotspotMax}°C`);
        if (hotCpu) parts.push(`CPU ${sample.cpuTemp}°C (上限 ${cpuLimit}°C)`);
        if (hotVrm) parts.push(`VRM ${sample.vrmTemp}°C`);
        if (wdHot) parts.push(`看门狗 ${sample.watchdogState}`);
        signals.push({
          type: 'thermal_high',
          scope: 'host',
          severity: 'critical',
          message: `温度过高：${parts.join(' / ')}`,
          value: Math.max(sample.gpuTemp ?? 0, sample.gpuHotspotMax ?? 0, sample.cpuTemp ?? 0, sample.vrmTemp ?? 0),
          ts: t,
        });
      }

      // 6. 看门狗反复重启 / blocked
      const minRestarts = win15m.length ? Math.min(...win15m.map((x) => x.watchdogRestarts)) : sample.watchdogRestarts;
      const deltaRestarts = Math.max(0, sample.watchdogRestarts - minRestarts);
      if (sample.watchdogState === 'blocked' || deltaRestarts >= cfg.watchdogRestarts15m) {
        signals.push({
          type: 'watchdog_loop',
          scope: 'primary',
          severity: 'critical',
          message: sample.watchdogState === 'blocked'
            ? `看门狗触发重启上限并锁定 (累计重启 ${sample.watchdogRestarts} 次)`
            : `15 分钟内看门狗反复重启 ${deltaRestarts} 次`,
          value: deltaRestarts || sample.watchdogRestarts,
          ts: t,
        });
      }

      // 7. 矿池链路持续高丢包（TCP 建连或 ICMP 丢包）
      const pLoss = Math.max(sample.primaryTcpLoss ?? 0, sample.primaryPingLoss ?? 0);
      if (this._sustained(rig.id, 'primary_pool_loss', (sample.primaryTcpLoss !== null && sample.primaryTcpLoss >= cfg.poolLossPct) || (sample.primaryPingLoss !== null && sample.primaryPingLoss >= 20), 180_000, t)) {
        signals.push({
          type: 'pool_packet_loss',
          scope: 'primary',
          severity: pLoss >= 50 ? 'critical' : 'warning',
          message: `主矿池网络丢包率过高：TCP ${sample.primaryTcpLoss ?? '—'}% / Ping ${sample.primaryPingLoss ?? '—'}%`,
          value: pLoss,
          ts: t,
        });
      }
      if (rig.secondary_flight_sheet_id) {
        const sLoss = Math.max(sample.secondaryTcpLoss ?? 0, sample.secondaryPingLoss ?? 0);
        if (this._sustained(rig.id, 'secondary_pool_loss', (sample.secondaryTcpLoss !== null && sample.secondaryTcpLoss >= cfg.poolLossPct) || (sample.secondaryPingLoss !== null && sample.secondaryPingLoss >= 20), 180_000, t)) {
          signals.push({
            type: 'pool_packet_loss',
            scope: 'secondary',
            severity: sLoss >= 50 ? 'critical' : 'warning',
            message: `副矿池网络丢包率过高：TCP ${sample.secondaryTcpLoss ?? '—'}% / Ping ${sample.secondaryPingLoss ?? '—'}%`,
            value: sLoss,
            ts: t,
          });
        }
      }
    }
    return signals;
  }

  _groupByScope(signals) {
    const out = { primary: [], secondary: [], host: [] };
    for (const s of signals) {
      (out[s.scope] || out.host).push(s);
    }
    return out;
  }

  _maybeResolve(dedupKey, online, t) {
    const active = this.db.findActiveDiagIncident(dedupKey, DEDUP_WINDOW_MS);
    if (!active || active.resolved_at) return;
    if (active.scope === 'host' && !online) {
      this.healthySince.delete(dedupKey);
      return;
    }
    const signals = JSON.parse(active.signals_json);
    const recoveryMs = signals.some(s => s.type === 'offline_flapping') ? FLAP_RECOVERY_MS : RESOLVE_GRACE_MS;
    const since = this.healthySince.get(dedupKey) || t;
    if (!this.healthySince.has(dedupKey)) this.healthySince.set(dedupKey, since);
    if (t - since >= recoveryMs) {
      const skip = active.status === 'queued' && ['probe', 'alert'].includes(active.trigger_source);
      this.db.updateDiagIncident(active.id, { resolved_at: t, updated_at: t, ...(skip ? { status: 'skipped', last_error: null } : {}) });
      this._notify('diag.updated', { incidentId: active.id, status: skip ? 'skipped' : active.status });
      this.healthySince.delete(dedupKey);
    }
  }

  _ingestSignals(rig, scope, signals, triggerSource, t) {
    const dedupKey = `${rig.id}:${scope}`;
    const maxSev = signals.some((s) => s.severity === 'critical') ? 'critical' : 'warning';
    const active = this.db.findActiveDiagIncident(dedupKey, DEDUP_WINDOW_MS);

    if (active && !active.resolved_at) {
      let existingSignals = [];
      try { existingSignals = JSON.parse(active.signals_json) || []; } catch { existingSignals = []; }
      const existingTypes = new Set(existingSignals.map((x) => x.type));
      const hasNewType = signals.some((s) => !existingTypes.has(s.type));
      const escalated = active.severity !== 'critical' && maxSev === 'critical';
      const mergedSignals = [...new Map([...existingSignals, ...signals].map(s => [s.type, s])).values()].slice(-20);
      const lastEmitted = this.lastEmitAt.get(dedupKey) || active.updated_at || active.created_at;
      const shouldRequeue = active.status !== 'claimed' && (escalated || (hasNewType && t - lastEmitted >= REANALYZE_COOLDOWN_MS));

      const patch = {
        severity: escalated ? 'critical' : active.severity,
        signals_json: JSON.stringify(sanitizeEvidence(mergedSignals)),
        updated_at: t,
      };
      if (shouldRequeue) {
        patch.status = 'queued';
        if (active.status !== 'queued') patch.attempts = 0;
        patch.claimed_by = null;
        patch.claimed_at = null;
        patch.lease_until = null;
        patch.snapshot_json = JSON.stringify(this.buildSnapshot(rig, scope, mergedSignals, t));
        this.lastEmitAt.set(dedupKey, t);
      }
      this.db.updateDiagIncident(active.id, patch);
      if (shouldRequeue) this._notify('diag.updated', { incidentId: active.id, status: 'queued' });
      return this.db.getDiagIncident(active.id);
    }

    const title = signals[0]?.message || `${rig.name} ${scope} 异常`;
    const snapshot = this.buildSnapshot(rig, scope, signals, t);
    const created = this.db.insertDiagIncident({
      rigId: rig.id,
      rigName: rig.name,
      scope,
      dedupKey,
      triggerSource,
      severity: maxSev,
      title: sanitizeText(title).slice(0, 200),
      signalsJson: JSON.stringify(sanitizeEvidence(signals)),
      snapshotJson: JSON.stringify(snapshot),
      status: 'queued',
    });
    this.lastEmitAt.set(dedupKey, t);
    this.db.addEvent({ level: maxSev === 'critical' ? 'error' : 'warn', category: 'system', rigId: rig.id, rigName: rig.name, message: `AI 诊断入队: ${created.title}` });
    this._notify('diag.updated', { incidentId: created.id, status: 'queued', rigId: rig.id });
    return created;
  }

  /** 当场冻结并脱敏矿机故障前后上下文快照 */
  buildSnapshot(rig, scope, signals = [], t = this.now()) {
    const live = this.collector?.live?.get(rig.id) || null;
    const win = this.windows.get(rig.id) || [];
    const from = t - 30 * 60_000;

    const rigSamples = this.db.db.prepare(
      'SELECT ts, hashrate, power, temp, fan FROM rig_samples WHERE rig_id = ? AND ts >= ? ORDER BY ts ASC LIMIT 60'
    ).all(rig.id, from);
    const gpuSamples = this.db.db.prepare(
      'SELECT ts, gpu_index, name, hashrate, temp, fan, power FROM gpu_samples WHERE rig_id = ? AND ts >= ? ORDER BY ts ASC LIMIT 120'
    ).all(rig.id, from);
    const recentEvents = this.db.listEvents({ limit: 20, rigId: rig.id }).map((e) => ({
      ts: e.ts, level: e.level, category: e.category, message: sanitizeText(e.message),
    }));

    const bmcEvents = this.db.listEvents({ limit: 24, rigId: rig.id, category: 'bmc' }).map(e => {
      let record;
      try { record = JSON.parse(e.data); } catch { record = null; }
      return { receivedAt: e.ts, ...record, message: record?.message || e.message };
    });

    const primarySheet = rig.flight_sheet_id ? this.db.getFlightSheet(rig.flight_sheet_id) : null;
    const secondarySheet = rig.secondary_flight_sheet_id ? this.db.getFlightSheet(rig.secondary_flight_sheet_id) : null;

    const snapshot = {
      capturedAt: t,
      scope,
      rig: {
        id: rig.id,
        name: rig.name,
        group: rig.group_name,
        online: !!rig.online,
        lastSeen: rig.last_seen,
        osInfo: rig.os_info,
        cpuName: rig.cpu_name,
        gpuSummary: rig.gpu_summary,
        gpuCount: rig.gpu_count,
        agentVersion: rig.agent_version,
        uptimeSec: rig.uptime_sec,
        tempMax: rig.temp_max,
        maxTempC: num(rig.max_temp_c),
        fanMax: rig.fan_max,
        powerW: rig.power_w,
        watchdogRestarts: rig.watchdog_restarts,
      },
      primary: {
        coin: rig.coin,
        minerName: rig.miner_name,
        minerState: rig.miner_state,
        hashrate: rig.total_hashrate,
        accepted: rig.accepted,
        rejected: rig.rejected,
        pool: sanitizePoolUrl(rig.pool_url),
        liveMiner: live?.miner ? {
          state: live.miner.state,
          hashrate: live.miner.hashrate,
          hashrate10s: live.miner.hashrate10s,
          hashrate1m: live.miner.hashrate1m,
          hashrate15m: live.miner.hashrate15m,
          accepted: live.miner.accepted,
          rejected: live.miner.rejected,
          uptimeSec: live.miner.uptimeSec,
          pid: live.miner.pid,
          lastError: sanitizeText(live.miner.lastError),
        } : null,
        flightSheet: summarizeSheet(primarySheet),
        logs: (live?.logs || []).slice(-40).map((l) => sanitizeText(l)),
      },
      secondary: rig.secondary_flight_sheet_id || live?.secondaryMiner ? {
        coin: rig.secondary_coin,
        minerName: rig.secondary_miner_name,
        minerState: rig.secondary_miner_state,
        hashrate: rig.secondary_hashrate,
        accepted: rig.secondary_accepted,
        rejected: rig.secondary_rejected,
        pool: sanitizePoolUrl(rig.secondary_pool_url),
        liveMiner: live?.secondaryMiner ? {
          state: live.secondaryMiner.state,
          hashrate: live.secondaryMiner.hashrate,
          hashrate10s: live.secondaryMiner.hashrate10s,
          hashrate1m: live.secondaryMiner.hashrate1m,
          hashrate15m: live.secondaryMiner.hashrate15m,
          accepted: live.secondaryMiner.accepted,
          rejected: live.secondaryMiner.rejected,
          uptimeSec: live.secondaryMiner.uptimeSec,
          pid: live.secondaryMiner.pid,
          lastError: sanitizeText(live.secondaryMiner.lastError),
        } : null,
        flightSheet: summarizeSheet(secondarySheet),
        logs: (live?.secondaryLogs || []).slice(-40).map((l) => sanitizeText(l)),
      } : null,
      system: live?.system ? {
        cpuTemp: live.system.cpuTemp ?? null,
        cpuPower: live.system.cpuPower ?? null,
        vrmTemp: live.system.vrmTemp ?? null,
        vrmLabel: live.system.vrmLabel ?? null,
        ipmiPower: live.system.ipmiPower ?? null,
        memUsedMb: live.system.memUsedMb ?? null,
        memTotalMb: live.system.memTotalMb ?? null,
        load: live.system.load ?? null,
      } : null,
      bmc: {
        sampledAt: live?.bmc?.sampledAt ?? null,
        status: live?.bmc?.status ?? null,
        sensors: (live?.bmc?.sensors || []).filter(s => !/^(?:ok|ns)$/i.test(s.status)).slice(0, 24),
        events: bmcEvents,
      },
      gpus: (live?.gpus || []).map((g) => ({
        index: g.index,
        name: g.name,
        temp: g.temp,
        hotspotTemp: g.hotspotTemp ?? null,
        memTemp: g.memTemp ?? null,
        fan: g.fan,
        power: g.power,
        hashrate: g.hashrate,
        util: g.util,
      })),
      watchdog: live?.watchdog ? {
        state: live.watchdog.state,
        restarts: live.watchdog.restarts,
        lastRestartAt: live.watchdog.lastRestartAt,
        reason: sanitizeText(live.watchdog.reason),
      } : { restarts: rig.watchdog_restarts },
      networkHealth: live?.networkHealth || null,
      signals,
      windowSeries: win.slice(-20).map((s) => ({
        t: s.t, online: s.online, primaryHash: round(s.primaryHash, 2), secondaryHash: round(s.secondaryHash, 2),
        primaryAccepted: s.primaryAccepted, primaryRejected: s.primaryRejected,
        secondaryAccepted: s.secondaryAccepted, secondaryRejected: s.secondaryRejected,
        gpuTemp: s.gpuTemp, gpuHotspotMax: s.gpuHotspotMax, cpuTemp: s.cpuTemp, vrmTemp: s.vrmTemp, watchdogRestarts: s.watchdogRestarts,
      })),
      rigSamples,
      gpuSamples,
      recentEvents,
    };

    const sanitized = sanitizeEvidence(snapshot);
    const encoded = JSON.stringify(sanitized);
    if (Buffer.byteLength(encoded) > MAX_SNAPSHOT_BYTES) {
      sanitized.gpuSamples = sanitized.gpuSamples.slice(-40);
      sanitized.rigSamples = sanitized.rigSamples.slice(-30);
      sanitized.primary.logs = sanitized.primary.logs.slice(-20);
      if (sanitized.secondary) sanitized.secondary.logs = sanitized.secondary.logs.slice(-20);
    }
    return sanitized;
  }

  /** 定时或手动执行全网网络与矿池丢包巡检（生成一条 scope='network' 的脱敏汇总快照入队） */
  runNetworkAudit({ manual = false } = {}) {
    const t = this.now();

    const rigs = this.db.listRigs().filter((r) => r.enabled && !r.maintenance);
    const exitIpMap = new Map();
    let exitSeq = 1;
    const exitGroupOf = (rigId) => {
      const ip = this.collector?.remoteIps?.get(rigId);
      if (!ip) return 'unknown';
      if (!exitIpMap.has(ip)) exitIpMap.set(ip, `exit-${exitSeq++}`);
      return exitIpMap.get(ip);
    };

    const oneHourAgo = t - 3600_000;
    const offlineRows = this.db.db.prepare(
      "SELECT rig_id, COUNT(*) AS n FROM events WHERE ts >= ? AND category = 'rig' AND message LIKE '%矿机离线%' GROUP BY rig_id"
    ).all(oneHourAgo);
    const offlineCountMap = new Map(offlineRows.map((r) => [r.rig_id, r.n]));

    const rigReports = [];
    let onlineCount = 0;
    let probedCount = 0;
    let maxTcpLoss = 0;
    let maxPingLoss = 0;
    let lossyCount = 0;
    const exitSummary = {};
    const affectedByExit = new Map();

    for (const rig of rigs) {
      if (rig.online) onlineCount++;
      const live = this.collector?.live?.get(rig.id) || null;
      const lastProbe = live?.networkHealth;
      const nh = rig.online && lastProbe?.probedAt && t - lastProbe.probedAt <= NETWORK_PROBE_MAX_AGE_MS ? lastProbe : null;
      const win = this.windows.get(rig.id) || [];
      const firstWin = win[0];
      const lastWin = win[win.length - 1];
      const exitGroup = exitGroupOf(rig.id);

      const dAcc = firstWin && lastWin ? Math.max(0, lastWin.primaryAccepted - firstWin.primaryAccepted) : null;
      const dRej = firstWin && lastWin ? Math.max(0, lastWin.primaryRejected - firstWin.primaryRejected) : null;
      const rejPct1h = dAcc !== null && dAcc + dRej > 0 ? round((dRej / (dAcc + dRej)) * 100, 2) : null;

      const priNet = nh?.primary || null;
      const secNet = nh?.secondary || null;
      if (priNet || secNet) probedCount++;

      const worstTcp = Math.max(priNet?.tcpLossPct ?? 0, secNet?.tcpLossPct ?? 0);
      const worstPing = Math.max(priNet?.pingLossPct ?? 0, secNet?.pingLossPct ?? 0);
      if (worstTcp > maxTcpLoss) maxTcpLoss = worstTcp;
      if (worstPing > maxPingLoss) maxPingLoss = worstPing;
      if (worstTcp > 0 || worstPing > 0) lossyCount++;

      const disconnects1h = offlineCountMap.get(rig.id) || 0;
      const es = (exitSummary[exitGroup] ||= { rigs: 0, online: 0, disconnects1h: 0, maxTcpLossPct: 0, maxPingLossPct: 0 });
      es.rigs++;
      if (rig.online) es.online++;
      es.disconnects1h += disconnects1h;
      if (exitGroup !== 'unknown' && (!rig.online || disconnects1h >= 3 || worstTcp >= 10 || worstPing >= 10)) {
        affectedByExit.set(exitGroup, (affectedByExit.get(exitGroup) || 0) + 1);
      }
      es.maxTcpLossPct = Math.max(es.maxTcpLossPct, worstTcp);
      es.maxPingLossPct = Math.max(es.maxPingLossPct, worstPing);

      rigReports.push({
        id: rig.id,
        name: rig.name,
        group: rig.group_name,
        online: !!rig.online,
        lastSeen: rig.last_seen,
        agentVersion: rig.agent_version,
        exitGroup,
        disconnects1h,
        primary: {
          coin: rig.coin,
          pool: sanitizePoolUrl(rig.pool_url),
          accepted: rig.accepted,
          rejected: rig.rejected,
          deltaAcceptedWindow: dAcc,
          deltaRejectedWindow: dRej,
          rejectPctWindow: rejPct1h,
          tcpLossPct: priNet?.tcpLossPct ?? null,
          tcpAvgMs: priNet?.tcpAvgMs ?? null,
          tcpMaxMs: priNet?.tcpMaxMs ?? null,
          pingLossPct: priNet?.pingLossPct ?? null,
          pingAvgMs: priNet?.pingAvgMs ?? null,
        },
        secondary: rig.secondary_flight_sheet_id ? {
          coin: rig.secondary_coin,
          pool: sanitizePoolUrl(rig.secondary_pool_url),
          tcpLossPct: secNet?.tcpLossPct ?? null,
          tcpAvgMs: secNet?.tcpAvgMs ?? null,
          pingLossPct: secNet?.pingLossPct ?? null,
          pingAvgMs: secNet?.pingAvgMs ?? null,
        } : null,
        probedAt: nh?.probedAt ?? null,
      });
    }

    const worstOverall = Math.max(maxTcpLoss, maxPingLoss);
    const critical = worstOverall >= 25 || (rigs.length > 0 && onlineCount < rigs.length * 0.7);
    const abnormal = critical || [...affectedByExit.values()].some(count => count >= 2);
    const severity = critical ? 'critical' : 'warning';
    const needsAi = manual || abnormal;
    const title = `${manual ? '手动' : '每小时'}全网网络巡检：${onlineCount}/${rigs.length} 台在线 · ${probedCount} 台已上报丢包（最高 ${worstOverall}%）`;

    const signals = [{
      type: manual ? 'manual_network_audit' : 'scheduled_network_audit',
      scope: 'network',
      severity,
      message: title,
      value: worstOverall,
      ts: t,
    }];

    const snapshot = sanitizeEvidence({
      capturedAt: t,
      scope: 'network',
      summary: {
        totalRigs: rigs.length,
        onlineRigs: onlineCount,
        probedRigs: probedCount,
        lossyRigs: lossyCount,
        maxTcpLossPct: maxTcpLoss,
        maxPingLossPct: maxPingLoss,
        exitGroups: exitSummary,
      },
      rigs: rigReports,
      signals,
    });

    const created = this.db.tx(() => {
      if (!manual) {
        this.db.setSetting('lastNetworkAuditAt', t);
        const pending = this.db.db.prepare(`SELECT * FROM diag_incidents
          WHERE trigger_source = 'schedule' AND scope = 'network' AND resolved_at IS NULL
            AND status IN ('queued', 'claimed') ORDER BY created_at DESC LIMIT 1`).get();
        if (needsAi && pending) return pending;
        this.db.db.prepare(`UPDATE diag_incidents
          SET resolved_at = ?, updated_at = ?, status = CASE WHEN status = 'queued' THEN 'skipped' ELSE status END
          WHERE trigger_source = 'schedule' AND scope = 'network' AND resolved_at IS NULL`).run(t, t);
      }
      return this.db.insertDiagIncident({
        rigId: '__fleet__',
        rigName: '全网网络巡检',
        scope: 'network',
        dedupKey: '__fleet__:network',
        triggerSource: manual ? 'manual' : 'schedule',
        severity,
        title: sanitizeText(title).slice(0, 200),
        signalsJson: JSON.stringify(signals),
        snapshotJson: JSON.stringify(snapshot),
        status: needsAi ? 'queued' : 'summary',
      });
    });
    if (!manual) this.lastNetworkAuditAt = t;
    this._notify('diag.updated', { incidentId: created.id, status: created.status, scope: 'network' });
    return created;
  }

  /** 管理员手动触发对指定矿机的诊断入队 */
  triggerManual(rigId, scope = 'auto', reason = '管理员手动触发诊断') {
    const rig = this.db.rigById(rigId);
    if (!rig) throw new Error('矿机不存在');
    const resolvedScope = scope === 'auto'
      ? (rig.secondary_flight_sheet_id && (rig.secondary_miner_state !== 'running' || (rig.secondary_hashrate || 0) === 0) ? 'secondary' : (!rig.online ? 'host' : 'primary'))
      : (['primary', 'secondary', 'host'].includes(scope) ? scope : 'primary');
    const t = this.now();
    const signals = [{
      type: 'manual_trigger',
      scope: resolvedScope,
      severity: !rig.online || rig.miner_state === 'stopped' || rig.secondary_miner_state === 'stopped' ? 'critical' : 'warning',
      message: reason,
      value: null,
      ts: t,
    }];
    const snapshot = this.buildSnapshot(rig, resolvedScope, signals, t);
    const created = this.db.insertDiagIncident({
      rigId: rig.id,
      rigName: rig.name,
      scope: resolvedScope,
      dedupKey: `${rig.id}:${resolvedScope}`,
      triggerSource: 'manual',
      severity: signals[0].severity,
      title: `${rig.name} 手动诊断 (${resolvedScope})`,
      signalsJson: JSON.stringify(signals),
      snapshotJson: JSON.stringify(snapshot),
      status: 'queued',
    });
    this._notify('diag.updated', { incidentId: created.id, status: 'queued', rigId: rig.id });
    return created;
  }

  /** 基于原冻结快照重新入队回放 */
  replayIncident(incidentId) {
    const inc = this.db.getDiagIncident(incidentId);
    if (!inc) throw new Error('事件不存在');
    this.db.updateDiagIncident(inc.id, {
      status: 'queued',
      trigger_source: 'replay',
      claimed_by: null,
      claimed_at: null,
      lease_until: null,
      attempts: 0,
      last_error: null,
    });
    this._notify('diag.updated', { incidentId: inc.id, status: 'queued' });
    return this.db.getDiagIncident(inc.id);
  }

  /** 诊断节点领取任务：实现主备优先级防抢单与租约保护 */
  claimForWorker(worker) {
    const t = this.now();
    this.db.reclaimExpiredDiagLeases(t, 3);
    this.db.skipRecoveredDiagIncidents(t);
    const next = this.db.nextDiagIncident();
    if (!next) return { task: null, reason: 'empty' };

    // 若存在启用的、更高优先级且近期在线的节点，留出宽限期给主节点优先领取
    const higherOnline = this.db.listDiagWorkers().some((w) => (
      w.id !== worker.id &&
      w.enabled &&
      w.priority < worker.priority &&
      w.last_seen &&
      t - w.last_seen <= WORKER_ONLINE_MS
    ));
    const ageMs = t - next.created_at;
    if (higherOnline && ageMs < PRIMARY_GRACE_MS) {
      return { task: null, reason: 'primary_active' };
    }

    const leaseMs = this._settings().leaseMs;
    const claimed = this.db.claimNextDiagIncident({ workerId: worker.id, leaseMs, maxAttempts: 3 });
    if (!claimed) return { task: null, reason: 'empty' };

    let snapshot = null;
    try { snapshot = JSON.parse(claimed.snapshot_json); } catch { snapshot = {}; }
    this._notify('diag.updated', { incidentId: claimed.id, status: 'claimed', workerId: worker.id });
    return {
      task: {
        incidentId: claimed.id,
        rigId: claimed.rig_id,
        rigName: claimed.rig_name,
        scope: claimed.scope,
        severity: claimed.severity,
        title: claimed.title,
        leaseUntil: claimed.lease_until,
        attempts: claimed.attempts,
        snapshot,
      },
      reason: 'ok',
    };
  }

  renewLease(worker, incidentId) {
    const t = this.now();
    const inc = this.db.getDiagIncident(incidentId);
    if (!inc || inc.status !== 'claimed' || inc.claimed_by !== worker.id) return false;
    const leaseMs = this._settings().leaseMs;
    this.db.updateDiagIncident(incidentId, { lease_until: t + leaseMs, updated_at: t });
    this.db.touchDiagWorkerHeartbeat(worker.id, { status: 'busy' });
    return true;
  }

  /** 接收诊断节点提交的结构化报告或错误 */
  submitReport(worker, body = {}) {
    const incidentId = String(body.incidentId || body.incident_id || '').trim();
    const inc = this.db.getDiagIncident(incidentId);
    if (!inc) throw new Error('诊断事件不存在');
    if (inc.status !== 'claimed' || inc.claimed_by !== worker.id) {
      throw new Error('该事件当前未由本节点持有或租约已失效');
    }

    const t = this.now();
    if (body.ok === false || body.error) {
      const errMsg = sanitizeText(String(body.error || '诊断执行失败')).slice(0, 400);
      this.db.bumpDiagWorkerStats(worker.id, false, errMsg);
      if ((inc.attempts || 1) < 3) {
        this.db.requeueDiagIncident(inc.id, { last_error: errMsg });
        this._notify('diag.updated', { incidentId: inc.id, status: 'queued', error: errMsg });
        return { ok: true, status: 'requeued' };
      }
      this.db.updateDiagIncident(inc.id, { status: 'failed', lease_until: null, last_error: errMsg, updated_at: t });
      this._notify('diag.updated', { incidentId: inc.id, status: 'failed', error: errMsg });
      return { ok: true, status: 'failed' };
    }

    const validated = validateReportPayload(body.report || body);
    const report = this.db.insertDiagReport({
      incidentId: inc.id,
      workerId: worker.id,
      workerName: worker.name,
      model: body.model ? String(body.model).slice(0, 120) : worker.model,
      durationMs: num(body.durationMs) ?? (inc.claimed_at ? Math.max(0, t - inc.claimed_at) : null),
      affectedSlot: validated.affected_slot,
      category: validated.category,
      confidence: validated.confidence,
      summary: validated.summary,
      rootCause: validated.root_cause,
      evidenceJson: JSON.stringify(validated.evidence),
      missingDataJson: JSON.stringify(validated.missing_data),
      suggestedAction: validated.suggested_action,
      actionReason: validated.action_reason,
      rawOutput: body.rawOutput ? sanitizeText(String(body.rawOutput)).slice(0, 8000) : null,
    });
    this.db.updateDiagIncident(inc.id, { status: 'analyzed', lease_until: null, last_error: null, updated_at: t });
    this.db.bumpDiagWorkerStats(worker.id, true);
    this._notify('diag.updated', { incidentId: inc.id, reportId: report.id, status: 'analyzed' });
    return { ok: true, status: 'analyzed', report };
  }

  _notify(type, payload) {
    try { this.bus?.broadcast?.({ type, ...payload }); } catch { /* ignore */ }
  }
}
