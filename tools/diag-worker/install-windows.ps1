param(
  [Parameter(Mandatory = $true)][string]$ServerUrl,
  [Parameter(Mandatory = $true)][string]$WorkerId,
  [Parameter(Mandatory = $true)][string]$Token,
  [string]$Model = '',
  [string]$Effort = 'medium',
  [string]$InstallDir = 'C:\ProgramData\MinerDiagWorker'
)

$ErrorActionPreference = 'Stop'
$ServerUrl = $ServerUrl.TrimEnd('/')

Write-Host "==> 安装 AI 只读诊断节点 ($WorkerId) 到 $InstallDir" -ForegroundColor Cyan
New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
$sandboxDir = Join-Path $InstallDir 'sandbox'
New-Item -ItemType Directory -Path $sandboxDir -Force | Out-Null

# 1. 下载 diag-worker.mjs（使用窄权限 diag_worker Token）
$headers = @{ Authorization = "Bearer $Token"; 'x-diag-token' = $Token }
$workerJs = Join-Path $InstallDir 'diag-worker.mjs'
Invoke-RestMethod -Uri "$ServerUrl/api/diag/worker/script/diag-worker.mjs" -Headers $headers -OutFile $workerJs
if (-not (Test-Path $workerJs) -or ((Get-Item $workerJs).Length -lt 200)) {
  throw "下载 diag-worker.mjs 失败"
}

# 2. 探测 node 与 doubao 可执行路径
$nodeCmd = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $nodeCmd) {
  foreach ($cand in @('C:\Program Files\nodejs\node.exe', 'C:\ProgramData\MinerAgent\node\node.exe')) {
    if (Test-Path $cand) { $nodeCmd = $cand; break }
  }
}
if (-not $nodeCmd) { throw "未找到 Node.js，请先安装 Node.js >= 22" }

$doubaoCmd = $null
foreach ($cand in @(
  (Get-Command doubao.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1),
  (Get-Command doubao.cmd -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1),
  (Join-Path $env:APPDATA 'npm\doubao.exe'),
  (Join-Path $env:APPDATA 'npm\doubao.cmd')
)) {
  if ($cand -and (Test-Path $cand)) { $doubaoCmd = $cand; break }
}
if (-not $doubaoCmd) {
  $anyDoubao = Get-Command doubao -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1
  if ($anyDoubao -and $anyDoubao -match '\.ps1$') {
    $stem = $anyDoubao.Substring(0, $anyDoubao.Length - 4)
    if (Test-Path "$stem.exe") { $doubaoCmd = "$stem.exe" }
    elseif (Test-Path "$stem.cmd") { $doubaoCmd = "$stem.cmd" }
    else { $doubaoCmd = $anyDoubao }
  } elseif ($anyDoubao) {
    $doubaoCmd = $anyDoubao
  } else {
    $doubaoCmd = 'doubao'
  }
}

# 3. 写入无 BOM UTF-8 配置文件（兼容 PowerShell 5.1 与 Node.js JSON.parse）
$cfgPath = Join-Path $InstallDir 'diag-worker.json'
$cfgObj = [ordered]@{
  serverUrl    = $ServerUrl
  workerId     = $WorkerId
  token        = $Token
  doubaoBin    = $doubaoCmd
  model        = $Model
  effort       = $Effort
  pollSec      = 10
  heartbeatSec = 20
  timeoutSec   = 150
  sandboxDir   = $sandboxDir
}
$cfgJson = $cfgObj | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($cfgPath, $cfgJson, (New-Object System.Text.UTF8Encoding $false))

# 4. 检查豆包登录态（仅提示，不中断安装）
try {
  $authOut = & $doubaoCmd auth status 2>&1 | Out-String
  Write-Host "豆包 CLI 状态: $($authOut.Trim())" -ForegroundColor Gray
} catch {
  Write-Warning "无法自动验证豆包 CLI 登录态，请确保本账号已执行过 doubao login"
}

# 5. 创建并启动 Windows 计划任务（隐藏后台运行）
$taskName = 'MinerDiagWorker'
$runBat = Join-Path $InstallDir 'run-worker.cmd'
$logFile = Join-Path $InstallDir 'worker.log'
@"
@echo off
cd /d "$InstallDir"
:loop
"$nodeCmd" "$workerJs" --config "$cfgPath" >> "$logFile" 2>&1
timeout /t 10 /nobreak >nul
goto loop
"@ | Set-Content -Path $runBat -Encoding ASCII

$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$runBat`"" -WorkingDirectory $InstallDir
$triggerBoot = New-ScheduledTaskTrigger -AtStartup
$triggerLogon = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 3650)

$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing) {
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}
# 清理残留旧进程与旧日志，避免重启后混杂历史报错
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
  ($_.Name -eq 'node.exe' -and $_.CommandLine -like '*diag-worker.mjs*') -or
  ($_.Name -eq 'cmd.exe' -and $_.CommandLine -like '*run-worker.cmd*')
} | ForEach-Object {
  Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}
if (Test-Path $logFile) { Clear-Content -Path $logFile -ErrorAction SilentlyContinue }

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($triggerBoot, $triggerLogon) -Settings $settings -RunLevel Highest -Force | Out-Null
Start-ScheduledTask -TaskName $taskName

Write-Host "==> 安装并启动完成！计划任务: $taskName，等待 3 秒查看运行日志..." -ForegroundColor Green
Start-Sleep -Seconds 3
if (Test-Path $logFile) {
  Get-Content -Path $logFile -Tail 10 -Encoding UTF8
} else {
  Write-Host "日志文件尚未生成: $logFile" -ForegroundColor Yellow
}
