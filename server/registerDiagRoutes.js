// AI 只读诊断 REST 路由（Worker 专用窄权限通道 + 管理员控制台接口）
import fs from 'node:fs';
import path from 'node:path';
import { sendJson, sendError, sendText, readBody } from './http.js';
import { now, num, randomId, sha256, slugify } from '../shared/util.js';

const VALID_VERDICTS = new Set(['accurate', 'partial', 'wrong']);
const SCRIPT_FILES = new Map([
  ['diag-worker.mjs', 'application/javascript; charset=utf-8'],
  ['install-windows.ps1', 'text/plain; charset=utf-8'],
]);

function safeJson(s, fallback = null) {
  if (s === null || s === undefined) return fallback;
  if (typeof s === 'object') return s;
  try { return JSON.parse(s); } catch { return fallback; }
}

function buildInstallCommands(baseUrl, worker, token) {
  const cleanUrl = String(baseUrl || '').replace(/\/+$/, '');
  const safeId = String(worker.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const safeToken = String(token || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const ps1Url = `${cleanUrl}/api/diag/worker/script/install-windows.ps1`;
  const winCmd = [
    `$h = @{ Authorization = 'Bearer ${safeToken}' };`,
    `$tmp = Join-Path $env:TEMP 'install-diag-worker.ps1';`,
    `Invoke-RestMethod -Uri '${ps1Url}' -Headers $h -OutFile $tmp;`,
    `powershell -ExecutionPolicy Bypass -File $tmp -ServerUrl '${cleanUrl}' -WorkerId '${safeId}' -Token '${safeToken}'`,
  ].join(' ');
  const linuxCmd = `curl -fsSL -H "Authorization: Bearer ${safeToken}" "${cleanUrl}/api/diag/worker/script/diag-worker.mjs" -o diag-worker.mjs && MM_DIAG_URL="${cleanUrl}" MM_DIAG_ID="${safeId}" MM_DIAG_TOKEN="${safeToken}" node diag-worker.mjs`;
  return { winCmd, linuxCmd };
}

function formatIncidentRow(row, reports = []) {
  const latest = reports[0] || null;
  return {
    id: row.id,
    rigId: row.rig_id,
    rigName: row.rig_name,
    scope: row.scope,
    dedupKey: row.dedup_key,
    triggerSource: row.trigger_source,
    severity: row.severity,
    title: row.title,
    signals: safeJson(row.signals_json, []),
    status: row.status,
    claimedBy: row.claimed_by,
    claimedAt: row.claimed_at,
    leaseUntil: row.lease_until,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at,
    latestReport: latest ? formatReportRow(latest) : null,
  };
}

function formatReportRow(r) {
  return {
    id: r.id,
    incidentId: r.incident_id,
    workerId: r.worker_id,
    workerName: r.worker_name,
    model: r.model,
    durationMs: r.duration_ms,
    affectedSlot: r.affected_slot,
    category: r.category,
    confidence: r.confidence,
    summary: r.summary,
    rootCause: r.root_cause,
    evidence: safeJson(r.evidence_json, []),
    missingData: safeJson(r.missing_data_json, []),
    suggestedAction: r.suggested_action,
    actionReason: r.action_reason,
    verdict: r.verdict,
    verdictNote: r.verdict_note,
    verdictAt: r.verdict_at,
    createdAt: r.created_at,
  };
}

export function registerDiagRoutes(router, { db, diagnostics, bus, appRoot, publicBase }) {
  // ───────── 诊断节点 Worker 专用接口（仅允许 req.diagWorker，绝不放行控制权限） ─────────
  router.post('/api/diag/worker/heartbeat', async (req, res) => {
    const w = req.diagWorker;
    if (!w) return sendError(res, 401, '诊断节点密钥无效');
    const body = await readBody(req, 64 * 1024);
    db.touchDiagWorkerHeartbeat(w.id, {
      status: body?.busy ? 'busy' : 'online',
      cliVersion: body?.cliVersion ?? null,
      model: body?.model ?? null,
      hostInfo: body?.hostInfo ?? null,
      lastError: body?.lastError !== undefined ? body.lastError : undefined,
    });
    sendJson(res, 200, { ok: true, workerId: w.id, role: w.role, priority: w.priority, serverTime: now() });
  });

  router.post('/api/diag/worker/claim', async (req, res) => {
    const w = req.diagWorker;
    if (!w) return sendError(res, 401, '诊断节点密钥无效');
    const body = await readBody(req, 64 * 1024);
    db.touchDiagWorkerHeartbeat(w.id, {
      status: 'online',
      cliVersion: body?.cliVersion ?? null,
      model: body?.model ?? null,
      hostInfo: body?.hostInfo ?? null,
    });
    const out = diagnostics.claimForWorker(w);
    sendJson(res, 200, { ok: true, ...out, serverTime: now() });
  });

  router.post('/api/diag/worker/renew', async (req, res) => {
    const w = req.diagWorker;
    if (!w) return sendError(res, 401, '诊断节点密钥无效');
    const body = await readBody(req, 32 * 1024);
    const incidentId = String(body?.incidentId || '').trim();
    if (!incidentId) return sendError(res, 400, '缺少 incidentId');
    const ok = diagnostics.renewLease(w, incidentId, body?.leaseId);
    if (!ok) return sendError(res, 409, '租约无效或已超时');
    sendJson(res, 200, { ok: true, serverTime: now() });
  });

  router.post('/api/diag/worker/report', async (req, res) => {
    const w = req.diagWorker;
    if (!w) return sendError(res, 401, '诊断节点密钥无效');
    const body = await readBody(req, 512 * 1024);
    try {
      const result = diagnostics.submitReport(w, body || {});
      sendJson(res, 200, {
        ...result,
        report: result.report ? formatReportRow(result.report) : undefined,
      });
    } catch (e) {
      sendError(res, 400, e.message || '提交报告失败');
    }
  });

  router.get('/api/diag/worker/script/:name', async (req, res) => {
    if (!req.diagWorker && !req.user) return sendError(res, 401, '未授权');
    const name = String(req.params.name || '');
    const ctype = SCRIPT_FILES.get(name);
    if (!ctype) return sendError(res, 404, '脚本不存在');
    const file = path.join(appRoot, 'tools', 'diag-worker', name);
    if (!fs.existsSync(file)) return sendError(res, 404, '脚本文件缺失');
    sendText(res, 200, fs.readFileSync(file, 'utf8'), ctype);
  });

  // ───────── 管理员控制台接口（需 req.user 会话） ─────────
  router.get('/api/diag/overview', async (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const status = req.query.status || null;
    const rigId = req.query.rigId || null;
    const sinceHours = num(req.query.hours);
    const sinceMs = sinceHours && sinceHours > 0 ? now() - sinceHours * 3600_000 : 0;

    const workers = db.listDiagWorkers().map((w) => ({
      ...w,
      enabled: !!w.enabled,
      online: !!(w.enabled && w.last_seen && now() - w.last_seen <= 90_000),
    }));
    const rows = db.listDiagIncidents({ limit, status, rigId });
    const latestReports = db.latestDiagReports(rows.map(row => row.id));
    const incidents = rows.map(row => {
      const report = latestReports.get(row.id);
      return formatIncidentRow(row, report ? [report] : []);
    });
    const summary = db.diagMetricsSummary(sinceMs);
    const settings = diagnostics._settings();
    const networkAudit = diagnostics.networkAuditStatus();
    sendJson(res, 200, { workers, incidents, summary, settings, networkAudit, serverTime: now() });
  });

  router.post('/api/diag/network-audit', async (req, res) => {
    const inc = diagnostics.runNetworkAudit({ manual: true });
    sendJson(res, 200, { ok: true, incident: formatIncidentRow(inc) });
  });

  router.get('/api/diag/incidents/:id', async (req, res) => {
    const row = db.getDiagIncident(req.params.id);
    if (!row) return sendError(res, 404, '诊断事件不存在');
    const reports = db.listDiagReportsForIncident(row.id).map(formatReportRow);
    sendJson(res, 200, {
      incident: {
        ...formatIncidentRow(row),
        snapshot: safeJson(row.snapshot_json, {}),
      },
      reports,
    });
  });

  router.post('/api/diag/incidents/trigger', async (req, res) => {
    const body = await readBody(req);
    const rigId = String(body?.rigId || '').trim();
    if (!rigId) return sendError(res, 400, '请选择矿机');
    const scope = String(body?.scope || 'auto');
    const reason = String(body?.reason || '管理员手动触发诊断').slice(0, 200);
    try {
      const inc = diagnostics.triggerManual(rigId, scope, reason);
      sendJson(res, 200, { ok: true, incident: formatIncidentRow(inc) });
    } catch (e) {
      sendError(res, 400, e.message);
    }
  });

  router.post('/api/diag/incidents/:id/replay', async (req, res) => {
    try {
      const inc = diagnostics.replayIncident(req.params.id);
      sendJson(res, 200, { ok: true, incident: formatIncidentRow(inc) });
    } catch (e) {
      sendError(res, 404, e.message);
    }
  });

  router.post('/api/diag/reports/:id/verdict', async (req, res) => {
    const body = await readBody(req);
    const verdict = String(body?.verdict || '').trim().toLowerCase();
    if (!VALID_VERDICTS.has(verdict)) return sendError(res, 400, '无效标注结果（accurate / partial / wrong）');
    const note = String(body?.note || '').trim().slice(0, 500);
    const changed = db.setDiagReportVerdict(req.params.id, verdict, note);
    if (!changed) return sendError(res, 404, '诊断报告不存在');
    const report = db.getDiagReport(req.params.id);
    bus?.broadcast?.({ type: 'diag.updated', reportId: report.id, incidentId: report.incident_id });
    sendJson(res, 200, { ok: true, report: formatReportRow(report) });
  });

  router.post('/api/diag/workers', async (req, res) => {
    if (req.user?.role !== 'admin') return sendError(res, 403, '需要管理员权限');
    const body = await readBody(req);
    const name = String(body?.name || '').trim().slice(0, 60);
    if (!name) return sendError(res, 400, '请输入节点名称');
    const rawId = String(body?.id || slugify(name) || randomId(6)).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    const id = rawId.slice(0, 40) || randomId(6);
    const role = body?.role === 'primary' ? 'primary' : 'backup';
    const priority = Math.max(1, Math.min(999, Math.round(num(body?.priority) ?? (role === 'primary' ? 10 : 20))));
    const token = 'diag_' + randomId(24);
    const worker = db.upsertDiagWorker({ id, name, role, priority, tokenHash: sha256(token), enabled: body?.enabled === false ? 0 : 1 });
    db.addEvent({ level: 'info', category: 'config', message: `保存 AI 诊断节点 ${worker.name} (${worker.role}, P${worker.priority})` });
    const install = buildInstallCommands(publicBase(req), worker, token);
    sendJson(res, 200, { ok: true, worker, token, install });
  });

  router.patch('/api/diag/workers/:id', async (req, res) => {
    if (req.user?.role !== 'admin') return sendError(res, 403, '需要管理员权限');
    const cur = db.getDiagWorker(req.params.id);
    if (!cur) return sendError(res, 404, '诊断节点不存在');
    const body = await readBody(req);
    const role = body?.role !== undefined ? (body.role === 'primary' ? 'primary' : 'backup') : cur.role;
    const priority = body?.priority !== undefined ? Math.max(1, Math.min(999, Math.round(num(body.priority) ?? cur.priority))) : cur.priority;
    const name = body?.name !== undefined ? String(body.name).trim().slice(0, 60) || cur.name : cur.name;
    const enabled = body?.enabled !== undefined ? (body.enabled ? 1 : 0) : cur.enabled;
    const worker = db.upsertDiagWorker({ id: cur.id, name, role, priority, enabled });
    sendJson(res, 200, { ok: true, worker });
  });

  router.post('/api/diag/workers/:id/rotate-token', async (req, res) => {
    if (req.user?.role !== 'admin') return sendError(res, 403, '需要管理员权限');
    const cur = db.getDiagWorker(req.params.id);
    if (!cur) return sendError(res, 404, '诊断节点不存在');
    const token = 'diag_' + randomId(24);
    const worker = db.upsertDiagWorker({ id: cur.id, name: cur.name, role: cur.role, priority: cur.priority, tokenHash: sha256(token), enabled: cur.enabled });
    const install = buildInstallCommands(publicBase(req), worker, token);
    sendJson(res, 200, { ok: true, worker, token, install });
  });

  router.delete('/api/diag/workers/:id', async (req, res) => {
    if (req.user?.role !== 'admin') return sendError(res, 403, '需要管理员权限');
    const n = db.deleteDiagWorker(req.params.id);
    if (!n) return sendError(res, 404, '诊断节点不存在');
    sendJson(res, 200, { ok: true });
  });
}
