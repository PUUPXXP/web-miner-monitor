import { isPlainObject, num, round } from '../shared/util.js';

const MAX_SNAPSHOT_BYTES = 64 * 1024;
const SENSITIVE_KEY_RE = /^(pooluser|poolpass|password|password_hash|token|token_hash|secret|authorization|bottoken|webhookurl|apikey|api_key|privatekey|totp_secret|cookie)$/i;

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

/** 当场冻结并脱敏矿机故障前后上下文快照 */
export function buildDiagnosticSnapshot({ db, live, win, rig, scope, signals, t }) {
  const from = t - 30 * 60_000;

  const rigSamples = db.db.prepare(
    'SELECT ts, hashrate, power, temp, fan FROM rig_samples WHERE rig_id = ? AND ts >= ? ORDER BY ts ASC LIMIT 60'
  ).all(rig.id, from);
  const gpuSamples = db.db.prepare(
    'SELECT ts, gpu_index, name, hashrate, temp, fan, power FROM gpu_samples WHERE rig_id = ? AND ts >= ? ORDER BY ts ASC LIMIT 120'
  ).all(rig.id, from);
  const recentEvents = db.listEvents({ limit: 20, rigId: rig.id }).map((e) => ({
    ts: e.ts, level: e.level, category: e.category, message: sanitizeText(e.message),
  }));

  const bmcEvents = db.listEvents({ limit: 24, rigId: rig.id, category: 'bmc' }).map(e => {
    let record;
    try { record = JSON.parse(e.data); } catch { record = null; }
    return { receivedAt: e.ts, ...record, message: record?.message || e.message };
  });

  const primarySheet = rig.flight_sheet_id ? db.getFlightSheet(rig.flight_sheet_id) : null;
  const secondarySheet = rig.secondary_flight_sheet_id ? db.getFlightSheet(rig.secondary_flight_sheet_id) : null;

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
