# 控制面子启动器（I-001）：只消费进程 env 与显式参数，不设硬编码凭据/库/路径。
# 由 scripts/start-all-services.ps1 拉起，也可单独调用（向后兼容旧 -Port 调用）。
# 用法：pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\start-control.ps1 [-Port 3096] [-Store <path>] [-Deployment <path>] [-Node <path>] [-Entry local|hosted] [-Seed]
param(
  [int]$Port = 3096,
  [string]$Store = '',
  [string]$Deployment = '',
  [string]$Node = '',
  [ValidateSet('', 'local', 'hosted')]
  [string]$Entry = '',
  [switch]$Seed
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$apiEntry = Join-Path $root 'packages\platform-control\lib\api-cli.js'
if (-not (Test-Path -LiteralPath $apiEntry)) {
  Write-Host "[FAIL] 控制面入口不存在（先构建 packages/platform-control）: $apiEntry" -ForegroundColor Red
  exit 1
}
if (-not $Node) { $Node = $env:START_PLATFORM_NODE }
if (-not $Node) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $Node = $cmd.Source }
}
if (-not $Node -or -not (Test-Path -LiteralPath $Node -PathType Leaf)) {
  Write-Host '[FAIL] 找不到 node 可执行文件：设置 START_PLATFORM_NODE 或确保 PATH 中有 node' -ForegroundColor Red
  exit 1
}
if (-not $Deployment) { $Deployment = $env:PLATFORM_WORKBENCH_DEPLOYMENT }
$isProduction = ($env:NODE_ENV -eq 'production')
if ($isProduction -and $Seed) {
  Write-Host '[FAIL] 生产入口禁止 --seed 合成演示数据' -ForegroundColor Red
  exit 1
}
if (-not $Entry) { $Entry = if ($isProduction) { 'hosted' } else { 'local' } }

$nodeArgs = @($apiEntry, '--port', "$Port", '--entry', $Entry)
if ($Deployment) { $nodeArgs += @('--deployment', $Deployment) }
if ($Store) { $nodeArgs += @('--store', $Store) }
if ($Seed) { $nodeArgs += '--seed' }

& $Node @nodeArgs
exit $LASTEXITCODE
