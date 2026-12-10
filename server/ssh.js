import { execFile } from 'node:child_process';
import { readBody, sendError, sendJson } from './http.js';

const batchSize = 8;
let activeWorkers = 0;

function execute(id, command, tunnel) {
  const options = ['-nT', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
    '-oClearAllForwardings=yes', '-oForwardAgent=no', '-oConnectTimeout=6'];
  if (tunnel) options.push('-oHostName=127.0.0.1', '-p', String(tunnel.port),
    '-oHostKeyAlias=miner-' + id, '-oCheckHostIP=no', '-oProxyCommand=none',
    '-oProxyJump=none', '-oControlPath=none');
  if (process.env.MM_SSH_CONFIG) options.push('-F', process.env.MM_SSH_CONFIG);
  return new Promise(resolve => {
    execFile('ssh', [...options, '--', 'miner-' + id, command], {
      timeout: 20000, killSignal: 'SIGKILL', maxBuffer: 32768, windowsHide: true,
    }, (error, stdout, stderr) => {
      const exitCode = error ? (Number.isInteger(error.code) ? error.code : null) : 0;
      let status = 'ok';
      if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') status = 'output_limit';
      else if (error?.killed) status = 'timeout';
      else if (error?.code === 'ENOENT') status = 'client_missing';
      else if (error) status = 'failed';
      resolve({ id, status, exitCode, stdout, stderr });
    });
  });
}

export function registerSshRoutes(router, db, tunnels) {
  async function handle(req, res, single) {
    if (req.user?.role !== 'admin') return sendError(res, 403, '需要管理员权限');
    const body = await readBody(req, 32768);
    const command = body?.command;
    if (typeof command !== 'string' || !command.trim() || command.includes('\0') || Buffer.byteLength(command) > 4096)
      return sendError(res, 400, '请输入 1 至 4096 字节的 SSH 命令');
    const ids = single ? [req.params.id] : body.ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > batchSize ||
        ids.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)))
      return sendError(res, 400, '每批须指定 1 至 8 个有效矿机 ID');
    const targets = [...new Set(ids)];
    const workers = Math.min(targets.length, 8 - activeWorkers);
    if (!workers) return sendError(res, 429, 'SSH 连接已满，请稍后再试');
    activeWorkers += workers;
    try {
      const results = [];
      let cursor = 0;
      async function work() {
        while (cursor < targets.length && !res.destroyed) {
          const index = cursor++;
          const id = targets[index];
          const rig = db.rigById(id);
          if (!rig) {
            results[index] = { id, status: 'missing', exitCode: null, stdout: '', stderr: '矿机不存在' };
            continue;
          }
          db.addEvent({ category: 'ssh', rigId: id, rigName: rig.name, message: '管理员通过 SSH 执行命令' });
          let tunnel;
          try {
            tunnel = await tunnels?.open(id);
            results[index] = await execute(id, command, tunnel);
          } catch {
            results[index] = { id, status: 'failed', exitCode: null, stdout: '', stderr: '无法打开矿机 SSH 通道' };
          } finally {
            tunnel?.close();
          }
        }
      }
      await Promise.all(Array.from({ length: workers }, work));
      if (!res.destroyed) sendJson(res, single && results[0].status === 'missing' ? 404 : 200, { results });
    } finally {
      activeWorkers -= workers;
    }
  }
  router.get('/api/ssh/status', (req, res) => {
    if (req.user?.role !== 'admin') return sendError(res, 403, '需要管理员权限');
    sendJson(res, 200, { rigs: db.listRigs().map(({ id }) => ({ id, tunnelConnected: tunnels?.ready(id) ?? false })) });
  });
  router.post('/api/rigs/:id/ssh', (req, res) => handle(req, res, true));
  router.post('/api/fleet/ssh', (req, res) => handle(req, res, false));
}
