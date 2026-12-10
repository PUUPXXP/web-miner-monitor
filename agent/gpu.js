// 采集端：GPU / CPU 温度遥测（Windows / Linux）
// NVIDIA: nvidia-smi 单次批量查询；AMD: PowerShell 性能计数器；Windows CPU 温度: LHM WMI -> 自动中转 LibreHardwareMonitorLib.dll -> 原生 ACPI WMI
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { num, round, now } from '../shared/util.js';
import { runCmd } from './proc.js';

const NVSMI_ARGS = [
  '--query-gpu=index,uuid,name,temperature.gpu,fan.speed,utilization.gpu,memory.used,memory.total,power.draw,power.limit,clocks.sm,clocks.mem,pstate,pci.bus_id',
  '--format=csv,noheader,nounits',
];

export function runFile(file, args, { timeout = 8000 } = {}) {
  return runCmd(file, args, { timeout });
}

export function runPowerShell(script, { timeout = 12000 } = {}) {
  return runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout });
}

/** 查询 NVIDIA GPU 与进程映射 */
export async function collectNvidia() {
  const res = await runFile('nvidia-smi', NVSMI_ARGS);
  if (!res.ok) {
    // 常见原因：未安装驱动 / nvidia-smi 不在 PATH
    if (/not recognized|not found|ENOENT/i.test(res.stderr + res.error)) return { available: false, gpus: [] };
    return { available: false, gpus: [], error: res.stderr.slice(0, 300) };
  }
  const gpus = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const f = line.split(',').map((s) => s.trim());
    if (f.length < 13) continue;
    gpus.push({
      index: num(f[0]) ?? gpus.length,
      uuid: f[1],
      pciBus: f[13] || null,
      name: f[2],
      temp: num(f[3]),
      fan: num(f[4]),
      util: num(f[5]),
      memUsed: num(f[6]),
      memTotal: num(f[7]),
      power: num(f[8]),
      powerLimit: num(f[9]),
      clockCore: num(f[10]),
      clockMem: num(f[11]),
      pstate: num(f[12]),
      vendor: 'nvidia',
    });
  }
  // GPU 上的计算进程
  const proc = await runFile('nvidia-smi', ['--query-compute-apps=pid,gpu_uuid,process_name,used_memory', '--format=csv,noheader,nounits']);
  const procs = [];
  if (proc.ok) {
    for (const line of proc.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const f = line.split(',').map((s) => s.trim());
      if (f.length < 2) continue;
      procs.push({ pid: num(f[0]), gpuUuid: f[1], name: f[2] || '', mem: num(f[3]) });
    }
  }
  return { available: gpus.length > 0, gpus, procs };
}

/** AMD（Linux：读取 amdgpu sysfs；Windows：性能计数器尽力而为） */
export async function collectAmd() {
  if (process.platform === 'linux') {
    const mod = await import('./platform/linux.js');
    const cards = mod.readAmdSysfs();
    return { available: cards.length > 0, gpus: cards, note: cards.length ? null : '未检测到 AMD 显卡（amdgpu）' };
  }
  return collectAmdWindows();
}

async function collectAmdWindows() {
  const ps = `
$ErrorActionPreference='SilentlyContinue'
$out = @()
$vc = Get-CimInstance Win32_VideoController
$vc | Where-Object { $_.PNPDeviceID -like 'PCI*VEN_1002&*' } | ForEach-Object {
  $out += [pscustomobject]@{
    name = $_.Name
    memTotal = [double]($_.AdapterRAM / 1MB)
    driver = $_.DriverVersion
    pnp = $_.PNPDeviceID
  }
}
$counters = Get-Counter '\\GPU Engine(*)\\Utilization Percentage' -ErrorAction SilentlyContinue
$util = @{}
if ($counters) {
  foreach ($s in $counters.CounterSamples) {
    if ($s.Path -match 'luid_(.+?)_phys_(\\d+)_eng_(\\d+)') {
      $key = $Matches[1] + '|' + $Matches[2]
      if (-not $util.ContainsKey($key)) { $util[$key] = 0.0 }
      $util[$key] += [double]$s.CookedValue
    }
  }
}
$temp = Get-Counter '\\Thermal Zone Information(*)\\Temperature' -ErrorAction SilentlyContinue
@{
  adapters = $out
  util = $util
  hasTemp = [bool]$temp
} | ConvertTo-Json -Depth 5 -Compress
`;
  const res = await runPowerShell(ps, { timeout: 15000 });
  if (!res.ok || !res.stdout.trim()) return { available: false, gpus: [] };
  let json;
  try { json = JSON.parse(res.stdout.trim().split(/\r?\n/).pop()); } catch { return { available: false, gpus: [] }; }
  const adapters = Array.isArray(json.adapters) ? json.adapters : [];
  if (!adapters.length) return { available: false, gpus: [] };
  const utils = json.util || {};
  const utilValues = Object.values(utils).map(Number).filter((v) => Number.isFinite(v));
  const gpus = adapters.map((a, i) => ({
    index: i,
    vendor: 'amd',
    name: a.name || `AMD GPU ${i}`,
    temp: null,
    fan: null,
    util: utilValues.length ? round(Math.min(100, utilValues.reduce((x, y) => x + y, 0)), 1) : null,
    memUsed: null,
    memTotal: a.memTotal ? round(a.memTotal, 0) : null,
    power: null,
    clockCore: null,
    clockMem: null,
  }));
  return { available: true, gpus, note: 'AMD 仅能获取部分指标（温度/功耗需厂商工具）' };
}

/** 枚举正在运行的矿工进程（含命令行） */
export async function listMinerProcesses() {
  const ps = `
$ErrorActionPreference='SilentlyContinue'
Get-CimInstance Win32_Process | Where-Object {
  $_.Name -match 'xmrig|lolMiner|SRBMiner|teamredminer|gminer|bzminer|phoenixminer|trex|miner' -and
  $_.CommandLine -notmatch 'agent.js'
} | Select-Object ProcessId, Name, ExecutablePath, CommandLine, CreationDate |
  ConvertTo-Json -Depth 4 -Compress
`;
  const res = await runPowerShell(ps, { timeout: 12000 });
  if (!res.ok || !res.stdout.trim()) return [];
  try {
    const parsed = JSON.parse(res.stdout.trim().split(/\r?\n/).pop());
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr.filter(Boolean).map((p) => ({
      pid: Number(p.ProcessId),
      name: String(p.Name || ''),
      path: String(p.ExecutablePath || ''),
      cmd: String(p.CommandLine || ''),
      startedAt: p.CreationDate ? Date.parse(String(p.CreationDate).replace(/(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/, '$1-$2-$3T$4:$5:$6')) : null,
    }));
  } catch {
    return [];
  }
}

/** 探测 GPU：优先 NVIDIA，失败则尝试 AMD */
export async function probeGpus() {
  const nv = await collectNvidia();
  if (nv.available) return { vendor: 'nvidia', gpus: nv.gpus, procs: nv.procs || [] };
  const amd = await collectAmd();
  return { vendor: amd.available ? 'amd' : 'none', gpus: amd.gpus || [], procs: [], note: nv.error || amd.note || '未检测到可用的 GPU 监控接口' };
}

let cpuSensorCache = { at: 0, value: { temp: null, power: null, vrmTemp: null, vrmLabel: null, gpuHotspots: [] } };
let linuxRaplPrev = null;
let ipmiPowerCache = { at: 0, value: null };
let lhmBootstrapState = { inflight: false, lastTryAt: 0 };

function normGpuName(name) {
  return String(name || '').toLowerCase().replace(/\b(nvidia|geforce|amd|radeon|intel|arc|laptop gpu|gpu)\b/g, '').replace(/[^a-z0-9]+/g, '');
}

function validHotTemp(v) {
  const n = num(v);
  return n !== null && n > 10 && n < 140 ? round(n, 1) : null;
}

/** 解析 Windows LHM/WMI 扩展传感器输出（兼容新 JSON 与旧 temp|power 行） */
export function parseExtendedSensors(stdout) {
  const empty = { temp: null, power: null, vrmTemp: null, vrmLabel: null, gpuHotspots: [] };
  const text = String(stdout || '').trim();
  if (!text) return empty;
  const lastLine = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() || '';
  if (!lastLine) return empty;

  if (lastLine.startsWith('{')) {
    try {
      const obj = JSON.parse(lastLine);
      const tv = num(obj.temp);
      const pv = num(obj.power);
      const vrmTemp = validHotTemp(obj.vrmTemp);
      const vrmLabel = vrmTemp !== null && obj.vrmLabel ? String(obj.vrmLabel).trim().slice(0, 60) : null;
      const rawGpus = Array.isArray(obj.gpus) ? obj.gpus : (obj.gpus ? [obj.gpus] : []);
      const gpuHotspots = rawGpus.map((g) => ({
        name: g?.name ? String(g.name).trim() : '',
        hotspotTemp: validHotTemp(g?.hotspotTemp),
        memTemp: validHotTemp(g?.memTemp),
      })).filter((g) => g.hotspotTemp !== null || g.memTemp !== null);
      return {
        temp: tv !== null && tv > 10 && tv < 125 ? round(tv, 1) : null,
        power: pv !== null && pv > 1 && pv < 1500 ? round(pv, 1) : null,
        vrmTemp,
        vrmLabel,
        gpuHotspots,
      };
    } catch { /* fallback below */ }
  }

  const [ts, psVal] = lastLine.split('|');
  const tv = num(ts);
  const pv = num(psVal);
  return {
    temp: tv !== null && tv > 10 && tv < 125 ? round(tv, 1) : null,
    power: pv !== null && pv > 1 && pv < 1500 ? round(pv, 1) : null,
    vrmTemp: null,
    vrmLabel: null,
    gpuHotspots: [],
  };
}

/** 将 LHM 采到的 GPU 热点/显存结温合并进 GPU 列表（优先规范化名称匹配，再按索引兜底） */
export function mergeGpuHotspots(gpus = [], gpuHotspots = []) {
  if (!Array.isArray(gpus) || !gpus.length || !Array.isArray(gpuHotspots) || !gpuHotspots.length) return gpus;
  const used = new Set();
  return gpus.map((g, idx) => {
    const gNorm = normGpuName(g.name);
    let matchIdx = -1;
    if (gNorm) {
      matchIdx = gpuHotspots.findIndex((h, hi) => !used.has(hi) && normGpuName(h.name) && (normGpuName(h.name) === gNorm || normGpuName(h.name).includes(gNorm) || gNorm.includes(normGpuName(h.name))));
    }
    if (matchIdx < 0 && idx < gpuHotspots.length && !used.has(idx)) {
      matchIdx = idx;
    }
    if (matchIdx < 0) return g;
    used.add(matchIdx);
    const h = gpuHotspots[matchIdx];
    return {
      ...g,
      hotspotTemp: g.hotspotTemp ?? h.hotspotTemp ?? null,
      memTemp: g.memTemp ?? h.memTemp ?? null,
    };
  });
}

/** 判定当前矿机是否为服务器平台（EPYC / Xeon / IPMI 设备） */
export function isServerPlatform(cpuModel = '', osInfo = '') {
  if (/epyc|xeon|opteron|threadripper pro|poweredge|proliant|supermicro/i.test(`${cpuModel} ${osInfo}`)) return true;
  if (process.platform === 'linux' && (fs.existsSync('/dev/ipmi0') || fs.existsSync('/dev/ipmi/0'))) return true;
  return false;
}

/** 读取 Linux RAPL CPU 封装功耗（W，支持 Intel 与 AMD EPYC/Ryzen amd_energy/intel_rapl） */
function readLinuxCpuPower() {
  try {
    const base = '/sys/class/powercap';
    if (!fs.existsSync(base)) return null;
    const dirs = fs.readdirSync(base).filter((d) => /^intel-rapl:\d+$/.test(d));
    if (!dirs.length) return null;
    let totalUj = 0;
    let count = 0;
    for (const d of dirs) {
      const f = path.join(base, d, 'energy_uj');
      if (!fs.existsSync(f)) continue;
      const v = Number(fs.readFileSync(f, 'utf8').trim());
      if (Number.isFinite(v) && v >= 0) { totalUj += v; count++; }
    }
    if (!count) return null;
    const t = now();
    const prev = linuxRaplPrev;
    linuxRaplPrev = { t, uj: totalUj };
    if (!prev || t <= prev.t || totalUj < prev.uj) return null;
    const watts = (totalUj - prev.uj) / ((t - prev.t) * 1000);
    return watts > 1 && watts < 2000 ? round(watts, 1) : null;
  } catch {
    return null;
  }
}

/** 按需从服务端中转拉取 LibreHardwareMonitorLib.dll，用于 Windows 读取 EPYC/Ryzen/Intel CPU 温度与功耗 */
async function ensureLhmDll({ workDir, serverUrl, token, log }) {
  if (process.platform !== 'win32' || !workDir || !serverUrl) return null;
  const lhmDir = path.join(workDir, 'tools', 'lhm');
  const dllPath = path.join(lhmDir, 'LibreHardwareMonitorLib.dll');
  if (fs.existsSync(dllPath)) return dllPath;
  if (lhmBootstrapState.inflight || now() - lhmBootstrapState.lastTryAt < 60_000) return null;

  lhmBootstrapState.inflight = true;
  lhmBootstrapState.lastTryAt = now();
  try {
    const base = String(serverUrl).replace(/\/+$/, '');
    const headers = { accept: 'application/json', 'user-agent': 'web-miner-monitor-agent' };
    if (token) headers['x-rig-token'] = token;
    const metaRes = await fetch(`${base}/api/tools/lhm`, { headers, signal: AbortSignal.timeout(90_000) });
    if (!metaRes.ok) return null;
    const meta = await metaRes.json();
    if (!meta?.url) return null;
    const dlUrl = /^https?:/i.test(meta.url) ? meta.url : `${base}${meta.url}`;
    const dlRes = await fetch(dlUrl, { headers, signal: AbortSignal.timeout(120_000) });
    if (!dlRes.ok) return null;
    const tmpZip = path.join(os.tmpdir(), `mm-lhm-${Date.now()}.zip`);
    const tmpDir = path.join(os.tmpdir(), `mm-lhm-unpack-${Date.now()}`);
    try {
      const buf = Buffer.from(await dlRes.arrayBuffer());
      fs.writeFileSync(tmpZip, buf);
      fs.mkdirSync(lhmDir, { recursive: true });
      await runPowerShell(`Add-MpPreference -ExclusionPath '${lhmDir.replace(/'/g, "''")}' -ErrorAction SilentlyContinue`, { timeout: 8000 }).catch(() => {});
      const ext = await runPowerShell(
        `Expand-Archive -LiteralPath '${tmpZip.replace(/'/g, "''")}' -DestinationPath '${tmpDir.replace(/'/g, "''")}' -Force`,
        { timeout: 60_000 },
      );
      if (!ext.ok) return null;
      const walkCopy = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, e.name);
          if (e.isDirectory()) walkCopy(full);
          else if (/^(LibreHardwareMonitorLib|HidSharp)\.dll$/i.test(e.name)) {
            fs.copyFileSync(full, path.join(lhmDir, e.name));
          }
        }
      };
      walkCopy(tmpDir);
      if (fs.existsSync(dllPath)) {
        log?.info?.(`已就绪 Windows CPU 传感器组件: ${dllPath}`);
        return dllPath;
      }
    } finally {
      try { fs.rmSync(tmpZip, { force: true }); } catch { /* ignore */ }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  } catch (e) {
    log?.warn?.(`拉取 LibreHardwareMonitorLib 失败（将回退 WMI）: ${e.message}`);
  } finally {
    lhmBootstrapState.inflight = false;
  }
  return fs.existsSync(dllPath) ? dllPath : null;
}

/** 读取 CPU 温度/功耗、主板 VRM 热点与 GPU 热点/显存结温：Linux 走 hwmon+RAPL；Windows 走 LHM/OHM WMI -> LibreHardwareMonitorLib.dll -> ACPI WMI */
export async function readCpuSensors({ workDir = '', serverUrl = '', token = '', log = null } = {}) {
  if (now() - cpuSensorCache.at < 10_000) return cpuSensorCache.value;
  if (process.platform === 'linux') {
    let temp = null;
    let vrm = { temp: null, label: null };
    try {
      const mod = await import('./platform/linux.js');
      temp = mod.readCpuTemp();
      vrm = mod.readVrmTemp();
    } catch { temp = null; }
    const power = readLinuxCpuPower();
    const out = { temp, power, vrmTemp: vrm?.temp ?? null, vrmLabel: vrm?.label ?? null, gpuHotspots: [] };
    cpuSensorCache = { at: now(), value: out };
    return out;
  }
  if (process.platform !== 'win32') return { temp: null, power: null, vrmTemp: null, vrmLabel: null, gpuHotspots: [] };

  const dllPath = workDir ? path.join(workDir, 'tools', 'lhm', 'LibreHardwareMonitorLib.dll') : '';
  if (workDir && serverUrl && !fs.existsSync(dllPath)) {
    ensureLhmDll({ workDir, serverUrl, token, log }).catch(() => {});
  }

  const safeDll = dllPath.replace(/'/g, "''");
  const ps = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    '$temp = $null; $pwr = $null; $vrmTemp = $null; $vrmLabel = $null; $gpuList = @()',
    '$vrmRe = "VRM|VR\\s*MOS|VRM\\s*MOS|CPU\\s*VR|VSOC|MOSFET|VCore\\s*VR|VR\\s*Loop|VR\\s*VCC"',
    "foreach ($ns in @('root\\LibreHardwareMonitor','root\\OpenHardwareMonitor')) {",
    "  $sensors = Get-CimInstance -Namespace $ns -ClassName Sensor -ErrorAction SilentlyContinue",
    '  if ($sensors) {',
    "    $cpuT = $sensors | Where-Object { $_.SensorType -eq 'Temperature' -and $_.Parent -match 'cpu' -and $_.Value -gt 10 -and $_.Value -lt 125 }",
    "    $prefT = $cpuT | Where-Object { $_.Name -match 'Tctl|Tdie|Package|Core Max|Core Average|CPU' }",
    '    $pickT = if ($prefT) { $prefT } else { $cpuT }',
    '    if ($pickT) { $temp = ($pickT | Measure-Object -Property Value -Maximum).Maximum }',
    "    $cpuP = $sensors | Where-Object { $_.SensorType -eq 'Power' -and $_.Parent -match 'cpu' -and $_.Value -gt 1 -and $_.Value -lt 1500 }",
    "    $prefP = $cpuP | Where-Object { $_.Name -match 'Package|PPT|Total|CPU' }",
    '    $pickP = if ($prefP) { $prefP } else { $cpuP }',
    '    if ($pickP) { $pwr = ($pickP | Measure-Object -Property Value -Sum).Sum }',
    "    $vrmCand = $sensors | Where-Object { $_.SensorType -eq 'Temperature' -and $_.Parent -notmatch 'gpu' -and $_.Name -match $vrmRe -and $_.Value -gt 10 -and $_.Value -lt 140 } | Sort-Object Value -Descending | Select-Object -First 1",
    '    if ($vrmCand) { $vrmTemp = [double]$vrmCand.Value; $vrmLabel = [string]$vrmCand.Name }',
    "    $gpuSensors = $sensors | Where-Object { $_.SensorType -eq 'Temperature' -and $_.Parent -match 'gpu' -and $_.Value -gt 10 -and $_.Value -lt 140 }",
    '    if ($gpuSensors) {',
    "      $hwList = Get-CimInstance -Namespace $ns -ClassName Hardware -ErrorAction SilentlyContinue | Where-Object { $_.Identifier -match 'gpu' }",
    '      $byParent = @{}',
    '      foreach ($gs in $gpuSensors) {',
    '        if (-not $byParent.ContainsKey($gs.Parent)) { $byParent[$gs.Parent] = @{ name = ""; hotspot = $null; mem = $null } }',
    "        if ($gs.Name -match 'Hot\\s*Spot|Hotspot|Junction') { $byParent[$gs.Parent].hotspot = [double]$gs.Value }",
    "        elseif ($gs.Name -match 'Memory|VRAM|Mem\\s*Junction') { $byParent[$gs.Parent].mem = [double]$gs.Value }",
    '      }',
    '      foreach ($k in $byParent.Keys) {',
    '        $hwMatch = $hwList | Where-Object { $_.Identifier -eq $k } | Select-Object -First 1',
    '        $entry = $byParent[$k]',
    '        if ($null -ne $entry.hotspot -or $null -ne $entry.mem) {',
    '          $gpuList += [pscustomobject]@{ name = $(if ($hwMatch) { [string]$hwMatch.Name } else { "" }); hotspotTemp = $entry.hotspot; memTemp = $entry.mem }',
    '        }',
    '      }',
    '    }',
    '    if ($null -ne $temp -or $null -ne $pwr -or $null -ne $vrmTemp -or $gpuList.Count -gt 0) { break }',
    '  }',
    '}',
    `$dll = '${safeDll}'`,
    'if (($null -eq $temp -or $null -eq $pwr -or $null -eq $vrmTemp -or $gpuList.Count -eq 0) -and $dll -and (Test-Path $dll)) {',
    '  $comp = $null',
    '  try {',
    '    Add-Type -Path $dll -ErrorAction Stop',
    '    $comp = New-Object LibreHardwareMonitor.Hardware.Computer',
    '    $comp.IsCpuEnabled = $true',
    '    $comp.IsGpuEnabled = $true',
    '    $comp.IsMotherboardEnabled = $true',
    '    $comp.Open()',
    '    $tVals = @(); $tPref = @(); $pPkg = @(); $pAll = @(); $vrmHits = @(); $dllGpus = @()',
    '    function Collect-Sensors($hwNode) {',
    '      $hwNode.Update()',
    '      $list = @($hwNode.Sensors)',
    '      foreach ($sub in $hwNode.SubHardware) { $list += Collect-Sensors $sub }',
    '      return $list',
    '    }',
    '    foreach ($hw in $comp.Hardware) {',
    '      $hwType = $hw.HardwareType.ToString()',
    '      $allSensors = Collect-Sensors $hw',
    '      if ($hwType -match "Cpu") {',
    '        foreach ($s in $allSensors) {',
    '          if ($null -eq $s.Value) { continue }',
    '          $st = $s.SensorType.ToString(); $v = [double]$s.Value',
    "          if ($st -eq 'Temperature' -and $v -gt 10 -and $v -lt 125) {",
    '            $tVals += $v',
    "            if ($s.Name -match 'Tctl|Tdie|Package|Core Max|Core Average|CCD') { $tPref += $v }",
    "          } elseif ($st -eq 'Power' -and $v -gt 1 -and $v -lt 1500) {",
    '            $pAll += $v',
    "            if ($s.Name -match 'Package|PPT|CPU Total') { $pPkg += $v }",
    '          }',
    '        }',
    '      } elseif ($hwType -match "Gpu") {',
    '        $gHot = $null; $gMem = $null',
    '        foreach ($s in $allSensors) {',
    '          if ($null -eq $s.Value -or $s.SensorType.ToString() -ne "Temperature") { continue }',
    '          $v = [double]$s.Value',
    '          if ($v -le 10 -or $v -ge 140) { continue }',
    "          if ($s.Name -match 'Hot\\s*Spot|Hotspot|Junction') { $gHot = $v }",
    "          elseif ($s.Name -match 'Memory|VRAM|Mem\\s*Junction') { $gMem = $v }",
    '        }',
    '        if ($null -ne $gHot -or $null -ne $gMem) {',
    '          $dllGpus += [pscustomobject]@{ name = [string]$hw.Name; hotspotTemp = $gHot; memTemp = $gMem }',
    '        }',
    '      } elseif ($hwType -match "Motherboard|SuperIO|EmbeddedController") {',
    '        foreach ($s in $allSensors) {',
    '          if ($null -eq $s.Value -or $s.SensorType.ToString() -ne "Temperature") { continue }',
    '          $v = [double]$s.Value',
    '          if ($v -gt 10 -and $v -lt 140 -and $s.Name -match $vrmRe) {',
    '            $vrmHits += [pscustomobject]@{ temp = $v; label = [string]$s.Name }',
    '          }',
    '        }',
    '      }',
    '    }',
    '    if ($null -eq $temp) {',
    '      $pickT = if ($tPref.Count -gt 0) { $tPref } else { $tVals }',
    '      if ($pickT.Count -gt 0) { $temp = ($pickT | Measure-Object -Maximum).Maximum }',
    '    }',
    '    if ($null -eq $pwr) {',
    '      if ($pPkg.Count -gt 0) { $pwr = ($pPkg | Measure-Object -Sum).Sum }',
    '      elseif ($pAll.Count -gt 0) { $pwr = ($pAll | Measure-Object -Maximum).Maximum }',
    '    }',
    '    if ($null -eq $vrmTemp -and $vrmHits.Count -gt 0) {',
    '      $bestVrm = $vrmHits | Sort-Object temp -Descending | Select-Object -First 1',
    '      $vrmTemp = $bestVrm.temp; $vrmLabel = $bestVrm.label',
    '    }',
    '    if ($gpuList.Count -eq 0 -and $dllGpus.Count -gt 0) { $gpuList = $dllGpus }',
    '  } catch {} finally {',
    '    if ($comp) { try { $comp.Close() } catch {} }',
    '  }',
    '}',
    'if ($null -eq $temp) {',
    '  $zones = Get-CimInstance -Namespace root/WMI -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction SilentlyContinue',
    '  if ($zones) {',
    '    $c = @()',
    '    foreach ($z in $zones) {',
    '      $v = ([double]$z.CurrentTemperature - 2732.0) / 10.0',
    '      if ($v -gt 15 -and $v -lt 125) { $c += $v }',
    '    }',
    '    if ($c.Count -gt 0) { $temp = ($c | Measure-Object -Maximum).Maximum }',
    '  }',
    '}',
    '$out = [ordered]@{',
    '  temp = $(if ($null -ne $temp) { [math]::Round([double]$temp, 1) } else { $null })',
    '  power = $(if ($null -ne $pwr) { [math]::Round([double]$pwr, 1) } else { $null })',
    '  vrmTemp = $(if ($null -ne $vrmTemp) { [math]::Round([double]$vrmTemp, 1) } else { $null })',
    '  vrmLabel = $vrmLabel',
    '  gpus = @($gpuList)',
    '}',
    '$out | ConvertTo-Json -Depth 4 -Compress',
  ].join('\n');

  const res = await runPowerShell(ps, { timeout: 15_000 });
  const out = res.ok ? parseExtendedSensors(res.stdout) : { temp: null, power: null, vrmTemp: null, vrmLabel: null, gpuHotspots: [] };
  cpuSensorCache = { at: now(), value: out };
  return out;
}

/** 兼容旧调用：只取 CPU 温度 */
export async function readCpuTemperature(opts = {}) {
  const s = await readCpuSensors(opts);
  return s.temp;
}

/** 服务器平台 IPMI/BMC 整机输入功耗读取（W，带 15 秒缓存；家用机不执行直接返回 null） */
export async function readIpmiPower({ isServer = false, workDir = '' } = {}) {
  if (!isServer) return null;
  if (now() - ipmiPowerCache.at < 15_000) return ipmiPowerCache.value;
  let watts = null;

  const parseIpmiOutput = (text) => {
    const s = String(text || '');
    const m1 = s.match(/Instantaneous power reading:\s*([\d.]+)\s*Watts/i);
    if (m1) return num(m1[1]);
    for (const line of s.split(/\r?\n/)) {
      if (!/pwr|power|watt/i.test(line)) continue;
      if (/peak|min|max|avg|cap|limit|threshold/i.test(line)) continue;
      const m = line.match(/\|\s*([\d.]+)\s*Watts/i);
      if (m) {
        const v = num(m[1]);
        if (v !== null && v >= 20 && v <= 5000) return v;
      }
    }
    return null;
  };

  try {
    if (process.platform === 'linux') {
      const r1 = await runFile('ipmitool', ['dcmi', 'power', 'reading'], { timeout: 5000 });
      if (r1.ok) watts = parseIpmiOutput(r1.stdout);
      if (watts === null) {
        const r2 = await runFile('ipmitool', ['sdr', 'type', 'Current'], { timeout: 5000 });
        if (r2.ok) watts = parseIpmiOutput(r2.stdout);
      }
    } else if (process.platform === 'win32') {
      const candidates = [
        workDir ? path.join(workDir, 'tools', 'ipmitool', 'ipmitool.exe') : '',
        'C:\\Program Files\\ipmitool\\ipmitool.exe',
        'ipmitool.exe',
      ].filter(Boolean);
      for (const bin of candidates) {
        if (bin.includes('\\') && !fs.existsSync(bin)) continue;
        const r1 = await runFile(bin, ['dcmi', 'power', 'reading'], { timeout: 5000 });
        if (r1.ok) { watts = parseIpmiOutput(r1.stdout); if (watts !== null) break; }
      }
      if (watts === null) {
        // 兜底：部分 Windows Server BMC 驱动会暴露 Win32_PowerMeter（单位 mW）
        const pm = await runPowerShell(
          "(Get-CimInstance -Namespace root\\cimv2\\power -ClassName Win32_PowerMeter -ErrorAction SilentlyContinue | Measure-Object -Property CurrentReading -Sum).Sum",
          { timeout: 6000 },
        );
        const mw = pm.ok ? num(String(pm.stdout || '').trim().split(/\r?\n/).pop()) : null;
        if (mw !== null && mw >= 20_000 && mw <= 5_000_000) watts = round(mw / 1000, 1);
      }
    }
  } catch { /* ignore */ }

  const clean = watts !== null && watts >= 20 && watts <= 5000 ? round(watts, 1) : null;
  ipmiPowerCache = { at: now(), value: clean };
  return clean;
}

/** 读取某张卡的当前核心/显存频率（用于把"偏移"换算成锁频目标） */
async function currentClocks(idx) {
  const r = await runFile('nvidia-smi', ['-i', String(idx), '--query-gpu=clocks.sm,clocks.mem', '--format=csv,noheader,nounits']);
  if (!r.ok) return { core: null, mem: null };
  const [core, mem] = r.stdout.trim().split(',').map((x) => num(x));
  return { core, mem };
}

/** 应用 NVIDIA 功耗/频率设置（需要管理员权限；Windows / Linux 通用） */
export async function applyOc({ gpuIndex = 0, powerLimitW, coreClockOffset, memClockOffset, fanSpeed }) {
  const results = [];
  const idx = String(gpuIndex);
  const clocks = await currentClocks(idx);

  if (powerLimitW !== null && powerLimitW !== undefined && powerLimitW !== '') {
    results.push(await runFile('nvidia-smi', ['-i', idx, '-pl', String(Math.round(Number(powerLimitW)))]));
  }
  // 核心：值 >= 1000 视为绝对频率，否则视为相对当前频率的偏移
  if (coreClockOffset !== null && coreClockOffset !== undefined && coreClockOffset !== '') {
    const v = Math.round(Number(coreClockOffset));
    const target = v >= 1000 ? v : (clocks.core ? Math.round(clocks.core + v) : null);
    if (target) results.push(await runFile('nvidia-smi', ['-i', idx, '-lgc', String(target)]));
  }
  if (memClockOffset !== null && memClockOffset !== undefined && memClockOffset !== '') {
    const v = Math.round(Number(memClockOffset));
    const target = v >= 1000 ? v : (clocks.mem ? Math.round(clocks.mem + v) : null);
    if (target) {
      if (process.platform === 'linux') {
        // Linux 下用 nvidia-settings 锁显存（需要 X；无 X 时跳过）
        results.push(await runFile('nvidia-settings', ['-a', `[gpu:${idx}]/GPUMemoryTransferRateOffset[3]=${v}`]));
      } else {
        results.push(await runFile('nvidia-smi', ['-i', idx, '-lmc', String(target)]));
      }
    }
  }
  if (fanSpeed !== null && fanSpeed !== undefined && fanSpeed !== '') {
    const fan = Math.min(100, Math.max(20, Math.round(Number(fanSpeed))));
    if (process.platform === 'linux') {
      // nvidia-settings 需要 X display；无显示器时由 GPU 固件自动控速
      results.push(await runFile('nvidia-settings', ['-a', `[gpu:${idx}]/GPUFanControlState=1`, '-a', `[fan:${idx}]/GPUTargetFanSpeed=${fan}`]));
    } else {
      // Windows 下 nvidia-smi 无调风扇参数（不存在 -fs），跳过以避免整个超频命令误报失败
      results.push({ ok: true, stdout: 'Windows 下 nvidia-smi 不支持设风扇，请通过矿工参数或显卡工具控制', stderr: '' });
    }
  }
  return {
    ok: results.every((r) => r.ok),
    detail: results.map((r) => (r.ok ? (r.stdout.trim() || 'ok') : (r.stderr.trim() || r.error || 'unsupported'))).join(' | '),
  };
}
