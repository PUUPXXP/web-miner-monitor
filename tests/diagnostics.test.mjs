import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { openDb } from '../server/db.js';
import { Auth } from '../server/auth.js';
import { EventBus } from '../server/events.js';
import { Collector } from '../server/collector.js';
import { History } from '../server/history.js';
import { createApi } from '../server/api.js';
import { DiagnosticsService, sanitizeText, sanitizeEvidence, sanitizePoolUrl } from '../server/diagnostics.js';
import { parseBmcSensors, parseBmcEvents } from '../agent/bmc.js';
import { parseExtendedSensors, mergeGpuHotspots } from '../agent/gpu.js';
import { readAmdSysfs, readVrmTemp } from '../agent/platform/linux.js';
import { parsePoolEndpoint, parsePingOutput, probeTcp } from '../agent/netprobe.js';
import { Watchdog } from '../agent/watchdog.js';
import { loadConfig, resolveWindowsCmd } from '../tools/diag-worker/diag-worker.mjs';
import { sha256 } from '../shared/util.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-diag-test-'));
}

test('loadConfig strips UTF-8 BOM written by PowerShell 5.1', () => {
  const tmp = makeTmpDir();
  try {
    const cfgPath = path.join(tmp, 'diag-worker.json');
    fs.writeFileSync(cfgPath, '\uFEFF' + JSON.stringify({
      serverUrl: 'https://yl2025.cn:32001/',
      workerId: 'sr201-02',
      token: 'diag_bom_test_token',
    }), 'utf8');
    const loaded = loadConfig(cfgPath);
    assert.equal(loaded.serverUrl, 'https://yl2025.cn:32001');
    assert.equal(loaded.workerId, 'sr201-02');
    assert.equal(loaded.token, 'diag_bom_test_token');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveWindowsCmd avoids .ps1 spawn EFTYPE by preferring .exe/.cmd or wrapping powershell', () => {
  const withCmd = resolveWindowsCmd('C:\\Users\\Administrator\\AppData\\Roaming\\npm\\doubao.ps1', {
    platform: 'win32',
    existsSync: (p) => p === 'C:\\Users\\Administrator\\AppData\\Roaming\\npm\\doubao.cmd',
  });
  assert.equal(withCmd.cmd, 'cmd.exe');
  assert.deepEqual(withCmd.prefixArgs, ['/d', '/c', 'C:\\Users\\Administrator\\AppData\\Roaming\\npm\\doubao.cmd']);

  const ps1Only = resolveWindowsCmd('C:\\Tools\\doubao.ps1', {
    platform: 'win32',
    existsSync: () => false,
  });
  assert.equal(ps1Only.cmd, 'powershell.exe');
  assert.deepEqual(ps1Only.prefixArgs, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\Tools\\doubao.ps1']);

  const withExe = resolveWindowsCmd('C:\\Tools\\doubao.ps1', {
    platform: 'win32',
    existsSync: (p) => p === 'C:\\Tools\\doubao.exe',
  });
  assert.equal(withExe.cmd, 'C:\\Tools\\doubao.exe');
  assert.deepEqual(withExe.prefixArgs, []);
});

test('sanitizeText & sanitizeEvidence thoroughly strip secrets, wallets and public IPs', () => {
  const xmrWallet = '48edfHu7V9Z84YzzMa6fUueoELZ9ZRXq9VetWzYGzKt52XU5xvqgzYnDK9URnRoJMk1j8nLwEVsaSWJ4fhdUyZijBGUicoD';
  const rigToken = 'rig_secretToken1234567890abcd';
  const diagToken = 'diag_secretDiagToken12345678';
  const text = `xmrig -o stratum+tcp://user:myPass99@pool.supportxmr.com:3333 -u ${xmrWallet} -p secretPass123 --token=${rigToken} Bearer ${diagToken} from 203.0.113.45 -> 127.0.0.1`;

  const clean = sanitizeText(text);
  assert.equal(clean.includes(xmrWallet), false, 'XMR wallet must be masked');
  assert.equal(clean.includes('secretPass123'), false, '-p secret must be redacted');
  assert.equal(clean.includes('myPass99'), false, 'URL password must be redacted');
  assert.equal(clean.includes(rigToken), false, 'rig token must be redacted');
  assert.equal(clean.includes(diagToken), false, 'diag token must be redacted');
  assert.equal(clean.includes('203.0.113.45'), false, 'non-loopback IPv4 must be masked');
  assert.equal(clean.includes('127.0.0.1'), true, 'loopback may stay');
  assert.equal(sanitizePoolUrl('stratum+ssl://alice:pwd@xmr.pool.org:443/path'), 'xmr.pool.org:443');

  const obj = sanitizeEvidence({
    poolUser: xmrWallet,
    poolPass: 'top-secret',
    poolUrl: 'stratum+tcp://u:pw@pool.test:3333',
    token: rigToken,
    logs: [text],
  });
  assert.equal(obj.poolUser, '[REDACTED]');
  assert.equal(obj.poolPass, '[REDACTED]');
  assert.equal(obj.token, '[REDACTED]');
  assert.equal(obj.poolUrl, 'pool.test:3333');
  assert.equal(obj.logs[0].includes(xmrWallet), false);
});

test('probe detects secondary GPU drop while primary XMR stays healthy, plus window rejected spike & watchdog loop', () => {
  const tmp = makeTmpDir();
  try {
    const db = openDb(tmp);
    const bus = new EventBus();
    const collector = new Collector(db, bus, null);
    let clock = 1_700_000_000_000;
    const diag = new DiagnosticsService({ db, bus, collector, nowFn: () => clock });

    const priSheet = db.saveFlightSheet({ name: 'XMR', coin: 'XMR', config: { miner: 'xmrig', poolUrl: 'pool.test:3333', poolUser: '48edfHu7V9Z84YzzMa6fUueoELZ9ZRXq9VetWzYGzKt52XU5xvqgzYnDK9URnRoJMk1j8nLwEVsaSWJ4fhdUyZijBGUicoD' } });
    const secSheet = db.saveFlightSheet({ name: 'PRL', coin: 'PRL', config: { miner: 'peakminer', poolUrl: 'prl.test:4444', poolUser: '0x1234567890abcdef1234567890abcdef12345678' } });
    const rig = db.createRig({ name: 'D1711-01', coin: 'XMR', flightSheetId: priSheet.id });
    db.updateRig(rig.id, {
      online: 1,
      last_seen: clock,
      miner_name: 'XMRig',
      miner_state: 'running',
      total_hashrate: 72000,
      accepted: 100000,
      rejected: 10,
      secondary_flight_sheet_id: secSheet.id,
      secondary_coin: 'PRL',
      secondary_miner_name: 'PeakMiner',
      secondary_miner_state: 'running',
      secondary_hashrate: 120_000_000,
      secondary_accepted: 5000,
      secondary_rejected: 2,
      watchdog_restarts: 1,
    });
    collector.live.set(rig.id, {
      online: true,
      gpus: [{ index: 0, name: 'RTX 4090', temp: 65, fan: 50, power: 250, hashrate: 120_000_000 }],
      system: { cpuTemp: 62 },
      miner: { state: 'running', hashrate: 72000 },
      secondaryMiner: { state: 'running', hashrate: 120_000_000 },
      logs: ['[xmr] accepted 1/0'],
      secondaryLogs: ['[peakminer] GPU0 ok'],
      watchdog: { state: 'ok', restarts: 1 },
    });

    // 建立 20 分钟健康基线
    for (let i = 0; i < 12; i++) {
      clock += 60_000;
      db.updateRig(rig.id, { last_seen: clock });
      diag.tick();
    }
    assert.equal(db.listDiagIncidents().filter((x) => x.scope !== 'network').length, 0);

    // 副矿工 GPU 算力突然归零并停机，主矿工 XMR 仍稳定；同时主矿工近 10 分钟拒绝份额突增（+5 accepted, +10 rejected），虽然历史总接受 100000
    db.updateRig(rig.id, {
      secondary_hashrate: 0,
      secondary_miner_state: 'stopped',
      accepted: 100005,
      rejected: 20,
      watchdog_restarts: 5,
    });
    collector.live.get(rig.id).secondaryMiner = { state: 'stopped', hashrate: 0, lastError: 'CUDA error: out of memory' };
    collector.live.get(rig.id).secondaryLogs = ['CUDA error: out of memory on GPU0', 'PeakMiner exited with code 1'];
    collector.live.get(rig.id).watchdog = { state: 'blocked', restarts: 5 };

    for (let i = 0; i < 6; i++) {
      clock += 60_000;
      db.updateRig(rig.id, { last_seen: clock });
      diag.tick();
    }

    const incidents = db.listDiagIncidents();
    const secInc = incidents.find((x) => x.scope === 'secondary');
    const priInc = incidents.find((x) => x.scope === 'primary');
    assert.ok(secInc, 'should create secondary incident');
    assert.ok(priInc, 'should create primary incident for rejected spike & watchdog loop');

    const secSnap = JSON.parse(secInc.snapshot_json);
    assert.equal(secSnap.primary.hashrate, 72000);
    assert.equal(secSnap.secondary.hashrate, 0);
    assert.ok(secSnap.secondary.logs.some((l) => l.includes('CUDA error')));
    const priSignals = JSON.parse(priInc.signals_json).map((s) => s.type);
    assert.ok(priSignals.includes('window_rejected_spike'));
    assert.ok(priSignals.includes('watchdog_loop'));

    // 再次 tick 应合并进已有活跃事件而非无限新建
    const countBefore = db.listDiagIncidents().length;
    clock += 60_000;
    diag.tick();
    assert.equal(db.listDiagIncidents().length, countBefore);

    db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('primary/backup worker scheduling, lease expiry failover, token isolation & full worker CLI --once e2e', async () => {
  const tmp = makeTmpDir();
  let server;
  try {
    const db = openDb(tmp);
    const bus = new EventBus();
    const collector = new Collector(db, bus, null);
    const history = new History(db);
    const auth = new Auth(db, { https: false });
    let clock = Date.now();
    const diagnostics = new DiagnosticsService({ db, bus, collector, history, nowFn: () => clock });
    const api = createApi({
      db, bus, collector, history, auth, diagnostics,
      appRoot: ROOT, dataDir: tmp, startedAt: clock,
    });

    server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const handled = await api.dispatch(req, res, url);
      if (!handled && !res.headersSent) { res.writeHead(404); res.end('not found'); }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 注册主/备两个诊断节点
    const tokPrimary = 'diag_primary_token_12345678';
    const tokBackup = 'diag_backup_token_87654321';
    db.upsertDiagWorker({ id: 'sr201-02', name: 'SR201-02 (主)', role: 'primary', priority: 10, tokenHash: sha256(tokPrimary), enabled: 1 });
    db.upsertDiagWorker({ id: 'sr201-04', name: 'SR201-04 (备)', role: 'backup', priority: 20, tokenHash: sha256(tokBackup), enabled: 1 });

    // 1. 权限隔离：diag_worker Token 绝对不能访问管理/控制接口
    for (const [method, p] of [['GET', '/api/rigs'], ['POST', '/api/rigs/abc/command'], ['POST', '/api/rigs/abc/ssh'], ['GET', '/api/settings']]) {
      const r = await fetch(`${baseUrl}${p}`, {
        method,
        headers: { authorization: `Bearer ${tokPrimary}`, 'x-diag-token': tokPrimary, 'content-type': 'application/json' },
        body: method === 'POST' ? '{}' : undefined,
      });
      assert.equal(r.status, 401, `${method} ${p} must reject diag token with 401`);
    }

    // 创建一个矿机事件
    const rig = db.createRig({ name: 'SR201-04', coin: 'XMR' });
    db.updateRig(rig.id, { online: 1, miner_name: 'XMRig', miner_state: 'stopped', watchdog_restarts: 12 });
    const inc = diagnostics.triggerManual(rig.id, 'primary', '测试事件');

    // 2. 主节点在线心跳后，备节点立即 claim 应退让 (primary_active)
    await fetch(`${baseUrl}/api/diag/worker/heartbeat`, {
      method: 'POST', headers: { authorization: `Bearer ${tokPrimary}`, 'content-type': 'application/json' }, body: '{}',
    });
    const backupWait = await (await fetch(`${baseUrl}/api/diag/worker/claim`, {
      method: 'POST', headers: { authorization: `Bearer ${tokBackup}`, 'content-type': 'application/json' }, body: '{}',
    })).json();
    assert.equal(backupWait.task, null);
    assert.equal(backupWait.reason, 'primary_active');

    // 3. 主节点领取后租约过期，备节点在主节点离线后接管
    const priClaim = await (await fetch(`${baseUrl}/api/diag/worker/claim`, {
      method: 'POST', headers: { authorization: `Bearer ${tokPrimary}`, 'content-type': 'application/json' }, body: '{}',
    })).json();
    assert.equal(priClaim.task.incidentId, inc.id);
    // 模拟时间前进 4 分钟（超过 180s 租约 & 90s 主节点在线窗）
    clock += 240_000;

    // 4. 用模拟 doubao 可执行脚本跑真实的 tools/diag-worker/diag-worker.mjs --once（由备节点领取并提交报告）
    const fakeDoubao = path.join(tmp, 'fake-doubao.mjs');
    fs.writeFileSync(fakeDoubao, `#!/usr/bin/env node
import fs from 'node:fs';
const input = fs.readFileSync(0, 'utf8');
if (!input.includes('SR201-04')) process.exit(2);
const inner = {
  affected_slot: 'primary',
  category: 'watchdog_loop',
  confidence: 'high',
  summary: '主矿工 XMRig 已停机且看门狗已重启 12 次',
  root_cause: '矿工进程反复退出，需要核查配置与矿池连接',
  evidence: ['miner_state=stopped', 'watchdogRestarts=12'],
  missing_data: ['缺少最近 50 行矿工控制台标准错误日志'],
  suggested_action: 'check_config',
  action_reason: '先排查配置与日志，不建议直接重启'
};
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: { type: 'text', content: JSON.stringify(inner) } }));
`, { mode: 0o755 });

    const workerCfg = path.join(tmp, 'worker.json');
    fs.writeFileSync(workerCfg, JSON.stringify({
      serverUrl: baseUrl,
      workerId: 'sr201-04',
      token: tokBackup,
      doubaoBin: fakeDoubao,
      sandboxDir: path.join(tmp, 'sandbox'),
    }));

    await new Promise((resolve, reject) => {
      execFile(process.execPath, [path.join(ROOT, 'tools', 'diag-worker', 'diag-worker.mjs'), '--config', workerCfg, '--once'], {
        timeout: 15_000,
      }, (err, stdout, stderr) => {
        if (err) return reject(new Error(`${err.message}\n${stdout}\n${stderr}`));
        resolve();
      });
    });

    const updatedInc = db.getDiagIncident(inc.id);
    assert.equal(updatedInc.status, 'analyzed');
    const reports = db.listDiagReportsForIncident(inc.id);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].worker_id, 'sr201-04');
    assert.equal(reports[0].affected_slot, 'primary');
    assert.equal(reports[0].category, 'watchdog_loop');

    // 5. 人工验收标注 & 回放重入队
    db.ensureAdmin('admin', 'secret1234');
    const login = auth.login('admin', 'secret1234', '127.0.0.1');
    const verdictRes = await fetch(`${baseUrl}/api/diag/reports/${reports[0].id}/verdict`, {
      method: 'POST',
      headers: { authorization: `Bearer ${login.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ verdict: 'accurate', note: '槽位与证据准确' }),
    });
    assert.equal(verdictRes.status, 200);
    const replayRes = await fetch(`${baseUrl}/api/diag/incidents/${inc.id}/replay`, {
      method: 'POST',
      headers: { authorization: `Bearer ${login.token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(replayRes.status, 200);
    assert.equal(db.getDiagIncident(inc.id).status, 'queued');
    assert.equal(db.diagMetricsSummary().verdicts.accurate, 1);

    db.close();
  } finally {
    server?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('extended sensors: parseExtendedSensors, mergeGpuHotspots, Linux sysfs VRM/hotspot & Diagnostics thermal_high', () => {
  // 1. Windows LHM JSON + 旧格式兜底
  const parsed = parseExtendedSensors(JSON.stringify({
    temp: 72.4,
    power: 95.8,
    vrmTemp: 103.5,
    vrmLabel: 'VR MOS',
    gpus: [{ name: 'NVIDIA GeForce RTX 4080 Laptop GPU', hotspotTemp: 106.2, memTemp: 96.0 }],
  }));
  assert.equal(parsed.temp, 72.4);
  assert.equal(parsed.power, 95.8);
  assert.equal(parsed.vrmTemp, 103.5);
  assert.equal(parsed.vrmLabel, 'VR MOS');
  assert.equal(parsed.gpuHotspots[0].hotspotTemp, 106.2);
  assert.equal(parsed.gpuHotspots[0].memTemp, 96);

  const legacy = parseExtendedSensors('68.5|88.2');
  assert.equal(legacy.temp, 68.5);
  assert.equal(legacy.power, 88.2);
  assert.equal(legacy.vrmTemp, null);

  // 2. mergeGpuHotspots 按名称匹配与多卡消费
  const merged = mergeGpuHotspots(
    [{ index: 0, name: 'NVIDIA GeForce RTX 4080 Laptop GPU', temp: 77 }],
    parsed.gpuHotspots,
  );
  assert.equal(merged[0].hotspotTemp, 106.2);
  assert.equal(merged[0].memTemp, 96);

  // 3. Linux sysfs AMD junction/mem & VRM hwmon
  const tmp = makeTmpDir();
  const prevSysRoot = process.env.MM_SYS_ROOT;
  try {
    process.env.MM_SYS_ROOT = tmp;
    const cardDev = path.join(tmp, 'class', 'drm', 'card0', 'device');
    const cardHwmon = path.join(cardDev, 'hwmon', 'hwmon0');
    fs.mkdirSync(cardHwmon, { recursive: true });
    fs.writeFileSync(path.join(cardDev, 'vendor'), '0x1002\n');
    fs.writeFileSync(path.join(cardDev, 'uevent'), 'PCI_SLOT_NAME=0000:03:00.0\n');
    fs.writeFileSync(path.join(cardHwmon, 'temp1_label'), 'edge\n');
    fs.writeFileSync(path.join(cardHwmon, 'temp1_input'), '68000\n');
    fs.writeFileSync(path.join(cardHwmon, 'temp2_label'), 'junction\n');
    fs.writeFileSync(path.join(cardHwmon, 'temp2_input'), '99000\n');
    fs.writeFileSync(path.join(cardHwmon, 'temp3_label'), 'mem\n');
    fs.writeFileSync(path.join(cardHwmon, 'temp3_input'), '92000\n');

    const vrmHwmon = path.join(tmp, 'class', 'hwmon', 'hwmon3');
    fs.mkdirSync(vrmHwmon, { recursive: true });
    fs.writeFileSync(path.join(vrmHwmon, 'name'), 'nct6798\n');
    fs.writeFileSync(path.join(vrmHwmon, 'temp4_label'), 'VRM MOS\n');
    fs.writeFileSync(path.join(vrmHwmon, 'temp4_input'), '101500\n');

    const cards = readAmdSysfs();
    assert.equal(cards.length, 1);
    assert.equal(cards[0].temp, 68);
    assert.equal(cards[0].hotspotTemp, 99);
    assert.equal(cards[0].memTemp, 92);

    const vrm = readVrmTemp();
    assert.equal(vrm.temp, 101.5);
    assert.equal(vrm.label, 'VRM MOS');
  } finally {
    if (prevSysRoot === undefined) delete process.env.MM_SYS_ROOT;
    else process.env.MM_SYS_ROOT = prevSysRoot;
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 4. Collector 透传 + DiagnosticsService 在核心仅 77°C 但热点 105°C / VRM 102°C 时触发 thermal_high
  const dbTmp = makeTmpDir();
  try {
    const db = openDb(dbTmp);
    const bus = new EventBus();
    const collector = new Collector(db, bus, null);
    let clock = 1_700_000_000_000;
    const diag = new DiagnosticsService({ db, bus, collector, nowFn: () => clock });
    const rig = db.createRig({ name: 'PUUPXXP', coin: 'PRL' });

    collector.handleHeartbeat(rig, {
      system: { os: 'Windows 10', cpu: 'i9-13900HX', cpuTemp: 78, vrmTemp: 102.3, vrmLabel: 'VR MOS' },
      gpus: [{ index: 0, name: 'NVIDIA GeForce RTX 4080 Laptop GPU', temp: 77, hotspotTemp: 105.4, memTemp: 94, power: 174, hashrate: 140e9 }],
      miner: { minerId: 'peakminer', name: 'PeakMiner', state: 'running', hashrate: 140e9 },
      watchdog: { state: 'ok', restarts: 0 },
    }, '127.0.0.1');

    const live = collector.live.get(rig.id);
    assert.equal(live.system.vrmTemp, 102.3);
    assert.equal(live.system.vrmLabel, 'VR MOS');
    assert.equal(live.gpus[0].hotspotTemp, 105.4);
    assert.equal(live.gpus[0].memTemp, 94);
    assert.equal(db.rigById(rig.id).temp_max, 78, '核心 temp_max 不得被热点(105.4)/VRM(102.3)覆盖');

    for (let i = 0; i < 3; i++) {
      clock += 60_000;
      db.updateRig(rig.id, { last_seen: clock });
      diag.tick();
    }
    const inc = db.listDiagIncidents().find((x) => x.scope === 'host');
    assert.ok(inc, 'should create thermal_high incident for hotspot/VRM');
    assert.ok(inc.title.includes('GPU 热点 105.4°C'));
    assert.ok(inc.title.includes('VRM 102.3°C'));
    const snap = JSON.parse(inc.snapshot_json);
    assert.equal(snap.system.vrmTemp, 102.3);
    assert.equal(snap.gpus[0].hotspotTemp, 105.4);

    db.close();
  } finally {
    fs.rmSync(dbTmp, { recursive: true, force: true });
  }
});

test('per-rig max_temp_c overrides flight sheet watchdog.maxTempC across API, collector configFor & agent Watchdog', async () => {
  const tmp = makeTmpDir();
  let server;
  try {
    const db = openDb(tmp);
    const bus = new EventBus();
    const collector = new Collector(db, bus, null);
    const history = new History(db);
    const auth = new Auth(db, { https: false });
    const api = createApi({ db, bus, collector, history, auth, appRoot: ROOT, dataDir: tmp, startedAt: Date.now() });

    server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (!(await api.dispatch(req, res, url)) && !res.headersSent) { res.writeHead(404); res.end('not found'); }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    db.ensureAdmin('admin', 'secret1234');
    const login = auth.login('admin', 'secret1234', '127.0.0.1');
    const sheet = db.saveFlightSheet({
      name: 'PRL 92C', coin: 'PRL',
      config: { miner: 'peakminer', poolUrl: 'pool.test:1200', poolUser: '0x1234567890abcdef1234567890abcdef12345678', watchdog: { enabled: true, maxTempC: 92 } },
    });
    const rig = db.createRig({ name: 'PUUPXXP', coin: 'PRL', flightSheetId: sheet.id });

    // 超范围应返回 400
    const badRes = await fetch(`${baseUrl}/api/rigs/${rig.id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${login.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ maxTempC: 150 }),
    });
    assert.equal(badRes.status, 400);

    // 设置单机温度上限 75°C：应写入 max_temp_c 并覆盖下发副本，但不改原飞行表
    const okRes = await fetch(`${baseUrl}/api/rigs/${rig.id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${login.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ maxTempC: 75 }),
    });
    assert.equal(okRes.status, 200);
    const updatedRig = db.rigById(rig.id);
    assert.equal(updatedRig.max_temp_c, 75);
    const cfg = collector.configFor(updatedRig);
    assert.equal(cfg.maxTempC, 75);
    assert.equal(cfg.flightSheet.config.watchdog.maxTempC, 75);
    assert.equal(JSON.parse(db.getFlightSheet(sheet.id).config).watchdog.maxTempC, 92, '原飞行表不得被修改');

    // Watchdog 应优先采用 maxTempOverrideC (75°C)，即使 profile 写 92°C 也会在 77°C 进入 hot
    let stopped = false;
    const wd = new Watchdog({ log: null, runner: { stop: async () => { stopped = true; }, restart: async () => ({ ok: true }) } });
    const wdRes = await wd.check({
      profile: { miner: 'peakminer', watchdog: { enabled: true, maxTempC: 92 } },
      minerState: 'running',
      stats: { hashrate: 1000 },
      tempMax: 77,
      deviceType: 'gpu',
      enabled: true,
      maxTempOverrideC: 75,
    });
    assert.equal(wd.state, 'hot');
    assert.equal(wdRes.action, null);
    assert.equal(stopped, false);

    // 清空 maxTempC 应恢复沿用飞行表 92°C
    const clrRes = await fetch(`${baseUrl}/api/rigs/${rig.id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${login.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ maxTempC: '' }),
    });
    assert.equal(clrRes.status, 200);
    const clrCfg = collector.configFor(db.rigById(rig.id));
    assert.equal(clrCfg.maxTempC, null);
    assert.equal(clrCfg.flightSheet.config.watchdog.maxTempC, 92);

    db.close();
  } finally {
    server?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('netprobe: parsePoolEndpoint, parsePingOutput (CN/EN/Linux), probeTcp & fleet network audit / loss probe', async () => {
  assert.deepEqual(parsePoolEndpoint('stratum+tcp://user:pass@pool.example.com:3333/xmr'), {
    host: 'pool.example.com', port: 3333, pool: 'pool.example.com:3333',
  });
  assert.deepEqual(parsePingOutput('数据包: 已发送 = 4，已接收 = 3，丢失 = 1 (25% 丢失)，最短 = 12ms，最长 = 18ms，平均 = 15ms'), {
    pingLossPct: 25, pingAvgMs: 15,
  });
  assert.deepEqual(parsePingOutput('Packets: Sent = 4, Received = 4, Lost = 0 (0% loss), Minimum = 10ms, Maximum = 14ms, Average = 12ms'), {
    pingLossPct: 0, pingAvgMs: 12,
  });
  assert.deepEqual(parsePingOutput('4 packets transmitted, 2 received, 50% packet loss, time 3005ms\nrtt min/avg/max/mdev = 21.0/24.5/28.0/3.5 ms'), {
    pingLossPct: 50, pingAvgMs: 24.5,
  });

  // 真实 TCP 监听探测：0% 丢包 + 未监听端口 100% 丢包
  const srv = net.createServer((s) => s.destroy());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const openPort = srv.address().port;
  const closedSrv = net.createServer();
  await new Promise((r) => closedSrv.listen(0, '127.0.0.1', r));
  const closedPort = closedSrv.address().port;
  await new Promise((r) => closedSrv.close(r));

  try {
    const okProbe = await probeTcp('127.0.0.1', openPort, { count: 3, timeoutMs: 800 });
    assert.equal(okProbe.tcpSent, 3);
    assert.equal(okProbe.tcpOk, 3);
    assert.equal(okProbe.tcpLossPct, 0);
    assert.ok(okProbe.tcpAvgMs >= 1);

    const failProbe = await probeTcp('127.0.0.1', closedPort, { count: 2, timeoutMs: 400 });
    assert.equal(failProbe.tcpLossPct, 100);
    assert.equal(failProbe.tcpOk, 0);
  } finally {
    await new Promise((r) => srv.close(r));
  }

  // 全网网络巡检匿名分组与高丢包单机探测
  const dbTmp = makeTmpDir();
  try {
    const db = openDb(dbTmp);
    const bus = new EventBus();
    const collector = new Collector(db, bus, null);
    let clock = 1_700_000_000_000;
    const diag = new DiagnosticsService({ db, bus, collector, nowFn: () => clock });
    const r1 = db.createRig({ name: 'SR201-01', coin: 'XMR' });
    const r2 = db.createRig({ name: 'D1711-03', coin: 'XMR' });

    collector.handleHeartbeat(r1, {
      gpus: [],
      miner: { minerId: 'xmrig', name: 'XMRig', state: 'running', pool: 'pool.supportxmr.com:3333', hashrate: 70000 },
      networkHealth: { primary: { pool: 'pool.supportxmr.com:3333', tcpLossPct: 0, tcpAvgMs: 32, tcpMaxMs: 40, pingLossPct: 0, pingAvgMs: 30 }, probedAt: clock },
    }, '110.52.186.52');
    collector.handleHeartbeat(r2, {
      gpus: [],
      miner: { minerId: 'xmrig', name: 'XMRig', state: 'running', pool: 'pool.supportxmr.com:3333', hashrate: 30000 },
      networkHealth: { primary: { pool: 'pool.supportxmr.com:3333', tcpLossPct: 50, tcpAvgMs: 280, tcpMaxMs: 600, pingLossPct: 25, pingAvgMs: 210 }, probedAt: clock },
    }, '110.52.186.52');

    // 持续 4 分钟丢包触发单机 pool_packet_loss
    for (let i = 0; i < 4; i++) {
      clock += 60_000;
      db.updateRig(r1.id, { last_seen: clock });
      db.updateRig(r2.id, { last_seen: clock });
      diag.tick();
    }
    const lossInc = db.listDiagIncidents().find((x) => x.rig_id === r2.id && x.scope === 'primary');
    assert.ok(lossInc, 'D1711-03 high packet loss should emit primary incident');
    assert.ok(lossInc.title.includes('丢包'));

    const auditInc = diag.runNetworkAudit({ manual: true });
    assert.equal(auditInc.scope, 'network');
    assert.equal(auditInc.rig_id, '__fleet__');
    assert.equal(auditInc.snapshot_json.includes('110.52.186.52'), false, '快照中严禁出现明文公网 IP');
    const snap = JSON.parse(auditInc.snapshot_json);
    assert.equal(snap.summary.totalRigs, 2);
    assert.equal(snap.summary.maxTcpLossPct, 50);
    assert.equal(snap.rigs[0].exitGroup, snap.rigs[1].exitGroup, '同出口 IP 应归入相同匿名分组');

    db.close();
  } finally {
    fs.rmSync(dbTmp, { recursive: true, force: true });
  }
});

test('BMC reads and SEL events reach the rig and AI evidence, with legacy power fallback', t => {
  const tmp = makeTmpDir();
  const db = openDb(tmp);
  const bus = new EventBus();
  t.after(() => { bus.close(); db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const collector = new Collector(db, bus);
  const diagnostics = new DiagnosticsService({ db, bus, collector });
  const rig = db.createRig({ name: 'BMC test' });
  db.updateRig(rig.id, { base_power_w: 40 });
  const sensors = parseBmcSensors([
    'System Power | 280.000 | Watts | ok | na | na | na | na | na | na',
    'FAN1 | 0.000 | RPM | cr | na | 400 | 600 | na | na | na',
    'PS1 Status | 0x01 | discrete | ns | na | na | na | na | na | na',
  ].join('\n'));
  const events = parseBmcEvents([
    '  63 | 12/09/2026 | 12:00:00 | Power Supply #0x42 | Failure detected | Asserted',
    '  64 | Pre-Init Time-stamp | OEM record | 000001',
  ].join('\n'));
  const t0 = Date.now();
  const hardware = {
    system: { cpuPower: 90 },
    gpus: [{ name: 'NVIDIA GeForce RTX 4090', power: 150 }],
  };
  function report(payload) {
    collector.ingest(rig.id, { ...hardware, ...payload });
    return collector.rigWithLive(rig.id);
  }
  const measured = report({
    system: { ...hardware.system, ipmiPower: 310 },
    bmc: { status: 'ok', sampledAt: t0, sensors, events },
  });
  assert.equal(measured.power_w, 310);
  assert.equal(measured.live.powerBreakdown.source, 'ipmi');
  assert.equal(measured.live.powerBreakdown.base, 0);
  assert.equal(measured.live.bmc.sensors.length, 3);
  assert.equal(measured.live.bmc.sensors[1].value, 0);
  assert.equal(measured.live.bmc.sensors[1].lowerCritical, 400);
  assert.equal(measured.live.bmc.sensors[2].raw, '0x01');
  const fallback = report({ bmc: { status: 'ok', sampledAt: t0 + 60_000, sensors, events } });
  assert.equal(fallback.power_w, 280);
  assert.equal(fallback.live.powerBreakdown.base, 40);
  assert.equal(report({ gpus: [] }).power_w, 130);
  assert.equal(report({ system: {} }).power_w, 190);
  assert.equal(report({ system: {}, gpus: [] }).power_w, null);
  const rows = db.listEvents({ category: 'bmc', rigId: rig.id });
  assert.equal(rows.length, 2);
  const snapshot = diagnostics.buildSnapshot(db.rigById(rig.id), 'host');
  assert.equal(snapshot.bmc.sensors[0].name, 'FAN1');
  assert.ok(snapshot.bmc.events.some(e => e.id === '63' && e.message.includes('Failure detected')));
  assert.ok(snapshot.bmc.events.some(e => e.date === 'Pre-Init Time-stamp'));
});
