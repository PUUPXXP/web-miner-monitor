import crypto from 'node:crypto';
import { resumeRollout } from './rollouts.js';
import { rigPlatform, downloadPath } from './updates.js';
import fs from 'node:fs';
import path from 'node:path';
import { sendJson, sendError, readBody } from './http.js';
import { now } from '../shared/util.js';
import { AGENT_VERSION } from '../shared/version.js';
import { readMultipart } from './multipart.js';

export function registerUpdateRoutes(router, { db, bus, collector, auth, updates, osImage, contentDisposition }) {
  // ───────── 在线升级中心 ─────────
  router.get('/api/updates', async (req, res) => {
    const platform = req.query.platform || null;
    const items = updates.scan({ refresh: req.query.refresh === '1' });
    sendJson(res, 200, {
      agentVersion: AGENT_VERSION,
      feed: updates.latest({ platform }).map((it) => updates.publicItem(it)),
      all: items.map((it) => ({
        kind: it.kind, id: it.id, version: it.version, platform: it.platform,
        size: it.size, sha256: it.sha256, notes: it.notes, mtime: it.mtime,
      })),
      status: updates.status({ rigs: db.listRigs() }),
      jobs: db.recentUpdateJobs(50),
    });
  });

  /** 采集端拉取可用升级（需矿机密钥；也支持管理员） */
  router.get('/api/updates/feed', async (req, res) => {
    const rig = auth.rigFor(req, new URL(req.url, 'http://x'));
    if (!rig && !req.user) return sendError(res, 401, '需要矿机密钥或管理员登录');
    const platform = req.query.platform || rigPlatform(rig);
    const installed = {};
    if (req.query.agent) installed.agent = String(req.query.agent);
    if (req.query.miners) {
      try {
        for (const [id, v] of Object.entries(JSON.parse(req.query.miners))) installed[`miner:${id}`] = v;
      } catch { /* ignore */ }
    }
    if (rig?.miner_versions) {
      try { for (const [id, v] of Object.entries(JSON.parse(rig.miner_versions))) installed[`miner:${id}`] = installed[`miner:${id}`] || v; } catch { /* ignore */ }
    }
    if (rig?.agent_version) installed.agent = installed.agent || rig.agent_version;
    sendJson(res, 200, { platform, installed, available: updates.feedFor({ platform, installed }) });
  });

  router.get('/api/updates/download/:kind/:id/:version', async (req, res) => {
    const it = updates.find(req.params.kind, req.params.id, req.params.version, req.query.platform);
    if (!it || (req.query.platform && req.query.platform !== it.platform)) return sendError(res, 404, '升级包不存在');
    await updates.ensureSha(it);
    const { file, size } = updates.streamArtifact(it);
    res.writeHead(200, {
      'content-type': 'application/gzip',
      'content-length': size,
      'content-disposition': contentDisposition(path.basename(file)),
      'x-checksum-sha256': it.sha256,
    });
    fs.createReadStream(file).pipe(res);
  });

  /** Windows CPU 硬件传感器中转（LibreHardwareMonitorLib.dll），供采集端读取 EPYC/Ryzen/Intel 温度 */
  router.get('/api/tools/lhm', async (req, res) => {
    const rig = req.rig || auth.rigFor(req, new URL(req.url, 'http://x'));
    if (!rig && !req.user) return sendError(res, 401, '需要矿机密钥或管理员登录');
    try {
      const { cached, item } = await updates.ensureLhmPackage();
      sendJson(res, 200, {
        id: item.id,
        version: item.version,
        size: item.size,
        sha256: item.sha256,
        cached,
        url: downloadPath(item),
      });
    } catch (e) {
      sendError(res, 502, e.message);
    }
  });

  /** 矿工中转缓存：若服务端尚未缓存该矿工，则自动通过 GitHub/国内镜像拉取并缓存后返回下载地址 */
  router.get('/api/miners/auto/:id', async (req, res) => {
    const rig = req.rig || auth.rigFor(req, new URL(req.url, 'http://x'));
    if (!rig && !req.user) return sendError(res, 401, '需要矿机密钥或管理员登录');
    const id = String(req.params.id || '');
    const platform = req.query.platform === 'linux' ? 'linux' : 'win32';
    try {
      const { cached, item } = await updates.ensureMinerPackage(id, platform);
      sendJson(res, 200, {
        id: item.id,
        version: item.version,
        platform: item.platform,
        size: item.size,
        sha256: item.sha256,
        cached,
        url: downloadPath(item),
      });
    } catch (e) {
      sendError(res, 502, e.message);
    }
  });

  // 控制台上传升级包（multipart 手工解析，零依赖）
  router.post('/api/updates/upload', async (req, res) => {
    const ctype = String(req.headers['content-type'] || '');
    if (!ctype.includes('multipart/form-data')) return sendError(res, 400, '需要 multipart/form-data');
    const parsed = await readMultipart(req, 512 * 1024 * 1024);
    const fields = parsed.fields || {};
    const file = (parsed.files || [])[0];
    if (!file) return sendError(res, 400, '缺少升级包文件');
    try {
      const saved = await updates.saveUpload({
        kind: fields.kind, id: fields.id, version: fields.version,
        platform: fields.platform || 'any', notes: fields.notes || '',
        minAgent: fields.minAgent || null,
        file: file.path, originalName: fields.archive || fields.filename || file.filename || file.name,
      });
      db.addEvent({ level: 'info', category: 'system', message: `上传升级包 ${saved.kind}/${saved.id}@${saved.version}（${saved.platform}）` });
      sendJson(res, 201, { package: saved });
    } catch (e) {
      sendError(res, 400, e.message);
    } finally {
      try { fs.unlinkSync(file.path); } catch { /* ignore */ }
    }
  });

  router.delete('/api/updates/:kind/:id/:version', async (req, res) => {
    const it = updates.find(req.params.kind, req.params.id, req.params.version, req.query.platform);
    if (!it || (req.query.platform && req.query.platform !== it.platform)) return sendError(res, 404, '升级包不存在');
    try {
      fs.rmSync(it.dir, { recursive: true, force: true });
      updates.scan({ refresh: true });
      db.addEvent({ level: 'warn', category: 'system', message: `删除升级包 ${it.kind}/${it.id}@${it.version}` });
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendError(res, 400, e.message);
    }
  });

  /** 下发升级：rigs 为空时对全部在线矿机 */
  router.post('/api/updates/push', async (req, res) => {
    const body = await readBody(req) || {};
    const kind = String(body.kind || '');
    const targetId = body.targetId ? String(body.targetId) : null;
    const version = body.version ? String(body.version) : null;
    if (!['agent', 'miner', 'system'].includes(kind)) return sendError(res, 400, '未知升级类型');
    const pilot = new Set(Array.isArray(body.pilotIds) ? body.pilotIds : []);
    const rigs = (Array.isArray(body.rigIds) && body.rigIds.length ? body.rigIds : db.listRigs().map((r) => r.id))
      .map((id) => db.rigById(id)).filter(Boolean).sort((a,b)=>Number(pilot.has(b.id))-Number(pilot.has(a.id)));
    const specs = [];
    const batchId = body.requestId || crypto.randomUUID();
    const batchSize = Number(body.batchSize ?? 0);
    const observe = Number(body.observeSec ?? 60);
    if (!Number.isInteger(batchSize) || batchSize < 0 || !Number.isInteger(observe) || observe < 1 || observe > 3600) return sendError(res, 400, '批次或观察时间无效');
    const jobs = [];
    const skipped = [];
    for (const rig of new Map(rigs.map(r => [r.id,r])).values()) {
      const platform = rigPlatform(rig);
      let pkg = updates.selectRelease({ kind, id: targetId, version, platform, artifactPlatform: body.platform });
      const bundleVersion = `builtin-${AGENT_VERSION}`;
      if (!pkg && !body.platform && kind === 'agent' && (!targetId || targetId === 'agent')
          && (!version || version === bundleVersion || version === AGENT_VERSION)) {
        pkg = {
          kind: 'agent',
          id: 'agent',
          version: bundleVersion,
          platform,
          size: osImage.builtinArtifact().size,
          notes: '服务器内置采集端包',
          entry: null,
          install: null,
          files: null,
          builtin: true,
          sha256: osImage.builtinArtifact().sha256,
        };
      }
      if (!pkg) {
        skipped.push({ rigId: rig.id, platform, reason: '没有匹配版本与平台的升级包' });
        continue;
      }
      const payload = {
        kind, id: pkg.id, version: pkg.version, platform: pkg.platform,
        sha256: pkg.builtin ? pkg.sha256 : await updates.ensureSha(pkg),
        url: pkg.builtin
          ? osImage.builtinArtifact().url
          : downloadPath(pkg),
        size: pkg.size, entry: pkg.entry, install: pkg.install, files: pkg.files, notes: pkg.notes,
      };
      const cmdType = kind === 'agent' ? 'update_agent' : kind === 'miner' ? 'update_miner' : 'update_system';
      specs.push({rig,pkg,payload,cmdType});
    }
    if (pilot.size && (!batchSize || [...pilot].some(id => !specs.some(s=>s.rig.id===id)))) return sendError(res,400,'试升设备必须是有兼容制品的目标矿机');
    const result = db.tx(() => db.batch(batchId, 'upgrade', body, () => {
      for (const [i, {rig,pkg,payload,cmdType}] of specs.entries()) {
        const wave = !batchSize ? 0 : !pilot.size ? Math.floor(i/batchSize)
          : i < pilot.size ? 0 : 1 + Math.floor((i-pilot.size)/batchSize);
        const jobId = db.addUpdateJob({rigId:rig.id,kind,targetId:pkg.id,fromVersion:kind==='agent'?rig.agent_version:null,toVersion:pkg.version});
        db.db.prepare('INSERT INTO job_artifacts VALUES(?,?)').run(jobId,payload.sha256);
        payload.jobId = jobId;
        const cmdId = db.addCommand(rig.id,cmdType,payload);
        if (batchSize) {
          db.db.prepare('INSERT INTO rollout_members VALUES(?,?,?,?,?,?,?,?,?,?)').run(batchId,wave,rig.id,jobId,cmdId,
            Number(rig.miner_state==='running'),observe*1000,wave ? null : now(),null,wave ? 'held':'active');
          if (wave) {
            db.db.prepare("UPDATE commands SET status='held' WHERE id=?").run(cmdId);
            db.updateJob(jobId,{status:'held',message:'等待前一批验证'});
          }
        }
        jobs.push({jobId,commandId:cmdId,rigId:rig.id,rigName:rig.name,version:pkg.version,kind,targetId:pkg.id,wave,sha256:payload.sha256});
      }
      db.addEvent({level:'info',category:'system',message:`创建升级批次 ${batchId}，共 ${jobs.length} 台`});
      return {batchId,jobs,queued:jobs.length,skipped};
    }));
    if (!result.jobs.length && result.skipped.length) return sendError(res,409,result.skipped[0].reason);
    sendJson(res,200,result);
  });

  router.post('/api/updates/batches/:id/resume', async (req,res) => {
    try { sendJson(res,200,db.tx(()=>resumeRollout(db,req.params.id))); }
    catch(e) { sendError(res,409,e.message); }
  });

  /** 采集端回传升级进度 */
  router.post('/api/updates/progress', async (req, res) => {
    const rig = auth.rigFor(req, new URL(req.url, 'http://x'));
    if (!rig) return sendError(res, 401, '矿机密钥无效');
    const body = await readBody(req) || {};
    const jobId = String(body.jobId || '');
    if (jobId) {
      const job = db.db.prepare('SELECT * FROM update_jobs WHERE id=? AND rig_id=?').get(jobId,rig.id);
      if (!job) return sendError(res,403,'无权更新该升级任务');
      if (['ok','error','timeout','held'].includes(job.status)) return sendJson(res,200,{ok:true});
      const changes = db.updateJob(jobId, {
        status: ['running', 'ok', 'error'].includes(body.status) ? body.status : 'running',
        progress: Math.max(job.progress, Math.min(100, Number(body.progress) || 0)),
        message: String(body.message || '').slice(0, 500),
        ...(body.status === 'ok' || body.status === 'error' ? { done_at: now() } : {}),
      }, rig.id);
      if (!changes) return sendError(res, 403, '无权更新该升级任务');
      bus.broadcast({ type: 'update.progress', job: { id: jobId, rigId: rig.id, ...body } });
    }
    sendJson(res, 200, { ok: true });
  });
}
