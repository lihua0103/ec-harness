# 控制面常驻服务启动（STG-10 D3 收口）：默认使用权威库 <DSH_HOME>/platform/control.sqlite。
# 与旧 .runtime/start-control.ps1 的差别：不再传 --store workbench-startup.sqlite；
# 只有显式 -Store 才覆盖，缺省交给 api-cli 的规范默认（config.ts 的 CONTROL_STORE_FILENAME）。
# 用法：pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\start-control.ps1 [-Port 3096] [-Store <path>] [-Seed]
param(
  [int]$Port = 3096,
  [string]$Store = '',
  [string]$Deployment = $env:PLATFORM_WORKBENCH_DEPLOYMENT,
  [switch]$Seed
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $root 'packages\platform-control\lib\api-cli.js'
if (-not (Test-Path $entry)) {
  throw "控制面入口不存在（先构建 packages/platform-control）: $entry"
}
$node = 'D:\package\Nvm\nodejs\node.exe'
if (-not (Test-Path $node)) {
  $node = (Get-Command node -ErrorAction Stop).Source
}
$nodeArgs = @($entry, '--port', "$Port")
if ($Deployment) { $nodeArgs += @('--deployment', $Deployment) }
if ($Store) { $nodeArgs += @('--store', $Store) }
if ($Seed) { $nodeArgs += '--seed' }
# 未传 -Store 时不追加 --store：api-cli 用 <DSH_HOME>/platform/control.sqlite（权威且可写）。
& $node @nodeArgs
