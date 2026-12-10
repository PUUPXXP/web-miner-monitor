// AI 只读诊断服务：异常探测、事件合并、脱敏证据快照、主备调度与报告校验
import { now, num, round, randomId, isPlainObject } from '../shared/util.js';
import { detectSignals } from './diagnosticRules.js';
import { buildDiagnosticSnapshot, sanitizeText, sanitizeEvidence, sanitizePoolUrl } from './diagnosticEvidence.js';

export { sanitizeText, sanitizeEvidence, sanitizePoolUrl } from './diagnosticEvidence.js';

const TICK_SAMPLE_WINDOW_MS = 60 * 60_000;
const DEDUP_WINDOW_MS = 30 * 60_000;
const REANALYZE_COOLDOWN_MS = 15 * 60_000;
const RESOLVE_GRACE_MS = 3 * 60_000;
const FLAP_RECOVERY_MS = 20 * 60_000;
const NETWORK_PROBE_MAX_AGE_MS = 10 * 60_000;
const WORKER_ONLINE_MS = 90_000;
const PRIMARY_GRACE_MS = 45_000;
const DEFAULT_LEASE_MS = 180_000;

const VALID_SLOTS = new Set(['primary', 'secondary', 'both', 'host', 'network', 'unknown']);
const VALID_CATEGORIES = new Set(['pool_error', 'driver_gpu', 'thermal', 'config', 'watchdog_loop', 'network', 'miner_crash', 'unknown']);
const VALID_CONFIDENCE = new Set(['high', 'medium', 'low']);
const VALID_ACTIONS = new Set(['observe', 'restart_primary', 'restart_secondary', 'check_pool', 'check_cooling', 'check_config', 'check_network', 'manual_inspect']);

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


function ownsLease(incident, worker, leaseId, t) {
  return incident?.status === 'claimed' && incident.claimed_by === worker.id && incident.lease_until > t
    && (leaseId == null || incident.lease_id === leaseId);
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
      const signals = this._detectSignals(rig, sample, cfg, t);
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

  _detectSignals(rig, sample, cfg, t) {
    return detectSignals({ rig, sample, cfg, t,
      win: this.windows.get(rig.id) || [sample],
      sustained: (id, key, active, minimum, ts) => this._sustained(id, key, active, minimum, ts),
    });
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

  buildSnapshot(rig, scope, signals = [], t = this.now()) {
    return buildDiagnosticSnapshot({
      db: this.db, live: this.collector?.live?.get(rig.id) || null,
      win: this.windows.get(rig.id) || [], rig, scope, signals, t,
    });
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
    const claimed = this.db.claimNextDiagIncident({ workerId: worker.id, leaseMs, maxAttempts: 3, at: t });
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
        leaseId: claimed.lease_id,
        attempts: claimed.attempts,
        snapshot,
      },
      reason: 'ok',
    };
  }

  renewLease(worker, incidentId, leaseId) {
    const t = this.now();
    return this.db.tx(() => {
      const inc = this.db.getDiagIncident(incidentId);
      if (!ownsLease(inc, worker, leaseId, t)) return false;
      this.db.updateDiagIncident(inc.id, { lease_until: t + this._settings().leaseMs, updated_at: t });
      this.db.touchDiagWorkerHeartbeat(worker.id, { status: 'busy' });
      return true;
    });
  }

  /** 接收诊断节点提交的结构化报告或错误 */
  submitReport(worker, body = {}) {
    const incidentId = String(body.incidentId || body.incident_id || '').trim();
    const t = this.now();
    const failure = body.ok === false || body.error;
    const validated = failure ? null : validateReportPayload(body.report || body);
    const result = this.db.tx(() => {
      const inc = this.db.getDiagIncident(incidentId);
      if (!inc) throw new Error('诊断事件不存在');
      if (!ownsLease(inc, worker, body.leaseId, t)) throw new Error('该事件当前未由本节点持有或租约已失效');
      if (failure) {
        const error = sanitizeText(String(body.error || '诊断执行失败')).slice(0, 400);
        this.db.bumpDiagWorkerStats(worker.id, false, error);
        if (inc.attempts < 3) {
          this.db.requeueDiagIncident(inc.id, { last_error: error });
          this.db.skipRecoveredDiagIncidents(t);
          const status = this.db.getDiagIncident(inc.id).status;
          return { ok: true, status: status === 'queued' ? 'requeued' : status, error };
        }
        this.db.updateDiagIncident(inc.id, { status: 'failed', lease_until: null, last_error: error, updated_at: t });
        return { ok: true, status: 'failed', error };
      }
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
      return { ok: true, status: 'analyzed', report };
    });
    this._notify('diag.updated', { incidentId, reportId: result.report?.id,
      status: result.status === 'requeued' ? 'queued' : result.status, error: result.error });
    return result;
  }

  _notify(type, payload) {
    try { this.bus?.broadcast?.({ type, ...payload }); } catch { /* ignore */ }
  }
}
