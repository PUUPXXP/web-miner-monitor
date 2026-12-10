import { clientIp, readBody, sendError, sendJson, sendText } from './http.js';
import { now } from '../shared/util.js';

const windowMs = 10 * 60_000;
const maxPerIp = 20;

export function registerEnrollmentRoutes(router, { db, bus, collector, auth, settings, publicBase }) {
  const hitsByIp = new Map();

  router.post('/api/rig-enrollments', (req, res) => {
    if (req.user?.role !== 'admin') return sendError(res, 403, '需要管理员权限');
    if (!settings().agentAutoRegister) return sendError(res, 403, '未开启新矿机接入');
    sendJson(res, 201, db.issueRigEnrollment());
  });

  router.delete('/api/rig-enrollments/:id', (req, res) => {
    if (req.user?.role !== 'admin') return sendError(res, 403, '需要管理员权限');
    sendJson(res, 200, { revoked: db.revokeRigEnrollment(req.params.id) });
  });

  router.get('/api/os/enrollment-conf', (req, res) => {
    if (req.user?.role !== 'admin') return sendError(res, 403, '需要管理员权限');
    if (!settings().agentAutoRegister) return sendError(res, 403, '未开启新矿机接入');
    const { token } = db.issueRigEnrollment();
    sendText(res, 200, `SERVER_URL=${publicBase(req)}\nENROLLMENT_TOKEN=${token}\n`,
      'text/plain; charset=utf-8', { 'cache-control': 'no-store', 'content-disposition': 'attachment; filename="rig.conf"' });
  });

  router.post('/api/agent/register', async (req, res) => {
    const caller = auth.rigFor(req, new URL(req.url, 'http://localhost'));
    const body = await readBody(req, 8192);
    const fingerprint = String(body?.fingerprint || '').trim();
    if (!fingerprint || fingerprint.length > 128) return sendError(res, 400, '机器指纹无效');
    const t = now();
    if (caller && caller.fingerprint === fingerprint) {
      return sendJson(res, 200, { rigId: caller.id, token: caller.token, name: caller.name, serverTime: t });
    }
    if (!settings().agentAutoRegister) return sendError(res, 403, '未开启新矿机接入');
    const ip = clientIp(req) || 'unknown';
    const hits = (hitsByIp.get(ip) || []).filter(ts => t - ts < windowMs);
    if (hits.length >= maxPerIp) return sendError(res, 429, '自动注册过于频繁，请稍后再试');
    hitsByIp.set(ip, [...hits, t]);
    if (hitsByIp.size > 1000) {
      for (const [key, records] of hitsByIp) if (t - records.at(-1) >= windowMs) hitsByIp.delete(key);
      if (hitsByIp.size > 1000) hitsByIp.delete(hitsByIp.keys().next().value);
    }
    const enrollmentToken = String(body?.enrollmentToken || '');
    if (!/^enroll_[A-Za-z0-9_-]{43}$/.test(enrollmentToken))
      return sendError(res, 403, '需要有效的一次性入网凭据');
    if (db.rigByFingerprint(fingerprint))
      return sendError(res, 409, '该机器指纹已注册，重装请使用专属安装脚本');

    const rig = db.tx(() => {
      if (!db.consumeRigEnrollment(enrollmentToken, t)) return null;
      const hostname = String(body?.hostname || '').trim().slice(0, 60) || '新矿机';
      const names = new Set(db.listRigs().map(r => r.name.toLowerCase()));
      let name = hostname;
      for (let suffix = 2; names.has(name.toLowerCase()); suffix++) name = hostname + '-' + suffix;
      const created = db.createRig({ name, group: '待分组', coin: 'XMR', fingerprint });
      if (['linux', 'win32'].includes(body.platform)) db.updateRig(created.id, { platform: body.platform });
      db.addEvent({ level: 'info', category: 'rig', rigId: created.id, rigName: name, message: '矿机使用一次性凭据入网' });
      return db.rigById(created.id);
    });
    if (!rig) return sendError(res, 403, '入网凭据无效、过期或已使用');
    bus.broadcast({ type: 'rig.created', rig: collector.publicRig(rig) });
    sendJson(res, 200, { rigId: rig.id, token: rig.token, name: rig.name, serverTime: t });
  });
}
