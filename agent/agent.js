#!/usr/bin/env node
import { maintainSshTunnel } from './sshTunnel.js';
// 矿机采集端：Windows / Linux 通用。采集 GPU/矿工状态并上报；执行远程命令；看门狗。
// Linux（MinerOS）下由 systemd 启动，配置在 /etc/mineros/agent.json。
// 使用方法见 docs/采集端使用说明.md 或运行 node agent/agent.js --check
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { num, now, sleep, sha256 } from '../shared/util.js';
import { readBmcTelemetry } from './bmc.js';
import { probeGpus, applyOc, readCpuSensors, readIpmiPower, isServerPlatform, mergeGpuHotspots } from './gpu.js';
import { probeMiningNetwork } from './netprobe.js';
import { collectSystem as collectSystemWin } from './sys.js';
import { collectSystem as collectSystemLinux } from './sys-linux.js';
import { MinerRunner, detectProcesses } from './miner.js';
import { Watchdog } from './watchdog.js';
import { Updater } from './updater.js';
import { loadPlatform, IS_LINUX, IS_WINDOWS } from './platform.js';
import { AGENT_VERSION } from '../shared/version.js';
import { MINERS, minerDeviceType } from '../shared/miners.js';

const VERSION = AGENT_VERSION;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const collectSystem = IS_LINUX ? collectSystemLinux : collectSystemWin;
const platform = await loadPlatform();

// ───────── 配置 ─────────
const args = process.argv.slice(2);
const argValue = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const hasFlag = (name) => args.includes(name);

const configPath = path.resolve(
  argValue('--config') ||
  process.env.MM_CONFIG ||
  (IS_LINUX ? '/etc/mineros/agent.json' : path.join(HERE, 'config.json')),
);
let config = {};
if (fs.existsSync(configPath)) {
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    console.error(`配置文件解析失败: ${e.message}`);
    process.exit(1);
  }
}
const defaultWinWorkDir = fs.existsSync(configPath) ? path.dirname(configPath) : ROOT;
config = {
  serverUrl: process.env.MM_SERVER || config.serverUrl || 'http://127.0.0.1:8787',
  token: process.env.MM_TOKEN || config.token || '',
  rigId: process.env.MM_RIG_ID || config.rigId || '',
  name: process.env.MM_RIG_NAME || config.name || os.hostname(),
  workDir: process.env.MM_WORK_DIR || config.workDir || (IS_LINUX ? '/var/lib/mineros' : defaultWinWorkDir),
  intervalSec: num(process.env.MM_INTERVAL || config.intervalSec) || 5,
  allowUpdate: config.allowUpdate === true,
  allowReboot: config.allowReboot !== false,
  allowRun: config.allowRun === true,
  autoDownloadMiner: config.autoDownloadMiner !== false,
  minerPath: config.minerPath || (IS_LINUX ? '/opt/mineros/miners' : ''),
  ...config,
};
config.serverUrl = String(config.serverUrl).replace(/\/+$/, '');

const LOG_DIR = path.join(config.workDir, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });
const logFile = path.join(LOG_DIR, 'agent.log');
function log(level, msg) {
  const line = `${new Date().toISOString()} [${level.toUpperCase()}] ${msg}`;
  if (!hasFlag('--quiet')) console.log(line);
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 5 * 1024 * 1024) fs.renameSync(logFile, logFile + '.1');
    fs.appendFileSync(logFile, line + '\n');
  } catch { /* ignore */ }
}
const logger = {
  info: (m) => log('info', m),
  warn: (m) => log('warn', m),
  error: (m) => log('error', m),
};

// ───────── 身份（机器指纹 / 本地状态）─────────
const stateFile = path.join(config.workDir, 'agent-state.json');
let state = {};
try { if (fs.existsSync(stateFile)) state = JSON.parse(fs.readFileSync(stateFile, 'utf8').replace(/^\uFEFF/, '')); } catch { state = {}; }
function saveState() {
  try { fs.writeFileSync(stateFile + '.new', JSON.stringify(state, null, 2), {mode:0o600}); fs.renameSync(stateFile + '.new', stateFile); } catch { /* ignore */ }
}
function fingerprint() {
  if (!state.fingerprint && config.fingerprint) { state.fingerprint = config.fingerprint; saveState(); }
  if (!state.fingerprint) {
    const seed = `${os.hostname()}|${os.platform()}|${os.arch()}|${crypto.randomBytes(8).toString('hex')}`;
    state.fingerprint = 'mm-' + sha256(seed).slice(0, 24);
    saveState();
  }
  return state.fingerprint;
}
if (config.token) state.token = config.token;
if (config.rigId) state.rigId = config.rigId;

// ───────── HTTP 客户端 ─────────
async function api(method, apiPath, body, timeout = 20_000, { gzip = false } = {}) {
  const headers = { accept: 'application/json' };
  let payload;
  let usedGzip = false;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    const raw = JSON.stringify(body);
    if (gzip && Buffer.byteLength(raw) > 512) {
      const gz = gzipSync(raw);
      if (gz.length < Buffer.byteLength(raw)) {
        headers['content-encoding'] = 'gzip';
        payload = gz;
        usedGzip = true;
      } else {
        payload = raw;
      }
    } else {
      payload = raw;
    }
  }
  if (state.token) headers['x-rig-token'] = state.token;
  const r = await fetch(config.serverUrl + apiPath, {
    method,
    headers,
    body: payload,
    signal: AbortSignal.timeout(timeout),
  });
  // 兼容旧版未支持 gzip 解压的服务端：自动回退为明文 JSON 重试一次
  if (usedGzip && (r.status === 400 || r.status === 415)) {
    return api(method, apiPath, body, timeout, { gzip: false });
  }
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { _raw: text.slice(0, 300) }; }
  if (!r.ok) {
    const err = new Error(json?.error || `HTTP ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return json;
}

async function register() {
  const info = await api('POST', '/api/agent/register', {
    fingerprint: fingerprint(),
    enrollmentToken: process.env.MM_ENROLLMENT_TOKEN || config.enrollmentToken || undefined,
    hostname: os.hostname(),
    version: VERSION,
    platform: os.platform(),
  });
  state.token = info.token;
  state.rigId = info.rigId;
  state.registeredName = info.name;
  if (typeof updater !== 'undefined' && updater) updater.token = state.token;
  saveState();
  logger.info(`自动注册成功：${info.name} (${info.rigId})`);
  return info;
}

// ───────── 采集端状态 ─────────
const ctx = {
  config: null,          // 服务器下发的配置
  profile: null,         // 解析后的矿工启动参数（主矿工）
  profileHash: null,
  secondaryProfile: null,      // 副矿工（双挖）启动参数
  secondaryProfileHash: null,
  gpuVendor: 'none',
  gpuCount: 0,
  gpuError: null,
  seq: 0,
  lastHeartbeatAt: 0,
  lastCommandIds: new Set(),
  manualStoppedSlots: new Set(), // 管理员手动 stop 的槽位，避免看门狗误判崩溃自动拉起
  lastSentHashes: { logs: null, secLogs: null, updates: null },
  lastFullSentAt: 0,
  fakeGpu: null,
};

let secondaryRunner;
const runner = new MinerRunner({
  workDir: config.workDir, log: logger, platform,
  getExcludedPids: () => [secondaryRunner?.proc?.pid, secondaryRunner?.external?.pid].filter(Boolean),
});
const watchdog = new Watchdog({ log: logger, runner });
// 双挖：副矿工使用独立的进程、日志与看门狗，并排除主矿工 PID 避免同矿工双挖误杀
secondaryRunner = new MinerRunner({
  workDir: config.workDir, log: logger, platform, logName: 'miner-secondary.log',
  getExcludedPids: () => [runner?.proc?.pid, runner?.external?.pid].filter(Boolean),
});
const secondaryWatchdog = new Watchdog({ log: logger, runner: secondaryRunner });
const updater = new Updater({
  config,
  log: logger,
  serverUrl: config.serverUrl,
  token: state.token,
  platform: IS_LINUX ? 'linux' : 'win32',
});

// 模拟 GPU（无显卡时用于测试完整链路）
if (hasFlag('--simulate')) {
  const n = Number(argValue('--gpus') || 2);
  ctx.fakeGpu = Array.from({ length: n }, (_, i) => ({
    index: i,
    name: `SIMULATED GPU ${i} (RTX 4080)`,
    vendor: 'nvidia',
    temp: 62 + i,
    fan: 55,
    util: 99,
    memUsed: 5200,
    memTotal: 12282,
    power: 180,
    clockCore: 2100,
    clockMem: 10500,
    pstate: 2,
    hashrate: null,
  }));
}

async function readGpus() {
  if (ctx.fakeGpu) {
    return { vendor: 'nvidia', gpus: ctx.fakeGpu.map((g) => ({ ...g, temp: 60 + Math.round(Math.random() * 6) })), procs: [] };
  }
  try {
    const r = await probeGpus();
    ctx.gpuVendor = r.vendor;
    ctx.gpuCount = Array.isArray(r.gpus) ? r.gpus.length : 0;
    ctx.gpuError = r.note || (r.vendor === 'none' ? '未检测到 GPU 监控接口（Linux 需安装 nvidia-smi / amdgpu）' : null);
    return r;
  } catch (e) {
    ctx.gpuError = `GPU 采集异常: ${e.message}`;
    logger.warn(ctx.gpuError);
    return { vendor: ctx.gpuVendor, gpus: [], procs: [] };
  }
}

/** 执行 shell（Windows: PowerShell；Linux: sh） */
async function runShell(command) {
  const { runCmd } = await import('./proc.js');
  if (IS_WINDOWS) return runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], { timeout: 120_000 });
  return runCmd('sh', ['-c', command], { timeout: 120_000 });
}

/** 恢复某张卡的默认频率 */
async function resetOcForGpu(i) {
  const { runCmd } = await import('./proc.js');
  if (IS_WINDOWS) {
    await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `nvidia-smi -i ${i} -rgc; nvidia-smi -i ${i} -rmc`], { timeout: 8000 });
  } else {
    await runCmd('nvidia-smi', ['-i', String(i), '-rgc'], { timeout: 8000 });
    await runCmd('nvidia-smi', ['-i', String(i), '-rmc'], { timeout: 8000 });
  }
}

function resolveProfile(serverCfg, sheet = serverCfg?.flightSheet, avoidPort = null) {
  if (!sheet?.config) return null;
  const rigName = serverCfg.name || config.name || os.hostname();
  let p = runner.resolveProfile(sheet, rigName);
  if (!p) return null;

  // 双挖端口冲突：副矿工与主矿工的默认 API 端口相同时自动 +1，并重新生成启动参数
  if (avoidPort != null && Number(p.apiPort) === Number(avoidPort)) {
    const nextPort = Number(avoidPort) + 1;
    logger.info(`副矿工 API 端口 ${p.apiPort} 与主矿工冲突，自动改用 ${nextPort}`);
    p = runner.resolveProfile({ ...sheet, config: { ...sheet.config, apiPort: nextPort } }, rigName);
    if (!p) return null;
  }

  // 1) 版本化布局优先：<minerPath>/<minerId>/current/<exe>
  const binName = path.basename(p.exe);
  if (!sheet.config.binPath) {
    const versioned = updater.resolveExe(p.miner, binName);
    if (versioned) {
      p.exe = versioned;
      p.version = updater.currentVersion(p.miner);
    }
  }
  // 2) 全局 minerPath 覆盖
  if (!sheet.config.binPath && config.minerPath && !p.version) {
    const candidate = path.join(config.minerPath, binName);
    if (fs.existsSync(candidate)) p.exe = candidate;
  }
  p.rigName = rigName;
  p.hasCustomBinPath = !!String(sheet.config.binPath || '').trim();
  return p;
}

const autoDownloadCooldown = new Map(); // minerId -> lastFailedAt
const autoDownloading = new Set();

/** 若矿工二进制不存在且未手动指定 binPath，优先通过服务器中转自动下载最新版 */
async function ensureMinerBinary(profile, { bypassCooldown = false } = {}) {
  if (!profile || !profile.exe || fs.existsSync(profile.exe)) return profile;
  if (profile.hasCustomBinPath || profile.miner === 'custom' || !config.autoDownloadMiner) return profile;
  if (autoDownloading.has(profile.miner)) return profile;
  const lastFail = autoDownloadCooldown.get(profile.miner) || 0;
  if (!bypassCooldown && now() - lastFail < 5 * 60_000) return profile;

  autoDownloading.add(profile.miner);
  try {
    logger.info(`未找到矿工 ${profile.miner}，正在从服务器中转自动下载最新版本...`);
    api('POST', '/api/agent/event', { level: 'info', message: `本地缺少矿工 ${profile.miner}，正在通过服务器中转自动下载...` }).catch(() => {});
    const r = await updater.ensureMiner(profile.miner, path.basename(profile.exe));
    if (r?.exe && fs.existsSync(r.exe)) {
      profile.exe = r.exe;
      profile.version = r.version;
      const via = r.source === 'server-relay' ? '服务器中转' : 'GitHub';
      logger.info(`矿工 ${profile.miner} v${r.version} 自动下载完成（${via}）：${r.exe}`);
      api('POST', '/api/agent/event', { level: 'info', message: `已通过${via}自动下载并安装 ${profile.miner} v${r.version}` }).catch(() => {});
    }
  } catch (e) {
    autoDownloadCooldown.set(profile.miner, now());
    logger.error(`自动下载矿工 ${profile.miner} 失败: ${e.message}`);
    api('POST', '/api/agent/event', { level: 'error', message: `自动下载矿工 ${profile.miner} 失败: ${e.message}` }).catch(() => {});
  } finally {
    autoDownloading.delete(profile.miner);
  }
  return profile;
}

/** 应用服务器下发的配置；主/副两个槽位独立比对哈希，改副表不中断主矿工 */
async function applyServerConfig(serverCfg, { force = false } = {}) {
  if (!serverCfg) return;
  ctx.config = serverCfg;

  // 主矿工（保持原有行为，单挖兼容）
  const nextProfile = resolveProfile(serverCfg);
  const nextHash = nextProfile ? sha256(JSON.stringify({ ...nextProfile, exe: nextProfile.exe })) : null;
  const changed = nextHash !== ctx.profileHash;
  ctx.profile = nextProfile;
  if (changed) {
    ctx.profileHash = nextHash;
    logger.info(`飞行表配置已更新：${nextProfile ? `${nextProfile.miner} @ ${nextProfile.poolUrl ?? ''}` : '（无）'}`);
  }

  // 副矿工（双挖）：独立哈希 + 独立启停；端口与主矿工冲突时自动 +1
  const nextSecondary = resolveProfile(serverCfg, serverCfg.secondaryFlightSheet, nextProfile?.apiPort ?? null);
  const nextSecondaryHash = nextSecondary ? sha256(JSON.stringify({ ...nextSecondary, exe: nextSecondary.exe })) : null;
  const secondaryChanged = nextSecondaryHash !== ctx.secondaryProfileHash;
  ctx.secondaryProfile = nextSecondary;
  if (secondaryChanged) {
    ctx.secondaryProfileHash = nextSecondaryHash;
    logger.info(`副飞行表配置已更新：${nextSecondary ? `${nextSecondary.miner} @ ${nextSecondary.poolUrl ?? ''}` : '（无）'}`);
  }

  const shouldRun = !!serverCfg.enabled && !serverCfg.maintenance;
  const mainOk = await applyMinerSlot({
    runner, profile: nextProfile, changed, shouldRun, force,
    label: '矿工', maintenance: serverCfg.maintenance, overclock: true,
  });
  const secondaryOk = await applyMinerSlot({
    runner: secondaryRunner, profile: nextSecondary, changed: secondaryChanged, shouldRun, force,
    label: '副矿工', maintenance: serverCfg.maintenance, overclock: false,
  });
  if (mainOk === false) ctx.profileHash = null;
  if (secondaryOk === false) ctx.secondaryProfileHash = null;
  ctx.applied = { primary: mainOk === false ? null : serverCfg.flightSheet?.revision,
    secondary: secondaryOk === false ? null : serverCfg.secondaryFlightSheet?.revision };
}

/** 单个挖矿槽位的启停/重启逻辑（主矿工与副矿工共用） */
async function applyMinerSlot({ runner, profile, changed, shouldRun, force, label, maintenance = false, overclock = false }) {
  if (!profile) {
    if (runner.state === 'running' || runner.state === 'starting') {
      logger.warn(`未分配飞行表，停止${label}`);
      await runner.stop();
    }
    return;
  }
  if (!shouldRun) {
    if (runner.state === 'running' || runner.state === 'starting') {
      logger.info(maintenance ? `矿机进入维护模式，停止${label}` : `矿机已禁用，停止${label}`);
      await runner.stop();
    }
    return;
  }
  if (!changed || profile.autoStart === false) return;
  await ensureMinerBinary(profile); // 副矿工同样支持服务器中转自动下载缺失矿工
  if (runner.state === 'running' || runner.state === 'starting' || force) {
    logger.info(`配置变化，重启${label}以生效`);
    try {
      await runner.stop();
      await sleep(1000);
      await runner.start(profile);
      if (overclock) await applyOverclock(profile);
    } catch (e) {
      logger.error(`应用${label}新配置失败: ${e.message}`);
      try { await api('POST', '/api/agent/event', { level: 'error', message: `应用${label}飞行表失败: ${e.message}` }); } catch { /* ignore */ }
      return false;
    }
  } else {
    try {
      await runner.start(profile);
      if (overclock) await applyOverclock(profile);
    } catch (e) {
      logger.error(`启动${label}失败: ${e.message}`);
      try { await api('POST', '/api/agent/event', { level: 'error', message: `启动${label}失败: ${e.message}` }); } catch { /* ignore */ }
      return false;
    }
  }
}

async function applyOverclock(profile) {
  const oc = profile?.oc;
  if (!oc || oc.enabled === false) return;
  const has = ['powerLimitW', 'coreClockOffset', 'memClockOffset', 'fanSpeed'].some((k) => oc[k] !== null && oc[k] !== undefined && oc[k] !== '');
  if (!has) return;
  if (ctx.gpuVendor === 'amd') {
    logger.warn('AMD 显卡不支持通过 nvidia-smi 设置超频，已跳过');
    return;
  }
  if (!ctx.fakeGpu && !ctx.gpuCount) await readGpus();
  const count = ctx.fakeGpu?.length || ctx.gpuCount || 1;
  for (let i = 0; i < Math.max(count, 1); i++) {
    const r = await applyOc({
      gpuIndex: i,
      powerLimitW: oc.powerLimitW,
      coreClockOffset: oc.coreClockOffset,
      memClockOffset: oc.memClockOffset,
      fanSpeed: oc.fanSpeed,
    });
    if (!r.ok) logger.warn(`GPU${i} 超频设置未完全成功: ${r.detail}`);
  }
}

// ───────── 命令执行 ─────────
async function execCommand(cmd) {
  const out = { id: cmd.id, type: cmd.type, ok: true, output: '' };
  // payload.slot：primary 只动主矿工，secondary 只动副矿工，缺省则主+副一起
  const slot = cmd.payload?.slot === 'primary' || cmd.payload?.slot === 'secondary' ? cmd.payload.slot : null;
  const slots = slot ? [slot] : ['primary', 'secondary'];
  const slotInfo = (s) => s === 'primary'
    ? { runner, profile: ctx.profile, label: '主矿工' }
    : { runner: secondaryRunner, profile: ctx.secondaryProfile, label: '副矿工' };
  try {
    switch (cmd.type) {
      case 'start': {
        if (slot && !slotInfo(slot).profile) throw new Error(slot === 'secondary' ? '尚未分配副飞行表' : '尚未分配飞行表');
        const parts = [];
        for (const s of slots) {
          const info = slotInfo(s);
          if (!info.profile) continue;
          ctx.manualStoppedSlots.delete(s);
          await ensureMinerBinary(info.profile, { bypassCooldown: true });
          const r = await info.runner.start(info.profile);
          parts.push(`${info.label}${r.already ? '已在运行' : `已启动 PID ${r.pid}`}`);
          if (s === 'primary') await applyOverclock(info.profile);
        }
        if (!parts.length) throw new Error('尚未分配飞行表');
        out.output = parts.join('；');
        break;
      }
      case 'stop': {
        const parts = [];
        for (const s of slots) {
          ctx.manualStoppedSlots.add(s);
          const r = s === 'primary' ? runner : secondaryRunner;
          const res = await r.stop();
          parts.push(`${s === 'primary' ? '主' : '副'}矿工已停止（结束 ${res.killed} 个进程）`);
        }
        out.output = parts.join('；');
        break;
      }
      case 'restart': {
        if (slot && !slotInfo(slot).profile) throw new Error(slot === 'secondary' ? '尚未分配副飞行表' : '尚未分配飞行表');
        const parts = [];
        for (const s of slots) {
          const info = slotInfo(s);
          if (!info.profile) continue;
          ctx.manualStoppedSlots.delete(s);
          await ensureMinerBinary(info.profile, { bypassCooldown: true });
          const r = await info.runner.restart(info.profile);
          parts.push(`${info.label}已重启 PID ${r.pid}`);
          if (s === 'primary') await applyOverclock(info.profile);
        }
        if (!parts.length) throw new Error('尚未分配飞行表');
        out.output = parts.join('；');
        break;
      }
      case 'sync_config': {
        const hb = await api('POST', '/api/agent/heartbeat', { hello: true, platform: process.platform, version: VERSION });
        await applyServerConfig(hb.config, { force: true });
        out.output = '配置已同步';
        break;
      }
      case 'apply_oc': {
        if (!ctx.profile) throw new Error('尚未分配飞行表');
        await applyOverclock(ctx.profile);
        out.output = '超频/功耗设置已应用（NVIDIA 需要管理员权限）';
        break;
      }
      case 'reset_oc': {
        const gpu = await readGpus();
        const indices = gpu.gpus.length ? gpu.gpus.map((g, idx) => g.index ?? idx) : [0];
        for (const i of indices) await resetOcForGpu(i);
        out.output = `已尝试恢复 ${indices.length} 张 GPU 的默认频率`;
        break;
      }
      case 'reboot': {
        if (!config.allowReboot) throw new Error('本机配置禁止远程重启');
        const r = await platform.reboot();
        out.output = r.message;
        break;
      }
      case 'shutdown': {
        if (!config.allowReboot) throw new Error('本机配置禁止远程关机');
        const r = await platform.shutdown();
        out.output = r.message;
        break;
      }
      case 'run': {
        if (!config.allowRun) throw new Error('本机配置禁止自定义命令');
        const command = String(cmd.payload?.command || '').slice(0, 2000);
        if (!command) throw new Error('命令为空');
        const r = await runShell(command);
        out.ok = r.ok;
        out.output = (r.stdout + (r.stderr ? '\n' + r.stderr : '')).slice(0, 3500);
        break;
      }
      case 'update_agent': {
        if (!config.allowUpdate) throw new Error('本机配置禁止远程在线升级');
        out.output = await selfUpdate(cmd.payload || null);
        break;
      }
      // ───────── 在线升级 ─────────
      case 'update_miner': {
        if (!config.allowUpdate) throw new Error('本机配置禁止远程在线升级');
        const pkg = cmd.payload || {};
        if (!pkg.url || !pkg.version) throw new Error('缺少升级包信息');
        const progress = makeProgress(pkg.jobId);
        const wasPrimary = (runner.state === 'running' || runner.state === 'starting') && (!pkg.id || ctx.profile?.miner === pkg.id);
        const wasSecondary = (secondaryRunner.state === 'running' || secondaryRunner.state === 'starting') && (!pkg.id || ctx.secondaryProfile?.miner === pkg.id);
        const r = await updater.installMiner(pkg, progress);
        out.output = `矿工 ${r.id} 已升级到 ${r.version}${r.previous ? `（原 ${r.previous}）` : ''}`;
        // 升级后同步刷新主/副槽位路径并重启受影响的矿工
        if (ctx.profile && ctx.profile.miner === r.id) {
          const nextExe = updater.resolveExe(ctx.profile.miner, path.basename(ctx.profile.exe));
          if (nextExe) ctx.profile = { ...ctx.profile, exe: nextExe, version: updater.currentVersion(ctx.profile.miner) };
        }
        if (ctx.secondaryProfile && ctx.secondaryProfile.miner === r.id) {
          const nextSecExe = updater.resolveExe(ctx.secondaryProfile.miner, path.basename(ctx.secondaryProfile.exe));
          if (nextSecExe) ctx.secondaryProfile = { ...ctx.secondaryProfile, exe: nextSecExe, version: updater.currentVersion(ctx.secondaryProfile.miner) };
        }
        const restarted = [];
        if (wasPrimary && ctx.profile) {
          await runner.restart(ctx.profile);
          await applyOverclock(ctx.profile);
          restarted.push('主矿工');
        }
        if (wasSecondary && ctx.secondaryProfile) {
          await secondaryRunner.restart(ctx.secondaryProfile);
          restarted.push('副矿工');
        }
        if (restarted.length) out.output += `，已重启${restarted.join('、')}`;
        break;
      }
      case 'rollback_miner': {
        if (!config.allowUpdate) throw new Error('本机配置禁止远程在线升级');
        const id = String(cmd.payload?.id || ctx.profile?.miner || ctx.secondaryProfile?.miner || '');
        if (!id) throw new Error('缺少矿工 id');
        const r = await updater.rollbackMiner(id);
        out.output = `矿工 ${id} 已回滚到 ${r.version}`;
        if (ctx.profile && ctx.profile.miner === id) {
          const exe = updater.resolveExe(id, path.basename(ctx.profile.exe));
          if (exe) ctx.profile = { ...ctx.profile, exe, version: r.version };
          if (runner.state === 'running' || runner.state === 'starting') await runner.restart(ctx.profile);
        }
        if (ctx.secondaryProfile && ctx.secondaryProfile.miner === id) {
          const exe = updater.resolveExe(id, path.basename(ctx.secondaryProfile.exe));
          if (exe) ctx.secondaryProfile = { ...ctx.secondaryProfile, exe, version: r.version };
          if (secondaryRunner.state === 'running' || secondaryRunner.state === 'starting') await secondaryRunner.restart(ctx.secondaryProfile);
        }
        break;
      }
      case 'update_system': {
        if (!config.allowUpdate) throw new Error('本机配置禁止远程在线升级');
        const pkg = cmd.payload || {};
        if (!pkg.url) throw new Error('缺少组件包信息');
        const progress = makeProgress(pkg.jobId);
        const r = await updater.installSystem(pkg, progress);
        if (r.skipped) throw new Error(r.message || '组件没有安装');
        state.systemVersions = { ...state.systemVersions, [r.id]:r.version };
        saveState();
        out.output = `组件 ${r.id} 已升级到 ${r.version}`;
        break;
      }
      case 'enable_ssh': {
        out.output = await enableWindowsSsh(cmd.payload?.pubKey || '');
        break;
      }
      case 'cleanup_legacy': {
        const r = await cleanupLegacyWindowsMiners({ force: true });
        out.output = r.message || '历史挖矿启动项清理完成';
        break;
      }
      default:
        throw new Error(`未知命令: ${cmd.type}`);
    }
  } catch (e) {
    out.ok = false;
    out.output = e.message;
    logger.error(`命令 ${cmd.type} 执行失败: ${e.message}`);
  }
  logger.info(`命令 ${cmd.type} -> ${out.ok ? 'OK' : 'FAIL'}: ${out.output.split('\n')[0].slice(0, 200)}`);
  // 升级类命令：上报最终状态，让控制台的升级记录闭环。
  // update_agent 例外：进程马上会被替换重启，由服务器在重连时判定成功。
  if (cmd.payload?.jobId) {
    if (cmd.type === 'update_agent') {
      api('POST', '/api/updates/progress', {
        jobId: cmd.payload.jobId,
        status: out.ok ? 'running' : 'error',
        progress: out.ok ? 90 : 0,
        message: out.ok ? '包已就绪，正在替换并重启采集端' : out.output.slice(0, 400),
      }).catch(() => { /* ignore */ });
    } else if (['update_miner', 'update_system'].includes(cmd.type)) {
      api('POST', '/api/updates/progress', {
        jobId: cmd.payload.jobId,
        status: out.ok ? 'ok' : 'error',
        progress: out.ok ? 100 : 0,
        message: out.output.slice(0, 400),
      }).catch(() => { /* ignore */ });
    }
  }
  return out;
}

/** Windows 一次性清理历史遗留的开机启动挖矿脚本、旧计划任务与残留进程（隔离备份不硬删） */
async function cleanupLegacyWindowsMiners({ force = false } = {}) {
  if (!IS_WINDOWS) return { skipped: true, message: '非 Windows 系统无需清理' };
  if (!force && state.legacyCleanupV1Done) return { skipped: true, message: '已完成过历史启动项清理' };
  try {
    const { runCmd } = await import('./proc.js');
    const psExe = fs.existsSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
      ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      : 'powershell.exe';
    const workDirEsc = String(config.workDir || '').replace(/'/g, "''");
    const minerPathEsc = String(config.minerPath || '').replace(/'/g, "''");
    const ps = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$workDir = '${workDirEsc}'`,
      `$minerPath = '${minerPathEsc}'`,
      `$agentPid = ${process.pid}`,
      "$ts = Get-Date -Format 'yyyyMMdd-HHmmss'",
      "$backupRoot = Join-Path $workDir 'backup\\legacy-startup'",
      "$backupDir = Join-Path $backupRoot $ts",
      "$usedBackup = ''",
      "$kw = '(?i)(xmrig|peakminer|srbminer|bzminer|onezerominer|wildrig|gminer|teamredminer|lolminer|t-rex|nbminer|phoenixminer|rigel|stratum\\+|pearlhash|rx/0|--coin\\s+pearl|moneroocean|supportxmr|kryptex|herominers|f2pool|luckypool|hashvault|c3pool)'",
      "$self = '(?i)(MinerMonitorAgent|ProgramData\\\\MinerMonitor|agent\\.js|minermon|legacy-startup)'",
      "$moved = New-Object System.Collections.ArrayList",
      "$disabledTasks = New-Object System.Collections.ArrayList",
      "$killed = New-Object System.Collections.ArrayList",
      "$dirs = @()",
      "$commonStartup = 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Startup'",
      "if (Test-Path $commonStartup) { $dirs += @{ Tag = 'common'; Path = $commonStartup } }",
      "Get-ChildItem 'C:\\Users' -Directory -ErrorAction SilentlyContinue | ForEach-Object {",
      "  if ($_.Name -notin @('Public','Default','Default User','All Users')) {",
      "    $p = Join-Path $_.FullName 'AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup'",
      "    if (Test-Path $p) { $dirs += @{ Tag = ('user_' + $_.Name); Path = $p } }",
      "  }",
      "}",
      "$wsh = $null",
      "try { $wsh = New-Object -ComObject WScript.Shell } catch {}",
      "foreach ($d in $dirs) {",
      "  Get-ChildItem -LiteralPath $d.Path -File -ErrorAction SilentlyContinue | ForEach-Object {",
      "    if ($_.Extension -notmatch '^\\.(bat|cmd|vbs|lnk|ps1)$') { return }",
      "    $txt = $_.Name",
      "    if ($_.Extension -ieq '.lnk') {",
      "      if ($wsh) {",
      "        try {",
      "          $sc = $wsh.CreateShortcut($_.FullName)",
      "          $txt = $txt + ' ' + $sc.TargetPath + ' ' + $sc.Arguments + ' ' + $sc.WorkingDirectory",
      "        } catch {}",
      "      }",
      "    } else {",
      "      try {",
      "        $raw = Get-Content -LiteralPath $_.FullName -Raw -ErrorAction SilentlyContinue",
      "        if ($raw) { if ($raw.Length -gt 32768) { $raw = $raw.Substring(0, 32768) }; $txt = $txt + ' ' + $raw }",
      "      } catch {}",
      "    }",
      "    if (($txt -match $kw) -and ($txt -notmatch $self)) {",
      "      if (-not (Test-Path $backupDir)) { New-Item -ItemType Directory -Force -Path $backupDir | Out-Null }",
      "      $usedBackup = $backupDir",
      "      $destName = $d.Tag + '__' + $_.Name",
      "      $destPath = Join-Path $backupDir $destName",
      "      $n = 1",
      "      while (Test-Path $destPath) { $destPath = Join-Path $backupDir ($d.Tag + '__' + $n + '_' + $_.Name); $n++ }",
      "      try {",
      "        Move-Item -LiteralPath $_.FullName -Destination $destPath -Force -ErrorAction Stop",
      "        [void]$moved.Add($d.Tag + '/' + $_.Name)",
      "      } catch {}",
      "    }",
      "  }",
      "}",
      "Get-ScheduledTask -ErrorAction SilentlyContinue | ForEach-Object {",
      "  if ($_.TaskName -match '^MinerMonitor') { return }",
      "  if ($_.TaskPath -like '\\Microsoft\\*') { return }",
      "  if ($_.State -eq 'Disabled') { return }",
      "  $actText = ''",
      "  foreach ($a in $_.Actions) { $actText += ' ' + $a.Execute + ' ' + $a.Arguments + ' ' + $a.WorkingDirectory }",
      "  $all = $_.TaskName + ' ' + $actText",
      "  if (($all -match $kw) -and ($all -notmatch $self)) {",
      "    try {",
      "      Disable-ScheduledTask -TaskName $_.TaskName -TaskPath $_.TaskPath -ErrorAction Stop | Out-Null",
      "      [void]$disabledTasks.Add($_.TaskName)",
      "    } catch {}",
      "  }",
      "}",
      "$minerBins = @('xmrig.exe','peakminer.exe','srbminer-multi.exe','bzminer.exe','onezerominer.exe','wildrig.exe','teamredminer.exe','lolminer.exe','t-rex.exe','nbminer.exe','phoenixminer.exe','rigel.exe')",
      "$normWork = if ($workDir) { $workDir.TrimEnd('\\').ToLower() } else { '' }",
      "$normMiner = if ($minerPath) { $minerPath.TrimEnd('\\').ToLower() } else { '' }",
      "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | ForEach-Object {",
      "  if ($_.ProcessId -eq $PID -or $_.ProcessId -eq $agentPid -or $_.ParentProcessId -eq $agentPid) { return }",
      "  $name = [string]$_.Name",
      "  $exe = [string]$_.ExecutablePath",
      "  $cmd = [string]$_.CommandLine",
      "  $exeLow = $exe.ToLower()",
      "  if ($normWork -and $exeLow.StartsWith($normWork)) { return }",
      "  if ($normMiner -and $exeLow.StartsWith($normMiner)) { return }",
      "  if (($exe -match $self) -or ($cmd -match $self)) { return }",
      "  $isLegacyMiner = $minerBins -contains $name.ToLower()",
      "  $isLegacyWrapper = ($name -match '^(?i)(cmd|powershell|wscript|cscript)\\.exe$') -and ($cmd -match $kw)",
      "  if ($isLegacyMiner -or $isLegacyWrapper) {",
      "    try {",
      "      Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop",
      "      [void]$killed.Add($name + '(PID ' + $_.ProcessId + ')')",
      "    } catch {}",
      "  }",
      "}",
      "$res = [ordered]@{ moved = @($moved); disabledTasks = @($disabledTasks); killed = @($killed); backupDir = $usedBackup }",
      "$res | ConvertTo-Json -Compress -Depth 3",
    ].join('\r\n');
    const r = await runCmd(psExe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { timeout: 60_000 });
    if (!r.ok) {
      logger.warn(`历史挖矿启动项清理执行失败: ${(r.stderr || r.error || '').slice(0, 300)}`);
      return { ok: false, message: `清理执行失败: ${(r.stderr || r.error || '').slice(0, 200)}` };
    }
    const lines = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean);
    const lastLine = lines[lines.length - 1] || '{}';
    let parsed = {};
    try { parsed = JSON.parse(lastLine); } catch { parsed = {}; }
    const toArr = (v) => (Array.isArray(v) ? v.filter(Boolean) : (v ? [v] : []));
    const moved = toArr(parsed.moved);
    const disabledTasks = toArr(parsed.disabledTasks);
    const killed = toArr(parsed.killed);
    const backupDir = parsed.backupDir || '';

    const parts = [];
    if (moved.length) parts.push(`隔离启动项 ${moved.length} 个（${moved.join(', ')}）`);
    if (disabledTasks.length) parts.push(`禁用旧计划任务 ${disabledTasks.length} 个（${disabledTasks.join(', ')}）`);
    if (killed.length) parts.push(`结束残留进程 ${killed.length} 个（${killed.join(', ')}）`);
    const summary = parts.length
      ? `历史挖矿残留清理完成：${parts.join('；')}${backupDir ? `；备份目录：${backupDir}` : ''}`
      : '历史挖矿残留扫描完成：未发现旧版挖矿启动项、计划任务或残留进程';

    state.legacyCleanupV1Done = true;
    state.legacyCleanupV1At = new Date().toISOString();
    state.legacyCleanupV1Summary = summary;
    saveState();
    logger.info(summary);
    api('POST', '/api/agent/event', { level: parts.length ? 'warn' : 'info', message: summary }).catch(() => {});
    return { ok: true, moved, disabledTasks, killed, backupDir, message: summary };
  } catch (e) {
    logger.warn(`历史挖矿启动项清理异常: ${e.message}`);
    return { ok: false, message: `清理异常: ${e.message}` };
  }
}

/** 远程开启 Windows OpenSSH Server 并可选注入管理员公钥 */
async function enableWindowsSsh(pubKey = '') {
  if (!IS_WINDOWS) return 'Linux/MinerOS 已内置 SSH 服务';
  const { runCmd } = await import('./proc.js');
  const cleanKey = String(pubKey || '').trim().replace(/[\r\n]+/g, '');
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
    '$svc = Get-Service -Name sshd -ErrorAction SilentlyContinue',
    'if (-not $svc) {',
    '  try {',
    "    Add-WindowsCapability -Online -Name 'OpenSSH.Server~~~~0.0.1.0' -ErrorAction Stop | Out-Null",
    '  } catch {',
    '    $sshZip = Join-Path $env:TEMP "OpenSSH-Win64.zip"',
    '    $sshDst = "C:\\Program Files\\OpenSSH"',
    '    $mirrors = @(',
    '      "https://ghfast.top/https://github.com/PowerShell/Win32-OpenSSH/releases/download/v9.8.1.0p1-Preview/OpenSSH-Win64.zip",',
    '      "https://ghproxy.net/https://github.com/PowerShell/Win32-OpenSSH/releases/download/v9.8.1.0p1-Preview/OpenSSH-Win64.zip"',
    '    )',
    '    $dlOk = $false',
    '    foreach ($u in $mirrors) {',
    '      try {',
    '        Invoke-WebRequest -Uri $u -OutFile $sshZip -UseBasicParsing -TimeoutSec 60',
    '        if ((Test-Path $sshZip) -and ((Get-Item $sshZip).Length -gt 500000)) { $dlOk = $true; break }',
    '      } catch {}',
    '    }',
    '    if (-not $dlOk) { throw "OpenSSH download failed via domestic mirrors" }',
    '    $sshTmp = Join-Path $env:TEMP "OpenSSH-extract"',
    '    Remove-Item -Recurse -Force $sshTmp -ErrorAction SilentlyContinue',
    '    Expand-Archive -Path $sshZip -DestinationPath $sshTmp -Force',
    '    New-Item -ItemType Directory -Force -Path $sshDst | Out-Null',
    '    $sub = Get-ChildItem $sshTmp | Where-Object { $_.PSIsContainer } | Select-Object -First 1',
    '    if ($sub) { Copy-Item -Path (Join-Path $sub.FullName "*") -Destination $sshDst -Recurse -Force }',
    '    else { Copy-Item -Path (Join-Path $sshTmp "*") -Destination $sshDst -Recurse -Force }',
    '    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $sshDst "install-sshd.ps1") | Out-Null',
    '    Remove-Item -Recurse -Force $sshTmp, $sshZip -ErrorAction SilentlyContinue',
    '  }',
    '  $svc = Get-Service -Name sshd -ErrorAction Stop',
    '}',
    "Set-Service -Name sshd -StartupType Automatic",
    "if ($svc.Status -ne 'Running') { Start-Service sshd }",
    "if (-not (Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue)) {",
    "  New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 | Out-Null",
    '}',
    `$key = '${cleanKey.replace(/'/g, "''")}'`,
    'if ($key) {',
    "  $sshDir = 'C:\\ProgramData\\ssh'",
    '  New-Item -ItemType Directory -Force -Path $sshDir | Out-Null',
    "  $ak = Join-Path $sshDir 'administrators_authorized_keys'",
    '  $existing = if (Test-Path $ak) { Get-Content -Path $ak -Raw -ErrorAction SilentlyContinue } else { "" }',
    '  if (-not $existing -or ($existing -notlike "*$key*")) {',
    '    $prefix = if ($existing -and -not $existing.EndsWith("`n")) { "`n" } else { "" }',
    '    [System.IO.File]::AppendAllText($ak, $prefix + $key + "`n", (New-Object System.Text.UTF8Encoding($false)))',
    '  }',
    '  icacls $ak /inheritance:r /grant "Administrators:F" /grant "SYSTEM:F" | Out-Null',
    '}',
    '$st = (Get-Service -Name sshd).Status',
    'Write-Output ("sshd=" + $st + "; keyAdded=" + ([bool]$key))',
  ].join('\r\n');
  const psExe = fs.existsSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    : 'powershell.exe';
  const r = await runCmd(psExe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { timeout: 180_000 });
  if (!r.ok) throw new Error(`开启 SSH 失败: ${(r.stderr || r.stdout || r.error || '').slice(0, 400)}`);
  return `Windows SSH 已就绪 (${(r.stdout || '').trim()})`;
}

/** 自更新：下载采集端包，替换后由独立任务拉起，失败自动回滚防止掉线 */
async function selfUpdate(pkg = null) {
  const progress = makeProgress(pkg?.jobId);
  if (!pkg?.url) pkg = { ...pkg, ...(await api('GET', '/api/os/manifest')).agentArtifact };
  if (!/^[a-f0-9]{64}$/i.test(pkg.sha256 || '')) throw new Error('采集端升级缺少制品摘要');
  const staged = await updater.stageAgentUpdate(
    pkg,
    progress,
  );
  const dir = config.workDir;

  if (IS_WINDOWS) {
    const script = path.join(dir, 'apply-update.ps1');
    const logOut = path.join(dir, 'logs', 'update.log');
    const nodeExePath = process.execPath;
    const psExe = fs.existsSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
      ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      : 'powershell.exe';
    // Pure ASCII + UTF-8 BOM: prevents Windows PowerShell 5.1 (GBK/CP936) parser errors
    const ps = [
      'param([switch]$InSameJob)',
      "$ErrorActionPreference = 'Continue'",
      `$dir = '${dir.replace(/'/g, "''")}'`,
      `$src = '${staged.src.replace(/'/g, "''")}'`,
      `$backup = '${(staged.backup || '').replace(/'/g, "''")}'`,
      `$staging = '${staged.staging.replace(/'/g, "''")}'`,
      `$logFile = '${logOut.replace(/'/g, "''")}'`,
      `$nodeExe = '${nodeExePath.replace(/'/g, "''")}'`,
      `$cfgPath = '${configPath.replace(/'/g, "''")}'`,
      `$oldPid = ${process.pid}`,
      'function Log($m) {',
      '  try { Add-Content -Path $logFile -Value ("$(Get-Date -Format o) " + $m) -Encoding UTF8 -ErrorAction SilentlyContinue } catch {}',
      '}',
      'function Find-AgentProc {',
      '  Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" -ErrorAction SilentlyContinue |',
      "    Where-Object { $_.ProcessId -ne $oldPid -and $_.CommandLine -match 'agent\\.js' }",
      '}',
      'function Start-Agent {',
      "  $t = Get-ScheduledTask -TaskName 'MinerMonitorAgent' -ErrorAction SilentlyContinue",
      '  if ($t) {',
      '    Log "Starting scheduled task MinerMonitorAgent"',
      "    Start-ScheduledTask -TaskName 'MinerMonitorAgent' -ErrorAction SilentlyContinue",
      '    Start-Sleep -Seconds 4',
      '    $p = Find-AgentProc',
      '    if ($p) { return $p }',
      '    Log "Scheduled task did not keep agent running, falling back to Start-Process"',
      '  }',
      '  if (-not (Test-Path $nodeExe)) {',
      '    $cmdNode = (Get-Command node -ErrorAction SilentlyContinue).Source',
      '    if ($cmdNode) { $nodeExe = $cmdNode }',
      "    elseif (Test-Path 'C:\\Program Files\\nodejs\\node.exe') { $nodeExe = 'C:\\Program Files\\nodejs\\node.exe' }",
      '  }',
      '  if (Test-Path $nodeExe) {',
      "    $agentEntry = Join-Path $dir 'agent\\agent.js'",
      '    $argLine = \'"\' + $agentEntry + \'" --config "\' + $cfgPath + \'"\'',
      '    $sp = Start-Process -FilePath $nodeExe -ArgumentList $argLine -WorkingDirectory $dir -WindowStyle Hidden -PassThru',
      '    Log ("Fallback Start-Process launched PID=" + $sp.Id)',
      '    Start-Sleep -Seconds 4',
      '    return Find-AgentProc',
      '  }',
      '  Log "ERROR: node.exe not found, cannot restart agent"',
      '  return $null',
      '}',
      'Log ("Start agent self-update oldPid=" + $oldPid + " InSameJob=" + $InSameJob)',
      'for ($i = 0; $i -lt 30; $i++) {',
      '  if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) { break }',
      '  if ($i -eq 10) {',
      '    Log ("Old process still alive after 5s, stopping PID=" + $oldPid)',
      '    Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue',
      '  }',
      '  Start-Sleep -Milliseconds 500',
      '}',
      '# Only stop the scheduled task when running outside its Job Object (avoids self-termination)',
      'if (-not $InSameJob) {',
      '  try {',
      "    $task = Get-ScheduledTask -TaskName 'MinerMonitorAgent' -ErrorAction SilentlyContinue",
      '    if ($task) {',
      "      Stop-ScheduledTask -TaskName 'MinerMonitorAgent' -ErrorAction SilentlyContinue",
      '      Start-Sleep -Milliseconds 800',
      '    }',
      '  } catch {}',
      '}',
      '$copied = $false',
      'for ($try = 1; $try -le 5; $try++) {',
      '  try {',
      "    New-Item -ItemType Directory -Force -Path (Join-Path $dir 'agent'), (Join-Path $dir 'shared') | Out-Null",
      "    Copy-Item -Recurse -Force (Join-Path $src 'agent\\*') (Join-Path $dir 'agent')",
      "    Copy-Item -Recurse -Force (Join-Path $src 'shared\\*') (Join-Path $dir 'shared')",
      "    $pkgFile = Join-Path $dir 'package.json'",
      '    if (-not (Test-Path $pkgFile)) {',
      '      [System.IO.File]::WriteAllText($pkgFile, \'{"name":"miner-monitor-agent","private":true,"type":"module"}\', (New-Object System.Text.UTF8Encoding($false)))',
      '    }',
      '    $copied = $true',
      '    break',
      '  } catch {',
      '    Log ("Copy attempt " + $try + " failed: " + $_.Exception.Message)',
      '    Start-Sleep -Seconds 1',
      '  }',
      '}',
      'if ($copied) {',
      '  Remove-Item -Recurse -Force $staging -ErrorAction SilentlyContinue',
      '  Log "Files replaced successfully"',
      '} else {',
      '  Log "ERROR: failed to replace files after 5 attempts"',
      '}',
      '$alive = Start-Agent',
      '# Stability check: confirm the new agent stays alive for another 4s',
      'if ($alive) {',
      '  Start-Sleep -Seconds 4',
      '  $alive = Find-AgentProc',
      '}',
      'if (-not $alive -and $backup -and (Test-Path (Join-Path $backup "agent"))) {',
      '  Log "ERROR: new agent failed stability check, rolling back from backup"',
      '  try {',
      "    Copy-Item -Recurse -Force (Join-Path $backup 'agent\\*') (Join-Path $dir 'agent')",
      "    if (Test-Path (Join-Path $backup 'shared')) { Copy-Item -Recurse -Force (Join-Path $backup 'shared\\*') (Join-Path $dir 'shared') }",
      '    $alive = Start-Agent',
      '    if ($alive) { Log ("Rollback succeeded, agent PID=" + ($alive | Select-Object -First 1 -ExpandProperty ProcessId)) }',
      '    else { Log "CRITICAL: rollback restart also failed" }',
      '  } catch {',
      '    Log ("CRITICAL: rollback exception: " + $_.Exception.Message)',
      '  }',
      '} elseif ($alive) {',
      '  Log ("Agent restarted and verified healthy PID=" + ($alive | Select-Object -First 1 -ExpandProperty ProcessId))',
      '} else {',
      '  Log "CRITICAL: agent failed to restart and no backup available"',
      '}',
      "Unregister-ScheduledTask -TaskName 'MinerMonitorAgentUpdater' -Confirm:$false -ErrorAction SilentlyContinue",
    ].join('\r\n') + '\r\n';

    fs.writeFileSync(script, '\uFEFF' + ps, 'utf8');

    // 3-tier launch to guarantee Job-Object isolation:
    // 1) One-shot Scheduled Task (MinerMonitorAgentUpdater) running in independent Session 0 Job Object
    // 2) WMI Win32_Process.Create under WmiPrvSE.exe
    // 3) Fallback detached spawn with -InSameJob (skips Stop-ScheduledTask to avoid self-kill)
    let launched = false;
    const { runCmd } = await import('./proc.js');
    try {
      const taskPs = [
        `$a = New-ScheduledTaskAction -Execute '${psExe.replace(/'/g, "''")}' -Argument '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${script.replace(/'/g, "''")}"' -WorkingDirectory '${dir.replace(/'/g, "''")}'`,
        "$p = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest",
        '$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10)',
        "Register-ScheduledTask -TaskName 'MinerMonitorAgentUpdater' -Action $a -Principal $p -Settings $s -Force | Out-Null",
        "Start-ScheduledTask -TaskName 'MinerMonitorAgentUpdater'",
      ].join('; ');
      const tr = await runCmd(psExe, ['-NoProfile', '-NonInteractive', '-Command', taskPs], { timeout: 15_000 });
      if (tr.ok) {
        launched = true;
        logger.info('已通过独立计划任务 MinerMonitorAgentUpdater 拉起 apply-update.ps1');
      } else {
        logger.warn(`计划任务拉起更新脚本失败，尝试 WMI: ${tr.stderr || tr.error}`);
      }
    } catch (e) {
      logger.warn(`计划任务拉起更新脚本异常，尝试 WMI: ${e.message}`);
    }
    if (!launched) {
      try {
        const cmdLine = `"${psExe}" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${script}"`;
        const wmiPs = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmdLine.replace(/'/g, "''")}' }; exit $r.ReturnValue`;
        const wr = await runCmd(psExe, ['-NoProfile', '-NonInteractive', '-Command', wmiPs], { timeout: 10_000 });
        if (wr.ok) {
          launched = true;
          logger.info('已通过 WMI 独立进程拉起 apply-update.ps1');
        } else {
          logger.warn(`WMI 拉起更新脚本失败，回退 detached spawn(-InSameJob): ${wr.stderr || wr.error}`);
        }
      } catch (e) {
        logger.warn(`WMI 拉起更新脚本异常，回退 detached spawn(-InSameJob): ${e.message}`);
      }
    }
    if (!launched) {
      const child = spawn(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script, '-InSameJob'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      launched = true;
      logger.warn('已通过 detached spawn(-InSameJob) 拉起 apply-update.ps1');
    }
    setTimeout(() => process.exit(0), 1500);
    return '采集端已下载，正在替换并重启';
  }

  const { runCmd } = await import('./proc.js');
  const launch = await runCmd('systemd-run', ['--collect', '--no-block', '/bin/sh',
    path.join(HERE, 'activate-linux.sh'), staged.src, config.installRoot || (config.osImage === 'MinerOS' ? '/opt/mineros' : ROOT), staged.version]);
  if (!launch.ok) throw new Error(launch.stderr || launch.error);
  return '采集端已校验，等待系统切换版本';
}

/** 升级进度上报（有 jobId 时） */
function makeProgress(jobId) {
  let last = -1;
  return (pct, msg) => {
    const p = Math.max(0, Math.min(100, Math.round(pct)));
    if (p === last) return;
    last = p;
    logger.info(`升级进度 ${p}%${msg ? ' · ' + msg : ''}`);
    if (!jobId) return;
    api('POST', '/api/updates/progress', { jobId, status: 'running', progress: p, message: msg || '' })
      .catch(() => { /* 进度上报失败不影响升级 */ });
  };
}

/** 向服务器查询可用升级（5 分钟缓存） */
let updateCache = { at: 0, list: [] };
async function refreshAvailableUpdates(minerVersions) {
  if (now() - updateCache.at < 5 * 60_000) return updateCache.list;
  try {
    const q = new URLSearchParams({
      platform: IS_LINUX ? 'linux' : 'win32',
      agent: VERSION,
      miners: JSON.stringify(minerVersions || {}),
    });
    const r = await api('GET', `/api/updates/feed?${q}`, undefined, 15_000);
    updateCache = { at: now(), list: Array.isArray(r?.available) ? r.available : [] };
  } catch {
    updateCache = { at: now(), list: [] };
  }
  return updateCache.list;
}

/** 操作系统描述（MinerOS 版本号） */
function osDescription() {
  try {
    const t = fs.readFileSync('/etc/mineros-release', 'utf8');
    const m = t.match(/MinerOS ([\d.]+)/);
    if (m) return `MinerOS ${m[1]}`;
  } catch { /* ignore */ }
  return IS_WINDOWS ? `Windows ${os.release()}` : `Linux ${os.release()}`;
}

// ───────── 心跳 ─────────
async function buildStats() {
  // 主/副矿工并行刷新，避免双挖时心跳耗时翻倍
  let [sys, gpu, refresh, secRefresh] = await Promise.all([
    collectSystem(), readGpus(), runner.refresh(), secondaryRunner.refresh(),
  ]);
  // 首次启动时给矿工一点时间初始化（API 就绪），避免第一次上报算力为空
  if (runner.proc && !runner.statsReady && (runner.state === 'starting' || runner.state === 'running')) {
    const wait = hasFlag('--once') ? 8_000 : 6_000;
    refresh = (await runner.waitReady(wait)) || refresh;
    if (num(refresh.stats?.hashrate) !== null) runner.statsReady = true;
  }
  const profile = ctx.profile;
  const secProfile = ctx.secondaryProfile;
  const stats = refresh.stats || {};
  const secStats = secRefresh.stats || {};
  const minerState = refresh.state;
  const secMinerState = secRefresh.state;
  const hash = num(stats.hashrate) ?? null;
  const secHash = num(secStats.hashrate) ?? null;

  const tempMax = gpu.gpus.map((g) => num(g.temp)).filter((v) => v !== null);
  const highestGpuTemp = tempMax.length ? Math.max(...tempMax) : null;
  const isServer = isServerPlatform(sys.cpu, sys.os);
  const bmcEnabled = config.bmcEnabled ?? isServer;
  const bmc = readBmcTelemetry({ workDir: config.workDir, enabled: bmcEnabled });
  const [cpuSensors, ipmiPower, networkHealth] = await Promise.all([
    readCpuSensors({ workDir: config.workDir, serverUrl: config.serverUrl, token: state.token, log: logger }).catch(() => ({ temp: null, power: null, vrmTemp: null, vrmLabel: null, gpuHotspots: [] })),
    readIpmiPower({ isServer: bmcEnabled, workDir: config.workDir }).catch(() => null),
    probeMiningNetwork({ primaryPool: profile?.poolUrl, secondaryPool: secProfile?.poolUrl }).catch(() => null),
  ]);
  // 一些 BMC 只通过 SDR 提供明确标记的整机读数。
  const chassisPower = bmc?.sensors.find(s => /^(?:system power|total system power|chassis power|pwr consumption)$/i.test(s.name)
    && /^(?:w|watts?)$/i.test(s.unit) && s.value > 0 && s.value <= 10000);
  const cpuTemp = cpuSensors?.temp ?? null;
  const cpuPower = cpuSensors?.power ?? null;
  const vrmTemp = cpuSensors?.vrmTemp ?? null;
  const vrmLabel = cpuSensors?.vrmLabel ?? null;
  const gpusWithHotspot = mergeGpuHotspots(gpu.gpus, cpuSensors?.gpuHotspots || []);

  // 看门狗：解耦主/副槽位，严格按挖矿币种与设备类型（CPU 90°C / GPU 92°C）绑定对应温度
  const primaryDev = minerDeviceType(profile);
  const secDev = minerDeviceType(secProfile);
  const rigMaxTemp = num(ctx.config?.maxTempC);
  const [wdResult, secWdResult] = await Promise.all([
    watchdog.check({
      profile,
      minerState,
      stats: { hashrate: hash },
      tempMax: primaryDev === 'cpu' ? cpuTemp : highestGpuTemp,
      deviceType: primaryDev,
      maxTempOverrideC: rigMaxTemp,
      enabled: !!(ctx.config?.enabled && !ctx.config?.maintenance && profile && !ctx.manualStoppedSlots.has('primary')),
    }),
    secondaryWatchdog.check({
      profile: secProfile,
      minerState: secMinerState,
      stats: { hashrate: secHash },
      tempMax: secDev === 'cpu' ? cpuTemp : highestGpuTemp,
      deviceType: secDev,
      maxTempOverrideC: rigMaxTemp,
      enabled: !!(secProfile && ctx.config?.enabled && !ctx.config?.maintenance && !ctx.manualStoppedSlots.has('secondary')),
    }),
  ]);
  for (const r of [wdResult, secWdResult]) {
    if (r.action === 'stopped-hot') {
      try { await api('POST', '/api/agent/event', { level: 'warn', message: `过热保护：${r.detail}` }); } catch { /* ignore */ }
    }
  }

  const shouldRun = !!(ctx.config?.enabled && !ctx.config?.maintenance && profile);
  let miner = {
    minerId: profile?.miner || '',
    name: profile ? (MINERS[profile.miner]?.name || profile.miner) : '',
    state: !shouldRun ? (ctx.config?.maintenance ? 'stopped' : 'stopped') : minerState,
    algo: profile?.algo || '',
    pool: profile?.poolUrl || '',
    walletHint: profile?.poolUser ? String(profile.poolUser).slice(0, 8) + '…' : '',
    hashrate: hash,
    hashrate10s: num(stats.hashrate10s),
    hashrate1m: num(stats.hashrate1m),
    hashrate15m: num(stats.hashrate15m),
    accepted: num(stats.accepted),
    rejected: num(stats.rejected),
    uptimeSec: num(stats.uptimeSec) ?? (runner.startedAt ? Math.round((now() - runner.startedAt) / 1000) : null),
    pid: refresh.pid,
    lastError: runner.lastError || stats.lastError || null,
    version: profile?.version || runner.profile?.version || null,
    minerVersions: updater.installedVersions(),
    gpus: stats.gpus || null,
    perGpuDetail: stats.perGpuDetail || null,
  };
  if (!shouldRun) miner = { ...miner, hashrate: 0, hashrate10s: 0, hashrate1m: 0, hashrate15m: 0 };

  // 副矿工（双挖）：未配置副飞行表时上报 null，单挖矿机完全不受影响
  let secondaryMiner = null;
  if (secProfile) {
    const secShouldRun = !!(ctx.config?.enabled && !ctx.config?.maintenance);
    secondaryMiner = {
      minerId: secProfile.miner || '',
      name: secProfile.miner ? (MINERS[secProfile.miner]?.name || secProfile.miner) : '',
      coin: secProfile.coin || '',
      state: secShouldRun ? secMinerState : 'stopped',
      algo: secProfile.algo || '',
      pool: secProfile.poolUrl || '',
      walletHint: secProfile.poolUser ? String(secProfile.poolUser).slice(0, 8) + '…' : '',
      hashrate: secHash,
      hashrate10s: num(secStats.hashrate10s),
      hashrate1m: num(secStats.hashrate1m),
      hashrate15m: num(secStats.hashrate15m),
      accepted: num(secStats.accepted),
      rejected: num(secStats.rejected),
      uptimeSec: num(secStats.uptimeSec) ?? (secondaryRunner.startedAt ? Math.round((now() - secondaryRunner.startedAt) / 1000) : null),
      pid: secRefresh.pid,
      lastError: secondaryRunner.lastError || secStats.lastError || null,
      version: secProfile.version || secondaryRunner.profile?.version || null,
      minerVersions: updater.installedVersions(),
      gpus: secStats.gpus || null,
      perGpuDetail: secStats.perGpuDetail || null,
    };
    if (!secShouldRun) secondaryMiner = { ...secondaryMiner, hashrate: 0, hashrate10s: 0, hashrate1m: 0, hashrate15m: 0 };
  }

  // 可用升级（带 5 分钟缓存，避免每次心跳都请求）
  const available = await refreshAvailableUpdates(miner.minerVersions);
  const logs = runner.logs || [];
  const secLogs = secondaryRunner.logs || [];
  const forceFull = !ctx.lastFullSentAt || (now() - ctx.lastFullSentAt > 5 * 60_000);
  const logsHash = sha256(JSON.stringify(logs));
  const secLogsHash = sha256(JSON.stringify(secLogs));
  const updatesHash = sha256(JSON.stringify(available));
  const bmcHash = sha256(JSON.stringify(bmc));

  const payload = {
    type: 'stats',
    seq: ++ctx.seq,
    agent: { systemVersions:state.systemVersions, applied: ctx.applied, version: VERSION, platform: process.platform, hostname: os.hostname(), osImage: osDescription() },
    system: { ...sys, cpuTemp, cpuPower, vrmTemp, vrmLabel, ipmiPower: ipmiPower ?? chassisPower?.value ?? null, isServer, osImage: osDescription() },
    gpus: gpusWithHotspot,
    gpuError: ctx.gpuError,
    networkHealth,
    miner,
    secondaryMiner,
    watchdog: {
      restarts: watchdog.restarts,
      lastRestartAt: watchdog.lastRestartAt,
      reason: watchdog.reason,
      state: watchdog.state,
    },
  };
  // 弱网瘦身：仅在首次、每 5 分钟全量对齐或内容变化时携带日志与升级清单，其余心跳压至单包以内
  if (forceFull || logsHash !== ctx.lastSentHashes.logs) payload.logs = logs;
  if (forceFull || secLogsHash !== ctx.lastSentHashes.secLogs) payload.secondaryLogs = secLogs;
  if (forceFull || updatesHash !== ctx.lastSentHashes.updates) payload.availableUpdates = available;

  if (bmc && (forceFull || bmcHash !== ctx.lastSentHashes.bmc)) payload.bmc = bmc;

  return { payload, sentHashes: { logs: logsHash, secLogs: secLogsHash, updates: updatesHash, bmc: bmcHash }, full: forceFull };
}

async function heartbeat() {
  // 1) 先领命令并执行（独立通道，避免被遥测采集耗时阻塞）
  let pulled = [];
  try {
    const r = await api('POST', '/api/agent/commands', {});
    pulled = r?.commands || [];
  } catch (e) {
    logger.warn(`[pull] 拉取命令失败: ${e.message} ${e.status || ''}`);
  }
  if (pulled.length) logger.info(`收到 ${pulled.length} 条命令: ${pulled.map((c) => c.type).join(', ')}`);
  const pendingResults = [];
  for (const cmd of pulled) {
    if (!cmd?.id || ctx.lastCommandIds.has(cmd.id)) continue;
    ctx.lastCommandIds.add(cmd.id);
    if (ctx.lastCommandIds.size > 500) ctx.lastCommandIds = new Set([...ctx.lastCommandIds].slice(-200));
    const out = await execCommand(cmd);
    pendingResults.push(out);
    try {
      await api('POST', '/api/agent/command-result', out);
      logger.info(`命令 ${cmd.type} 结果已回传`);
    } catch (e) {
      logger.warn(`回传命令结果失败: ${e.message}`);
    }
  }

  // 2) 上报遥测（启用 gzip 压缩 + 增量瘦身，绕开弱网/MTU 大包丢包）
  const { payload: stats, sentHashes, full } = await buildStats();
  let res;
  try {
    res = await api('POST', '/api/agent/heartbeat', stats, 20_000, { gzip: true });
  } catch (e) {
    if (e.status === 401) {
      logger.warn('矿机密钥失效，尝试重新注册...');
      try { await register(); } catch (e2) {
        logger.error(`重新注册失败: ${e2.message}`);
        throw e2;
      }
      res = await api('POST', '/api/agent/heartbeat', stats, 20_000, { gzip: true });
    } else {
      throw e;
    }
  }
  ctx.lastHeartbeatAt = now();
  ctx.lastSentHashes = sentHashes;
  if (full) ctx.lastFullSentAt = ctx.lastHeartbeatAt;
  if (res?.config) await applyServerConfig(res.config);
  // 兼容 WS 通道：命令可能随心跳返回
  for (const cmd of res?.commands || []) {
    if (!cmd?.id || ctx.lastCommandIds.has(cmd.id)) continue;
    ctx.lastCommandIds.add(cmd.id);
    const out = await execCommand(cmd);
    pendingResults.push(out);
    try { await api('POST', '/api/agent/command-result', out); } catch { /* ignore */ }
  }
  return { ...res, executed: pendingResults };
}

// ───────── 主循环 ─────────
let running = true;
let backoff = 1000;

async function mainLoop() {
  while (running) {
    const t0 = now();
    try {
      await heartbeat();
      backoff = 1000;
    } catch (e) {
      logger.error(`心跳失败: ${e.message}` + (e.status ? ` (HTTP ${e.status})` : ''));
      if (e.status === 403) logger.error('服务器未开启自动注册，请检查控制台设置或手动部署密钥');
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 30_000);
      continue;
    }
    const interval = Math.max(2, Math.min(60, num(ctx.config?.heartbeatSec) || config.intervalSec)) * 1000;
    const elapsed = now() - t0;
    await sleep(Math.max(300, interval - elapsed));
  }
}

async function stopAllMiners() {
  await Promise.allSettled([runner.stop(), secondaryRunner.stop()]);
}
process.on('SIGINT', () => { running = false; stopAllMiners().finally(() => process.exit(0)); });
process.on('SIGTERM', () => { running = false; stopAllMiners().finally(() => process.exit(0)); });
process.on('uncaughtException', (e) => logger.error(`未捕获异常: ${e.stack || e.message}`));
process.on('unhandledRejection', (e) => logger.error(`未处理 Promise 拒绝: ${e?.stack || e}`));

// ───────── `--check` 诊断模式 ─────────
async function checkMode() {
  console.log('');
  console.log(`采集端 v${VERSION}  诊断模式`);
  console.log(`服务器: ${config.serverUrl}`);
  console.log(`指纹  : ${fingerprint()}`);
  console.log(`密钥  : ${state.token ? state.token.slice(0, 10) + '…' : '（未注册）'}`);
  console.log('');
  const gpu = await probeGpus().catch((e) => ({ vendor: 'none', gpus: [], note: e.message }));
  console.log(`GPU 接口: ${gpu.vendor}${gpu.note ? `（${gpu.note}）` : ''}`);
  for (const g of gpu.gpus) {
    console.log(`  [${g.index}] ${g.name}  ${g.temp ?? '?'}°C  ${g.fan ?? '?'}%  ${g.util ?? '?'}%  ${g.power ?? '?'}W  ${((g.memUsed || 0) / 1024).toFixed(1)}/${((g.memTotal || 0) / 1024).toFixed(1)}GB`);
  }
  const sys = await collectSystem();
  console.log(`系统   : ${sys.os} / ${sys.cpu} / ${sys.cpuCores} 核 / 内存 ${sys.memUsedMb}/${sys.memTotalMb} MB / IP ${sys.ip}`);
  const procs = await detectProcesses(platform).catch(() => []);
  console.log(`矿工进程: ${procs.length ? procs.map((p) => `${p.name}(PID ${p.pid})`).join(', ') : '未发现'}`);
  if (!state.token) {
    try {
      const info = await register();
      console.log(`注册    : 成功 → ${info.name}`);
    } catch (e) {
      console.log(`注册    : 失败 — ${e.message}`);
    }
  }
  try {
    const hb = await api('POST', '/api/agent/heartbeat', { hello: true, platform: process.platform, version: VERSION, fingerprint: fingerprint() });
    console.log(`服务器  : 连接成功，配置 ${hb.config?.flightSheet ? hb.config.flightSheet.name : '未分配飞行表'}`);
  } catch (e) {
    console.log(`服务器  : 连接失败 — ${e.message}`);
    if (e.status === 401) console.log('          密钥无效。请在控制台「矿机详情 → 安装」重新获取，或开启自动注册。');
  }
  console.log('');
  console.log('如有问题请把以上输出和 logs/agent.log 一起提供给维护者。');
}

// ───────── 启动 ─────────
(async () => {
  if (hasFlag('--check')) {
    await checkMode();
    return;
  }
  logger.info(`采集端启动 v${VERSION}  服务器=${config.serverUrl}  工作目录=${config.workDir}`);
  if (!state.token) {
    try { await register(); } catch (e) {
      logger.error(`注册失败: ${e.message}。请确认服务器地址可访问，且控制台已开启「自动注册」。`);
      if (!hasFlag('--keep-trying')) process.exit(2);
    }
  }
  // Windows 升级至 v1.4.5 首次启动时，自动执行一次历史挖矿启动项/残留进程清理（隔离备份）
  if (IS_WINDOWS && !hasFlag('--once')) {
    await cleanupLegacyWindowsMiners();
  }
  // 先拉一次配置
  try {
    const hb = await api('POST', '/api/agent/heartbeat', { hello: true, platform: process.platform, version: VERSION, fingerprint: fingerprint() });
    await applyServerConfig(hb.config);
  } catch (e) {
    logger.warn(`首次拉取配置失败（将继续重试）: ${e.message}`);
  }
  if (hasFlag('--once')) {
    logger.info('单次运行模式：上报一次后退出');
    try {
      await heartbeat();
      logger.info('单次上报完成');
    } catch (e) {
      logger.error(`单次上报失败: ${e.message}`);
      process.exitCode = 1;
    }
    await stopAllMiners();
    setTimeout(() => process.exit(process.exitCode || 0), 200);
    return;
  }
  if (config.sshTunnel === true) {
    maintainSshTunnel(config.sshTunnelUrl || config.serverUrl, () => state.token, logger)
      .catch(error => logger.warn(`SSH 通道异常：${error.message}`));
  }
  await mainLoop();
})();
