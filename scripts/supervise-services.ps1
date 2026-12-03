# 服务守护（B1/B2）：监控控制面(3096)与 WebUI(3095，含知识服务 3098)，进程静默退出即自动重启。
# 用法（pwsh 7 隐藏拉起，避免可见窗口）：
#   D:\package\pwsh\pwsh.exe -NoProfile -ExecutionPolicy Bypass -File scripts\supervise-services.ps1
# 停止：删除 .runtime\supervise.pid 后结束该 PID，或直接 Stop-Process。
# 设计：单实例（PID 文件守卫）；每 15s 巡检；同一服务 60s 内最多重启一次（防重启风暴）；
#       重启委托 .runtime\restart-control-3096.ps1 / restart-web-3095.ps1（均 pwsh 7、先释放端口再绑定）。
param([int]$IntervalSeconds = 15, [int]$RestartCooldownSeconds = 60)
$ErrorActionPreference = 'Continue'
$root = 'D:\project\company\ec-clinical-dsh'
$logDir = Join-Path $root '.runtime\service-logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir 'supervise.log'
$pidFile = Join-Path $root '.runtime\supervise.pid'

function Write-Log([string]$Message) {
  $line = ('{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message)
  Add-Content -LiteralPath $log -Value $line -Encoding UTF8
  Write-Output $line
}

# 单实例守卫：PID 文件存在且对应进程存活则退出。
if (Test-Path $pidFile) {
  $old = (Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  if ($old -and (Get-Process -Id ([int]$old) -ErrorAction SilentlyContinue)) {
    Write-Output ("supervisor already running (pid {0}); 退出" -f $old)
    exit 0
  }
}
Set-Content -LiteralPath $pidFile -Value $PID -Encoding ASCII

function Test-Port([int]$Port) {
  return [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
}

# 每个服务：端口集合 + 重启脚本 + 上次重启时间（初值 0，保证首次可立即重启）。
$state = @{
  control = @{ Ports = @(3096);        Script = (Join-Path $root '.runtime\restart-control-3096.ps1'); Last = [datetime]::MinValue }
  web     = @{ Ports = @(3095, 3098);  Script = (Join-Path $root '.runtime\restart-web-3095.ps1');    Last = [datetime]::MinValue }
}

Write-Log ("supervisor started (pid {0}, interval {1}s)" -f $PID, $IntervalSeconds)
try {
  while ($true) {
    foreach ($name in 'control', 'web') {
      $svc = $state[$name]
      $down = @($svc.Ports | Where-Object { -not (Test-Port $_) })
      if ($down.Count -eq 0) { continue }
      $since = (Get-Date) - $svc.Last
      if ($since.TotalSeconds -lt $RestartCooldownSeconds) {
        Write-Log ("{0} 端口 {1} 未监听，但 {2}s 内刚重启过（冷却 {3}s），跳过" -f $name, ($down -join ','), [int]$since.TotalSeconds, $RestartCooldownSeconds)
        continue
      }
      Write-Log ("{0} 端口 {1} 未监听 → 触发重启" -f $name, ($down -join ','))
      $svc.Last = Get-Date
      & 'D:\package\pwsh\pwsh.exe' -NoProfile -ExecutionPolicy Bypass -File $svc.Script *>> $log
    }
    Start-Sleep -Seconds $IntervalSeconds
  }
} finally {
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
  Write-Log 'supervisor stopped'
}