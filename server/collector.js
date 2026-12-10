// 采集端连接管理（HTTP 心跳 / WebSocket）+ 遥测入库 + 向浏览器广播
import { attachWs } from '../shared/ws.js';
import { num, round, now, clamp, isPlainObject } from '../shared/util.js';

import { discreteVendor } from './discreteGpu.js';
import { minerDeviceType } from '../shared/miners.js';

const MAX_GPUS = 32;
const SAMPLE_INTERVAL_MS = 10_000; // GPU 明细采样入库间隔
const LIVE_TIMEOUT_MS = 45_000;    // 超过该时间未上报视为离线

const MINER_STATES = new Set(['running', 'starting', 'stopped', 'error', 'unknown']);

export class Collector {
  constructor(db, bus, log) {
    this.db = db;
    this.bus = bus;
    this.log = log;
    this.agents = new Map();   // rigId -> { conn?, lastSeen, name }
    this.live = new Map();     // rigId -> 最近一次遥测（内存）
    this.remoteIps = new Map();// rigId -> 最近来源公网 IP（仅内存，供匿名出口分组）
    this.lastSampleAt = new Map();
    this.lastPersistAt = new Map();
    this._ws = null;
  }

  // ───────── WebSocket 通道（可选）─────────
  attach(server, auth) {
    this._ws = attachWs(server, {
      path: '/agent/ws',
      heartbeatMs: 25_000,
      verify: (req) => {
        const url = new URL(req.url, 'http://localhost');
        return !!auth.rigFor(req, url);
      },
      onConnection: (conn, req) => {
        const url = new URL(req.url, 'http://localhost');
        const rig = auth.rigFor(req, url);
        if (!rig) return conn.close(1008, 'invalid token');
        this._bind(conn, rig);
      },
    });
    return this._ws;
  }

  close() { this._ws?.close(); }

  _bind(conn, rig) {
    conn.data.rigId = rig.id;
    const prev = this.agents.get(rig.id);
    if (prev?.conn && prev.conn !== conn) {
      try { prev.conn.close(4000, 'superseded'); } catch { /* ignore */ }
    }
    this.agents.set(rig.id, { conn, lastSeen: now(), name: rig.name });
    conn.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      this._handleMessage(rig.id, conn, msg);
    });
    conn.on('close', () => {
      const cur = this.agents.get(rig.id);
      if (cur?.conn === conn) this.agents.delete(rig.id);
    });
    this.log?.info?.(`采集端已连接(WS): ${rig.name} (${conn.remote})`);
    this._sendWelcome(rig.id, conn);
    this._touch(rig.id, { ip: conn.remote, source: 'WebSocket' });
  }

  _sendWelcome(rigId, conn) {
    const rig = this.db.rigById(rigId);
    if (!rig) return;
    const config=this.configFor(rig);
    const sent=conn.send({
      type: 'welcome',
      serverTime: now(),
      rig: this.publicRig(rig),
      config,
      pending: this.db.claimCommands(rigId).map((c) => ({
        id: c.id, type: c.type, payload: c.payload ? safeJson(c.payload) : null,
      })),
    });
    if (sent) this.recordDelivery(rig.id,config);
  }

  _handleMessage(rigId, conn, msg) {
    const agent = this.agents.get(rigId);
    if (agent) agent.lastSeen = now();
    switch (msg?.type) {
      case 'hello':
        this.db.updateRig(rigId, { ...reportedPlatform(msg), agent_version: String(msg.version || '').slice(0, 40) });
        if (msg.fingerprint) {
          const fp = String(msg.fingerprint).slice(0, 64);
          const clash = this.db.rigByFingerprint(fp);
          if (!clash || clash.id === rigId) this.db.bindFingerprint(rigId, fp);
        }
        this._settleAgentUpdates(rigId, String(msg.version || ''));
        conn.send({ type: 'hello-ack', serverTime: now() });
        break;
      case 'stats':
        this.ingest(rigId, msg.stats || msg);
        conn.send({ type: 'ack', seq: msg.seq ?? null, t: now() });
        break;
      case 'command-result':
        this._commandResult(rigId, msg);
        break;
      case 'event':
        this.db.addEvent({
          level: ['info', 'warn', 'error'].includes(msg.level) ? msg.level : 'info',
          category: 'agent', rigId, rigName: this.db.rigById(rigId)?.name,
          message: String(msg.message || '').slice(0, 1000),
        });
        break;
      default:
        break;
    }
  }

  // ───────── HTTP 心跳 ─────────
  /**
   * 采集端 POST /api/agent/heartbeat
   * @returns {{config: object, commands: object[], serverTime: number}}
   */
  handleHeartbeat(rig, body, ip) {
    this._touch(rig.id, { ip, source: 'HTTP' });
    if (body?.stats || body?.gpus) {
      this.ingest(rig.id, body.stats || body);
    } else if (body?.hello) {
      const ver = String(body.version || '').slice(0, 40);
      if (ver) {
        this.db.updateRig(rig.id, { ...reportedPlatform(body), agent_version: ver });
        this._settleAgentUpdates(rig.id, ver);
      }
    }
    // 注意：命令统一由 /api/agent/commands 拉取，心跳不再领取命令，
    // 避免"心跳先领走、采集端却没处理"的丢失问题。
    const config=this.configFor(rig);
    this.recordDelivery(rig.id,config);
    return { config, commands: [], serverTime: now() };
  }

  recordDelivery(rigId,config) {
    for (const [slot,sheet] of [['primary',config.flightSheet],['secondary',config.secondaryFlightSheet]]) {
      const revision=sheet?.revision || null;
      const previous=this.db.db.prepare('SELECT revision FROM sheet_deliveries WHERE rig_id=? AND slot=?').get(rigId,slot);
      if ((previous?.revision || null)===revision) continue;
      this.db.db.prepare('INSERT OR REPLACE INTO sheet_deliveries VALUES(?,?,?,?)').run(rigId,slot,revision,now());
      this.db.addEvent({rigId,category:'config',message:`下发飞行表（${slot}） ${revision?.slice(0,10) || '取消分配'}`});
    }
  }

  configFor(rig) {
    const sheet = rig.flight_sheet_id ? this.db.getFlightSheet(rig.flight_sheet_id) : null;
    const secondarySheet = rig.secondary_flight_sheet_id ? this.db.getFlightSheet(rig.secondary_flight_sheet_id) : null;
    const maxTempC = num(rig.max_temp_c);
    const applyTempOverride = (cfg) => {
      if (!cfg || maxTempC === null) return cfg;
      const cloned = structuredClone(cfg);
      cloned.watchdog = { ...(cloned.watchdog || {}), maxTempC };
      return cloned;
    };
    return {
      rigId: rig.id,
      name: rig.name,
      coin: rig.coin,
      enabled: !!rig.enabled,
      maintenance: !!rig.maintenance,
      maxTempC,
      flightSheet: sheet ? { revision:this.db.sheetRevision(sheet), id: sheet.id, name: sheet.name, coin: sheet.coin, config: applyTempOverride(safeJson(sheet.config)) } : null,
      secondaryFlightSheet: secondarySheet ? { revision:this.db.sheetRevision(secondarySheet), id: secondarySheet.id, name: secondarySheet.name, coin: secondarySheet.coin, config: applyTempOverride(safeJson(secondarySheet.config)) } : null,
      heartbeatSec: num(this.db.setting('heartbeatSec')) ?? 5,
    };
  }

  _touch(rigId, { ip = null, source = '' } = {}) {
    if (ip) this.remoteIps.set(rigId, String(ip).slice(0, 64));
    const rig = this.db.rigById(rigId);
    if (!rig) return;
    const wasOnline = !!rig.online;
    const agent = this.agents.get(rigId);
    this.agents.set(rigId, { ...(agent || {}), lastSeen: now(), name: rig.name });
    if (!wasOnline) {
      this.db.updateRig(rigId, { online: 1, last_seen: now(), ...(ip ? { agent_ip: ip } : {}) });
      this.db.addEvent({
        level: 'info', category: 'agent', rigId, rigName: rig.name,
        message: `采集端${wasOnline ? '' : '上线'}${source ? `（${source}）` : ''}${ip ? ' ' + ip : ''}`,
      });
      this.broadcastRig(rigId);
    } else {
      // 降低写库频率
      const last = this.lastPersistAt.get(rigId) || 0;
      if (now() - last > 15_000) {
        this.lastPersistAt.set(rigId, now());
        this.db.updateRig(rigId, { last_seen: now(), ...(ip && !rig.agent_ip ? { agent_ip: ip } : {}) });
      }
    }
  }

  /**
   * 采集端重连上来了：把该矿机「采集端升级」任务收尾。
   * 只有新版本号与目标版本一致才算成功（builtin- 前缀视作最新）。
   */
  _settleAgentUpdates(rigId, version) {
    try {
      for (const job of this.db.db.prepare("SELECT * FROM update_jobs WHERE rig_id=? AND kind='agent' AND status='running'").all(rigId)) {
        if (job.rig_id !== rigId || job.kind !== 'agent') continue;
        if (job.status !== 'running' && job.status !== 'pending') continue;
        const target = String(job.to_version || '');
        const targetVer = target.replace(/^builtin-/, '');
        const current = String(version || '');
        if (!current || current !== targetVer) continue;
        this.db.updateJob(job.id, {
          status: 'ok', progress: 100,
          message: `采集端已重启，当前版本 ${current}`,
          done_at: now(),
        });
        this.bus?.broadcast({ type: 'update.progress', job: { id: job.id, rigId, status: 'ok', progress: 100 } });
      }
    } catch { /* 升级记录收尾失败不影响采集端 */ }
  }

  _commandResult(rigId, msg) {
    const id = msg.id || msg.commandId;
    if (!id) return;
    const status = msg.ok ? 'ok' : 'error';
    const changes = this.db.finishCommand(id, status, msg.output || msg.error || '', rigId);
    if (!changes) return;
    const rig = this.db.rigById(rigId);
    this.db.addEvent({
      level: msg.ok ? 'info' : 'error', category: 'command', rigId, rigName: rig?.name,
      message: `命令 ${msg.type || ''} ${msg.ok ? '执行成功' : '执行失败'}${msg.error ? ': ' + msg.error : ''}`,
    });
    this.bus.broadcast({ type: 'command.result', command: { id, rigId, status, output: msg.output || msg.error || '' } });
  }

  // ───────── 遥测 ─────────
  ingest(rigId, msg) {
    const rig = this.db.rigById(rigId);
    if (!rig) return;
    const ts = now();
    const data = sanitizeStats(msg);
    for (const [slot, sheetId] of [['primary',rig.flight_sheet_id],['secondary',rig.secondary_flight_sheet_id]]) {
      const rev = msg.agent?.applied?.[slot];
      if (typeof rev === 'string' && sheetId) {
        const result = this.db.db.prepare(`INSERT INTO sheet_receipts(rig_id,slot,revision,confirmed_at)
          SELECT rig_id,slot,revision,? FROM sheet_deliveries WHERE rig_id=? AND slot=? AND revision=?
          AND NOT EXISTS (SELECT 1 FROM sheet_receipts r WHERE r.rig_id=sheet_deliveries.rig_id
            AND r.slot=sheet_deliveries.slot AND r.revision=sheet_deliveries.revision AND r.confirmed_at>=sheet_deliveries.sent_at)
          ON CONFLICT(rig_id,slot,revision) DO UPDATE SET confirmed_at=excluded.confirmed_at`).run(ts,rigId,slot,rev);
        if (result.changes) this.db.addEvent({rigId,category:'config',message:`设备确认飞行表（${slot}） ${rev.slice(0,10)}`});
      }
    }
    const prev = this.live.get(rigId);
    const bmc = sanitizeBmc(msg.bmc);
    if (bmc?.events.length && bmc.sampledAt !== prev?.bmc?.sampledAt) this.db.addBmcEvents(rig, bmc.events);

    const gpus = data.gpus;
    const primary = data.miner;
    primary.deviceType = minerDeviceType({ ...primary, coin: primary.coin || rig.coin });
    const secondary = data.secondaryMiner;
    if (secondary) secondary.deviceType = minerDeviceType({ ...secondary, coin: secondary.coin || rig.secondary_coin });
    const gpuMiner = [primary, secondary].find(m => m?.deviceType === 'gpu' &&
      (m.perGpuDetail?.length || m.gpus?.length));
    for (const [i, gpu] of gpus.entries()) {
      // Hardware and miner lists can have different indices, especially after filtering adapters.
      const detail = gpuMiner?.perGpuDetail;
      const row = detail?.find(d => gpu.pciBus && d.pciBus === gpu.pciBus) ??
        detail?.find(d => d.index === gpu.index && !(gpu.pciBus && d.pciBus)) ??
        (detail?.length === gpus.length && detail[i].index === null && !(gpu.pciBus && detail[i].pciBus) ? detail[i] : null);
      if (gpuMiner?.gpus?.length === gpus.length && !detail?.length) gpu.hashrate = gpuMiner.gpus[i];
      if (row) {
        for (const field of ['temp', 'fan', 'power', 'hashrate']) {
          if (row[field] !== null) gpu[field] = row[field];
        }
      }
      if (!gpuMiner && primary.deviceType === 'cpu' && secondary?.deviceType !== 'gpu') gpu.hashrate = null;
    }
    const totalHash = primary.hashrate ?? (primary.deviceType === 'gpu' && (!gpuMiner || gpuMiner === primary)
      ? sum(gpus.map(g => g.hashrate)) : null);
    const gpuPower = sum(gpus.map((g) => g.power));
    const cpuPower = num(data.system?.cpuPower);
    const ipmiPower = num(data.system?.ipmiPower);
    const globalBase = num(this.db.setting('basePowerW'));
    const cfgBase = rig.base_power_w !== null && rig.base_power_w !== undefined ? num(rig.base_power_w) : (globalBase ?? 50);
    let power = null;
    let powerBreakdown = null;
    if (ipmiPower !== null && ipmiPower > 0) {
      // 服务器 IPMI/BMC 整机电源真测（已包含 GPU + CPU + 主板风扇，不重复叠加基础功耗）
      power = round(ipmiPower, 1);
      powerBreakdown = { source: 'ipmi', total: power, ipmi: power, gpu: gpuPower, cpu: cpuPower, base: 0 };
    } else {
      const hasAny = (gpuPower ?? 0) > 0 || (cpuPower ?? 0) > 0;
      const effBase = hasAny ? Math.max(0, cfgBase ?? 0) : 0;
      power = hasAny ? round((gpuPower ?? 0) + (cpuPower ?? 0) + effBase, 1) : null;
      powerBreakdown = {
        source: cpuPower !== null && cpuPower > 0 ? 'gpu+cpu+base' : 'gpu+base',
        total: power, ipmi: null, gpu: gpuPower, cpu: cpuPower, base: effBase,
      };
    }
    const tempMax = maxOrNull([data.system.cpuTemp, ...gpus.map(g => g.temp)]);
    const fanMax = maxOrNull(gpus.map((g) => g.fan));

    let accepted = rig.accepted || 0;
    let rejected = rig.rejected || 0;
    if (prev && data.miner?.accepted != null) {
      const dA = data.miner.accepted - (prev.miner?.accepted ?? 0);
      const dR = (data.miner.rejected ?? 0) - (prev.miner?.rejected ?? 0);
      accepted += dA >= 0 ? dA : Math.max(0, data.miner.accepted);
      rejected += dR >= 0 ? dR : Math.max(0, data.miner.rejected ?? 0);
    }
    // 副矿工份额独立累计（两套矿池账号，不能混到主矿工的份额里）
    let secondaryAccepted = rig.secondary_accepted || 0;
    let secondaryRejected = rig.secondary_rejected || 0;
    if (prev && data.secondaryMiner?.accepted != null) {
      const dA = data.secondaryMiner.accepted - (prev.secondaryMiner?.accepted ?? 0);
      const dR = (data.secondaryMiner.rejected ?? 0) - (prev.secondaryMiner?.rejected ?? 0);
      secondaryAccepted += dA >= 0 ? dA : Math.max(0, data.secondaryMiner.accepted);
      secondaryRejected += dR >= 0 ? dR : Math.max(0, data.secondaryMiner.rejected ?? 0);
    }

    const live = {
      ...data,
      rigId,
      online: true,
      ts,
      totalHashrate: totalHash,
      power,
      powerBreakdown,
      bmc: bmc ? { status: bmc.status, sensors: bmc.sensors, sampledAt: bmc.sampledAt } : prev?.bmc ?? null,
      tempMax,
      fanMax,
      accepted,
      rejected,
      secondaryAccepted,
      secondaryRejected,
      secondaryMiner: data.secondaryMiner || null,
      logs: data.logs ?? prev?.logs ?? [],
      secondaryLogs: data.secondaryLogs ?? prev?.secondaryLogs ?? [],
      networkHealth: data.networkHealth ?? prev?.networkHealth ?? null,
      availableUpdates: data.availableUpdates ?? prev?.availableUpdates ?? null,
      hashrateHistory: [...(prev?.hashrateHistory || []), { t: ts, h: totalHash ?? 0 }].slice(-240),
    };
    this.live.set(rigId, live);

    this.db.updateRig(rigId, {
      online: 1,
      last_seen: ts,
      agent_version: data.agent?.version || rig.agent_version,
      ...reportedPlatform(data.agent),
      ...(isPlainObject(msg.agent?.systemVersions) ? {system_versions:JSON.stringify(msg.agent.systemVersions)} : {}),
      os_info: data.system?.os || rig.os_info,
      cpu_name: data.system?.cpu || rig.cpu_name,
      gpu_summary: gpus.map((g) => g.name).filter(Boolean).join(', ').slice(0, 300) || null,
      gpu_count: gpus.length,
      total_hashrate: totalHash,
      power_w: power,
      temp_max: tempMax,
      fan_max: fanMax,
      miner_name: data.miner?.name || data.miner?.minerId || rig.miner_name,
      miner_state: data.miner?.state || 'unknown',
      pool_url: data.miner?.pool || rig.pool_url,
      uptime_sec: data.system?.uptimeSec ?? rig.uptime_sec,
      agent_ip: data.system?.ip || rig.agent_ip,
      accepted,
      rejected,
      watchdog_restarts: data.watchdog?.restarts ?? 0,
      wallet_hint: data.miner?.walletHint || rig.wallet_hint,
      miner_versions: data.miner?.minerVersions ? JSON.stringify(data.miner.minerVersions) : rig.miner_versions,
      update_state: data.availableUpdates ? JSON.stringify(data.availableUpdates) : rig.update_state,
      os_image_version: data.agent?.osImage || rig.os_image_version,
      // 副矿工（双挖）：未配置且未上报时保持 null/0，兼容单挖矿机
      secondary_coin: data.secondaryMiner?.coin || rig.secondary_coin || null,
      secondary_hashrate: data.secondaryMiner?.hashrate ?? null,
      secondary_miner_name: data.secondaryMiner?.name || data.secondaryMiner?.minerId || rig.secondary_miner_name || null,
      secondary_miner_state: data.secondaryMiner?.state || (rig.secondary_flight_sheet_id ? 'unknown' : null),
      secondary_pool_url: data.secondaryMiner?.pool || rig.secondary_pool_url || null,
      secondary_accepted: secondaryAccepted,
      secondary_rejected: secondaryRejected,
    });

    if (data.agent?.version) this._settleAgentUpdates(rigId, data.agent.version);

    const lastSample = this.lastSampleAt.get(rigId) || 0;
    if (ts - lastSample >= SAMPLE_INTERVAL_MS) {
      this.lastSampleAt.set(rigId, ts);
      try {
        this.db.db.prepare('INSERT OR REPLACE INTO rig_samples VALUES(?,?,?,?,?,?)').run(rigId, ts, totalHash, power, tempMax, fanMax);
        if (gpus.length) this.db.insertGpuSamples(rigId, Math.floor(ts / 1000) * 1000, gpus.map((g, i) => ({ ...g, index: g.index ?? i })));
      } catch (e) {
        this.log?.warn?.(`写入 GPU 采样失败: ${e.message}`);
      }
    }

    this.broadcastRig(rigId);
  }

  _setOffline(rigId, reason = '心跳超时') {
    const rig = this.db.rigById(rigId);
    if (!rig) return;
    this.agents.delete(rigId);
    if (rig.online) {
      this.db.updateRig(rigId, {
        online: 0,
        miner_state: 'unknown',
        ...(rig.secondary_flight_sheet_id ? { secondary_miner_state: 'unknown' } : {}),
      });
      this.db.addEvent({ level: 'warn', category: 'rig', rigId, rigName: rig.name, message: `矿机离线（${reason}）` });
    }
    const l = this.live.get(rigId);
    if (l) l.online = false;
    this.broadcastRig(rigId);
  }

  _timeoutMs() {
    const sec = num(this.db.setting('offlineAfterSec'));
    return sec && sec >= 15 ? Math.round(sec * 1000) : LIVE_TIMEOUT_MS;
  }

  /** 定期巡检：离线判定 */
  tick() {
    const t = now();
    const timeoutMs = this._timeoutMs();
    for (const [rigId, agent] of this.agents) {
      if (t - (agent.lastSeen || 0) > timeoutMs) {
        try { agent.conn?.close(4001, 'timeout'); } catch { /* ignore */ }
        this._setOffline(rigId, '心跳超时');
      } else if (agent.conn?.open) {
        for (const c of this.db.claimCommands(rigId)) agent.conn.send({type:'command',id:c.id,command:c.type,payload:safeJson(c.payload)});
      }
    }
    for (const rig of this.db.listRigs()) {
      if (rig.online && !this.agents.has(rig.id) && t - (rig.last_seen || 0) > timeoutMs) {
        this._setOffline(rig.id, '心跳超时');
      }
    }
  }

  broadcastRig(rigId) {
    const rig = this.db.rigById(rigId);
    if (!rig) return;
    this.bus.broadcast({ type: 'rig.update', rig: this.publicRig(rig) }, { throttle: true });
  }

  publicRig(rig) {
    if (!rig) return null;
    const live = this.live.get(rig.id);
    const { token, ...rest } = rig;
    let minerVersions = null;
    let availableUpdates = null;
    try { minerVersions = rest.miner_versions ? JSON.parse(rest.miner_versions) : null; } catch { minerVersions = null; }
    try { availableUpdates = rest.update_state ? JSON.parse(rest.update_state) : null; } catch { availableUpdates = null; }
    return {
      ...rest,
      miner_versions: minerVersions,
      update_state: availableUpdates,
      enabled: !!rest.enabled,
      maintenance: !!rest.maintenance,
      online: !!(live?.online && rig.online),
      live: live ? {
        gpus: live.gpus,
        system: live.system,
        miner: live.miner,
        secondaryMiner: live.secondaryMiner || null,
        secondaryLogs: live.secondaryLogs || [],
        watchdog: live.watchdog,
        logs: live.logs,
        powerBreakdown: live.powerBreakdown || null,
        bmc: live.bmc || null,
        hashrateHistory: live.hashrateHistory,
        ts: live.ts,
        uptimeSec: live.system?.uptimeSec ?? null,
      } : null,
      hasToken: !!token,
    };
  }

  allRigs() {
    return this.db.listRigs().map((r) => this.publicRig(r));
  }

  rigWithLive(id) {
    const rig = this.db.rigById(id);
    return rig ? this.publicRig(rig) : null;
  }

  sendTo(rigId, msg) {
    const agent = this.agents.get(rigId);
    if (!agent?.conn) return false;
    const sent = agent.conn.send(msg);
    if (sent && msg.type === 'command') this.db.db.prepare(
      "UPDATE commands SET status='sent',claimed_at=? WHERE id=? AND rig_id=? AND status='pending'"
    ).run(now(), msg.id, rigId);
    return sent;
  }

  forgetRig(rigId) {
    const agent = this.agents.get(rigId);
    if (agent?.conn) {
      try { agent.conn.send({ type: 'bye' }); } catch { /* ignore */ }
      try { agent.conn.close(4002, 'deleted'); } catch { /* ignore */ }
    }
    this.agents.delete(rigId);
    this.live.delete(rigId);
    this.remoteIps.delete(rigId);
    this.lastSampleAt.delete(rigId);
    this.lastPersistAt.delete(rigId);
  }

  isConnected(rigId) {
    const agent = this.agents.get(rigId);
    if (!agent) return false;
    return now() - (agent.lastSeen || 0) < LIVE_TIMEOUT_MS;
  }

  connections() {
    return [...this.agents.entries()].map(([rigId, a]) => ({
      rigId, lastSeen: a.lastSeen, remote: a.conn?.remote || null, transport: a.conn ? 'ws' : 'http',
    }));
  }

  pushConfig(rigId) {
    const rig = this.db.rigById(rigId);
    if (!rig) return false;
    const agent = this.agents.get(rigId);
    if (agent?.conn) {
      const config=this.configFor(rig);
      const sent=agent.conn.send({type:'config',config});
      if (sent) this.recordDelivery(rig.id,config);
      return sent;
    }
    return false; // HTTP 模式下由下一次心跳带回新配置
  }
}

function pciAddress(value) {
  const match = /^(?:([0-9a-f]{4,8}):)?([0-9a-f]{2}:[0-9a-f]{2}\.[0-7])$/i.exec(String(value || ''));
  return match ? parseInt(match[1] || '0', 16) + ':' + match[2].toLowerCase() : null;
}

function sanitizeBmc(bmc) {
  if (!['ok', 'partial', 'unavailable'].includes(bmc?.status)) return null;
  const text = (value, limit = 160) => String(value ?? '').slice(0, limit);
  const sensors = Array.isArray(bmc.sensors) ? bmc.sensors.slice(0, 512).filter(isPlainObject).map(s => ({
    name: text(s.name), value: num(s.value), unit: text(s.unit, 32), status: text(s.status, 40), raw: text(s.raw),
    lowerNonRecoverable: num(s.lowerNonRecoverable), lowerCritical: num(s.lowerCritical),
    lowerNonCritical: num(s.lowerNonCritical), upperNonCritical: num(s.upperNonCritical),
    upperCritical: num(s.upperCritical), upperNonRecoverable: num(s.upperNonRecoverable),
  })).filter(s => s.name) : [];
  const events = Array.isArray(bmc.events) ? bmc.events.slice(-64).filter(isPlainObject).map(e => ({
    id: text(e.id, 16), date: text(e.date, 32), time: text(e.time, 32),
    sensor: text(e.sensor), message: text(e.message, 300),
  })).filter(e => e.id && (e.sensor || e.message)) : [];
  return { status: bmc.status, sampledAt: num(bmc.sampledAt) ?? now(), sensors, events };
}

function sanitizeStats(msg) {
  const gpus = Array.isArray(msg.gpus) ? msg.gpus.slice(0, MAX_GPUS) : [];
  return {
    agent: {
      version: String(msg.agent?.version || '').slice(0, 40),
      ...reportedPlatform(msg.agent),
      hostname: String(msg.agent?.hostname || '').slice(0, 80),
      osImage: msg.agent?.osImage ? String(msg.agent.osImage).slice(0, 80) : null,
    },
    // 可用升级清单：采集端上报，用于控制台「有更新」标记
    availableUpdates: Array.isArray(msg.availableUpdates)
      ? msg.availableUpdates.slice(0, 60).map((u) => ({
        kind: String(u?.kind || '').slice(0, 20),
        id: String(u?.id || '').slice(0, 60),
        version: String(u?.version || '').slice(0, 40),
        platform: String(u?.platform || '').slice(0, 10),
      }))
      : null,
    system: {
      os: String(msg.system?.os || '').slice(0, 120),
      cpu: String(msg.system?.cpu || '').slice(0, 160),
      cpuCores: num(msg.system?.cpuCores),
      cpuPhysicalCores: num(msg.system?.cpuPhysicalCores),
      cpuLoad: num(msg.system?.cpuLoad),
      cpuTemp: num(msg.system?.cpuTemp),
      cpuPower: num(msg.system?.cpuPower),
      vrmTemp: num(msg.system?.vrmTemp),
      vrmLabel: msg.system?.vrmLabel ? String(msg.system.vrmLabel).slice(0, 60) : null,
      ipmiPower: num(msg.system?.ipmiPower),
      isServer: Boolean(msg.system?.isServer),
      memTotalMb: num(msg.system?.memTotalMb),
      memUsedMb: num(msg.system?.memUsedMb),
      memPercent: num(msg.system?.memPercent),
      diskTotalGb: num(msg.system?.diskTotalGb),
      diskFreeGb: num(msg.system?.diskFreeGb),
      uptimeSec: num(msg.system?.uptimeSec),
      ip: String(msg.system?.ip || '').slice(0, 60),
    },
    gpus: gpus.map((g, i) => ({
      index: Number.isInteger(g.index) ? g.index : i,
      name: String(g.name || `GPU ${i}`).slice(0, 80),
      pciBus: pciAddress(g.pciBus),
      vendor: discreteVendor(String(g.name || '')),
      hashrate: num(g.hashrate),
      temp: num(g.temp),
      hotspotTemp: num(g.hotspotTemp),
      memTemp: num(g.memTemp),
      fan: num(g.fan), fanRpm: num(g.fanRpm),
      power: num(g.power),
      util: num(g.util),
      memUsed: num(g.memUsed),
      memTotal: num(g.memTotal),
      clockCore: num(g.clockCore),
      clockMem: num(g.clockMem),
      pstate: num(g.pstate),
      error: g.error ? String(g.error).slice(0, 160) : null,
    })).filter(g => g.vendor),
    miner: sanitizeMiner(msg.miner),
    // 副矿工（双挖）：单挖矿机上报中不存在该字段，保持 null
    secondaryMiner: msg.secondaryMiner ? sanitizeMiner(msg.secondaryMiner) : null,
    secondaryLogs: Array.isArray(msg.secondaryLogs) ? msg.secondaryLogs.slice(-40).map((l) => String(l).slice(0, 300)) : null,
    watchdog: {
      restarts: num(msg.watchdog?.restarts) ?? 0,
      lastRestartAt: num(msg.watchdog?.lastRestartAt),
      reason: msg.watchdog?.reason ? String(msg.watchdog.reason).slice(0, 200) : null,
      state: String(msg.watchdog?.state || 'idle').slice(0, 20),
    },
    logs: Array.isArray(msg.logs) ? msg.logs.slice(-40).map((l) => String(l).slice(0, 300)) : null,
    networkHealth: isPlainObject(msg.networkHealth) ? {
      primary: sanitizeNetProbe(msg.networkHealth.primary),
      secondary: sanitizeNetProbe(msg.networkHealth.secondary),
      probedAt: num(msg.networkHealth.probedAt),
    } : null,
  };
}

function sanitizeNetProbe(p) {
  if (!isPlainObject(p)) return null;
  let pool = String(p.pool || '').trim().replace(/^[a-z0-9+.-]+:\/\//i, '');
  const at = pool.lastIndexOf('@');
  if (at >= 0) pool = pool.slice(at + 1);
  pool = pool.split('/')[0].split('?')[0].slice(0, 120) || null;
  return {
    pool,
    tcpSent: num(p.tcpSent),
    tcpOk: num(p.tcpOk),
    tcpLossPct: num(p.tcpLossPct),
    tcpAvgMs: num(p.tcpAvgMs),
    tcpMaxMs: num(p.tcpMaxMs),
    pingLossPct: num(p.pingLossPct),
    pingAvgMs: num(p.pingAvgMs),
    probedAt: num(p.probedAt),
  };
}

/** 主/副矿工共用的遥测清洗结构（含 coin） */
function sanitizeMiner(m) {
  return {
    minerId: String(m?.minerId || '').slice(0, 40),
    name: String(m?.name || '').slice(0, 60),
    state: MINER_STATES.has(m?.state) ? m.state : 'unknown',
    coin: m?.coin ? String(m.coin).slice(0, 20) : null,
    algo: String(m?.algo || '').slice(0, 40),
    pool: String(m?.pool || '').slice(0, 160),
    walletHint: String(m?.walletHint || '').slice(0, 32),
    hashrate: num(m?.hashrate),
    hashrate10s: num(m?.hashrate10s),
    hashrate1m: num(m?.hashrate1m),
    hashrate15m: num(m?.hashrate15m),
    accepted: num(m?.accepted),
    rejected: num(m?.rejected),
    invalid: num(m?.invalid),
    uptimeSec: num(m?.uptimeSec),
    pid: num(m?.pid),
    lastError: m?.lastError ? String(m.lastError).slice(0, 500) : null,
    version: m?.version ? String(m.version).slice(0, 40) : null,
    minerVersions: isPlainObject(m?.minerVersions) ? m.minerVersions : null,
    gpus: Array.isArray(m?.gpus) ? m.gpus.slice(0, MAX_GPUS).map((v) => num(v)) : null,
    perGpuDetail: Array.isArray(m?.perGpuDetail)
      ? m.perGpuDetail.slice(0, MAX_GPUS).map((d) => ({
        pciBus: pciAddress(d.pciBus),
        index: Number.isInteger(d.index) ? d.index : null,
        hashrate: num(d.hashrate),
        temp: num(d.temp),
        fan: num(d.fan),
        power: num(d.power),
      }))
      : null,
  };
}

function sum(arr) {
  let s = 0;
  let any = false;
  for (const v of arr) { const n = num(v); if (n !== null) { s += n; any = true; } }
  return any ? round(s, 2) : null;
}
function maxOrNull(arr) {
  const vals = arr.map(num).filter((v) => v !== null);
  return vals.length ? Math.max(...vals) : null;
}
function safeJson(s) {
  try { return JSON.parse(s); } catch { return null; }
}
function reportedPlatform(agent) {
  return ['linux', 'win32'].includes(agent?.platform) ? { platform: agent.platform } : {};
}
