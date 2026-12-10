import { pickGranularity } from './history.js';
import { registerAgentRoutes } from './registerAgentRoutes.js';
import { registerUpdateRoutes } from './registerUpdateRoutes.js';
import { registerSshRoutes } from './ssh.js';
import { registerRigRoutes } from './registerRigRoutes.js';
import { registerDiagRoutes } from './registerDiagRoutes.js';
import { DiagnosticsService } from './diagnostics.js';
// REST API 路由
import fs from 'node:fs';
import path from 'node:path';
import { makeRouter, sendJson, sendError, sendText, readBody, clientIp, HttpError } from './http.js';
import { buildAgentZip } from './bundle.js';
import { now, num, round, sha256, isPlainObject, hashPassword, verifyPassword } from '../shared/util.js';
import { COINS, MINERS, POOL_PRESETS, ALGO_PRESETS, pearlSubsidy } from '../shared/miners.js';
import { buildCoinRegistry, normalizeCoin } from '../shared/coins.js';
import { SERVER_VERSION, AGENT_VERSION } from '../shared/version.js';
import { OsImage } from './os-image.js';
import { UpdateCenter } from './updates.js';
import { parseAuth, SESSION_TTL } from './auth.js';

const VERSION = SERVER_VERSION;
const SECRET_FIELDS = ['botToken', 'webhookUrl', 'url', 'secret'];
const REGISTER_WINDOW_MS = 10 * 60_000;
const REGISTER_MAX_PER_IP = 20;

export function createApi(ctx) {
  const { db, bus, collector, alerts, history, network, auth, log, appRoot, startedAt } = ctx;
  const diagnostics = ctx.diagnostics || new DiagnosticsService({ db, bus, collector, history, log });
  const router = makeRouter();
  const getSettings = () => db.allSettings();
  const S = () => ({ ...defaultSettings(), ...ctx.settingsDefaults, ...getSettings() });
  const osImage = new OsImage({ projectRoot: appRoot, dataDir: ctx.dataDir || path.join(appRoot, 'data'), log });
  const updates = new UpdateCenter({ projectRoot: appRoot, dataDir: ctx.dataDir || path.join(appRoot, 'data'), log });
  /** 内置币种 + 自定义币种（settings.customCoins） */
  const coins = () => buildCoinRegistry(getSettings().customCoins || [], MINERS);

  // ───────── 认证 ─────────
  router.post('/api/auth/login', async (req, res) => {
    const body = await readBody(req);
    const username = String(body?.username || '').trim();
    const password = String(body?.password || '');
    if (!username || !password) return sendError(res, 400, '请输入用户名和密码');
    const ip = clientIp(req);
    const r = auth.login(username, password, ip, req.headers['user-agent']);
    if (r.error) return sendError(res, r.status || 401, r.error);
    sendJson(res, 200, { user: r.user }, { 'set-cookie': auth.sessionCookie(r.token) });
  });

  router.post('/api/auth/logout', async (req, res) => {
    const { token } = parseAuth(req);
    if (token) {
      db.deleteSession(token);
      bus.revokeSessions((session) => session.token === token);
    }
    sendJson(res, 200, { ok: true }, { 'set-cookie': auth.clearCookie() });
  });

  router.get('/api/auth/me', async (req, res) => {
    const user = req.user;
    sendJson(res, 200, { user, version: VERSION });
  });

  router.post('/api/auth/password', async (req, res) => {
    const body = await readBody(req);
    const user = db.q.userById.get(req.user.id);
    if (!verifyPassword(String(body?.oldPassword || ''), user.password_hash)) {
      return sendError(res, 400, '原密码不正确');
    }
    const next = String(body?.newPassword || '');
    if (next.length < 8) return sendError(res, 400, '新密码至少 8 位');
    db.q.updateUserPassword.run(hashPassword(next), user.id);
    // 吊销该用户所有旧会话并签发新会话，防止已泄漏 Cookie 继续生效
    db.deleteUserSessions(user.id);
    bus.revokeSessions((session) => session.userId === user.id);
    const freshToken = db.createSession(user.id, SESSION_TTL, req.headers['user-agent'] || '');
    db.addEvent({ level: 'info', category: 'auth', message: `管理员修改了密码（已吊销旧会话）` });
    sendJson(res, 200, { ok: true }, { 'set-cookie': auth.sessionCookie(freshToken) });
  });

  // ───────── 概览 ─────────
  router.get('/api/overview', async (req, res) => {
    const rigs = collector.allRigs();
    const registry = coins();
    const byCoin = {};
    for (const r of rigs) {
      const c = (byCoin[r.coin] ||= { coin: r.coin, name: registry[r.coin]?.name || r.coin, rigs: 0, online: 0, hashrate: 0, power: 0, accepted: 0, rejected: 0 });
      c.rigs += 1;
      if (r.online) {
        c.online += 1;
        c.hashrate += num(r.total_hashrate) ?? 0;
        c.power += num(r.power_w) ?? 0;
      }
      c.accepted += num(r.accepted) ?? 0;
      c.rejected += num(r.rejected) ?? 0;
      // 双挖：副币种算力与份额并入对应币种，收益估算自动包含主+副；
      // 功耗仍只算在主币种里，避免同一台机器的电费扣两遍。
      if (r.secondary_flight_sheet_id && r.secondary_coin) {
        const sc = (byCoin[r.secondary_coin] ||= {
          coin: r.secondary_coin, name: registry[r.secondary_coin]?.name || r.secondary_coin,
          rigs: 0, online: 0, hashrate: 0, power: 0, accepted: 0, rejected: 0,
        });
        if (r.online) sc.hashrate += num(r.secondary_hashrate) ?? 0;
        sc.accepted += num(r.secondary_accepted) ?? 0;
        sc.rejected += num(r.secondary_rejected) ?? 0;
      }
    }
    const totals = { rigs: rigs.length, online: rigs.filter((r) => r.online).length, hashrate: 0, power: 0, accepted: 0, rejected: 0 };
    for (const c of Object.values(byCoin)) {
      c.hashrate = round(c.hashrate, 2);
      c.power = round(c.power, 1);
      totals.hashrate += c.hashrate;
      totals.power += c.power;
      totals.accepted += c.accepted;
      totals.rejected += c.rejected;
    }
    totals.power = round(totals.power, 1);
    const net = network.snapshot();
    const settings = S();
    // 收益估算（按当前全网算力与价格，统一按 USD 计价，仅作参考）
    for (const c of Object.values(byCoin)) {
      c.earnings = estimateEarnings(c, net, registry, settings);
    }
    sendJson(res, 200, {
      serverTime: now(),
      startedAt,
      version: VERSION,
      uptimeSec: Math.round((now() - startedAt) / 1000),
      fleet: totals,
      coins: Object.values(byCoin),
      price: net.price || {},
      net: net.net || {},
      alerts: db.listAlerts({ limit: 20 }),
      events: db.listEvents({ limit: 30 }),
      settings: { siteName: S().siteName },
      groups: db.groups(),
    });
  });

  const publicBase = (req) => {
    if (req.user && req.query?.base) {
      try {
        const u = new URL(String(req.query.base).trim());
        if (u.protocol === 'http:' || u.protocol === 'https:') return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
      } catch { /* ignore invalid base */ }
    }
    if (S().publicUrl) return String(S().publicUrl).replace(/\/+$/, '');
    if (process.env.MM_PUBLIC_URL) return String(process.env.MM_PUBLIC_URL).replace(/\/+$/, '');
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (process.env.MM_HTTPS === 'true' ? 'https' : 'http');
    return `${proto}://${req.headers.host}`;
  };


  registerSshRoutes(router, db, ctx.sshTunnels);
  registerRigRoutes(router, { db, bus, collector, S, coins, safeJson, contentDisposition, safeFilename, publicBase });

  // ───────── 飞行表 / 钱包 ─────────
  router.get('/api/flight-sheets', async (req, res) => {
    const rows = db.listFlightSheets();
    sendJson(res, 200, {
      flightSheets: rows.map((r) => ({ ...r, config: safeJson(r.config) })),
      presets: { pools: POOL_PRESETS, algos: ALGO_PRESETS, miners: Object.values(MINERS).map((m) => ({ id: m.id, name: m.name, family: m.family, coins: m.coins, hint: m.hint, bin: m.bin, apiPort: m.api?.port || null })) },
      wallets: db.listWallets(),
    });
  });

  router.post('/api/flight-sheets', async (req, res) => {
    const body = await readBody(req);
    const cfg = body?.config || {};
    const err = validateFlightSheet(body, cfg, coins());
    if (err) return sendError(res, 400, err);
    const sheet = db.saveFlightSheet({
      id: body.id || null,
      name: String(body.name).trim().slice(0, 60),
      coin: body.coin,
      config: cfg,
      isDefault: body.isDefault ? 1 : 0,
    });
    db.addEvent({ level: 'info', category: 'config', message: `保存飞行表「${sheet.name}」` });
    // 把更新后的配置推送给使用该飞行表的矿机（主/副槽位都要）
    for (const rig of db.listRigs()) {
      if (rig.flight_sheet_id === sheet.id || rig.secondary_flight_sheet_id === sheet.id) collector.pushConfig(rig.id);
    }
    sendJson(res, 200, { flightSheet: { ...sheet, config: safeJson(sheet.config) } });
  });

  router.delete('/api/flight-sheets/:id', async (req, res) => {
    const sheet = db.getFlightSheet(req.params.id);
    if (!sheet) return sendError(res, 404, '飞行表不存在');
    db.deleteFlightSheet(sheet.id);
    for (const rig of db.listRigs()) {
      const patch = {};
      if (rig.flight_sheet_id === sheet.id) patch.flight_sheet_id = null;
      if (rig.secondary_flight_sheet_id === sheet.id) {
        patch.secondary_flight_sheet_id = null;
        patch.secondary_coin = null;
        patch.secondary_hashrate = null;
        patch.secondary_miner_name = null;
        patch.secondary_miner_state = null;
        patch.secondary_pool_url = null;
      }
      if (Object.keys(patch).length) {
        db.updateRig(rig.id, patch);
        collector.pushConfig(rig.id);
      }
    }
    db.addEvent({ level: 'warn', category: 'config', message: `删除飞行表「${sheet.name}」` });
    sendJson(res, 200, { ok: true });
  });

  router.post('/api/wallets', async (req, res) => {
    const body = await readBody(req);
    const coin = String(body?.coin || '');
    const address = String(body?.address || '').trim();
    if (!coins()[coin]) return sendError(res, 400, '不支持的币种');
    if (!/^[A-Za-z0-9]{20,110}$/.test(address)) return sendError(res, 400, '钱包地址格式不正确');
    const w = db.saveWallet({ id: body.id || null, coin, name: String(body.name || '').trim().slice(0, 40) || `${coin} 钱包`, address, note: String(body.note || '').slice(0, 200) });
    sendJson(res, 200, { wallet: w });
  });

  router.delete('/api/wallets/:id', async (req, res) => {
    db.deleteWallet(req.params.id);
    sendJson(res, 200, { ok: true });
  });

  // ───────── 告警 ─────────
  router.get('/api/alerts', async (req, res) => {
    const rules = db.listAlertRules().map((r) => ({ ...r, enabled: !!r.enabled, channels: safeJson(r.channels) || ['inapp'] }));
    sendJson(res, 200, {
      rules,
      alerts: db.listAlerts({ limit: Math.min(Number(req.query.limit) || 100, 300), state: req.query.state || null }),
      metrics: [
        { id: 'offline', label: '离线时长', unit: '秒' },
        { id: 'temp', label: '最高温度', unit: '°C' },
        { id: 'hashrate_drop', label: '算力下降', unit: '%' },
        { id: 'miner_down', label: '矿工未运行', unit: '' },
        { id: 'secondary_hashrate_drop', label: '副矿工算力下降', unit: '%' },
        { id: 'secondary_miner_down', label: '副矿工未运行', unit: '' },
        { id: 'watchdog_restarts', label: '看门狗重启数', unit: '次' },
        { id: 'power', label: '功耗', unit: 'W' },
        { id: 'rejected', label: '拒绝率', unit: '%' },
      ],
    });
  });

  router.post('/api/alerts/rules', async (req, res) => {
    const body = await readBody(req);
    const name = String(body?.name || '').trim();
    const metric = String(body?.metric || '');
    const validMetrics = ['offline', 'temp', 'hashrate_drop', 'miner_down', 'secondary_hashrate_drop', 'secondary_miner_down', 'watchdog_restarts', 'power', 'rejected'];
    if (!name) return sendError(res, 400, '规则名称不能为空');
    if (!validMetrics.includes(metric)) return sendError(res, 400, '不支持的指标');
    const rule = db.saveAlertRule({
      id: body.id || null,
      name: name.slice(0, 60),
      metric,
      target: String(body.target || 'fleet').slice(0, 80),
      comparator: ['>', '>=', '<', '<=', '=='].includes(body.comparator) ? body.comparator : '>',
      threshold: num(body.threshold) ?? 0,
      durationSec: Math.max(0, Math.round(num(body.durationSec) ?? 0)),
      enabled: body.enabled === false ? 0 : 1,
      channels: Array.isArray(body.channels) && body.channels.length ? body.channels : ['inapp'],
    });
    db.addEvent({ level: 'info', category: 'alert', message: `保存告警规则「${rule.name}」` });
    sendJson(res, 200, { rule: { ...rule, enabled: !!rule.enabled, channels: safeJson(rule.channels) } });
  });

  router.delete('/api/alerts/rules/:id', async (req, res) => {
    db.deleteAlertRule(req.params.id);
    sendJson(res, 200, { ok: true });
  });

  router.post('/api/alerts/:id/ack', async (req, res) => {
    db.ackAlert(req.params.id);
    bus.broadcast({ type: 'alert.ack', alertId: req.params.id });
    sendJson(res, 200, { ok: true });
  });

  router.post('/api/notifications/test', async (req, res) => {
    const body = await readBody(req);
    try {
      await alerts.test(String(body?.channel || ''));
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendError(res, 400, e.message);
    }
  });

  // ───────── 事件 ─────────
  router.get('/api/events', async (req, res) => {
    const events = db.listEvents({
      limit: Math.min(Number(req.query.limit) || 100, 500),
      before: req.query.before ? Number(req.query.before) : null,
      rigId: req.query.rigId || null,
      level: req.query.level || null,
      category: req.query.category || null,
    });
    sendJson(res, 200, { events });
  });

  // ───────── 历史曲线 ─────────
  router.get('/api/history/fleet', async (req, res) => {
    const range = parseRange(req.query);
    const coin = req.query.coin && coins()[req.query.coin] ? req.query.coin : null;
    sendJson(res, 200, { range, series: history.fleetSeries({ ...range, coin }) });
  });

  router.get('/api/history/rig/:id', async (req, res) => {
    const rig = db.rigById(req.params.id);
    if (!rig) return sendError(res, 404, '矿机不存在');
    const range = parseRange(req.query);
    const gpu = req.query.gpu !== '0';
    sendJson(res, 200, {
      range,
      stepMs: Math.max(300, range.granularity || pickGranularity(range.to-range.from))*1000,
      timeline: db.db.prepare(`SELECT ts,message FROM events WHERE rig_id=:id AND ts BETWEEN :a AND :b
        UNION ALL SELECT created_at,'下发命令 · ' || type FROM commands WHERE rig_id=:id AND created_at BETWEEN :a AND :b
        UNION ALL SELECT done_at,'命令回执 · ' || type || ' · ' || status FROM commands WHERE rig_id=:id AND done_at BETWEEN :a AND :b
        UNION ALL SELECT created_at,'升级 · ' || kind || ' → ' || to_version FROM update_jobs WHERE rig_id=:id AND created_at BETWEEN :a AND :b
        UNION ALL SELECT done_at,'升级回执 · ' || status FROM update_jobs WHERE rig_id=:id AND done_at BETWEEN :a AND :b
        ORDER BY ts DESC LIMIT 500`).all({ id: rig.id, a: range.from, b: range.to }),
      serie: history.rigSeries(rig.id, range),
      gpus: gpu ? history.gpuSeries(rig.id, range) : [],
    });
  });

  // ───────── 设置 ─────────
  router.get('/api/settings', async (req, res) => {
    sendJson(res, 200, { settings: maskSettings(S()), defaults: defaultSettings() });
  });

  router.put('/api/settings', async (req, res) => {
    const body = await readBody(req) || {};
    const current = S();
    const next = mergeSettings(current, body);
    for (const [k, v] of Object.entries(next)) db.setSetting(k, v);
    db.addEvent({ level: 'info', category: 'system', message: '更新系统设置' });
    sendJson(res, 200, { settings: maskSettings(S()) });
  });
  router.get('/api/server', async (req, res) => {
    const mem = process.memoryUsage();
    let dbSizeMb = null;
    try { dbSizeMb = round(fs.statSync(db.file).size / 1048576, 2); } catch { /* ignore */ }
    sendJson(res, 200, {
      version: VERSION,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      startedAt,
      uptimeSec: Math.round((now() - startedAt) / 1000),
      memoryMb: round(mem.rss / 1048576, 1),
      dbSizeMb,
      rigs: db.listRigs().length,
      agents: collector.connections(),
      publicUrl: S().publicUrl,
    });
  });

  // 采集端安装包 / 自动注册
  router.get('/api/agent/bundle', async (req, res) => {
    const ok = auth.rigFor({ headers: req.headers }, new URL(req.url, 'http://x'));
    if (!ok && !req.user) return sendError(res, 401, '需要矿机密钥或管理员登录');
    const zip = buildAgentZip(appRoot);
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-length': zip.length,
      'content-disposition': 'attachment; filename="miner-monitor-agent.zip"',
    });
    res.end(zip);
  });

  /** 采集端 tar.gz 包（在线自更新用，Windows/Linux 都能直接解开） */
  router.get('/api/agent/bundle.tar.gz', async (req, res) => {
    const ok = auth.rigFor({ headers: req.headers }, new URL(req.url, 'http://x'));
    if (!ok && !req.user) return sendError(res, 401, '需要矿机密钥或管理员登录');
    const artifact = osImage.builtinArtifact();
    const hash = req.query.sha256 || artifact.sha256;
    if (!/^[a-f0-9]{64}$/.test(hash)) return sendError(res, 400, '无效摘要');
    const file = path.join(osImage.dataDir, 'agent-artifacts', hash);
    if (!fs.existsSync(file)) return sendError(res, 404, '指定制品不存在');
    const tgz = fs.readFileSync(file);
    res.writeHead(200, {
      'content-type': 'application/gzip',
      'content-length': tgz.length,
      'content-disposition': 'attachment; filename="mineros-agent.tar.gz"',
      'x-agent-version': AGENT_VERSION,
    });
    res.end(tgz);
  });

  const registerHits = new Map(); // ip -> timestamps[]
  router.post('/api/agent/register', async (req, res) => {
    const settings = S();
    if (!settings.agentAutoRegister) return sendError(res, 403, '未开启自动注册');
    const ip = clientIp(req) || 'unknown';
    const t = now();
    const recent = (registerHits.get(ip) || []).filter((ts) => t - ts < REGISTER_WINDOW_MS);
    if (recent.length >= REGISTER_MAX_PER_IP) {
      return sendError(res, 429, '自动注册过于频繁，请稍后再试');
    }
    recent.push(t);
    registerHits.set(ip, recent);
    if (registerHits.size > 1000) {
      for (const [k, arr] of registerHits) {
        const keep = arr.filter((ts) => t - ts < REGISTER_WINDOW_MS);
        if (keep.length) registerHits.set(k, keep); else registerHits.delete(k);
      }
    }
    const body = await readBody(req);
    const fingerprint = String(body?.fingerprint || '').trim();
    const hostname = String(body?.hostname || '').trim().slice(0, 60) || '新矿机';
    if (!fingerprint) return sendError(res, 400, '缺少机器指纹');
    let rig = db.rigByFingerprint(fingerprint);
    if (!rig) {
      let name = hostname;
      let i = 2;
      while (db.listRigs().some((r) => r.name.toLowerCase() === name.toLowerCase())) name = `${hostname}-${i++}`;
      rig = db.createRig({ name, group: '待分组', coin: 'XMR' });
      db.bindFingerprint(rig.id, fingerprint);
      if (['linux', 'win32'].includes(body.platform)) db.updateRig(rig.id, { platform: body.platform });
      db.addEvent({ level: 'info', category: 'rig', rigId: rig.id, rigName: rig.name, message: '矿机自动注册（新机器）' });
      bus.broadcast({ type: 'rig.created', rig: collector.publicRig(rig) });
      return sendJson(res, 200, { rigId: rig.id, token: rig.token, name: rig.name, serverTime: now() });
    }
    // 已注册指纹不得凭指纹直接回吐明文密钥，防止伪造指纹窃取矿机身份
    const callerRig = auth.rigFor(req, new URL(req.url, 'http://x'));
    if (callerRig && callerRig.id === rig.id) {
      return sendJson(res, 200, { rigId: rig.id, token: rig.token, name: rig.name, serverTime: now() });
    }
    return sendError(res, 409, '该机器指纹已注册；若需重装请在控制台重置密钥或下载专属安装脚本');
  });

  // 备份 / 恢复
  router.get('/api/backup', async (req, res) => {
    const payload = {
      version: VERSION,
      exportedAt: now(),
      rigs: db.listRigs().map(({ token, ...r }) => ({ ...r, token })),
      flightSheets: db.listFlightSheets().map((s) => ({ ...s, config: safeJson(s.config) })),
      wallets: db.listWallets(),
      alertRules: db.listAlertRules().map((r) => ({ ...r, channels: safeJson(r.channels) })),
      settings: S(),
    };
    sendJson(res, 200, payload, { 'content-disposition': `attachment; filename="miner-monitor-backup-${new Date().toISOString().slice(0, 10)}.json"` });
  });

  router.post('/api/restore', async (req, res) => {
    const body = await readBody(req, 8 * 1024 * 1024);
    if (!isPlainObject(body) || !Array.isArray(body.rigs)) return sendError(res, 400, '备份文件格式不正确');
    const counts = { rigs: 0, flightSheets: 0, wallets: 0, alertRules: 0, settings: 0 };
    db.tx(() => {
      if (isPlainObject(body.settings)) {
        const merged = mergeSettings(S(), body.settings);
        for (const [k, v] of Object.entries(merged)) {
          db.setSetting(k, v);
          counts.settings++;
        }
      }
      if (Array.isArray(body.flightSheets)) {
        for (const s of body.flightSheets) {
          if (!s?.name || !isPlainObject(s.config)) continue;
          if (s.id && db.getFlightSheet(s.id)) continue;
          db.saveFlightSheet({
            id: s.id || null,
            name: String(s.name).slice(0, 60),
            coin: String(s.coin || 'XMR'),
            config: s.config,
            isDefault: s.is_default ? 1 : 0,
          });
          counts.flightSheets++;
        }
      }
      if (Array.isArray(body.wallets)) {
        const existingWallets = db.listWallets();
        for (const w of body.wallets) {
          if (!w?.address || !w?.coin) continue;
          if (existingWallets.some((x) => (w.id && x.id === w.id) || (x.coin === w.coin && x.address === w.address))) continue;
          db.saveWallet({
            id: w.id || null,
            coin: String(w.coin),
            name: String(w.name || `${w.coin} 钱包`).slice(0, 40),
            address: String(w.address).trim(),
            note: String(w.note || '').slice(0, 200),
          });
          counts.wallets++;
        }
      }
      if (Array.isArray(body.alertRules)) {
        const existingRules = db.listAlertRules();
        for (const a of body.alertRules) {
          if (!a?.name || !a?.metric) continue;
          if (a.id && existingRules.some((x) => x.id === a.id)) continue;
          db.saveAlertRule({
            id: a.id || null,
            name: String(a.name).slice(0, 60),
            metric: String(a.metric),
            target: String(a.target || 'fleet').slice(0, 80),
            comparator: ['>', '>=', '<', '<=', '=='].includes(a.comparator) ? a.comparator : '>',
            threshold: num(a.threshold) ?? 0,
            durationSec: Math.max(0, Math.round(num(a.duration_sec ?? a.durationSec) ?? 0)),
            enabled: a.enabled === 0 || a.enabled === false ? 0 : 1,
            channels: Array.isArray(a.channels) ? a.channels : (safeJson(a.channels) || ['inapp']),
          });
          counts.alertRules++;
        }
      }
      for (const r of body.rigs) {
        if (!r?.name) continue;
        const exists = db.listRigs().some((x) =>
          x.name.toLowerCase() === String(r.name).toLowerCase() ||
          (r.id && x.id === r.id) ||
          (r.token && x.token === r.token)
        );
        if (exists) continue;
        const fp = r.fingerprint && !db.rigByFingerprint(r.fingerprint) ? r.fingerprint : null;
        const fsId = r.flight_sheet_id && db.getFlightSheet(r.flight_sheet_id) ? r.flight_sheet_id : null;
        const secFs = r.secondary_flight_sheet_id ? db.getFlightSheet(r.secondary_flight_sheet_id) : null;
        const created = db.createRig({
          id: r.id || null,
          token: r.token || null,
          name: String(r.name).slice(0, 60),
          group: r.group_name || '默认分组',
          coin: r.coin || 'XMR',
          flightSheetId: fsId,
          note: r.note || '',
          enabled: r.enabled === 0 || r.enabled === false ? 0 : 1,
          maintenance: r.maintenance ? 1 : 0,
          fingerprint: fp,
        });
        if (secFs && created?.id) {
          db.updateRig(created.id, {
            secondary_flight_sheet_id: secFs.id,
            secondary_coin: r.secondary_coin || secFs.coin,
          });
        }
        counts.rigs++;
      }
    });
    db.addEvent({ level: 'info', category: 'system', message: `从备份恢复 ${counts.rigs} 台矿机、${counts.flightSheets} 个飞行表、${counts.wallets} 个钱包、${counts.alertRules} 条告警规则` });
    sendJson(res, 200, { ok: true, restored: counts.rigs, counts });
  });

  // ───────── MinerOS 系统镜像 ─────────
  router.get('/api/os', async (req, res) => {
    const info = osImage.info();
    sendJson(res, 200, {
      ...info,
      rigs: db.listRigs().map((r) => ({
        id: r.id, name: r.name, coin: r.coin, os: r.os_info || null,
        osImageVersion: r.os_image_version || null,
        agentVersion: r.agent_version || null, online: !!r.online,
      })),
      defaultServerUrl: publicBase(req),
    });
  });

  /** 服务器自动构建：查询进度 */
  router.get('/api/os/build', async (req, res) => {
    sendJson(res, 200, { build: osImage.buildStatus(), image: osImage.info({ refresh: true }) });
  });

  /** 服务器自动构建：手动触发一次 */
  router.post('/api/os/build', async (req, res) => {
    const r = await osImage.startBuild();
    db.addEvent({ level: 'info', category: 'system', message: `手动触发 MinerOS 镜像构建：${r.message}` });
    sendJson(res, r.ok ? 202 : 409, { ok: r.ok, message: r.message });
  });

  router.get('/api/os/manifest', async (req, res) => {
    // 供 MinerOS 采集端自动更新使用（无需登录）
    const info = osImage.info();
    sendJson(res, 200, {
      name: 'MinerOS',
      version: info.version,
      agentVersion: AGENT_VERSION,
      agentArtifact: osImage.builtinArtifact(),
      image: info.available ? { file: info.file, size: info.size, sha256: info.sha256 } : null,
      downloads: {
        iso: info.available ? '/api/os/download' : null,
        agent: '/api/os/agent.tar.gz',
      },
      base: info.base,
      builtAt: info.builtAt,
    });
  });

  router.get('/api/os/download', async (req, res) => {
    const file = osImage.filePath();
    if (!file) return sendError(res, 404, '系统镜像尚未构建（os/dist 中未找到 .iso）');
    const st = fs.statSync(file);
    const info = osImage.info();
    const name = info.file || path.basename(file);

    // Range 支持：浏览器/下载器可断点续传（1.3 GB 的文件很有用）
    const range = String(req.headers.range || '');
    const m = range.match(/^bytes=(\d*)-(\d*)$/);
    if (m) {
      let start = m[1] === '' ? null : Number(m[1]);
      let end = m[2] === '' ? null : Number(m[2]);
      if (start === null && end !== null) { start = Math.max(0, st.size - end); end = st.size - 1; } // 后缀范围
      start = start ?? 0;
      end = end ?? st.size - 1;
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= st.size) {
        res.writeHead(416, { 'content-range': `bytes */${st.size}` });
        return res.end();
      }
      end = Math.min(end, st.size - 1);
      res.writeHead(206, {
        'content-type': 'application/octet-stream',
        'content-length': end - start + 1,
        'content-range': `bytes ${start}-${end}/${st.size}`,
        'content-disposition': contentDisposition(name),
        'accept-ranges': 'bytes',
      });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(file, { start, end }).pipe(res);
    }

    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': st.size,
      'content-disposition': contentDisposition(name),
      'accept-ranges': 'bytes',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });

  router.get('/api/os/sha256', async (req, res) => {
    const sha = await osImage.sha256();
    if (!sha) return sendError(res, 404, '镜像不存在');
    sendText(res, 200, `${sha}  ${osImage.info().file}\n`);
  });

  router.get('/api/os/rig-conf/:id', async (req, res) => {
    const rig = db.rigById(req.params.id);
    if (!rig) return sendError(res, 404, '矿机不存在');
    const base = S().publicUrl || `http://${req.headers.host}`;
    const text = osImage.rigConf({ serverUrl: base, rig, token: rig.token });
    const fname = `rig-${safeFilename(rig.name)}.conf`;
    sendText(res, 200, text, 'text/plain; charset=utf-8', { 'content-disposition': contentDisposition(fname) });
  });

  router.get('/api/os/agent.tar.gz', async (req, res) => {
    const buf = osImage.agentTarball();
    res.writeHead(200, {
      'content-type': 'application/gzip',
      'content-length': buf.length,
      'content-disposition': contentDisposition('mineros-agent.tar.gz'),
    });
    res.end(buf);
  });

  // ───────── 币种注册表 ─────────
  router.get('/api/coins', async (req, res) => {
    const reg = coins();
    const rigs = db.listRigs();
    const list = Object.values(reg).map((c) => ({
      ...c,
      rigCount: rigs.filter((r) => r.coin === c.symbol).length,
      onlineCount: rigs.filter((r) => r.coin === c.symbol && r.online).length,
    }));
    sendJson(res, 200, {
      coins: list,
      miners: Object.values(MINERS).map((m) => ({ id: m.id, name: m.name, coins: m.coins, hint: m.hint, bin: m.bin, binLinux: m.binLinux, apiPort: m.api?.port || null })),
      builtinCount: Object.values(reg).filter((c) => c.builtin).length,
      customCount: Object.values(reg).filter((c) => !c.builtin).length,
    });
  });

  router.post('/api/coins', async (req, res) => {
    const body = await readBody(req) || {};
    const current = getSettings().customCoins || [];
    let def;
    try { def = normalizeCoin(body, current.length); } catch (e) { return sendError(res, 400, e.message); }
    if (coins()[def.symbol]) return sendError(res, 409, `币种 ${def.symbol} 已存在（内置币种不可覆盖）`);
    const next = [...current, def];
    db.setSetting('customCoins', next);
    db.addEvent({ level: 'info', category: 'config', message: `新增币种 ${def.symbol}（${def.name}）` });
    sendJson(res, 201, { coin: def, coins: Object.values(coins()) });
  });

  router.delete('/api/coins/:symbol', async (req, res) => {
    const symbol = String(req.params.symbol).toUpperCase();
    const rec = coins()[symbol];
    if (!rec) return sendError(res, 404, '币种不存在');
    if (rec.builtin) return sendError(res, 400, '内置币种不能删除');
    const inUse = db.listRigs().filter((r) => r.coin === symbol || r.secondary_coin === symbol);
    if (inUse.length) return sendError(res, 409, `还有 ${inUse.length} 台矿机（含双挖副槽位）在使用该币种，请先切换`);
    const sheetInUse = db.listFlightSheets().filter((s) => s.coin === symbol);
    if (sheetInUse.length) return sendError(res, 409, `还有 ${sheetInUse.length} 个飞行表在使用该币种，请先删除或修改`);
    const next = (getSettings().customCoins || []).filter((c) => c.symbol !== symbol);
    db.setSetting('customCoins', next);
    db.addEvent({ level: 'warn', category: 'config', message: `删除币种 ${symbol}` });
    sendJson(res, 200, { ok: true });
  });

  registerUpdateRoutes(router, { db, bus, collector, auth, updates, osImage, contentDisposition });

  registerAgentRoutes(router, { db, collector, safeJson });

  registerDiagRoutes(router, { db, diagnostics, bus, appRoot, publicBase });

  // ───────── 分发 ─────────
  const PUBLIC_PATHS = new Set(['/api/auth/login', '/api/agent/register', '/api/agent/bundle', '/api/health', '/api/os/manifest']);
  // 允许用矿机密钥访问（采集端拉升级清单/回传进度/中转拉取矿工）
  const RIG_TOKEN_PATHS = new Set(['/api/updates/feed', '/api/updates/progress', '/api/updates/download', '/api/miners/auto', '/api/tools/lhm', '/api/agent/bundle', '/api/agent/bundle.tar.gz', '/api/os/agent.tar.gz']);

  const agentPosts = new Set(['commands', 'heartbeat', 'command-result', 'event'].map((name) => `/api/agent/${name}`));

  function diagWorkerFrom(req, url) {
    let raw = String(req.headers['x-diag-token'] || '').trim();
    if (!raw) {
      const a = String(req.headers.authorization || '');
      if (a.toLowerCase().startsWith('bearer ')) raw = a.slice(7).trim();
    }
    if (!raw && url.pathname.startsWith('/api/diag/worker/script/')) {
      raw = String(url.searchParams.get('token') || '').trim();
    }
    if (!raw) return null;
    const worker = db.findDiagWorkerByTokenHash(sha256(raw));
    if (!worker || !worker.enabled) return null;
    return worker;
  }

  async function dispatch(req, res, url) {
    const user = auth.userFor(req);
    const route = router.match(req.method, url.pathname);
    if (!route) return false;
    req.params = route.params;
    req.query = Object.fromEntries(url.searchParams);
    req.user = user;
    req.log = log;

    if (url.pathname.startsWith('/api/diag/worker/')) {
      req.diagWorker = diagWorkerFrom(req, url);
      const isScriptDownload = req.method === 'GET' && url.pathname.startsWith('/api/diag/worker/script/');
      if (!req.diagWorker && !(isScriptDownload && user)) {
        sendError(res, 401, '诊断节点密钥无效');
        return true;
      }
    } else if (agentPosts.has(url.pathname)) {
      req.rig = auth.rigFor(req, url);
      if (!req.rig) { sendError(res, 401, '矿机密钥无效'); return true; }
    } else if (!user && !PUBLIC_PATHS.has(url.pathname)) {
      const rigAllowed = [...RIG_TOKEN_PATHS].some((p) => url.pathname === p || url.pathname.startsWith(p + '/'));
      if (rigAllowed) {
        const rig = auth.rigFor(req, url);
        if (!rig) { sendError(res, 401, '矿机密钥无效'); return true; }
        req.rig = rig;
      } else {
        sendError(res, 401, '未登录');
        return true;
      }
    }
    try {
      await route.handler(req, res);
    } catch (e) {
      if (e instanceof HttpError) sendError(res, e.status, e.message);
      else {
        log?.error?.(`API 错误 ${req.method} ${url.pathname}: ${e.stack || e.message}`);
        sendError(res, 500, '服务器内部错误');
      }
    }
    return true;
  }

  return { dispatch };
}

// ───────────────── 辅助 ─────────────────

function parseRange(q) {
  const to = q.to ? Number(q.to) : now();
  const hours = num(q.hours) ?? 24;
  const from = q.from ? Number(q.from) : to - hours * 3600_000;
  return { from: Math.min(from, to - 60_000), to, granularity: q.granularity ? Number(q.granularity) : undefined };
}

function safeJson(s) {
  if (s === null || s === undefined) return null;
  if (typeof s === 'object') return s;
  try { return JSON.parse(s); } catch { return null; }
}

function safeFilename(name) {
  return String(name).replace(/[^\w.-]+/g, '_').slice(0, 40) || 'rig';
}

/** 生成兼容中文文件名的 Content-Disposition（RFC 5987） */
function contentDisposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}


function validateFlightSheet(body, cfg, registry) {
  if (!String(body?.name || '').trim()) return '飞行表名称不能为空';
  if (!registry[body?.coin]) return '请选择币种';
  if (!cfg.miner || !MINERS[cfg.miner]) return '请选择矿工';
  if (!cfg.poolUrl || !/^[^\s]+:\d{1,5}$/.test(String(cfg.poolUrl))) return '矿池地址格式应为 host:port';
  if (!cfg.poolUser || String(cfg.poolUser).trim().length < 10) return '请填写有效钱包地址';
  if (/YOUR_MONERO_WALLET|YOUR_PEARL_WALLET|REPLACE_ME/i.test(String(cfg.poolUser))) {
    return '钱包地址包含默认示例占位符，请清空后填入真实钱包地址';
  }
  if (cfg.apiPort && (num(cfg.apiPort) < 1 || num(cfg.apiPort) > 65535)) return 'API 端口无效';
  return null;
}

/**
 * 收益估算：算力占比 × 每日出块 × 区块奖励 − 电费
 * 仅用于"参考值"，实际受难度波动/矿池手续费影响。
 */
function estimateEarnings(c, net, registry = COINS, settings = {}) {
  const hashrate = num(c.hashrate) || 0;
  const price = num(net.price?.[c.coin]?.usd);
  const netHash = num(net.net?.[c.coin]?.hashrate);
  if (!hashrate || !price || !netHash) return null;
  const share = hashrate / netHash;
  let coinPerDay = null;
  if (c.coin === 'PRL') {
    const height = num(net.net?.PRL?.height) || 0;
    const { blockTimeSec } = registry?.PRL?.emission || COINS.PRL?.emission || { blockTimeSec: 194 };
    const effectiveBlockTime = num(net.net?.PRL?.blockTime) || blockTimeSec;
    const subsidy = num(net.net?.PRL?.blockReward) ?? pearlSubsidy(height);
    const blocksPerDay = 86400 / effectiveBlockTime;
    coinPerDay = share * blocksPerDay * subsidy;
  } else if (c.coin === 'XMR') {
    const reward = num(net.net?.XMR?.lastReward) ?? 0.6;
    const blocksPerDay = 86400 / 120;
    coinPerDay = share * blocksPerDay * reward;
  }
  if (!coinPerDay) return null;
  const revenue = coinPerDay * price; // USD
  const usdPerKwh = num(settings.electricityUsdPerKwh) ?? 0.10; // 默认 $0.10/kWh（与收益同为 USD）
  const electricity = (num(c.power) || 0) / 1000 * 24 * usdPerKwh;
  return {
    coinPerDay: round(coinPerDay, 6),
    coinPerMonth: round(coinPerDay * 30, 4),
    revenueDay: round(revenue, 2),
    electricityDay: round(electricity, 2),
    profitDay: round(revenue - electricity, 2),
    currency: 'USD',
    price,
    netHashrate: netHash,
  };
}

function defaultSettings() {
  return {
    siteName: '矿机监控中心',
    publicUrl: '',
    agentAutoRegister: true,
    heartbeatSec: 5,
    offlineAfterSec: 45,
    retentionDays: 30,
    basePowerW: 50,
    coinGecko: true,
    customCoins: [],
    notifications: {
      telegram: { botToken: '', chatId: '' },
      discord: { webhookUrl: '' },
      webhook: { url: '' },
    },
  };
}

/** 深合并设置，但对 secret 字段做特殊处理：掩码值（含 •）不覆盖真实值 */
function mergeSettings(current, patch) {
  const out = { ...current };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v === undefined) continue;
    if (k === 'notifications' && isPlainObject(v)) {
      const cur = isPlainObject(current.notifications) ? current.notifications : {};
      const merged = { ...cur };
      for (const chan of Object.keys(v)) {
        if (!isPlainObject(v[chan])) continue;
        merged[chan] = { ...(cur[chan] || {}) };
        for (const [ck, cv] of Object.entries(v[chan])) {
          if (String(cv).includes('•')) continue;
          merged[chan][ck] = cv;
        }
      }
      out.notifications = merged;
    } else {
      out[k] = v;
    }
  }
  return out;
}

function maskSettings(s) {
  const out = structuredClone(s);
  const mask = (v) => {
    if (!v) return '';
    const str = String(v);
    if (str.length <= 6) return '••••••';
    return str.slice(0, 3) + '••••••' + str.slice(-3);
  };
  if (out.notifications) {
    for (const chan of Object.values(out.notifications)) {
      if (!isPlainObject(chan)) continue;
      for (const f of SECRET_FIELDS) {
        if (chan[f]) chan[f] = mask(chan[f]);
      }
    }
  }
  return out;
}
