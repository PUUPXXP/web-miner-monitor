import { sendJson, sendError, sendText, readBody } from './http.js';
import { installScript, installBatScript } from './bundle.js';
import { now, num, round, randomId } from '../shared/util.js';

export function registerRigRoutes(router, { db, bus, collector, S, coins, safeJson, contentDisposition, safeFilename, publicBase }) {
  // ───────── 矿机 ─────────
  router.get('/api/rigs', async (req, res) => {
    sendJson(res, 200, { rigs: collector.allRigs(), groups: db.groups() });
  });

  router.post('/api/rigs', async (req, res) => {
    const body = await readBody(req);
    const name = String(body?.name || '').trim();
    if (!name) return sendError(res, 400, '矿机名称不能为空');
    if (db.listRigs().some((r) => r.name.toLowerCase() === name.toLowerCase())) {
      return sendError(res, 409, '同名矿机已存在');
    }
    const rig = db.createRig({
      name: name.slice(0, 60),
      group: String(body?.group || '默认分组').slice(0, 40),
      coin: coins()[body?.coin] ? body.coin : 'XMR',
      note: String(body?.note || '').slice(0, 500),
    });
    if (body?.flightSheetId) {
      db.updateRig(rig.id, { flight_sheet_id: body.flightSheetId });
    }
    db.addEvent({ level: 'info', category: 'rig', rigId: rig.id, rigName: rig.name, message: '创建矿机' });
    sendJson(res, 201, { rig: collector.publicRig(db.rigById(rig.id)), token: rig.token });
  });

  router.get('/api/rigs/:id', async (req, res) => {
    const rig = collector.rigWithLive(req.params.id);
    if (!rig) return sendError(res, 404, '矿机不存在');
    const raw = db.rigById(req.params.id);
    const sheet = raw.flight_sheet_id ? db.getFlightSheet(raw.flight_sheet_id) : null;
    const secondarySheet = raw.secondary_flight_sheet_id ? db.getFlightSheet(raw.secondary_flight_sheet_id) : null;
    sendJson(res, 200, {
      rig,
      flightSheet: sheet ? { ...sheet, config: safeJson(sheet.config) } : null,
      secondaryFlightSheet: secondarySheet ? { ...secondarySheet, config: safeJson(secondarySheet.config) } : null,
      revisions: db.db.prepare(`SELECT a.slot,a.revision,a.confirmed_at,json_extract(h.snapshot,'$.name') AS name
        FROM sheet_receipts a JOIN sheet_history h USING(revision) WHERE a.rig_id=? ORDER BY a.confirmed_at DESC LIMIT 40`).all(raw.id),
      deliveries: db.db.prepare('SELECT slot,revision,sent_at FROM sheet_deliveries WHERE rig_id=?').all(raw.id),
      desired: {primary: db.sheetRevision(sheet),secondary: db.sheetRevision(secondarySheet)},
      commands: db.db.prepare('SELECT * FROM commands WHERE rig_id = ? ORDER BY created_at DESC LIMIT 20').all(req.params.id),
      events: db.listEvents({ rigId: req.params.id, limit: 30 }),
      alerts: db.db.prepare('SELECT * FROM alerts WHERE rig_id = ? ORDER BY created_at DESC LIMIT 20').all(req.params.id),
    });
  });

  router.post('/api/rigs/:id/rollback-sheet', async (req,res) => {
    const body = await readBody(req);
    const rig = db.rigById(req.params.id);
    const record = db.db.prepare(`SELECT h.snapshot FROM sheet_receipts a JOIN sheet_history h USING(revision)
      WHERE rig_id=? AND slot=? AND revision=?`).get(req.params.id,body?.slot || '',body?.revision || '');
    if (!rig || !record) return sendError(res,404,'找不到本机确认的配置');
    const sheet = db.tx(() => {
      const copy = db.saveFlightSheet({...JSON.parse(record.snapshot),isDefault:0});
      const secondary = body.slot==='secondary';
      db.updateRig(rig.id, secondary ? {secondary_coin:copy.coin,secondary_flight_sheet_id:copy.id} : {coin:copy.coin,flight_sheet_id:copy.id});
      db.addEvent({rigId:rig.id,category:'config',message:`回退到已确认的配置 ${body.revision.slice(0,10)}`});
      return copy;
    });
    collector.pushConfig(rig.id);
    sendJson(res,200,{sheetId:sheet.id,revision:db.sheetRevision(sheet)});
  });

  router.patch('/api/rigs/:id', async (req, res) => {
    const body = await readBody(req) || {};
    const rig = db.rigById(req.params.id);
    if (!rig) return sendError(res, 404, '矿机不存在');
    const patch = {};
    if (body.name !== undefined) {
      const name = String(body.name).trim().slice(0, 60);
      if (!name) return sendError(res, 400, '名称不能为空');
      if (db.listRigs().some((r) => r.id !== rig.id && r.name.toLowerCase() === name.toLowerCase())) {
        return sendError(res, 409, '同名矿机已存在');
      }
      patch.name = name;
    }
    if (body.group !== undefined) patch.group_name = String(body.group).slice(0, 40) || '默认分组';
    if (body.coin !== undefined) {
      if (!coins()[body.coin]) return sendError(res, 400, '不支持的币种');
      patch.coin = body.coin;
    }
    if (body.note !== undefined) patch.note = String(body.note).slice(0, 500);
    if (body.enabled !== undefined) patch.enabled = body.enabled ? 1 : 0;
    if (body.maintenance !== undefined) patch.maintenance = body.maintenance ? 1 : 0;
    if (body.basePowerW !== undefined) {
      if (body.basePowerW === null || body.basePowerW === '') patch.base_power_w = null;
      else {
        const bw = num(body.basePowerW);
        if (bw === null || bw < 0 || bw > 2000) return sendError(res, 400, '平台基础功耗偏移量应为 0~2000 W');
        patch.base_power_w = round(bw, 1);
      }
    }
    if (body.maxTempC !== undefined) {
      if (body.maxTempC === null || body.maxTempC === '') patch.max_temp_c = null;
      else {
        const mt = num(body.maxTempC);
        if (mt === null || mt < 40 || mt > 110) return sendError(res, 400, '温度上限保护应为 40~110 °C');
        patch.max_temp_c = round(mt, 1);
      }
    }
    if (body.flightSheetId !== undefined) {
      if (body.flightSheetId && !db.getFlightSheet(body.flightSheetId)) return sendError(res, 400, '飞行表不存在');
      patch.flight_sheet_id = body.flightSheetId || null;
      const sheet = body.flightSheetId ? db.getFlightSheet(body.flightSheetId) : null;
      if (sheet) patch.coin = sheet.coin;
    }
    if (body.secondaryFlightSheetId !== undefined) {
      const sheet = body.secondaryFlightSheetId ? db.getFlightSheet(body.secondaryFlightSheetId) : null;
      if (body.secondaryFlightSheetId && !sheet) return sendError(res, 400, '副飞行表不存在');
      if (sheet) {
        patch.secondary_flight_sheet_id = sheet.id;
        patch.secondary_coin = sheet.coin;
      } else {
        patch.secondary_flight_sheet_id = null;
        patch.secondary_coin = null;
        patch.secondary_hashrate = null;
        patch.secondary_miner_name = null;
        patch.secondary_miner_state = null;
        patch.secondary_pool_url = null;
      }
    }
    if (body.fingerprint !== undefined) {
      const fp = body.fingerprint ? String(body.fingerprint).slice(0, 64) : null;
      if (fp) {
        const clash = db.rigByFingerprint(fp);
        if (clash && clash.id !== rig.id) return sendError(res, 409, '该机器指纹已绑定到其他矿机');
        patch.fingerprint = fp;
      } else {
        patch.fingerprint = null;
      }
    }
    db.updateRig(rig.id, patch);
    if (['name', 'enabled', 'maintenance', 'flight_sheet_id', 'secondary_flight_sheet_id', 'coin'].some((k) => patch[k] !== undefined)) {
      collector.pushConfig(rig.id);
    }
    db.addEvent({ level: 'info', category: 'rig', rigId: rig.id, rigName: patch.name || rig.name, message: '更新矿机设置' });
    sendJson(res, 200, { rig: collector.publicRig(db.rigById(rig.id)) });
  });

  router.delete('/api/rigs/:id', async (req, res) => {
    const rig = db.rigById(req.params.id);
    if (!rig) return sendError(res, 404, '矿机不存在');
    collector.forgetRig(rig.id);
    db.deleteRig(rig.id);
    db.addEvent({ level: 'warn', category: 'rig', rigName: rig.name, message: '删除矿机' });
    bus.broadcast({ type: 'rig.removed', rigId: rig.id });
    sendJson(res, 200, { ok: true });
  });

  router.post('/api/rigs/:id/rotate-token', async (req, res) => {
    const rig = db.rigById(req.params.id);
    if (!rig) return sendError(res, 404, '矿机不存在');
    const token = 'rig_' + randomId(24);
    db.q.rotateToken.run(token, rig.id);
    db.addEvent({ level: 'warn', category: 'rig', rigId: rig.id, rigName: rig.name, message: '重置接入密钥' });
    sendJson(res, 200, { token });
  });

  const defaultSshPubKey = (req) => String(req.query?.sshPubKey || S().sshPubKey || process.env.MM_SSH_PUBKEY || '').trim();

  router.get('/api/rigs/:id/install', async (req, res) => {
    const rig = db.rigById(req.params.id);
    if (!rig) return sendError(res, 404, '矿机不存在');
    const base = publicBase(req);
    const fname = `install-${safeFilename(rig.name)}.ps1`;
    sendText(res, 200, installScript({ baseUrl: base, token: rig.token, rigId: rig.id, name: rig.name, sshPubKey: defaultSshPubKey(req), withBom: true }),
      'text/plain; charset=utf-8', { 'content-disposition': contentDisposition(fname) });
  });

  router.get('/api/rigs/:id/install.bat', async (req, res) => {
    const rig = db.rigById(req.params.id);
    if (!rig) return sendError(res, 404, '矿机不存在');
    const base = publicBase(req);
    const fname = `install-${safeFilename(rig.name)}.bat`;
    sendText(res, 200, installBatScript({ baseUrl: base, token: rig.token, rigId: rig.id, name: rig.name, sshPubKey: defaultSshPubKey(req) }),
      'text/plain; charset=utf-8', { 'content-disposition': contentDisposition(fname) });
  });

  /** 通用 Windows 安装脚本（无需先建矿机，首次运行自动注册） */
  router.get('/api/agent/install.ps1', async (req, res) => {
    if (req.user?.role !== 'admin') return sendError(res, 403, '需要管理员权限');
    if (!S().agentAutoRegister) return sendError(res, 403, '未开启新矿机接入');
    const { token: enrollmentToken } = db.issueRigEnrollment();
    const base = publicBase(req);
    sendText(res, 200, installScript({ baseUrl: base, enrollmentToken, sshPubKey: defaultSshPubKey(req), withBom: true }),
      'text/plain; charset=utf-8', { 'cache-control': 'no-store', 'content-disposition': contentDisposition('install-windows-agent.ps1') });
  });

  /** 通用 Windows 双击批处理安装器（免 ExecutionPolicy 限制，自动 UAC 提权防闪退） */
  router.get('/api/agent/install.bat', async (req, res) => {
    if (req.user?.role !== 'admin') return sendError(res, 403, '需要管理员权限');
    if (!S().agentAutoRegister) return sendError(res, 403, '未开启新矿机接入');
    const { token: enrollmentToken } = db.issueRigEnrollment();
    const base = publicBase(req);
    sendText(res, 200, installBatScript({ baseUrl: base, enrollmentToken, sshPubKey: defaultSshPubKey(req) }),
      'text/plain; charset=utf-8', { 'cache-control': 'no-store', 'content-disposition': contentDisposition('install-windows-agent.bat') });
  });

  // 批量操作
  router.post('/api/rigs/bulk', async (req, res) => {
    const body = await readBody(req);
    const ids = Array.isArray(body?.ids) ? body.ids : [];
    const action = String(body?.action || '');
    if (!ids.length) return sendError(res, 400, '请选择矿机');
    const patched = {
      group: body?.group, coin: body?.coin, flightSheetId: body?.flightSheetId,
      secondaryFlightSheetId: body?.secondaryFlightSheetId,
      enabled: body?.enabled, maintenance: body?.maintenance,
    };
    if (!['delete','patch'].includes(action)) return sendError(res,400,'无效批量操作');
    const notify = [];
    const result = db.tx(() => db.batch(body.requestId, 'rigs', body, () => {
      const results = [];
      let n = 0;
      for (const id of new Set(ids)) {
        const rig = db.rigById(id);
        if (!rig) { results.push({id,status:'missing'}); continue; }
        results.push({id,status:'ok'});
        if (action === 'delete') {
          notify.push(id);
          db.deleteRig(id);
          n++;
          continue;
        }
        if (action === 'patch') {
          const patch = {};
          if (patched.group !== undefined && patched.group !== null) patch.group_name = String(patched.group).slice(0, 40);
          if (patched.coin && coins()[patched.coin]) patch.coin = patched.coin;
          if (patched.enabled !== undefined && patched.enabled !== null) patch.enabled = patched.enabled ? 1 : 0;
          if (patched.maintenance !== undefined && patched.maintenance !== null) patch.maintenance = patched.maintenance ? 1 : 0;
          if (patched.flightSheetId && db.getFlightSheet(patched.flightSheetId)) {
            patch.flight_sheet_id = patched.flightSheetId;
            patch.coin = db.getFlightSheet(patched.flightSheetId).coin;
          }
          if (patched.secondaryFlightSheetId !== undefined) {
            const secSheet = patched.secondaryFlightSheetId ? db.getFlightSheet(patched.secondaryFlightSheetId) : null;
            if (secSheet) {
              patch.secondary_flight_sheet_id = secSheet.id;
              patch.secondary_coin = secSheet.coin;
            } else if (!patched.secondaryFlightSheetId) {
              patch.secondary_flight_sheet_id = null;
              patch.secondary_coin = null;
              patch.secondary_hashrate = null;
              patch.secondary_miner_name = null;
              patch.secondary_miner_state = null;
              patch.secondary_pool_url = null;
            }
          }
          db.updateRig(id, patch);
          notify.push(id);
          n++;
        }
      }
      db.addEvent({ level: 'info', category: 'rig', message: `批量操作 ${action}，影响 ${n} 台矿机` });
      return {ok:true,affected:n,results};
    }));
    for (const id of notify) {
      if (action === 'delete') {
        collector.forgetRig(id);
        bus.broadcast({type:'rig.removed',rigId:id});
      } else collector.pushConfig(id);
    }
    sendJson(res,200,result);
  });

  // 远程命令
  router.post('/api/rigs/:id/command', async (req, res) => {
    const rig = db.rigById(req.params.id);
    if (!rig) return sendError(res, 404, '矿机不存在');
    const body = await readBody(req);
    const type = String(body?.type || '');
    const allowed = ['start', 'stop', 'restart', 'reboot', 'shutdown', 'apply_oc', 'reset_oc', 'update_agent', 'update_miner', 'update_system', 'rollback_miner', 'sync_config', 'enable_ssh', 'run'];
    if (!allowed.includes(type)) return sendError(res, 400, '不支持的命令');
    if (type === 'run' && !body?.command) return sendError(res, 400, '缺少命令内容');
    const connected = collector.isConnected(rig.id);
    const id = db.addCommand(rig.id, type, body?.payload || (type === 'run' ? { command: body.command } : null));
    if (connected) {
      collector.sendTo(rig.id, { type: 'command', id, command: type, payload: body?.payload || (type === 'run' ? { command: body.command } : null) });
      db.addEvent({ level: 'info', category: 'command', rigId: rig.id, rigName: rig.name, message: `下发命令: ${commandLabel(type)}` });
    } else {
      db.addEvent({ level: 'info', category: 'command', rigId: rig.id, rigName: rig.name, message: `命令排队（矿机离线）: ${commandLabel(type)}` });
    }
    bus.broadcast({ type: 'command.sent', command: { id, rigId: rig.id, type, ts: now() } });
    sendJson(res, 200, { id, status: connected ? 'sent' : 'queued', connected });
  });

  router.post('/api/fleet/command', async (req, res) => {
    const body = await readBody(req);
    const type = String(body?.type || '');
    const allowed = ['sync_config', 'restart', 'start', 'stop', 'reboot'];
    if (!allowed.includes(type)) return sendError(res, 400, '不支持的命令');
    const ids = Array.isArray(body?.ids) && body.ids.length ? body.ids : db.listRigs().map((r) => r.id);
    const result = db.tx(() => db.batch(body.requestId, 'fleet', body, () => {
      const results = [...new Set(ids)].map(id => {
        if (!db.rigById(id)) return {id,ok:false,status:'missing'};
        return {id,ok:true,commandId:db.addCommand(id,type,null),status:'queued'};
      });
      const sent = results.filter(r=>r.ok).length;
      db.addEvent({level:'info',category:'command',message:`机群命令 ${commandLabel(type)} 已入队 ${sent} 台`});
      return {sent,results};
    }));
    sendJson(res,200,result);
  });

  router.get('/api/commands', async (req, res) => {
    sendJson(res, 200, { commands: db.recentCommands(Math.min(Number(req.query.limit) || 50, 200)) });
  });
}
function commandLabel(type) {
  return {
    start: '启动矿工', stop: '停止矿工', restart: '重启矿工', reboot: '重启矿机',
    shutdown: '关机', apply_oc: '应用超频', reset_oc: '恢复默认频率',
    update_agent: '更新采集端', update_miner: '升级挖矿程序', update_system: '升级系统组件',
    rollback_miner: '回滚矿工版本', sync_config: '同步配置', enable_ssh: '开启 SSH 服务', run: '执行自定义命令',
  }[type] || type;
}
