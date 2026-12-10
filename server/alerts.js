// 告警引擎：规则求值 -> 触发/恢复 -> 多渠道通知
import dns from 'node:dns/promises';
import { now, num } from '../shared/util.js';

const CHECK_MS = 15_000;
const COOLDOWN_MS = 5 * 60_000;

export class AlertEngine {
  constructor(db, bus, collector, log, opts = {}) {
    this.db = db;
    this.bus = bus;
    this.collector = collector;
    this.log = log;
    this.onAlert = typeof opts?.onAlert === 'function' ? opts.onAlert : null;
    this.states = new Map(); // ruleId|key -> { value, since, firedAlertIds: [] }
    this.secHistory = new Map(); // rigId -> number[]
    this.lastPush = new Map();
    this.timer = null;
  }

  setOnAlert(fn) { this.onAlert = typeof fn === 'function' ? fn : null; }

  start() {
    this.timer = setInterval(() => this.check(), CHECK_MS);
    this.timer.unref?.();
  }
  stop() { clearInterval(this.timer); }

  targets() {
    // [{ key, rigId, rigName, group, coin, online, value(metric 取值函数由 evaluate 决定) }]
    return this.db.listRigs().map((r) => ({
      key: r.id,
      rig: r,
    }));
  }

  matchTarget(rule, rig) {
    if (rule.target === 'fleet') return true;
    if (rule.target.startsWith('rig:')) return rule.target.slice(4) === rig.id;
    if (rule.target.startsWith('group:')) return rule.target.slice(6) === rig.group_name;
    if (rule.target.startsWith('coin:')) {
      const c = rule.target.slice(5);
      return c === rig.coin || c === rig.secondary_coin;
    }
    return true;
  }

  metricsFor(rig) {
    const live = this.collector.live.get(rig.id);
    const offlineSec = rig.online ? 0 : Math.max(0, Math.round((now() - (rig.last_seen || rig.created_at)) / 1000));
    const hashrate = num(rig.total_hashrate) ?? 0;
    const hist = live?.hashrateHistory || [];
    const recent = hist.slice(-12).map((p) => p.h).filter((v) => v > 0);
    const recentAvg = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : null;
    const lastHour = this.db.db.prepare(`SELECT AVG(hashrate) AS h FROM rig_buckets WHERE rig_id = ? AND ts > ?`).get(rig.id, now() - 3600_000)?.h;
    const baseline = num(lastHour) ?? recentAvg;
    let dropPct = 0;
    if (baseline && baseline > 0 && recentAvg !== null) dropPct = Math.max(0, (1 - recentAvg / baseline) * 100);
    const total = (rig.accepted || 0) + (rig.rejected || 0);
    const rejectPct = total > 0 ? ((rig.rejected || 0) / total) * 100 : 0;

    // 副矿工（双挖）：仅在配置了副飞行表且矿机在线时计算降幅与停机
    let secDropPct = 0;
    const secConfigured = !!rig.secondary_flight_sheet_id;
    const secHash = num(rig.secondary_hashrate) ?? 0;
    if (secConfigured && rig.online) {
      const sh = this.secHistory.get(rig.id) || [];
      sh.push(secHash);
      if (sh.length > 240) sh.splice(0, sh.length - 240);
      this.secHistory.set(rig.id, sh);
      const sRecent = sh.slice(-12);
      const sBaseArr = sh.slice(0, -12).filter((v) => v > 0);
      if (sRecent.length >= 4 && sBaseArr.length >= 4) {
        const sRecentAvg = sRecent.reduce((a, b) => a + b, 0) / sRecent.length;
        const sBaseAvg = sBaseArr.reduce((a, b) => a + b, 0) / sBaseArr.length;
        if (sBaseAvg > 0) secDropPct = Math.max(0, (1 - sRecentAvg / sBaseAvg) * 100);
      }
    }
    const secDown = secConfigured && rig.online
      ? (rig.secondary_miner_state === 'running' || rig.secondary_miner_state === 'starting' ? 0 : 1)
      : 0;

    return {
      offline: offlineSec,
      temp: num(rig.temp_max) ?? 0,
      hashrate,
      hashrate_drop: dropPct,
      miner_down: rig.miner_state === 'running' ? 0 : (rig.miner_state === 'starting' ? 0 : 1),
      secondary_hashrate_drop: secDropPct,
      secondary_miner_down: secDown,
      watchdog_restarts: num(rig.watchdog_restarts) ?? 0,
      power: num(rig.power_w) ?? 0,
      rejected: rejectPct,
    };
  }

  async check() {
    let rules;
    try { rules = this.db.listAlertRules(); } catch { return; }
    const activeKeys = new Set();
    for (const rule of rules) {
      if (!rule.enabled) continue;
      let channels;
      try { channels = JSON.parse(rule.channels); } catch { channels = ['inapp']; }
      for (const rig of this.db.listRigs()) {
        if (!this.matchTarget(rule, rig)) continue;
        const key = `${rule.id}|${rig.id}`;
        activeKeys.add(key);
        const metrics = this.metricsFor(rig);
        const value = metrics[rule.metric];
        if (value === undefined) continue;
        const hit = compare(value, rule.comparator, num(rule.threshold) ?? 0);
        const st = this.states.get(key) || { since: 0, firing: false, value: null };
        if (hit) {
          if (!st.since) st.since = now();
          st.value = value;
          const shouldFire = !st.firing && now() - st.since >= (rule.duration_sec || 0) * 1000;
          if (shouldFire) {
            st.firing = true;
            const msg = this.formatMessage(rule, rig, value);
            const severity = rule.metric === 'offline' || rule.metric === 'miner_down' || rule.metric === 'secondary_miner_down' ? 'critical' : 'warning';
            const alertId = this.db.addAlert({
              ruleId: rule.id, rigId: rig.id, rigName: rig.name, metric: rule.metric,
              severity, message: msg, value,
            });
            this.db.addEvent({ level: 'warn', category: 'alert', rigId: rig.id, rigName: rig.name, message: msg });
            this.bus.broadcast({ type: 'alert', alert: { id: alertId, ruleId: rule.id, rigId: rig.id, rigName: rig.name, message: msg, severity, metric: rule.metric, value, ts: now() } });
            try { this.onAlert?.({ rig, rule, value, severity, message: msg, alertId }); } catch { /* ignore */ }
            this.notify(channels, msg, { rule, rig, value, severity, alertId });
          }
        } else if (st.firing) {
          st.firing = false;
          st.since = 0;
          const open = this.db.firingAlertsFor(rule.id, rig.id);
          for (const a of open) {
            this.db.resolveAlert(a.id);
            this.bus.broadcast({ type: 'alert.resolved', alertId: a.id });
          }
          this.db.addEvent({ level: 'info', category: 'alert', rigId: rig.id, rigName: rig.name, message: `告警恢复: ${rule.name}` });
        } else {
          st.since = 0;
        }
        this.states.set(key, st);
      }
    }
    // 清理已删除规则/矿机的状态
    for (const key of this.states.keys()) if (!activeKeys.has(key)) this.states.delete(key);
  }

  formatMessage(rule, rig, value) {
    const v = typeof value === 'number' ? Math.round(value * 100) / 100 : value;
    switch (rule.metric) {
      case 'offline': return `矿机 ${rig.name} 已离线 ${Math.round(value)} 秒`;
      case 'temp': return `矿机 ${rig.name} 温度过高：${v}°C（阈值 ${rule.threshold}°C）`;
      case 'hashrate_drop': return `矿机 ${rig.name} 算力下降 ${Math.round(value)}%（阈值 ${rule.threshold}%）`;
      case 'miner_down': return `矿机 ${rig.name} 矿工未运行（状态 ${rig.miner_state || 'unknown'}）`;
      case 'secondary_hashrate_drop': return `矿机 ${rig.name} 副矿工算力下降 ${Math.round(value)}%（阈值 ${rule.threshold}%）`;
      case 'secondary_miner_down': return `矿机 ${rig.name} 副矿工未运行（状态 ${rig.secondary_miner_state || 'unknown'}）`;
      case 'watchdog_restarts': return `矿机 ${rig.name} 看门狗重启次数 ${Math.round(value)}（阈值 ${rule.threshold}）`;
      case 'power': return `矿机 ${rig.name} 功耗 ${v}W（阈值 ${rule.threshold}W）`;
      case 'rejected': return `矿机 ${rig.name} 拒绝率 ${Math.round(value * 10) / 10}%（阈值 ${rule.threshold}%）`;
      default: return `矿机 ${rig.name} 触发规则 ${rule.name}：${v}`;
    }
  }

  async notify(channels, message, ctx) {
    const t = now();
    const key = `${ctx.rule.id}:${ctx.rig.id}`;
    if (t - (this.lastPush.get(key) || 0) < COOLDOWN_MS) return;
    this.lastPush.set(key, t);
    const settings = this.db.allSettings();
    const notif = settings.notifications || {};
    const tasks = [];
    if (channels.includes('telegram') && notif.telegram?.botToken && notif.telegram?.chatId) {
      tasks.push(this.sendTelegram(notif.telegram, `【矿机告警】${message}`));
    }
    if (channels.includes('discord') && notif.discord?.webhookUrl) {
      tasks.push(this.sendDiscord(notif.discord.webhookUrl, message));
    }
    if (channels.includes('webhook') && notif.webhook?.url) {
      tasks.push(this.sendWebhook(notif.webhook.url, { message, ...ctx, ts: t }));
    }
    await Promise.allSettled(tasks);
  }

  async sendTelegram(cfg, text, { throwOnError = false } = {}) {
    try {
      const url = `https://api.telegram.org/bot${cfg.botToken}/sendMessage`;
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: cfg.chatId, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!r.ok) {
        this.log?.warn?.(`Telegram 通知失败: HTTP ${r.status}`);
        if (throwOnError) throw new Error(`Telegram 通知失败: HTTP ${r.status}`);
      }
    } catch (e) {
      this.log?.warn?.(`Telegram 通知异常: ${e.message}`);
      if (throwOnError) throw e;
    }
  }

  async sendDiscord(webhookUrl, text, { throwOnError = false } = {}) {
    try {
      await assertSafeWebhookUrlAsync(webhookUrl);
      const r = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: `**矿机告警**\n${text}` }),
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      if (r.status >= 300 && r.status < 400) throw new Error('禁止通知目标重定向');
      if (!r.ok) {
        this.log?.warn?.(`Discord 通知失败: HTTP ${r.status}`);
        if (throwOnError) throw new Error(`Discord 通知失败: HTTP ${r.status}`);
      }
    } catch (e) {
      this.log?.warn?.(`Discord 通知异常: ${e.message}`);
      if (throwOnError) throw e;
    }
  }

  async sendWebhook(url, payload, { throwOnError = false } = {}) {
    try {
      await assertSafeWebhookUrlAsync(url);
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      if (r.status >= 300 && r.status < 400) throw new Error('禁止通知目标重定向');
      if (!r.ok) {
        this.log?.warn?.(`Webhook 通知失败: HTTP ${r.status}`);
        if (throwOnError) throw new Error(`Webhook 通知失败: HTTP ${r.status}`);
      }
    } catch (e) {
      this.log?.warn?.(`Webhook 通知异常: ${e.message}`);
      if (throwOnError) throw e;
    }
  }

  /** 发送测试通知（设置页用） */
  async test(channel) {
    const settings = this.db.allSettings();
    const notif = settings.notifications || {};
    if (channel === 'telegram') {
      if (!notif.telegram?.botToken) throw new Error('未配置 Telegram Bot Token');
      await this.sendTelegram(notif.telegram, '✅ 矿机监控：Telegram 通知测试成功', { throwOnError: true });
    } else if (channel === 'discord') {
      if (!notif.discord?.webhookUrl) throw new Error('未配置 Discord Webhook');
      await this.sendDiscord(notif.discord.webhookUrl, '✅ 矿机监控：Discord 通知测试成功', { throwOnError: true });
    } else if (channel === 'webhook') {
      if (!notif.webhook?.url) throw new Error('未配置 Webhook 地址');
      await this.sendWebhook(notif.webhook.url, { message: '✅ 矿机监控：Webhook 测试成功', ts: now() }, { throwOnError: true });
    } else {
      throw new Error('未知通知渠道');
    }
  }
}

function isPrivateHostOrIp(raw) {
  const host = String(raw || '').replace(/^\[|\]$/g, '').replace(/^::ffff:/i, '').toLowerCase();
  return (
    host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
    host === '0.0.0.0' || host === '::' || host === '::1' ||
    /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)
  );
}

/** 校验通知目标地址，阻止向回环/内网/云元数据地址发起 SSRF（可通过 MM_ALLOW_PRIVATE_WEBHOOK=true 放行） */
export function assertSafeWebhookUrl(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl || '')); } catch { throw new Error('通知地址格式无效'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error('通知地址仅支持 http/https 协议');
  }
  if (process.env.MM_ALLOW_PRIVATE_WEBHOOK === 'true') return u.toString();
  if (isPrivateHostOrIp(u.hostname)) {
    throw new Error('禁止将通知地址指向本机或内网地址（如需允许请设置 MM_ALLOW_PRIVATE_WEBHOOK=true）');
  }
  return u.toString();
}

/** 含 DNS 解析结果的 SSRF 校验，防止 DNS 重绑定或域名指向内网 IP */
export async function assertSafeWebhookUrlAsync(rawUrl) {
  const verified = assertSafeWebhookUrl(rawUrl);
  if (process.env.MM_ALLOW_PRIVATE_WEBHOOK === 'true') return verified;
  const host = new URL(verified).hostname.replace(/^\[|\]$/g, '');
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host) && !host.includes(':')) {
    const records = await dns.lookup(host, { all: true }).catch(() => []);
    for (const r of records) {
      if (isPrivateHostOrIp(r.address)) {
        throw new Error('通知目标域名解析到内网或本机地址，已拦截');
      }
    }
  }
  return verified;
}

function compare(value, cmp, threshold) {
  const v = num(value) ?? 0;
  switch (cmp) {
    case '>': return v > threshold;
    case '>=': return v >= threshold;
    case '<': return v < threshold;
    case '<=': return v <= threshold;
    case '==': return v === threshold;
    default: return false;
  }
}
