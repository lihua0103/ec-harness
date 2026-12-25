# 控制面重启（STG-10）：先释放端口，再分离拉起权威库启动；由 scripts/supervise-services.ps1 调用。
# 用法：pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\restart-control-3096.ps1 [-Port 3096]
param([int]$Port = 3096)
$ErrorActionPreference = 'Stop'
Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
  Select-Object -ExpandProperty OwningProcess -Unique |
  ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }
$deadline = (Get-Date).AddSeconds(10)
do {
  Start-Sleep -Milliseconds 300
} while ((Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline)
# DEV-02：pwsh 路径交给 PATH 解析（Get-Command），不硬编码开发机安装路径；找不到 pwsh 时显式失败。
$ps = (Get-Command pwsh -ErrorAction Stop).Source
# 分离拉起（S-02）：start-control.ps1 里的 node 前台常驻，同步调用会把 supervise 守护循环
# 整体阻塞；Start-Process 立即返回，子进程输出落 TEMP 日志便于回查。
$outLog = Join-Path $env:TEMP ("start-control-{0}.out.log" -f $Port)
$errLog = Join-Path $env:TEMP ("start-control-{0}.err.log" -f $Port)
Start-Process -FilePath $ps -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $PSScriptRoot 'start-control.ps1'), '-Port', "$Port") -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog
