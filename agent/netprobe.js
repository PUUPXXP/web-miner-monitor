// 矿池与网络丢包探测：TCP 建连丢包/延迟 + ICMP Ping（零第三方依赖）
import net from 'node:net';
import { execFile } from 'node:child_process';
import { now, round } from '../shared/util.js';

const CACHE_TTL_MS = 180_000;
let probeCache = { key: '', at: 0, value: null, inflight: null };

/** 从矿池地址中解析 host 与 port */
export function parsePoolEndpoint(poolUrl) {
  let s = String(poolUrl || '').trim();
  if (!s) return null;
  s = s.replace(/^[a-z0-9+.-]+:\/\//i, '');
  const at = s.lastIndexOf('@');
  if (at >= 0) s = s.slice(at + 1);
  s = s.split('/')[0].split('?')[0].trim();
  if (!s) return null;

  let host = '';
  let port = null;
  if (s.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
    if (!m) return null;
    host = m[1];
    port = m[2] ? Number(m[2]) : null;
  } else {
    const idx = s.lastIndexOf(':');
    if (idx > 0) {
      host = s.slice(0, idx);
      const p = Number(s.slice(idx + 1));
      port = Number.isInteger(p) && p >= 1 && p <= 65535 ? p : null;
    } else {
      host = s;
    }
  }
  if (!host || !/^[a-zA-Z0-9._:-]{1,128}$/.test(host)) return null;
  return { host, port, pool: port ? `${host}:${port}` : host };
}

/** 解析中英文 Windows 与 Linux 的 ping 输出 */
export function parsePingOutput(stdout = '') {
  const s = String(stdout || '');
  let pingLossPct = null;
  let pingAvgMs = null;

  const lossMatch = s.match(/\((\d+(?:\.\d+)?)%\s*(?:loss|packet\s+loss|丢失)?\)/i)
    || s.match(/(\d+(?:\.\d+)?)%\s*(?:packet\s+loss|loss|丢失)/i);
  if (lossMatch) {
    const v = Number(lossMatch[1]);
    if (Number.isFinite(v) && v >= 0 && v <= 100) pingLossPct = round(v, 1);
  }

  const unixRtt = s.match(/(?:rtt|round-trip)\s+min\/avg\/max\/(?:mdev|stddev)\s*=\s*[\d.]+\/([\d.]+)\/[\d.]+/i);
  if (unixRtt) {
    pingAvgMs = round(Number(unixRtt[1]), 1);
  } else {
    const winAvg = s.match(/(?:Average|平均)\s*=\s*(\d+(?:\.\d+)?)\s*ms/i);
    if (winAvg) {
      pingAvgMs = round(Number(winAvg[1]), 1);
    } else {
      // 兼容非 UTF-8 编码页的 Windows："最短 = 12ms，最长 = 15ms，平均 = 13ms" 中第 3 个 = <N>ms
      const msAll = [...s.matchAll(/=\s*(\d+(?:\.\d+)?)\s*ms/gi)].map((m) => Number(m[1]));
      if (msAll.length >= 3 && Number.isFinite(msAll[2])) pingAvgMs = round(msAll[2], 1);
    }
  }
  return { pingLossPct, pingAvgMs };
}

/** 对目标 host:port 做 N 次 TCP 建连探测（即使矿池禁 ICMP 也可测出真实连接丢包率） */
export async function probeTcp(host, port, { count = 4, timeoutMs = 2500 } = {}) {
  if (!host || !port) return { tcpLossPct: null, tcpAvgMs: null, tcpMaxMs: null, tcpSent: 0, tcpOk: 0 };
  const rtts = [];
  let ok = 0;
  for (let i = 0; i < count; i++) {
    const rtt = await new Promise((resolve) => {
      const start = Date.now();
      let done = false;
      const sock = net.createConnection({ host, port });
      const finish = (val) => {
        if (done) return;
        done = true;
        try { sock.destroy(); } catch { /* ignore */ }
        resolve(val);
      };
      sock.setTimeout(timeoutMs);
      sock.on('connect', () => finish(Math.max(1, Date.now() - start)));
      sock.on('timeout', () => finish(null));
      sock.on('error', () => finish(null));
    });
    if (rtt !== null) {
      ok++;
      rtts.push(rtt);
    }
  }
  return {
    tcpSent: count,
    tcpOk: ok,
    tcpLossPct: round(((count - ok) / count) * 100, 1),
    tcpAvgMs: rtts.length ? round(rtts.reduce((a, b) => a + b, 0) / rtts.length, 1) : null,
    tcpMaxMs: rtts.length ? Math.max(...rtts) : null,
  };
}

export async function probeIcmp(host, { count = 4, timeoutMs = 1500, platform = process.platform } = {}) {
  if (!host || !/^[a-zA-Z0-9._:-]{1,128}$/.test(host)) return { pingLossPct: null, pingAvgMs: null };
  const args = platform === 'win32'
    ? ['-n', String(count), '-w', String(timeoutMs), host]
    : ['-c', String(count), '-W', String(Math.max(1, Math.ceil(timeoutMs / 1000))), host];
  return new Promise((resolve) => {
    execFile('ping', args, { timeout: count * timeoutMs + 4000, windowsHide: true }, (err, stdout, stderr) => {
      const parsed = parsePingOutput(`${stdout || ''}\n${stderr || ''}`);
      if (parsed.pingLossPct === null && err) return resolve({ pingLossPct: null, pingAvgMs: null });
      resolve(parsed);
    });
  });
}

export async function probeEndpoint(poolUrl, opts = {}) {
  const ep = parsePoolEndpoint(poolUrl);
  if (!ep) return null;
  const [tcp, icmp] = await Promise.all([
    probeTcp(ep.host, ep.port, opts).catch(() => ({ tcpLossPct: null, tcpAvgMs: null, tcpMaxMs: null, tcpSent: 0, tcpOk: 0 })),
    probeIcmp(ep.host, opts).catch(() => ({ pingLossPct: null, pingAvgMs: null })),
  ]);
  return {
    pool: ep.pool,
    ...tcp,
    ...icmp,
    probedAt: now(),
  };
}

/** 探测主/副矿池网络丢包与延迟（默认 3 分钟缓存，不阻塞心跳） */
export async function probeMiningNetwork({ primaryPool = null, secondaryPool = null, force = false } = {}) {
  const key = `${primaryPool || ''}|${secondaryPool || ''}`;
  if (!primaryPool && !secondaryPool) return null;
  const t = now();
  if (!force && probeCache.key === key && probeCache.value && t - probeCache.at < CACHE_TTL_MS) {
    return probeCache.value;
  }
  if (probeCache.inflight && probeCache.key === key) {
    return probeCache.inflight;
  }

  const run = (async () => {
    const samePool = primaryPool && secondaryPool && primaryPool === secondaryPool;
    const [primary, secondary] = await Promise.all([
      primaryPool ? probeEndpoint(primaryPool) : null,
      secondaryPool && !samePool ? probeEndpoint(secondaryPool) : null,
    ]);
    const value = {
      primary,
      secondary: samePool ? primary : secondary,
      probedAt: now(),
    };
    probeCache = { key, at: now(), value, inflight: null };
    return value;
  })().catch(() => {
    probeCache.inflight = null;
    return probeCache.value;
  });

  probeCache.key = key;
  probeCache.inflight = run;
  return run;
}
