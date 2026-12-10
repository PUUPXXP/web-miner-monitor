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
  const skip = /(^|\/)(agent-state\.json|config\.json|logs\/|backup\/|staging\/|miners\/|node_modules\/|\.log$|\.md$)/;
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

function psSingleQuote(s) {
  return String(s ?? '').replace(/[\r\n\0]+/g, '').replace(/'/g, "''");
}

function sanitizeBaseUrl(raw) {
  const str = String(raw || '').trim().replace(/[\r\n\0]+/g, '').replace(/\/+$/, '');
  if (!str) return '';
  try {
    const u = new URL(str);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
    return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

/** 生成 Windows 一键安装脚本（PowerShell）；token 为空时走自动注册模式 */
export function installScript({ baseUrl, token = '', rigId = '', name = '', sshPubKey = '', enrollmentToken = '', withBom = false }) {
  const safeBase = psSingleQuote(sanitizeBaseUrl(baseUrl));
  const safeRigId = psSingleQuote(rigId);
  const safeToken = psSingleQuote(token);
  const safeName = psSingleQuote(name);
  const safeSshKey = psSingleQuote(String(sshPubKey || '').trim());
  const autoReg = !safeToken;
  const displayName = String(name || (autoReg ? '自动注册（按本机主机名）' : rigId)).replace(/[\r\n]+/g, ' ');
  const regBlock = autoReg ? [
    '  Write-Host "[1.5/4] 自动注册矿机到控制台 ($Server) ..." -ForegroundColor Cyan',
    "  $guid = (Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography' -Name MachineGuid -ErrorAction SilentlyContinue).MachineGuid",
    '  if (-not $guid) { $guid = [guid]::NewGuid().ToString() }',
    '  $sha = [System.Security.Cryptography.SHA256]::Create()',
    '  $hashBytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes("$env:COMPUTERNAME|$guid"))',
    "  $fp = 'mm-' + (-join ($hashBytes | ForEach-Object { $_.ToString('x2') })).Substring(0, 24)",
    `  $regBody = @{ fingerprint = $fp; hostname = $env:COMPUTERNAME; platform = 'win32'; enrollmentToken = '${psSingleQuote(enrollmentToken)}' } | ConvertTo-Json -Compress`,
    "  $regRes = Invoke-RestMethod -Method Post -Uri \"$Server/api/agent/register\" -ContentType 'application/json' -Body $regBody -UseBasicParsing -TimeoutSec 30",
    '  $RigId = $regRes.rigId',
    '  $Token = $regRes.token',
    '  $RigName = $regRes.name',
    '  Write-Host "    已注册：$RigName ($RigId)" -ForegroundColor Green',
  ].join('\r\n') : `  $RigName = '${safeName}'`;

  const lines = [
    '# ============================================================',
    '#  矿机监控采集端 一键安装（Windows / 支持右键 PowerShell 运行）',
    `#  矿机: ${displayName}`,
    '# ============================================================',
    'param([switch]$NoPause, [switch]$Elevated)',
    '',
    '# 0. 解除浏览器下载锁定标记 + 检测管理员权限（右键「使用 PowerShell 运行」时自动弹窗提权）',
    'if ($PSCommandPath) {',
    '  try { Unblock-File -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue } catch {}',
    '}',
    '$IsAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
    'if (-not $IsAdmin) {',
    '  if ($PSCommandPath -and -not $Elevated) {',
    '    Write-Host "检测到当前非管理员权限，正在请求管理员权限（UAC）重新打开安装窗口 ..." -ForegroundColor Yellow',
    '    try {',
    '      $argList = "-NoLogo -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Elevated"',
    '      if ($NoPause) { $argList += " -NoPause" }',
    '      Start-Process -FilePath "powershell.exe" -Verb RunAs -ArgumentList $argList',
    '      exit 0',
    '    } catch {',
    '      Write-Host ""',
    '      Write-Host "[错误] 未获得管理员权限（UAC 被取消或当前账号无管理员权限）。" -ForegroundColor Red',
    '      Write-Host "解决方法：开始菜单搜索 PowerShell -> 右键「以管理员身份运行」，再执行本脚本。" -ForegroundColor Yellow',
    '      if (-not $NoPause -and [Environment]::UserInteractive -and -not $env:CI) {',
    '        Write-Host ""',
    '        Read-Host "按回车键关闭窗口" | Out-Null',
    '      }',
    '      exit 1',
    '    }',
    '  }',
    '  Write-Host ""',
    '  Write-Host "[错误] 当前 PowerShell 窗口未以管理员身份运行！" -ForegroundColor Red',
    '  Write-Host "请关闭此窗口，开始菜单搜索 PowerShell -> 右键「以管理员身份运行」后重试。" -ForegroundColor Yellow',
    '  if (-not $NoPause -and [Environment]::UserInteractive -and -not $env:CI) {',
    '    Write-Host ""',
    '    Read-Host "按回车键关闭窗口" | Out-Null',
    '  }',
    '  exit 1',
    '}',
    '',
    '$LogFile = Join-Path $env:TEMP "miner-agent-install.log"',
    '$InstallFailed = $false',
    'try { Start-Transcript -Path $LogFile -Force | Out-Null } catch {}',
    '',
    'try {',
    "  $ErrorActionPreference = 'Stop'",
    "  $ProgressPreference = 'SilentlyContinue'",
    '  try {',
    '    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13',
    '  } catch {',
    '    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
    '  }',
    '',
    `  $Server  = '${safeBase}'`,
    `  $RigId   = '${safeRigId}'`,
    `  $Token   = '${safeToken}'`,
    "  $Install = 'C:\\ProgramData\\MinerMonitor'",
    '',
    '  if (-not $Server) { throw "服务器地址为空，请在控制台设置正确的访问地址后重新下载安装脚本" }',
    '',
    '  Write-Host "============================================================" -ForegroundColor DarkCyan',
    '  Write-Host "  矿机监控采集端安装程序 · 目标服务器: $Server" -ForegroundColor Cyan',
    '  Write-Host "  安装日志: $LogFile" -ForegroundColor DarkGray',
    '  Write-Host "============================================================" -ForegroundColor DarkCyan',
    '  Write-Host ""',
    '',
    '  $NodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source',
    "  if (-not $NodeExe -and (Test-Path 'C:\\Program Files\\nodejs\\node.exe')) { $NodeExe = 'C:\\Program Files\\nodejs\\node.exe' }",
    '  if ($NodeExe) {',
    '    try {',
    '      $nodeMajor = [int]((& $NodeExe -p "process.versions.node.split(\'.\')[0]") 2>$null)',
    '      if ($nodeMajor -lt 22) {',
    '        Write-Host "检测到旧版 Node.js (v$nodeMajor)，需要 >= 22.5，准备从国内镜像源升级 LTS v22.14.0 ..." -ForegroundColor Yellow',
    '        $NodeExe = $null',
    '      }',
    '    } catch {}',
    '  }',
    '',
    '  if (-not $NodeExe) {',
    '    Write-Host "[1/4] 未检测到 Node.js，正在从国内镜像源下载 LTS v22.14.0 ..." -ForegroundColor Cyan',
    "    $msi = Join-Path $env:TEMP 'node-v22.14.0-x64.msi'",
    '    $nodeMirrors = @(',
    "      'https://cdn.npmmirror.com/binaries/node/v22.14.0/node-v22.14.0-x64.msi',",
    "      'https://mirrors.aliyun.com/nodejs-release/v22.14.0/node-v22.14.0-x64.msi',",
    "      'https://mirrors.tuna.tsinghua.edu.cn/nodejs-release/v22.14.0/node-v22.14.0-x64.msi',",
    "      'https://mirrors.huaweicloud.com/nodejs/v22.14.0/node-v22.14.0-x64.msi',",
    "      'https://mirrors.ustc.edu.cn/node/v22.14.0/node-v22.14.0-x64.msi'",
    '    )',
    '    $dlOk = $false',
    '    $lastDlErr = ""',
    '    foreach ($u in $nodeMirrors) {',
    '      try {',
    '        Write-Host "    尝试国内镜像: $u" -ForegroundColor DarkGray',
    '        Remove-Item -Force $msi -ErrorAction SilentlyContinue',
    '        Invoke-WebRequest -Uri $u -OutFile $msi -UseBasicParsing -TimeoutSec 180',
    '        if ((Test-Path $msi) -and ((Get-Item $msi).Length -gt 15000000)) {',
    '          $dlOk = $true',
    '          Write-Host "    下载成功 ($([math]::Round((Get-Item $msi).Length / 1MB, 1)) MB)" -ForegroundColor Green',
    '          break',
    '        }',
    '      } catch {',
    '        $lastDlErr = $_.Exception.Message',
    '        Write-Host "    当前镜像不可达，自动切换下一个国内镜像 ..." -ForegroundColor Yellow',
    '      }',
    '    }',
    '    if (-not $dlOk) {',
    '      throw "所有国内 Node.js 镜像源均下载失败 ($lastDlErr)。请检查矿机外网连接，或手动安装：https://npmmirror.com/mirrors/node/v22.14.0/node-v22.14.0-x64.msi"',
    '    }',
    '    Write-Host "    正在静默安装 Node.js LTS（约需 15-40 秒）..." -ForegroundColor Cyan',
    '    $proc = Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /qn /norestart ADDLOCAL=ALL" -Wait -PassThru',
    '    if ($proc.ExitCode -ne 0 -and $proc.ExitCode -ne 3010) {',
    '      throw "Node.js MSI 安装返回错误码 $($proc.ExitCode)"',
    '    }',
    "    $env:Path = [System.Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path', 'User')",
    '    $NodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source',
    "    if (-not $NodeExe -and (Test-Path 'C:\\Program Files\\nodejs\\node.exe')) { $NodeExe = 'C:\\Program Files\\nodejs\\node.exe' }",
    "    if (-not $NodeExe) { throw 'Node.js 安装后未找到 node.exe，请手动安装：https://npmmirror.com/mirrors/node/' }",
    '  } else {',
    '    Write-Host "[1/4] 已检测到 Node.js: $NodeExe" -ForegroundColor Green',
    '  }',
    regBlock,
    '',
    '  Write-Host "[2/4] 下载采集端到 $Install ..." -ForegroundColor Cyan',
    '  New-Item -ItemType Directory -Force -Path $Install | Out-Null',
    "  $zip = Join-Path $env:TEMP 'miner-agent.zip'",
    "  Invoke-WebRequest -Uri \"$Server/api/agent/bundle\" -OutFile $zip -UseBasicParsing -TimeoutSec 60 -Headers @{ 'x-rig-token' = $Token }",
    "  if (Test-Path (Join-Path $Install 'agent')) { Remove-Item -Recurse -Force (Join-Path $Install 'agent') }",
    "  if (Test-Path (Join-Path $Install 'shared')) { Remove-Item -Recurse -Force (Join-Path $Install 'shared') }",
    '  Expand-Archive -Path $zip -DestinationPath $Install -Force',
    "  if (-not (Test-Path (Join-Path $Install 'agent\\agent.js'))) { throw '解压失败：未找到 agent\\agent.js' }",
    '',
    '  Write-Host "[3/4] 写入配置 ..." -ForegroundColor Cyan',
    '  $cfg = [ordered]@{',
    '    serverUrl   = $Server',
    '    token       = $Token',
    '    rigId       = $RigId',
    '    name        = $RigName',
    '    workDir     = $Install',
    "    minerPath   = (Join-Path $Install 'miners')",
    '    intervalSec = 5',
    '    allowUpdate = $true',
    '  }',
    '  $cfgJson = $cfg | ConvertTo-Json -Depth 5',
    '  # 显式使用无 BOM UTF-8，避免 PowerShell 5.1 写入 BOM 导致 JSON.parse 失败',
    "  [System.IO.File]::WriteAllText((Join-Path $Install 'config.json'), $cfgJson, (New-Object System.Text.UTF8Encoding($false)))",
    '',
    '  Write-Host "[3.5/4] 配置 Windows OpenSSH 调试连接 ..." -ForegroundColor Cyan',
    '  try {',
    '    $sshd = Get-Service -Name sshd -ErrorAction SilentlyContinue',
    '    if (-not $sshd) {',
    '      try {',
    "        Add-WindowsCapability -Online -Name 'OpenSSH.Server~~~~0.0.1.0' -ErrorAction Stop | Out-Null",
    '      } catch {',
    '        Write-Host "    系统更新源不可用，改从国内镜像源下载 Win32-OpenSSH ..." -ForegroundColor DarkGray',
    '        $sshZip = Join-Path $env:TEMP "OpenSSH-Win64.zip"',
    '        $sshDst = "C:\\Program Files\\OpenSSH"',
    '        $sshMirrors = @(',
    "          'https://ghfast.top/https://github.com/PowerShell/Win32-OpenSSH/releases/download/v9.8.1.0p1-Preview/OpenSSH-Win64.zip',",
    "          'https://ghproxy.net/https://github.com/PowerShell/Win32-OpenSSH/releases/download/v9.8.1.0p1-Preview/OpenSSH-Win64.zip'",
    '        )',
    '        $sshOk = $false',
    '        foreach ($su in $sshMirrors) {',
    '          try {',
    '            Remove-Item -Force $sshZip -ErrorAction SilentlyContinue',
    '            Invoke-WebRequest -Uri $su -OutFile $sshZip -UseBasicParsing -TimeoutSec 60',
    '            if ((Test-Path $sshZip) -and ((Get-Item $sshZip).Length -gt 500000)) { $sshOk = $true; break }',
    '          } catch {}',
    '        }',
    '        if ($sshOk) {',
    '          $sshTmp = Join-Path $env:TEMP "OpenSSH-extract"',
    '          Remove-Item -Recurse -Force $sshTmp -ErrorAction SilentlyContinue',
    '          Expand-Archive -Path $sshZip -DestinationPath $sshTmp -Force',
    '          New-Item -ItemType Directory -Force -Path $sshDst | Out-Null',
    '          $sub = Get-ChildItem $sshTmp | Where-Object { $_.PSIsContainer } | Select-Object -First 1',
    '          if ($sub) { Copy-Item -Path (Join-Path $sub.FullName "*") -Destination $sshDst -Recurse -Force }',
    '          else { Copy-Item -Path (Join-Path $sshTmp "*") -Destination $sshDst -Recurse -Force }',
    '          & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $sshDst "install-sshd.ps1") | Out-Null',
    '          Remove-Item -Recurse -Force $sshTmp, $sshZip -ErrorAction SilentlyContinue',
    '        }',
    '      }',
    '      $sshd = Get-Service -Name sshd -ErrorAction SilentlyContinue',
    '    }',
    '    if ($sshd) {',
    '      Set-Service -Name sshd -StartupType Automatic',
    "      if ($sshd.Status -ne 'Running') { Start-Service sshd }",
    "      if (-not (Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue)) {",
    "        New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 | Out-Null",
    '      }',
    `      $SshPubKey = '${safeSshKey}'`,
    '      if ($SshPubKey) {',
    "        $sshDir = 'C:\\ProgramData\\ssh'",
    '        New-Item -ItemType Directory -Force -Path $sshDir | Out-Null',
    "        $ak = Join-Path $sshDir 'administrators_authorized_keys'",
    "        $existing = if (Test-Path $ak) { Get-Content -Path $ak -Raw -ErrorAction SilentlyContinue } else { '' }",
    '        if (-not $existing -or ($existing -notlike "*$SshPubKey*")) {',
    '          # 显式无 BOM UTF-8，避免 PowerShell 5.1 写入 BOM 导致 OpenSSH 无法识别首行公钥',
    '          $prefix = if ($existing -and -not $existing.EndsWith("`n")) { "`n" } else { \'\' }',
    '          [System.IO.File]::AppendAllText($ak, $prefix + $SshPubKey + "`n", (New-Object System.Text.UTF8Encoding($false)))',
    '        }',
    "        icacls $ak /inheritance:r /grant 'Administrators:F' /grant 'SYSTEM:F' | Out-Null",
    '      }',
    "      Write-Host '    OpenSSH Server (TCP 22) 已启用' -ForegroundColor Green",
    '    }',
    '  } catch {',
    '    Write-Host "    OpenSSH 配置跳过（不影响采集端）: $($_.Exception.Message)" -ForegroundColor Yellow',
    '  }',
    '',
    '  Write-Host "[4/4] 注册开机自启计划任务 ..." -ForegroundColor Cyan',
    "  $taskName = 'MinerMonitorAgent'",
    '  $action = New-ScheduledTaskAction -Execute $NodeExe -Argument "`"$Install\\agent\\agent.js`" --config `"$Install\\config.json`"" -WorkingDirectory $Install',
    '  $trigger = New-ScheduledTaskTrigger -AtStartup',
    '  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances Parallel -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Seconds 0)',
    "  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest",
    '  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null',
    '  Start-ScheduledTask -TaskName $taskName',
    '',
    '  Write-Host ""',
    '  Write-Host "[OK] 安装完成！采集端已启动，约 10 秒后可在控制台看到该矿机。" -ForegroundColor Green',
    '  Write-Host "   配置文件: $Install\\config.json"',
    '  Write-Host "   运行日志: $Install\\logs\\agent.log"',
    '  Write-Host "   安装日志: $LogFile"',
    '  Write-Host "   卸载命令: Unregister-ScheduledTask -TaskName $taskName -Confirm:$false"',
    '} catch {',
    '  $InstallFailed = $true',
    '  Write-Host ""',
    '  Write-Host "============================================================" -ForegroundColor Red',
    '  Write-Host "  [安装失败] 捕获到异常（窗口已停住，可截图以下报错信息）：" -ForegroundColor Red',
    '  Write-Host "============================================================" -ForegroundColor Red',
    '  Write-Host "错误原因: $($_.Exception.Message)" -ForegroundColor Red',
    '  if ($_.InvocationInfo -and $_.InvocationInfo.ScriptLineNumber) {',
    '    Write-Host "出错位置: 第 $($_.InvocationInfo.ScriptLineNumber) 行 -> $($_.InvocationInfo.Line.Trim())" -ForegroundColor Yellow',
    '  }',
    '  Write-Host "完整日志已保存至: $LogFile" -ForegroundColor Yellow',
    '} finally {',
    '  try { Stop-Transcript | Out-Null } catch {}',
    '  # 通过右键「使用 PowerShell 运行」(.ps1 文件) 或报错时强制暂停，防止窗口闪退',
    '  if (-not $NoPause -and ($PSCommandPath -or $InstallFailed) -and [Environment]::UserInteractive -and -not $env:CI) {',
    '    Write-Host ""',
    '    Read-Host "按回车键关闭窗口" | Out-Null',
    '  }',
    '}',
    'if ($InstallFailed) { exit 1 }',
    '',
  ];

  const body = lines.join('\r\n');
  return withBom ? `\uFEFF${body}` : body;
}

/**
 * 生成免 ExecutionPolicy 限制的 Windows 双击批处理安装器（.bat，纯 ASCII 无 BOM）
 * 彻底绕过部分 Windows 系统默认 Restricted 执行策略拦截 .ps1 导致的瞬间红字闪退问题
 */
export function installBatScript({ baseUrl, token = '', rigId = '', name = '', sshPubKey = '', enrollmentToken = '' }) {
  const psContent = installScript({ baseUrl, token, rigId, name, sshPubKey, enrollmentToken, withBom: true });
  const psB64 = Buffer.from(psContent, 'utf8').toString('base64');
  const b64Chunks = psB64.match(/.{1,76}/g) || [];
  const echoB64 = b64Chunks.map((c) => `  echo ${c}`).join('\r\n');

  const lines = [
    '@echo off',
    'chcp 65001 >nul 2>nul',
    'title MinerMonitor Agent Installer',
    '',
    'net session >nul 2>nul',
    'if %errorlevel% neq 0 (',
    '  echo Requesting Administrator privilege ^(UAC^)...',
    '  powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath \'%~f0\' -Verb RunAs"',
    '  if %errorlevel% neq 0 (',
    '    echo.',
    '    echo [ERROR] Administrator privilege is required. Right-click this file and select Run as administrator.',
    '    pause',
    '    exit /b 1',
    '  )',
    '  exit /b 0',
    ')',
    '',
    'set "TMP_B64=%TEMP%\\mm-install-%RANDOM%%RANDOM%.b64"',
    'set "TMP_PS1=%TEMP%\\mm-install-%RANDOM%%RANDOM%.ps1"',
    '(',
    '  echo -----BEGIN CERTIFICATE-----',
    echoB64,
    '  echo -----END CERTIFICATE-----',
    ') > "%TMP_B64%"',
    '',
    'certutil -decode -f "%TMP_B64%" "%TMP_PS1%" >nul 2>nul',
    'del /f /q "%TMP_B64%" >nul 2>nul',
    'if not exist "%TMP_PS1%" (',
    '  echo [ERROR] Failed to unpack installer script.',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    'powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%TMP_PS1%" -NoPause',
    'set "EXIT_CODE=%errorlevel%"',
    'del /f /q "%TMP_PS1%" >nul 2>nul',
    'echo.',
    'pause',
    'exit /b %EXIT_CODE%',
    '',
  ];
  return lines.join('\r\n');
}
