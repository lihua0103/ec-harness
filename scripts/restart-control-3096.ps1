# 控制面重启（STG-10）：先释放端口，再用权威库启动；由 scripts/supervise-services.ps1 调用。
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
& (Join-Path $PSScriptRoot 'start-control.ps1') -Port $Port
