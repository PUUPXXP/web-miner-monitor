import { sendJson, readBody, clientIp } from './http.js';
import { now } from '../shared/util.js';

export function registerAgentRoutes(router, { db, collector, safeJson }) {
  router.post('/api/agent/commands', async (req, res) => {
    // 独立的命令领取通道：采集端每次循环先拉命令，不受遥测采集耗时影响
    const rig = req.rig;
    const commands = db.claimCommands(rig.id).map((c) => ({
      id: c.id, type: c.type, payload: c.payload ? safeJson(c.payload) : null,
    }));
    sendJson(res, 200, { ok: true, commands, serverTime: now() });
  });
  router.post('/api/agent/heartbeat', async (req, res) => {
    const rig = req.rig;
    const body = await readBody(req, 4 * 1024 * 1024);
    const out = collector.handleHeartbeat(rig, body || {}, clientIp(req));
    sendJson(res, 200, { ok: true, ...out });
  });
  router.post('/api/agent/command-result', async (req, res) => {
    const rig = req.rig;
    const body = await readBody(req, 1024 * 1024);
    collector._commandResult(rig.id, body || {});
    sendJson(res, 200, { ok: true });
  });
  router.post('/api/agent/event', async (req, res) => {
    const rig = req.rig;
    const body = await readBody(req, 512 * 1024);
    db.addEvent({
      level: ['info', 'warn', 'error'].includes(body?.level) ? body.level : 'info',
      category: 'agent', rigId: rig.id, rigName: rig.name,
      message: String(body?.message || '').slice(0, 1000),
    });
    sendJson(res, 200, { ok: true });
  });
}
