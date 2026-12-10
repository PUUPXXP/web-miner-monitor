#!/usr/bin/env node
// AI 只读诊断节点 Worker：主动从 YL2025 领取故障快照 -> 调用本地豆包 CLI 只读诊断 -> 回传结构化 JSON 报告
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();

function log(level, msg) {
  const ts = new Date().toISOString();
  console.log(`${ts} [diag-worker] [${level.toUpperCase()}] ${msg}`);
}

export function parseArgs(argv) {
  const opts = { config: null, once: false, selftest: false, diagFile: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' && argv[i + 1]) opts.config = argv[++i];
    else if (a === '--once') opts.once = true;
    else if (a === '--selftest') opts.selftest = true;
    else if (a === '--diag-file' && argv[i + 1]) opts.diagFile = argv[++i];
  }
  return opts;
}

export function loadConfig(configPath) {
  const defaultPath = path.join(__dirname, 'diag-worker.json');
  const file = configPath || (fs.existsSync(defaultPath) ? defaultPath : null);
  let fileCfg = {};
  if (file && fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    fileCfg = JSON.parse(raw);
  }
  const env = process.env;
  return {
    serverUrl: String(env.MM_DIAG_URL || fileCfg.serverUrl || '').replace(/\/+$/, ''),
    workerId: String(env.MM_DIAG_ID || fileCfg.workerId || os.hostname()),
    token: String(env.MM_DIAG_TOKEN || fileCfg.token || ''),
    doubaoBin: String(env.MM_DOUBAO_BIN || fileCfg.doubaoBin || 'doubao'),
    model: env.MM_DOUBAO_MODEL || fileCfg.model || '',
    effort: env.MM_DOUBAO_EFFORT || fileCfg.effort || 'medium',
    pollSec: Math.max(3, Number(env.MM_DIAG_POLL_SEC || fileCfg.pollSec || 10)),
    heartbeatSec: Math.max(5, Number(env.MM_DIAG_HEARTBEAT_SEC || fileCfg.heartbeatSec || 20)),
    timeoutSec: Math.max(30, Number(env.MM_DIAG_TIMEOUT_SEC || fileCfg.timeoutSec || 150)),
    sandboxDir: path.resolve(env.MM_DIAG_SANDBOX || fileCfg.sandboxDir || path.join(os.tmpdir(), 'miner-diag-sandbox')),
  };
}

/** 构造只读诊断提示词：严格约束只输出单个 JSON 对象，且证据不足不编造 */
export function buildPrompt(task) {
  const snapshotJson = JSON.stringify(task.snapshot || task, null, 2);
  const scope = task.scope || task.snapshot?.scope || 'unknown';
  const isNetwork = scope === 'network';
  return [
    '你是矿机运维只读诊断助手。你当前处于严格只读模式，不允许执行任何系统命令、文件修改或矿机控制。',
    '请分析下面从监控中控导出的脱敏故障快照（JSON），给出有数据依据的诊断结论。',
    '',
    '分析要求：',
    isNetwork
      ? '1. 本次任务是全网矿机网络与矿池链路巡检，affected_slot 应填 "network"。请逐台核对每台矿机的在线状态、1 小时掉线次数 (disconnects1h)、矿池 TCP 建连丢包率 (tcpLossPct) 与延迟 (tcpAvgMs/tcpMaxMs)、Ping 丢包率 (pingLossPct)、增量拒绝率，以及同一匿名出口分组 (exitGroup) 下是否出现共性丢包/掉线（若共性异常指向出口路由器/宽带链路，若单台/单矿池异常指向本机网卡或该矿池节点）。'
      : '1. 明确区分主矿工 (primary，常见为 CPU 门罗币 XMRig) 与副矿工 (secondary，常见为 GPU 挖矿 PeakMiner/Rigel/LolMiner) 以及整机/宿主机 (host)。例如主矿工算力稳定而副矿工算力为 0 或状态异常时，affected_slot 应为 "secondary"。',
    '2. 每条判断必须在 evidence 中引用快照里的具体数字、状态或日志原话（例如具体算力、温度、热点/VRM温度、丢包率、延迟、份额变化、watchdog.restarts、错误日志）。',
    '如快照包含 bmc.events 或 bmc.sensors，请核对日志的 BMC 原始时间、采集时间和本次故障时间。历史 SEL 条目只能作为背景，事件上报时间不等于硬件故障发生时间。',
    '3. 严禁编造快照里不存在的读数或日志。如果证据不足（例如日志为空、旧版采集端未上报 networkHealth、缺少单卡温度/功耗、矿池无报错细节），必须在 missing_data 中逐项写出缺少哪项读数，并将 confidence 设为 "low" 或 "medium"。',
    '4. 只允许输出一个合法 JSON 对象（不要使用 markdown 代码块，不要输出额外解释），必须包含且仅包含以下字段：',
    '   - "affected_slot": "primary" | "secondary" | "both" | "host" | "network" | "unknown"',
    '   - "category": "pool_error" | "driver_gpu" | "thermal" | "config" | "watchdog_loop" | "network" | "miner_crash" | "unknown"',
    '   - "confidence": "high" | "medium" | "low"',
    '   - "summary": 一句话结论（不超过 80 字）',
    '   - "root_cause": 详细原因分析（不超过 300 字）',
    '   - "evidence": 字符串数组（列出支撑结论的关键指标与日志依据）',
    '   - "missing_data": 字符串数组（证据充分则为空数组 []，不足则写明缺少哪些读数）',
    '   - "suggested_action": "observe" | "restart_primary" | "restart_secondary" | "check_pool" | "check_cooling" | "check_config" | "check_network" | "manual_inspect"',
    '   - "action_reason": 建议该动作（只读建议）的理由',
    '',
    `事件元信息：incidentId=${task.incidentId || 'local'}, rig=${task.rigName || task.snapshot?.rig?.name || 'unknown'}, scope=${scope}, severity=${task.severity || 'unknown'}`,
    '--- 脱敏故障快照 JSON ---',
    snapshotJson,
  ].join('\n');
}

function stripCodeFence(text) {
  let s = String(text || '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) s = fenced[1].trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) return s.slice(first, last + 1);
  return s;
}

/** 解析豆包 CLI 输出（兼容 --output-format json 外层包装与纯文本 JSON） */
export function extractDiagnosticReport(stdout, stderr = '') {
  const combined = `${stdout || ''}\n${stderr || ''}`;
  const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let innerText = null;
  let detectedModel = null;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && (obj.type === 'result' || obj.result !== undefined || obj.response !== undefined)) {
        if (obj.is_error) throw new Error(obj.error || obj.result?.content || '豆包 CLI 返回错误');
        detectedModel = obj.model || obj.result?.model || null;
        if (typeof obj.result === 'string') innerText = obj.result;
        else if (obj.result && typeof obj.result === 'object') {
          innerText = obj.result.content ?? obj.result.text ?? obj.result.message ?? JSON.stringify(obj.result);
        } else {
          innerText = obj.response ?? obj.text ?? obj.content ?? obj.message ?? null;
        }
        if (innerText) break;
      }
      if (obj && (obj.affected_slot || obj.summary || obj.root_cause)) {
        return { report: obj, model: detectedModel, rawOutput: combined.slice(0, 6000) };
      }
    } catch (e) {
      if (e.message && e.message.includes('豆包 CLI 返回错误')) throw e;
    }
  }

  const candidate = stripCodeFence(innerText ?? stdout);
  if (!candidate) throw new Error(`豆包 CLI 输出为空（stderr: ${String(stderr || '').slice(0, 200)}）`);
  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch (e) {
    throw new Error(`无法解析诊断 JSON: ${e.message}; 原始片段: ${candidate.slice(0, 240)}`);
  }
  if (!parsed || typeof parsed !== 'object' || (!parsed.summary && !parsed.root_cause)) {
    throw new Error('诊断 JSON 缺少 summary/root_cause 字段');
  }
  return { report: parsed, model: detectedModel, rawOutput: String(innerText || stdout).slice(0, 6000) };
}

export function resolveWindowsCmd(bin, { platform = process.platform, appData = process.env.APPDATA || '', existsSync = fs.existsSync } = {}) {
  const raw = String(bin || 'doubao').trim();
  if (platform !== 'win32') return { cmd: raw, prefixArgs: [] };
  const p = path.win32;
  const lower = raw.toLowerCase();

  const wrap = (target) => {
    const tl = target.toLowerCase();
    if (tl.endsWith('.cmd') || tl.endsWith('.bat')) return { cmd: 'cmd.exe', prefixArgs: ['/d', '/c', target] };
    if (tl.endsWith('.ps1')) return { cmd: 'powershell.exe', prefixArgs: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', target] };
    return { cmd: target, prefixArgs: [] };
  };

  if (lower.endsWith('.ps1')) {
    const stem = raw.slice(0, -4);
    if (existsSync(`${stem}.exe`)) return wrap(`${stem}.exe`);
    if (existsSync(`${stem}.cmd`)) return wrap(`${stem}.cmd`);
    return wrap(raw);
  }
  if (lower.endsWith('.cmd') || lower.endsWith('.bat') || lower.endsWith('.exe')) {
    return wrap(raw);
  }

  // 无扩展名（如 npm sh shim 或裸命令名）：优先同目录或 %APPDATA%\npm 下的 .exe / .cmd
  const candidates = [`${raw}.exe`, `${raw}.cmd`];
  if (!raw.includes('\\') && !raw.includes('/') && appData) {
    candidates.push(p.join(appData, 'npm', `${raw}.exe`), p.join(appData, 'npm', `${raw}.cmd`));
  }
  for (const cand of candidates) {
    if (existsSync(cand)) return wrap(cand);
  }
  return wrap(raw);
}

export async function runDoubao(promptText, cfg) {
  fs.mkdirSync(cfg.sandboxDir, { recursive: true });
  const args = ['-C', cfg.sandboxDir, '-p', '-', '--output-format', 'json', '--permission-mode', 'ask_always'];
  if (cfg.model) args.push('--model', cfg.model);
  if (cfg.effort) args.push('--effort', cfg.effort);

  const { cmd, prefixArgs } = resolveWindowsCmd(cfg.doubaoBin);
  const startedAt = now();

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, [...prefixArgs, ...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      return reject(err);
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`豆包 CLI 诊断超时 (${cfg.timeoutSec}s)`));
    }, cfg.timeoutSec * 1000);

    child.stdout.on('data', (chunk) => {
      if (stdout.length < 1024 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 256 * 1024) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = now() - startedAt;
      if (code !== 0 && !stdout.trim()) {
        return reject(new Error(`豆包 CLI 异常退出 (${code}): ${stderr.slice(0, 300)}`));
      }
      try {
        const res = extractDiagnosticReport(stdout, stderr);
        resolve({ ...res, durationMs });
      } catch (e) {
        reject(e);
      }
    });

    child.stdin.end(promptText, 'utf8');
  });
}

async function detectCliVersion(bin) {
  try {
    const { cmd, prefixArgs } = resolveWindowsCmd(bin);
    return await new Promise((resolve) => {
      try {
        execFile(cmd, [...prefixArgs, '--version'], { timeout: 5000, windowsHide: true }, (err, stdout, stderr) => {
          if (err) return resolve(null);
          const line = `${stdout || ''}\n${stderr || ''}`.trim().split(/\r?\n/)[0] || '';
          resolve(line.slice(0, 80) || null);
        });
      } catch {
        resolve(null);
      }
    });
  } catch {
    return null;
  }
}

async function postApi(cfg, pathname, body) {
  const url = `${cfg.serverUrl}${pathname}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.token}`,
      'x-diag-token': cfg.token,
    },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}: ${text.slice(0, 200)}`);
  return json;
}

async function runOnce(cfg, cliVersion) {
  const hostInfo = `${os.hostname()} (${process.platform}/${process.arch})`;
  const claim = await postApi(cfg, '/api/diag/worker/claim', {
    cliVersion,
    model: cfg.model || null,
    hostInfo,
  });
  if (!claim?.task) return { status: claim?.reason || 'empty' };

  const task = claim.task;
  log('info', `已领取诊断事件 ${task.incidentId} (${task.rigName} / ${task.scope}, 第 ${task.attempts} 次尝试)`);
  const renewTimer = setInterval(() => {
    postApi(cfg, '/api/diag/worker/renew', { incidentId: task.incidentId, leaseId: task.leaseId }).catch((e) => {
      log('warn', `续租失败: ${e.message}`);
    });
  }, 45_000);
  renewTimer.unref?.();

  try {
    const prompt = buildPrompt(task);
    const out = await runDoubao(prompt, cfg);
    await postApi(cfg, '/api/diag/worker/report', {
      incidentId: task.incidentId,
      leaseId: task.leaseId,
      ok: true,
      durationMs: out.durationMs,
      model: out.model || cfg.model || null,
      report: out.report,
      rawOutput: out.rawOutput,
    });
    log('info', `已提交报告 ${task.incidentId}: slot=${out.report.affected_slot}, category=${out.report.category}, 耗时 ${Math.round(out.durationMs / 1000)}s`);
    return { status: 'analyzed', incidentId: task.incidentId };
  } catch (e) {
    log('error', `诊断失败 ${task.incidentId}: ${e.message}`);
    await postApi(cfg, '/api/diag/worker/report', {
      incidentId: task.incidentId,
      leaseId: task.leaseId,
      ok: false,
      error: e.message,
    }).catch((err) => log('error', `回传失败状态异常: ${err.message}`));
    return { status: 'error', error: e.message };
  } finally {
    clearInterval(renewTimer);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfig(args.config);

  try { os.setPriority(0, 10); } catch { /* Windows/权限不支持时忽略 */ }

  if (args.diagFile) {
    const snap = JSON.parse(fs.readFileSync(args.diagFile, 'utf8'));
    const out = await runDoubao(buildPrompt({ incidentId: 'local-replay', snapshot: snap }), cfg);
    console.log(JSON.stringify(out.report, null, 2));
    return;
  }

  if (args.selftest) {
    const ver = await detectCliVersion(cfg.doubaoBin);
    log('info', `doubao CLI 版本: ${ver || '未检测到'}`);
    const out = await runDoubao('{"ping":true}\n请输出合法 JSON 对象 {"affected_slot":"unknown","category":"unknown","confidence":"high","summary":"selftest ok","root_cause":"selftest","evidence":[],"missing_data":[],"suggested_action":"observe","action_reason":"selftest"}', cfg);
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (!cfg.serverUrl || !cfg.token) {
    console.error('缺少 serverUrl 或 token，请通过 diag-worker.json 或环境变量 MM_DIAG_URL / MM_DIAG_TOKEN 配置');
    process.exit(1);
  }

  const cliVersion = await detectCliVersion(cfg.doubaoBin);
  const hostInfo = `${os.hostname()} (${process.platform}/${process.arch})`;
  log('info', `启动成功：server=${cfg.serverUrl}, workerId=${cfg.workerId}, doubao=${cliVersion || 'unknown'}`);

  if (args.once) {
    const r = await runOnce(cfg, cliVersion);
    log('info', `单次运行结束: ${JSON.stringify(r)}`);
    return;
  }

  let lastHb = 0;
  while (true) {
    try {
      const t = now();
      if (t - lastHb >= cfg.heartbeatSec * 1000) {
        await postApi(cfg, '/api/diag/worker/heartbeat', { cliVersion, model: cfg.model || null, hostInfo, busy: false });
        lastHb = t;
      }
      const res = await runOnce(cfg, cliVersion);
      if (res.status === 'analyzed') {
        lastHb = now();
        continue; // 队列可能还有积压，立即检查下一条
      }
    } catch (e) {
      log('warn', `轮询异常: ${e.message}`);
    }
    await sleep(cfg.pollSec * 1000);
  }
}

const entry = path.resolve(process.argv[1] || '');
const isMain = process.platform === 'win32'
  ? entry.toLowerCase() === __filename.toLowerCase()
  : entry === __filename;
if (isMain) {
  main().catch((e) => {
    log('error', e.stack || e.message);
    process.exit(1);
  });
}
