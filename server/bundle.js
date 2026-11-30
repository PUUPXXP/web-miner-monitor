// 采集端安装包：把 agent 运行所需文件打包为 zip，便于在矿机上用一条命令下载安装
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 生成 zip（deflate，UTF-8 文件名用通用 flag 0x0800） */
export function makeZip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const nameBuf = Buffer.from(name.replace(/\\/g, '/'), 'utf8');
    const crc = crc32(data);
    const compressed = zlib.deflateRawSync(data, { level: 7 });
    const useDeflate = compressed.length < data.length;
    const payload = useDeflate ? compressed : data;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, payload);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);

    offset += 30 + nameBuf.length + payload.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, end]);
}

export function buildAgentZip(projectRoot) {
  const agentDir = path.join(projectRoot, 'agent');
  const sharedDir = path.join(projectRoot, 'shared');
  const files = {};
  const skip = /(^|\/)(agent-state\.json|config\.json|logs\/|backup\/|staging\/|miners\/|node_modules\/|\.log$)/;
  const addDir = (dir, prefix) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = `${prefix}${e.name}`;
      if (skip.test(rel)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) addDir(full, `${rel}/`);
      else files[rel] = fs.readFileSync(full);
    }
  };
  addDir(agentDir, 'agent/');
  addDir(sharedDir, 'shared/');
  // 必须提供 type: module 的 package.json，否则 Node.js 在独立安装目录下无法解析 ESM
  files['package.json'] = JSON.stringify({
    name: 'miner-monitor-agent',
    version: '1.0.0',
    private: true,
    type: 'module',
  }, null, 2) + '\n';
  return makeZip(files);
}

/** 生成 Windows 一键安装脚本（PowerShell）；token 为空时走自动注册模式 */
export function installScript({ baseUrl, token = '', rigId = '', name = '', sshPubKey = '' }) {
  const safeBase = String(baseUrl || '').replace(/\/+$/, '');
  const safeSshKey = String(sshPubKey || '').trim().replace(/[\r\n]+/g, '').replace(/'/g, "''");
  const autoReg = !token;
  const displayName = name || (autoReg ? '自动注册（按本机主机名）' : rigId);
  const regBlock = autoReg ? `
Write-Host "[1.5/4] 自动注册矿机到控制台 ..." -ForegroundColor Cyan
$guid = (Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography' -Name MachineGuid -ErrorAction SilentlyContinue).MachineGuid
if (-not $guid) { $guid = [guid]::NewGuid().ToString() }
$sha = [System.Security.Cryptography.SHA256]::Create()
$hashBytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes("$env:COMPUTERNAME|$guid"))
$fp = 'mm-' + (-join ($hashBytes | ForEach-Object { $_.ToString('x2') })).Substring(0, 24)
$regBody = @{ fingerprint = $fp; hostname = $env:COMPUTERNAME; platform = 'win32' } | ConvertTo-Json -Compress
$regRes = Invoke-RestMethod -Method Post -Uri "$Server/api/agent/register" -ContentType 'application/json' -Body $regBody -UseBasicParsing
$RigId = $regRes.rigId
$Token = $regRes.token
$RigName = $regRes.name
Write-Host "    已注册：$RigName ($RigId)" -ForegroundColor Green
` : `$RigName = '${(name || '').replace(/'/g, "''")}'`;

  return `# ============================================================
#  矿机监控采集端 一键安装（Windows / PowerShell 管理员）
#  矿机: ${displayName}
# ============================================================
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Server  = '${safeBase}'
$RigId   = '${rigId}'
$Token   = '${token}'
$Install = 'C:\\ProgramData\\MinerMonitor'
$NodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $NodeExe -and (Test-Path 'C:\\Program Files\\nodejs\\node.exe')) { $NodeExe = 'C:\\Program Files\\nodejs\\node.exe' }

if (-not $NodeExe) {
  Write-Host "[1/4] 未检测到 Node.js，正在下载官方 LTS ..." -ForegroundColor Cyan
  $msi = Join-Path $env:TEMP 'node-lts.msi'
  Invoke-WebRequest -Uri 'https://nodejs.org/dist/v22.14.0/node-v22.14.0-x64.msi' -OutFile $msi -UseBasicParsing
  Start-Process msiexec.exe -ArgumentList "/i \`"$msi\`" /qn ADDLOCAL=ALL" -Wait
  # 刷新当前 PowerShell 会话 PATH，并兜底检查默认安装路径
  $env:Path = [System.Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path', 'User')
  $NodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $NodeExe -and (Test-Path 'C:\\Program Files\\nodejs\\node.exe')) { $NodeExe = 'C:\\Program Files\\nodejs\\node.exe' }
  if (-not $NodeExe) { throw 'Node.js 安装失败，请手动安装后重试：https://nodejs.org/' }
}
${regBlock}
Write-Host "[2/4] 下载采集端到 $Install ..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $Install | Out-Null
$zip = Join-Path $env:TEMP 'miner-agent.zip'
Invoke-WebRequest -Uri "$Server/api/agent/bundle" -OutFile $zip -UseBasicParsing -Headers @{ 'x-rig-token' = $Token }
if (Test-Path (Join-Path $Install 'agent')) { Remove-Item -Recurse -Force (Join-Path $Install 'agent') }
if (Test-Path (Join-Path $Install 'shared')) { Remove-Item -Recurse -Force (Join-Path $Install 'shared') }
Expand-Archive -Path $zip -DestinationPath $Install -Force
if (-not (Test-Path (Join-Path $Install 'agent\\agent.js'))) { throw '解压失败：未找到 agent/agent.js' }

Write-Host "[3/4] 写入配置 ..." -ForegroundColor Cyan
$cfg = [ordered]@{
  serverUrl   = $Server
  token       = $Token
  rigId       = $RigId
  name        = $RigName
  workDir     = $Install
  minerPath   = (Join-Path $Install 'miners')
  intervalSec = 5
  allowUpdate = $true
}
$cfgJson = $cfg | ConvertTo-Json -Depth 5
# 显式使用无 BOM UTF-8，避免 PowerShell 5.1 写入 BOM 导致 JSON.parse 失败
[System.IO.File]::WriteAllText((Join-Path $Install 'config.json'), $cfgJson, (New-Object System.Text.UTF8Encoding($false)))

Write-Host "[3.5/4] 配置 Windows OpenSSH 调试连接 ..." -ForegroundColor Cyan
try {
  $sshd = Get-Service -Name sshd -ErrorAction SilentlyContinue
  if (-not $sshd) {
    Add-WindowsCapability -Online -Name 'OpenSSH.Server~~~~0.0.1.0' -ErrorAction Stop | Out-Null
    $sshd = Get-Service -Name sshd -ErrorAction SilentlyContinue
  }
  if ($sshd) {
    Set-Service -Name sshd -StartupType Automatic
    if ($sshd.Status -ne 'Running') { Start-Service sshd }
    if (-not (Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue)) {
      New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 | Out-Null
    }
    $SshPubKey = '${safeSshKey}'
    if ($SshPubKey) {
      $sshDir = 'C:\\ProgramData\\ssh'
      New-Item -ItemType Directory -Force -Path $sshDir | Out-Null
      $ak = Join-Path $sshDir 'administrators_authorized_keys'
      $existing = if (Test-Path $ak) { Get-Content -Path $ak -Raw -ErrorAction SilentlyContinue } else { '' }
      if (-not $existing -or ($existing -notlike "*$SshPubKey*")) {
        Add-Content -Path $ak -Value $SshPubKey -Encoding UTF8
      }
      icacls $ak /inheritance:r /grant 'Administrators:F' /grant 'SYSTEM:F' | Out-Null
    }
    Write-Host '    OpenSSH Server (TCP 22) 已启用' -ForegroundColor Green
  }
} catch {
  Write-Host "    OpenSSH 配置跳过（不影响采集端）: $($_.Exception.Message)" -ForegroundColor Yellow
}

Write-Host "[4/4] 注册开机自启计划任务 ..." -ForegroundColor Cyan
$taskName = 'MinerMonitorAgent'
$action = New-ScheduledTaskAction -Execute $NodeExe -Argument "\`"$Install\\agent\\agent.js\`" --config \`"$Install\\config.json\`"" -WorkingDirectory $Install
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances Parallel -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $taskName

Write-Host ""
Write-Host "✅ 安装完成！采集端已启动，约 10 秒后可在控制台看到该矿机。" -ForegroundColor Green
Write-Host "   配置文件: $Install\\config.json"
Write-Host "   查看日志: $Install\\logs\\agent.log"
Write-Host "   卸载: Unregister-ScheduledTask -TaskName $taskName -Confirm:\$false"
`;
}
