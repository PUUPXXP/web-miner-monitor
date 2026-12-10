import { isPlainObject, now, num } from '../shared/util.js';
import { readBody, sendError, sendJson } from './http.js';

export function registerBackupRoutes(router, { db, S, safeJson, mergeSettings, version }) {
  // 备份 / 恢复
  router.get('/api/backup', async (req, res) => {
    const payload = {
      version,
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
}
