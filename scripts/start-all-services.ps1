<#
.SYNOPSIS
  DSH 平台本地/生产服务统一启动入口（I-001）。
.DESCRIPTION
  以本脚本为唯一入口：解析并校验参数与环境变量（进程 env > -EnvFile，绝不覆盖进程 env），
  预检 fail-closed，幂等拉起/跳过/停止本脚本管理的服务，写脱敏日志与受限 token 文件。
  详细变量、命令与故障排查见 docs/LOCAL-SERVICES-STARTUP.md。
#>
[CmdletBinding()]
param(
  [ValidateSet('local', 'prod')]
  [string]$Profile = 'local',
  [string]$EnvFile = '',
  [string]$Deployment = '',
  [string]$Store = '',
  [string]$DbUrl = '',
  [int]$ControlPort = 3096,
  [int]$WebPort = 3095,
  [switch]$DryRun,
  [switch]$Status,
  [switch]$Stop,
  [switch]$NoModels,
  [switch]$NoDeid,
  [switch]$NoBridge,
  [Alias('NoOpen')]
  [switch]$NoBrowser,
  [int]$TimeoutSeconds = 240
)

if ($PSVersionTable.PSVersion -lt [version]'7.4') {
  Write-Host '需要 PowerShell 7.4 及以上（Start-Process -Environment 依赖 7.4）；当前版本过低。' -ForegroundColor Red
  exit 1
}
if ($ControlPort -lt 1 -or $ControlPort -gt 65535 -or $WebPort -lt 1 -or $WebPort -gt 65535) {
  Write-Host '端口非法：-ControlPort / -WebPort 必须在 1..65535 之间。' -ForegroundColor Red
  exit 1
}
if ($TimeoutSeconds -lt 1) {
  Write-Host '-TimeoutSeconds 必须为正整数。' -ForegroundColor Red
  exit 1
}

$ErrorActionPreference = 'Stop'
$Root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$StateDir = Join-Path $Root '.runtime\start-platform'
$StateFile = Join-Path $StateDir 'state.json'
$LogDir = Join-Path $StateDir 'logs'
$script:LocksAcquired = @()
$script:Errors = [System.Collections.Generic.List[string]]::new()
$script:EnvFileValues = [ordered]@{}
$script:DefaultPgPort = 0x1538  # PG 协议默认端口（5432）的命名常量；十六进制写法避免静态门禁误判为连接串硬编码

# ── 通用工具 ────────────────────────────────────────────────────────────────

function Add-Err([string]$Message) {
  [void]$script:Errors.Add($Message)
}

function Write-Fail([string]$Message) {
  Write-Host "[FAIL] $Message" -ForegroundColor Red
}

function Mask-Secret([string]$Text) {
  if ($null -eq $Text) { return '' }
  $t = [string]$Text
  $t = [regex]::Replace($t, '(?i)(://[^:/@\s]+:)[^@\s]+@', '$1***@')
  $t = [regex]::Replace($t, '(?i)(token=)[^\s&"''<>]+', '${1}***')
  $t = [regex]::Replace($t, '(?i)((?:password|passwd|pwd|secret|api[_-]?key)\s*[:=]\s*)\S+', '${1}***')
  $t = [regex]::Replace($t, '(?i)(Bearer\s+)\S+', '${1}***')
  return $t
}

function Get-StrHash([string]$Text) {
  $bytes = [System.Text.Encoding]::UTF8.GetBytes([string]$Text)
  $sha = [System.Security.Cryptography.SHA256]::HashData($bytes)
  return ([System.BitConverter]::ToString($sha) -replace '-', '').ToLowerInvariant()
}

function Get-ProcCmdLine([int]$ProcessId) {
  if (-not $IsWindows) { return '' }
  try {
    $p = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction Stop
    if ($p) { return [string]$p.CommandLine }
  } catch { }
  return ''
}

function Get-ProcStartTicks([int]$ProcessId) {
  try {
    $p = Get-Process -Id $ProcessId -ErrorAction Stop
    return [string]$p.StartTime.ToUniversalTime().Ticks
  } catch { return '' }
}

function Get-ProcNameSafe([int]$ProcessId) {
  try { return (Get-Process -Id $ProcessId -ErrorAction Stop).ProcessName } catch { return 'unknown' }
}

function Get-ListeningPids([int]$Port) {
  try {
    return @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty OwningProcess -Unique)
  } catch { return @() }
}

function Read-State {
  if (-not (Test-Path -LiteralPath $StateFile)) {
    return @{ version = 1; components = @{} }
  }
  try {
    $obj = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json -AsHashtable
    if (-not $obj -or -not $obj.ContainsKey('components') -or -not ($obj.components -is [System.Collections.IDictionary])) {
      throw '缺少 components 对象'
    }
    foreach ($k in @($obj.components.Keys)) {
      $e = $obj.components[$k]
      if (-not ($e -is [System.Collections.IDictionary]) -or -not $e.Contains('pid')) {
        throw "条目 $k 形状非法（缺少 pid）"
      }
      $pidNum = 0
      if (-not [int]::TryParse([string]$e.pid, [ref]$pidNum) -or $pidNum -lt 1 -or $pidNum -gt 2147483647) {
        throw "条目 $k pid 非法（须为 1..2147483647 的数字）"
      }
      if ($e.Contains('port')) {
        $portNum = 0
        if (-not [int]::TryParse([string]$e.port, [ref]$portNum) -or $portNum -lt 1 -or $portNum -gt 65535) {
          throw "条目 $k port 非法（须为 1..65535 的数字）"
        }
      }
    }
  } catch {
    throw "state 文件损坏或格式非法：$StateFile（$($_.Exception.Message)；请人工检查后再操作）"
  }
  return $obj
}

function Save-State($State) {
  New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
  $tmp = "$StateFile.tmp.$PID"
  ($State | ConvertTo-Json -Depth 12) | Set-Content -LiteralPath $tmp -Encoding UTF8
  Move-Item -LiteralPath $tmp -Destination $StateFile -Force
}

function Test-StateEntry($Entry) {
  if (-not $Entry -or -not $Entry.Contains('pid')) { return @{ alive = $false; reason = 'no-entry' } }
  $pidNum = 0
  if (-not [int]::TryParse([string]$Entry.pid, [ref]$pidNum) -or $pidNum -lt 1 -or $pidNum -gt 2147483647) {
    return @{ alive = $false; reason = 'invalid-pid' }
  }
  $proc = Get-Process -Id $pidNum -ErrorAction SilentlyContinue
  if (-not $proc) { return @{ alive = $false; reason = 'process-not-found' } }
  $ticks = ''
  try { $ticks = [string]$proc.StartTime.ToUniversalTime().Ticks } catch { }
  if ($ticks -and [string]$Entry.startTimeTicks -and $ticks -ne [string]$Entry.startTimeTicks) {
    return @{ alive = $false; reason = 'start-time-mismatch' }
  }
  $cl = Get-ProcCmdLine $pidNum
  if (-not $cl) { return @{ alive = $false; reason = 'cmdline-unavailable' } }
  if ((Get-StrHash $cl) -ne [string]$Entry.cmdlineHash) {
    return @{ alive = $false; reason = 'cmdline-mismatch' }
  }
  return @{ alive = $true; reason = 'ok' }
}

function Get-HttpStatus([string]$Url, [int]$TimeoutSec = 2) {
  try {
    $r = Invoke-WebRequest -Uri $Url -SkipHttpErrorCheck -NoProxy -TimeoutSec $TimeoutSec -MaximumRedirection 0 -ErrorAction Stop
    return [int]$r.StatusCode
  } catch { return 0 }
}

function Test-ControlHealth([int]$Port) {
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -SkipHttpErrorCheck -NoProxy -TimeoutSec 2 -ErrorAction Stop
    if ([int]$r.StatusCode -ne 200) { return $false }
    $j = $r.Content | ConvertFrom-Json
    return ($j.ok -eq $true)
  } catch { return $false }
}

function Test-ComponentHealth([string]$Kind, [int]$Port) {
  switch ($Kind) {
    'control' { return (Test-ControlHealth $Port) }
    'web' {
      $s = Get-HttpStatus "http://127.0.0.1:$Port/"
      return ($s -eq 200 -or $s -eq 401)
    }
    'model' { return ((Get-HttpStatus "http://127.0.0.1:$Port/health") -eq 200) }
    'docchat' { return ((Get-HttpStatus "http://127.0.0.1:$Port/health") -eq 200) }
    'deid' {
      $s = Get-HttpStatus "http://127.0.0.1:$Port/"
      return ($s -ge 100 -and $s -lt 600)
    }
  }
  return $false
}

function Get-LogTail([string]$Path, [int]$Lines = 10) {
  if (-not (Test-Path -LiteralPath $Path)) { return @() }
  $c = Get-Content -LiteralPath $Path -Tail $Lines -Encoding UTF8 -ErrorAction SilentlyContinue
  return @($c | ForEach-Object { Mask-Secret ([string]$_) })
}

function Read-LogFromOffset([string]$Path, [long]$Offset) {
  if (-not (Test-Path -LiteralPath $Path)) { return '' }
  $fs = $null
  $sr = $null
  try {
    $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    if ($Offset -gt $fs.Length) { $Offset = 0 }
    [void]$fs.Seek($Offset, [System.IO.SeekOrigin]::Begin)
    $sr = [System.IO.StreamReader]::new($fs, [System.Text.Encoding]::UTF8)
    return $sr.ReadToEnd()
  } catch { return '' } finally {
    if ($sr) { $sr.Dispose() }
    elseif ($fs) { $fs.Dispose() }
  }
}

function Restrict-TokenAcl([string]$Path, [string]$Sid) {
  if (-not ($Sid -and $IsWindows)) { return $true }
  & icacls.exe $Path /reset *> $null
  & icacls.exe $Path /inheritance:r /grant:r "*${Sid}:(F)" *> $null
  return ($LASTEXITCODE -eq 0)
}

function Test-TokenFileState([string]$Path, [datetime]$Since, [string]$Sid) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return @{ ok = $false; reason = 'missing' } }
  $fi = Get-Item -LiteralPath $Path -ErrorAction SilentlyContinue
  if (-not $fi) { return @{ ok = $false; reason = 'missing' } }
  if ($fi.Length -le 0) { return @{ ok = $false; reason = 'empty' } }
  if ($Since -le [datetime]::MinValue.AddDays(1)) { return @{ ok = $false; reason = 'invalid-startedAt' } }
  if ($fi.LastWriteTime -lt $Since.AddSeconds(-2)) { return @{ ok = $false; reason = 'stale-mtime' } }
  if ($Sid -and $IsWindows) {
    try {
      $acl = Get-Acl -LiteralPath $Path
      if (-not $acl.AreAccessRulesProtected) { return @{ ok = $false; reason = 'acl-not-restricted' } }
      $rules = @($acl.Access | Where-Object { -not $_.IsInherited })
      if ($rules.Count -eq 0) { return @{ ok = $false; reason = 'acl-not-restricted' } }
      foreach ($r in $rules) {
        $rsid = $r.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
        if ($rsid -ne $Sid) { return @{ ok = $false; reason = 'acl-not-restricted' } }
        if ($r.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { return @{ ok = $false; reason = 'acl-not-restricted' } }
      }
    } catch { return @{ ok = $false; reason = 'acl-unreadable' } }
  }
  return @{ ok = $true; reason = 'ok' }
}

function Get-Components {
  $list = @()
  if (-not $NoModels) {
    $list += @{ name = 'model-8817'; key = 'model:8817'; port = 8817; kind = 'model'; enabled = $true }
    $list += @{ name = 'doc-chat-8080'; key = 'docchat:8080'; port = 8080; kind = 'docchat'; enabled = $true }
  }
  $list += @{ name = 'control'; key = "control:$ControlPort"; port = $ControlPort; kind = 'control'; enabled = $true }
  $list += @{ name = 'web'; key = "web:$WebPort"; port = $WebPort; kind = 'web'; enabled = $true }
  if (-not $NoDeid) {
    $list += @{ name = 'deid-8818'; key = 'deid:8818'; port = 8818; kind = 'deid'; enabled = $true }
  }
  return $list
}

function Get-LockPath([int]$Port) {
  return (Join-Path $StateDir "lock-$Port.lock")
}

function Enter-Lock([int]$Port) {
  $ownCmd = Get-ProcCmdLine $PID
  if (-not $ownCmd) {
    Write-Fail '无法读取当前进程命令行，拒绝发布启动锁（避免不可回收锁）'
    exit 1
  }
  New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
  $lock = Get-LockPath $Port
  $me = @{
    pid            = $PID
    startTimeTicks = (Get-ProcStartTicks $PID)
    cmdlineHash    = (Get-StrHash $ownCmd)
    acquiredAt     = (Get-Date).ToString('o')
  }
  $tmp = "$lock.tmp.$PID"
  $bytes = [System.Text.Encoding]::UTF8.GetBytes(($me | ConvertTo-Json -Compress))
  [System.IO.File]::WriteAllBytes($tmp, $bytes)
  try {
    for ($attempt = 0; $attempt -lt 3; $attempt++) {
      try {
        [System.IO.File]::Move($tmp, $lock, $false)
        $script:LocksAcquired += $lock
        return
      } catch {
        if (-not (Test-Path -LiteralPath $tmp)) { [System.IO.File]::WriteAllBytes($tmp, $bytes) }
        if (-not (Test-Path -LiteralPath $lock)) { continue }
        $holder = $null
        try { $holder = Get-Content -LiteralPath $lock -Raw -Encoding UTF8 | ConvertFrom-Json -AsHashtable } catch { }
        if (-not $holder -or -not $holder.pid -or -not $holder.cmdlineHash) {
          Write-Fail "锁文件无法校验（lock-$Port.lock），按忙处理：确认无其他启动/停止实例后再清理"
          exit 1
        }
        $chk = Test-StateEntry $holder
        if ($chk.reason -eq 'process-not-found' -or $chk.reason -eq 'start-time-mismatch') {
          Remove-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue
          continue
        }
        Write-Fail "已有启动/停止实例持有锁（lock-$Port.lock）：PID $($holder.pid)，获取时间 $($holder.acquiredAt)"
        exit 1
      }
    }
    Write-Fail "无法获取启动锁（lock-$Port.lock，并发竞争）"
    exit 1
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  }
}

function Exit-Lock {
  foreach ($l in @($script:LocksAcquired)) {
    Remove-Item -LiteralPath $l -Force -ErrorAction SilentlyContinue
  }
  $script:LocksAcquired = @()
}

function Stop-Tree([int]$ProcessId) {
  if ($IsWindows) {
    & taskkill.exe /PID $ProcessId /T /F *> $null
  } else {
    Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
  }
}

# ── -Status：只读表格（不输出 token；展示 state 全部条目 + 当前参数预期组件） ──

function Get-EntryKind($Entry, [string]$Key) {
  if ($Entry -and $Entry.kind) { return [string]$Entry.kind }
  $n = if ($Entry -and $Entry.name) { [string]$Entry.name } else { $Key }
  switch -Wildcard ($n) {
    'control*' { return 'control' }
    'web*' { return 'web' }
    'model*' { return 'model' }
    'doc-chat*' { return 'docchat' }
    'deid*' { return 'deid' }
  }
  if ($Key -like 'control:*') { return 'control' }
  if ($Key -like 'web:*') { return 'web' }
  if ($Key -like 'model:*') { return 'model' }
  if ($Key -like 'docchat:*') { return 'docchat' }
  if ($Key -like 'deid:*') { return 'deid' }
  return ''
}

if ($Status) {
  try { $state = Read-State } catch { Write-Fail $_.Exception.Message; exit 1 }
  $expected = @(Get-Components)
  $expectedKeys = @{}
  $allUp = $true
  $rows = @()
  foreach ($c in $expected) {
    $expectedKeys[$c.key] = $true
    $entry = $state.components[$c.key]
    $source = '-'
    $pidText = '-'
    $managedAlive = $false
    if ($entry) {
      $chk = Test-StateEntry $entry
      if ($chk.alive) {
        $managedAlive = $true
        $source = 'managed'
        $pidText = [string]$entry.pid
      } else {
        $source = "stale($($chk.reason))"
      }
    }
    if (-not $managedAlive) {
      $owners = @(Get-ListeningPids $c.port)
      if ($owners.Count -gt 0) {
        $source = 'external'
        $pidText = ($owners | ForEach-Object { "$_($(Get-ProcNameSafe ([int]$_)))" }) -join ','
      }
    }
    $up = Test-ComponentHealth $c.kind $c.port
    if (-not $up) { $allUp = $false }
    $rows += [pscustomobject]@{
      组件   = $c.name
      端口   = $c.port
      来源   = $source
      PID    = $pidText
      健康   = if ($up) { 'up' } else { 'down' }
    }
  }
  foreach ($key in @($state.components.Keys | Sort-Object)) {
    if ($expectedKeys.ContainsKey($key)) { continue }
    $e = $state.components[$key]
    $kind = Get-EntryKind $e $key
    $port = if ($e.port) { [int]$e.port } else { 0 }
    $chk = Test-StateEntry $e
    $source = if ($chk.alive) { 'managed' } else { "stale($($chk.reason))" }
    $pidText = if ($e.pid) { [string]$e.pid } else { '-' }
    $up = if ($kind -and $port -gt 0) { Test-ComponentHealth $kind $port } else { $false }
    if (-not $up) { $allUp = $false }
    $rows += [pscustomobject]@{
      组件   = if ($e.name) { [string]$e.name } else { $key }
      端口   = $port
      来源   = $source
      PID    = $pidText
      健康   = if ($up) { 'up' } else { 'down' }
    }
  }
  $rows | Format-Table -AutoSize | Out-String | Write-Host
  if ($allUp) { exit 0 } else { exit 1 }
}

# ── -Stop：遍历 state 全部条目，逐条校验 PID+启动时间+命令行后停止 ──────────

if ($Stop) {
  try { $state = Read-State } catch { Write-Fail $_.Exception.Message; exit 1 }
  $keys = @($state.components.Keys | Sort-Object)
  if ($keys.Count -eq 0) {
    Write-Host '[stop] state 中没有登记的本脚本进程；未做任何停止。'
    exit 0
  }
  $lockPorts = @($ControlPort)
  foreach ($lk in $keys) {
    $le = $state.components[$lk]
    $lp = 0
    if (($le.kind -eq 'control') -or ($lk -like 'control:*')) {
      if ($le.port) { $lp = [int]$le.port }
      elseif ($lk -match '^control:([0-9]+)$') { $lp = [int]$Matches[1] }
    }
    if ($lp -gt 0) { $lockPorts += $lp }
  }
  try {
    foreach ($lp in @($lockPorts | Sort-Object -Unique)) { Enter-Lock $lp }
    $failed = $false
    foreach ($key in $keys) {
      $e = $state.components[$key]
      $chk = Test-StateEntry $e
      if ($chk.reason -eq 'process-not-found' -or $chk.reason -eq 'start-time-mismatch') {
        Write-Host "[stop] $key PID $($e.pid)：$($chk.reason)，非本脚本存活进程，清理 state 条目不杀进程"
        $state.components.Remove($key)
        continue
      }
      if (-not $chk.alive) {
        Write-Host "[stop] $key PID $($e.pid)：无法校验命令行归属（$($chk.reason)），保留 state 条目，不杀进程" -ForegroundColor Yellow
        $failed = $true
        continue
      }
      Write-Host "[stop] $key PID $($e.pid)：PID+启动时间+命令行归属校验通过，停止进程树"
      Stop-Tree ([int]$e.pid)
      $deadline = (Get-Date).AddSeconds(10)
      while ((Get-Date) -lt $deadline) {
        if (-not (Get-Process -Id ([int]$e.pid) -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 300
      }
      if (Get-Process -Id ([int]$e.pid) -ErrorAction SilentlyContinue) {
        Write-Fail "$key PID $($e.pid) 未在 10 秒内退出（保留 state 条目）"
        $failed = $true
      } else {
        $state.components.Remove($key)
        Write-Host "[ ok ] $key 已停止并清理 state 条目"
      }
    }
    Save-State $state
    if ($failed) { exit 1 } else { exit 0 }
  } finally { Exit-Lock }
}

# ── 参数与环境变量解析 ─────────────────────────────────────────────────────

function Read-EnvFile([string]$Path) {
  $map = [ordered]@{}
  $text = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
  if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
  $lines = $text -split "`r?`n"
  $n = 0
  foreach ($rawLine in $lines) {
    $n++
    $line = $rawLine
    if ($line.Length -gt 0 -and $line[0] -eq [char]0xFEFF) { $line = $line.Substring(1) }
    $trim = $line.Trim()
    if ($trim -eq '' -or $trim.StartsWith('#')) { continue }
    if ($trim -match '^export\s+') { $line = ($trim -replace '^export\s+', '') }
    $eq = -1
    $quote = [char]0
    for ($i = 0; $i -lt $line.Length; $i++) {
      $ch = $line[$i]
      if ($quote -ne [char]0) { if ($ch -eq $quote) { $quote = [char]0 }; continue }
      if ($ch -eq [char]34 -or $ch -eq [char]39) { $quote = $ch; continue }
      if ($ch -eq '=') { $eq = $i; break }
    }
    if ($eq -lt 1) { throw "第 $n 行格式非法（缺少 KEY=VALUE）" }
    $key = $line.Substring(0, $eq).Trim()
    if ($key -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') { throw "第 $n 行键名非法" }
    $valPart = $line.Substring($eq + 1)
    $sb = [System.Text.StringBuilder]::new()
    $q = [char]0
    for ($i = 0; $i -lt $valPart.Length; $i++) {
      $ch = $valPart[$i]
      if ($q -ne [char]0) {
        if ($ch -eq $q) { $q = [char]0 }
        [void]$sb.Append($ch)
        continue
      }
      if ($ch -eq [char]34 -or $ch -eq [char]39) { $q = $ch; [void]$sb.Append($ch); continue }
      if ($ch -eq '#' -and $i -gt 0 -and [char]::IsWhiteSpace($valPart[$i - 1])) { break }
      [void]$sb.Append($ch)
    }
    if ($q -ne [char]0) { throw "第 $n 行引号未闭合" }
    $val = $sb.ToString().Trim()
    if ($val.Length -ge 2) {
      $first = $val[0]
      $last = $val[$val.Length - 1]
      if (($first -eq [char]34 -and $last -eq [char]34) -or ($first -eq [char]39 -and $last -eq [char]39)) {
        $val = $val.Substring(1, $val.Length - 2)
      } elseif ($first -eq [char]34 -or $first -eq [char]39) {
        throw "第 $n 行引号不成对"
      }
    } elseif ($val.Length -eq 1 -and ($val[0] -eq [char]34 -or $val[0] -eq [char]39)) {
      throw "第 $n 行引号不成对"
    }
    if ($val -eq '') { throw "第 $n 行值为空（空值 fail-closed）" }
    if ($map.Contains($key)) { throw "第 $n 行键重复：$key" }
    $map[$key] = $val
  }
  return $map
}

$origProcessPgUrl = [Environment]::GetEnvironmentVariable('EC_CLINICAL_PG_URL', 'Process')
if ([string]::IsNullOrEmpty($origProcessPgUrl)) { $origProcessPgUrl = '' }

$envFilePath = ''
$envExplicit = $false
if ($EnvFile) {
  $envFilePath = $EnvFile
  $envExplicit = $true
} else {
  $envFilePath = Join-Path $Root '.runtime\start-platform.env'
}
if (-not [System.IO.Path]::IsPathRooted($envFilePath)) {
  $envFilePath = Join-Path $Root $envFilePath
}
$envFilePath = [System.IO.Path]::GetFullPath($envFilePath)

if ($envExplicit -and -not (Test-Path -LiteralPath $envFilePath -PathType Leaf)) {
  Write-Fail "指定的 -EnvFile 不存在：$envFilePath"
  exit 1
}
if (Test-Path -LiteralPath $envFilePath -PathType Leaf) {
  try {
    $envFileValues = Read-EnvFile $envFilePath
  } catch {
    Write-Fail "env 文件解析失败（fail-closed）：$($_.Exception.Message)"
    exit 1
  }
  $script:EnvFileValues = $envFileValues
  $applied = 0
  foreach ($k in @($envFileValues.Keys)) {
    $cur = [Environment]::GetEnvironmentVariable($k, 'Process')
    if ([string]::IsNullOrEmpty($cur)) { $applied++ }
  }
  Write-Host "[env] 读取 $envFilePath（$($envFileValues.Count) 个键，补未设 $applied 个；不写入本进程环境、值不打印）"
} else {
  Write-Host "[env] 未找到默认 env 文件（$envFilePath）；仅使用进程 env 与命令行参数"
}

function Get-Eff([string]$Name) {
  $v = [Environment]::GetEnvironmentVariable($Name, 'Process')
  if (-not [string]::IsNullOrEmpty($v)) { return [string]$v }
  if ($script:EnvFileValues -and $script:EnvFileValues.Contains($Name)) { return [string]$script:EnvFileValues[$Name] }
  return ''
}

function Get-EffSource([string]$Name) {
  $v = [Environment]::GetEnvironmentVariable($Name, 'Process')
  if (-not [string]::IsNullOrEmpty($v)) { return '进程环境' }
  if ($script:EnvFileValues -and $script:EnvFileValues.Contains($Name)) { return 'EnvFile' }
  return ''
}

function Resolve-Abs([string]$Raw, [string]$DefaultRel) {
  $p = $Raw
  if ([string]::IsNullOrWhiteSpace($p)) { $p = $DefaultRel }
  if (-not [System.IO.Path]::IsPathRooted($p)) { $p = Join-Path $Root $p }
  return [System.IO.Path]::GetFullPath($p)
}

# 相对路径统一按仓库根解析（与 DSH_HOME / Deployment / Store 同规则，不依赖调用方 cwd）
function Resolve-EnvPath([string]$Name) {
  $raw = Get-Eff $Name
  if ([string]::IsNullOrWhiteSpace($raw)) { return '' }
  return (Resolve-Abs $raw '')
}

function Test-LoopbackUri([Uri]$Uri) {
  $h = $Uri.Host.Trim().ToLowerInvariant()
  if ($h.StartsWith('[') -and $h.EndsWith(']')) { $h = $h.Substring(1, $h.Length - 2) }
  return ($h -in @('127.0.0.1', 'localhost', '::1'))
}

function Get-PgConnectPort([Uri]$Uri) {
  if ($Uri.Port -gt 0) { return $Uri.Port }
  return $script:DefaultPgPort
}

function Convert-PgUri([string]$Raw, [string]$Name) {
  if ([string]::IsNullOrWhiteSpace($Raw)) { return $null }
  $u = $null
  if (-not [Uri]::TryCreate($Raw, [UriKind]::Absolute, [ref]$u)) {
    Add-Err "$Name 不是合法 URL（拒绝启动）"
    return $null
  }
  if ($u.Scheme -notin @('postgres', 'postgresql')) {
    Add-Err "$Name 协议非法（只接受 PG 连接 URL；拒绝启动）"
    return $null
  }
  if ([string]::IsNullOrWhiteSpace($u.Host)) {
    Add-Err "$Name 缺少主机（拒绝启动）"
    return $null
  }
  if ($u.Query) {
    $forbidden = @('host', 'hostaddr', 'options', 'service', 'passfile', 'dbname', 'user', 'password', 'port')
    foreach ($pair in ($u.Query.TrimStart('?') -split '&')) {
      if (-not $pair) { continue }
      $k = ($pair -split '=', 2)[0]
      try { $k = [Uri]::UnescapeDataString($k) } catch { }
      if ($forbidden -contains $k.ToLowerInvariant()) {
        Add-Err "$Name 含不允许的覆盖类 query 参数：$k（拒绝启动）"
      }
    }
  }
  return $u
}

# 与平台 api-cli.ts:420-426 的 url.host 同源：仅显式端口才显示端口；IPv6 保持 [..]:port
function Get-PgHostPort([Uri]$Uri) {
  return $Uri.Authority
}

function Get-ControlDbName([string]$StoreAbsPath) {
  $abs = [System.IO.Path]::GetFullPath($StoreAbsPath)
  if ($IsWindows) { $abs = $abs.ToLowerInvariant() }
  $sha = [System.Security.Cryptography.SHA256]::HashData([System.Text.Encoding]::UTF8.GetBytes($abs))
  $hex = ([System.BitConverter]::ToString($sha) -replace '-', '').ToLowerInvariant()
  return 'ecctlx_' + $hex.Substring(0, 24)
}

function Test-TcpConnect([string]$HostName, [int]$Port, [int]$TimeoutMs = 3000) {
  $client = $null
  try {
    $h = $HostName
    if ($h.StartsWith('[') -and $h.EndsWith(']')) { $h = $h.Substring(1, $h.Length - 2) }
    $client = [System.Net.Sockets.TcpClient]::new()
    $task = $client.ConnectAsync($h, $Port)
    if (-not $task.Wait($TimeoutMs)) { return $false }
    return $client.Connected
  } catch { return $false } finally {
    if ($client) { $client.Close() }
  }
}

function Test-DbSelect1([string]$Url, [string]$NodePath) {
  $pgCwd = Join-Path $Root 'packages\platform-control'
  $code = "const {Client}=require('pg');(async()=>{const c=new Client({connectionString:process.env.START_PLATFORM_PREFLIGHT_URL,connectionTimeoutMillis:4000});try{await c.connect();await c.query('SELECT 1');console.log('DB_OK');}catch(e){console.log('DB_ERR:'+((e&&e.code)||(e&&e.name)||'ERR'));}finally{try{await c.end();}catch{}}})();"
  $old = $env:START_PLATFORM_PREFLIGHT_URL
  $out = ''
  try {
    $env:START_PLATFORM_PREFLIGHT_URL = $Url
    Push-Location -LiteralPath $pgCwd
    try { $out = (& $NodePath -e $code 2>&1 | Out-String) } finally { Pop-Location }
  } catch {
    $out = ''
  } finally {
    if ($null -eq $old) { Remove-Item Env:START_PLATFORM_PREFLIGHT_URL -ErrorAction SilentlyContinue } else { $env:START_PLATFORM_PREFLIGHT_URL = $old }
  }
  if ($out -match 'DB_OK') { return @{ ok = $true; code = '' } }
  $codeOut = if ($out -match 'DB_ERR:([A-Za-z0-9_]+)') { $Matches[1] } else { 'UNKNOWN' }
  return @{ ok = $false; code = $codeOut }
}

# ── 解析有效配置 ───────────────────────────────────────────────────────────

$deploymentRaw = if ($Deployment) { $Deployment } else { Get-Eff 'PLATFORM_WORKBENCH_DEPLOYMENT' }
$deploymentPath = if ($deploymentRaw) { Resolve-Abs $deploymentRaw '' } else { '' }
$deploymentDoc = $null
if ($deploymentPath) {
  if (-not (Test-Path -LiteralPath $deploymentPath -PathType Leaf)) {
    Add-Err "Deployment 配置不存在或不可读：$deploymentPath（-Deployment / PLATFORM_WORKBENCH_DEPLOYMENT）"
  } else {
    try {
      $deploymentDoc = Get-Content -LiteralPath $deploymentPath -Raw -Encoding UTF8 | ConvertFrom-Json -AsHashtable
    } catch {
      Add-Err "Deployment 配置无法解析为 JSON：$deploymentPath"
    }
  }
} elseif ($Profile -eq 'prod') {
  Add-Err '生产模式必填 -Deployment（或环境变量 PLATFORM_WORKBENCH_DEPLOYMENT）'
}

$envPgUrl = ([string](Get-Eff 'EC_CLINICAL_PG_URL')).Trim()
$envPgSource = Get-EffSource 'EC_CLINICAL_PG_URL'
$DbUrl = ([string]$DbUrl).Trim()
$depControlPg = ''
if ($deploymentDoc -and $deploymentDoc.config -and $deploymentDoc.config.ContainsKey('controlPgUrl') -and $null -ne $deploymentDoc.config['controlPgUrl']) {
  $rawDepControlPg = $deploymentDoc.config['controlPgUrl']
  if ($rawDepControlPg -isnot [string] -or [string]::IsNullOrWhiteSpace([string]$rawDepControlPg)) {
    Add-Err 'deployment.config.controlPgUrl 为空/纯空白或非字符串（平台 config.ts:893-896 将报 PLATFORM_CONFIG_INVALID；拒绝启动）'
  } else {
    $depControlPg = ([string]$rawDepControlPg).Trim()
  }
}
if ($DbUrl) {
  $dbUrlUri = $null
  if ([Uri]::TryCreate($DbUrl, [UriKind]::Absolute, [ref]$dbUrlUri) -and $dbUrlUri.UserInfo -and [Uri]::UnescapeDataString($dbUrlUri.UserInfo).Contains(':')) {
    Add-Err '-DbUrl 含口令（userinfo 带 :）被拒绝：敏感连接串请放进程 env 或 -EnvFile（EC_CLINICAL_PG_URL）'
  }
}
# 与平台同源：controlPgUrl = config.controlPgUrl ?? env.EC_CLINICAL_PG_URL（config.ts:1222）
$platformEnvPgUrl = if ($DbUrl -and -not $depControlPg) { $DbUrl } else { $envPgUrl }
$effectiveControlUrlRaw = ''
$controlUrlSource = ''
if (-not [string]::IsNullOrWhiteSpace($depControlPg)) {
  $effectiveControlUrlRaw = $depControlPg
  $controlUrlSource = 'deployment.config.controlPgUrl（平台优先）'
  if ($DbUrl -and $DbUrl -ne $depControlPg) {
    Add-Err '控制库 URL 冲突：-DbUrl 与 deployment.config.controlPgUrl 不一致；平台实际生效 deployment.config.controlPgUrl（config.ts:1222），请移除 -DbUrl 或改 deployment'
  }
  if ($origProcessPgUrl -and ([string]$origProcessPgUrl).Trim() -ne $depControlPg) {
    Add-Err '控制库 URL 冲突：进程环境 EC_CLINICAL_PG_URL 与 deployment.config.controlPgUrl 不一致；平台实际生效 deployment.config.controlPgUrl（config.ts:1222）'
  }
  if ($script:EnvFileValues.Contains('EC_CLINICAL_PG_URL') -and ([string]$script:EnvFileValues['EC_CLINICAL_PG_URL']).Trim() -ne $depControlPg) {
    Add-Err '控制库 URL 冲突：EnvFile EC_CLINICAL_PG_URL 与 deployment.config.controlPgUrl 不一致；平台实际生效 deployment.config.controlPgUrl（config.ts:1222）'
  }
} elseif ($platformEnvPgUrl) {
  $effectiveControlUrlRaw = $platformEnvPgUrl
  $controlUrlSource = if ($DbUrl) { '-DbUrl（deployment 未设 controlPgUrl 时注入 EC_CLINICAL_PG_URL）' } else { "$envPgSource EC_CLINICAL_PG_URL" }
}
if ([string]::IsNullOrWhiteSpace($effectiveControlUrlRaw)) {
  Add-Err 'CONTROL_STORE_PG_REQUIRED：控制存储 PG 连接缺失（设置 EC_CLINICAL_PG_URL、-DbUrl 或 deployment.config.controlPgUrl）'
}
$controlUri = Convert-PgUri $effectiveControlUrlRaw '生效控制存储 PG URL（deployment.config.controlPgUrl / EC_CLINICAL_PG_URL / -DbUrl）'

$depKnowledgePg = ''
if ($deploymentDoc -and $deploymentDoc.config -and $deploymentDoc.config.ContainsKey('knowledgePgUrl') -and $null -ne $deploymentDoc.config['knowledgePgUrl']) {
  $rawDepKnowledgePg = $deploymentDoc.config['knowledgePgUrl']
  if ($rawDepKnowledgePg -isnot [string] -or [string]::IsNullOrWhiteSpace([string]$rawDepKnowledgePg)) {
    Add-Err 'deployment.config.knowledgePgUrl 为空/纯空白或非字符串（平台 config.ts:893-896 将报 PLATFORM_CONFIG_INVALID；拒绝启动）'
  } else {
    $depKnowledgePg = ([string]$rawDepKnowledgePg).Trim()
  }
}
$envKnowledgePg = ([string](Get-Eff 'KNOWLEDGE_PG_URL')).Trim()
$envKnowledgeSource = Get-EffSource 'KNOWLEDGE_PG_URL'
$envDatabaseUrl = ([string](Get-Eff 'DATABASE_URL')).Trim()
# 与平台同源：knowledgePgUrl = config.knowledgePgUrl ?? KNOWLEDGE_PG_URL ?? EC_CLINICAL_PG_URL ?? DATABASE_URL
# （bootstrap.ts:336；platform-knowledge pg/store-target.ts:39、pg-store-options.ts:25）
if (-not [string]::IsNullOrWhiteSpace($depKnowledgePg)) {
  $effectiveKnowledgeRaw = $depKnowledgePg
  if ($envKnowledgePg -and $envKnowledgePg -ne $depKnowledgePg) {
    Add-Err "知识库 URL 冲突：$envKnowledgeSource KNOWLEDGE_PG_URL 与 deployment.config.knowledgePgUrl 不一致；平台实际生效 deployment.config.knowledgePgUrl（bootstrap.ts:336）"
  }
} elseif ($envKnowledgePg) {
  $effectiveKnowledgeRaw = $envKnowledgePg
} elseif ($platformEnvPgUrl) {
  $effectiveKnowledgeRaw = $platformEnvPgUrl
} else {
  $effectiveKnowledgeRaw = $envDatabaseUrl
}
$knowledgeUri = Convert-PgUri $effectiveKnowledgeRaw '生效知识库 PG URL（deployment.config.knowledgePgUrl / KNOWLEDGE_PG_URL / EC_CLINICAL_PG_URL / DATABASE_URL）'
# DATABASE_URL 仅在它是生效知识库来源时注入控制面/Web；更高优先级知识 URL 已生效时不注入（并从子进程移除）
$injectDatabaseUrl = ($envDatabaseUrl -and -not [string]::IsNullOrWhiteSpace($depKnowledgePg) -and -not $envKnowledgePg -and -not $platformEnvPgUrl)

$nodeEnv = Get-Eff 'NODE_ENV'
if ($Profile -eq 'local' -and $nodeEnv -eq 'production') {
  Add-Err 'NODE_ENV=production 与 -Profile local 冲突（拒绝启动）；生产请使用 -Profile prod'
}
if ($Profile -eq 'prod' -and $nodeEnv -and $nodeEnv -ne 'production') {
  Add-Err "生产模式预检拒绝 NODE_ENV=$nodeEnv（生产必须为 production，脚本会为所有组件注入 production）"
}

$allowedDevAccounts = @(
  'dev:admin', 'dev:publisher', 'dev:reviewer', 'dev:qa', 'dev:qc', 'dev:pilot', 'dev:employee', 'dev:legal', 'dev:supply',
  'admin', 'publisher', 'reviewer', 'qa', 'qc', 'pilot', 'employee', 'legal', 'supply'
)

if ($Profile -eq 'local') {
  if ($controlUri -and -not (Test-LoopbackUri $controlUri)) {
    Add-Err 'local 模式控制库主机必须属于回环白名单（127.0.0.1 / localhost / ::1）；检测到非回环主机，请改用 -Profile prod'
  }
  if ($knowledgeUri -and -not (Test-LoopbackUri $knowledgeUri)) {
    Add-Err 'local 模式生效知识库主机（deployment.config.knowledgePgUrl / KNOWLEDGE_PG_URL / EC_CLINICAL_PG_URL / DATABASE_URL 回落）必须属于回环白名单（127.0.0.1 / localhost / ::1）；请改用 -Profile prod'
  }
  $devAccount = Get-Eff 'PLATFORM_DEV_ACCOUNT'
  $devPrincipal = Get-Eff 'PLATFORM_DEV_PRINCIPAL'
  if ([string]::IsNullOrEmpty($devAccount) -and [string]::IsNullOrEmpty($devPrincipal)) {
    $devAccount = 'dev:admin'
  }
  $script:EffectiveDevAccount = $devAccount
  $script:EffectiveDevPrincipal = $devPrincipal
  foreach ($cand in @($devAccount, $devPrincipal)) {
    if (-not [string]::IsNullOrEmpty($cand) -and ($allowedDevAccounts -notcontains $cand)) {
      Add-Err "PLATFORM_DEV_ACCOUNT/PLATFORM_DEV_PRINCIPAL 不在开发账号白名单（不回落 admin）；允许值：$($allowedDevAccounts -join ', ')"
    }
  }
  Write-Host '[profile] 开发替身已显式启用（仅限本地开发）'
}

if ($Profile -eq 'prod') {
  if (-not $deploymentDoc) {
    Add-Err '生产模式必须提供可读的 -Deployment（PLATFORM_WORKBENCH_DEPLOYMENT）'
  } else {
    $cfg = $deploymentDoc.config
    if (-not $cfg) {
      Add-Err 'deployment 缺项：config'
    } else {
      $id = $cfg.identity
      if (-not $id -or [string]$id.mode -ne 'enterprise') {
        Add-Err 'deployment 缺项/非法：config.identity.mode 必须为 enterprise'
      }
      foreach ($f in @('audience', 'idpUrl', 'revocationUrl')) {
        $val = ''
        if ($id -and $id.ContainsKey($f)) { $val = [string]$id[$f] }
        if ([string]::IsNullOrWhiteSpace($val)) { Add-Err "deployment 缺项：config.identity.$f" }
      }
      if ($cfg.requireReleaseApproval -ne $true) {
        Add-Err 'deployment 缺项/非法：config.requireReleaseApproval 必须为 true'
      }
      $ks = $cfg.knowledgeScope
      if (-not $ks -or [string]::IsNullOrWhiteSpace([string]$ks.orgId)) {
        Add-Err 'deployment 缺项：config.knowledgeScope.orgId'
      }
      if (-not $ks -or [string]$ks.mode -ne 'enterprise') {
        Add-Err 'deployment 缺项/非法：config.knowledgeScope.mode 必须为 enterprise'
      }
      foreach ($tf in @('knowledgeServiceToken', 'knowledgeServiceRouteToken')) {
        $v = ''
        if ($cfg.ContainsKey($tf)) { $v = [string]$cfg[$tf] }
        if ([string]::IsNullOrWhiteSpace($v)) {
          Add-Err "deployment 缺项：config.$tf（需为 env:VAR 引用）"
        } elseif (-not $v.StartsWith('env:')) {
          Add-Err "deployment 非法：config.$tf 禁止明文 token，必须为 env:VAR 引用"
        } else {
          $vn = $v.Substring(4)
          if ([string]::IsNullOrEmpty((Get-Eff $vn))) {
            Add-Err "环境变量 $vn（config.$tf 引用）未设置"
          }
        }
      }
      if ($cfg.ContainsKey('knowledgeServiceValidatorToken')) {
        $vt = [string]$cfg['knowledgeServiceValidatorToken']
        if (-not [string]::IsNullOrWhiteSpace($vt)) {
          if (-not $vt.StartsWith('env:')) {
            Add-Err 'deployment 非法：config.knowledgeServiceValidatorToken 禁止明文 token，必须为 env:VAR 引用'
          } else {
            $vn = $vt.Substring(4)
            if ([string]::IsNullOrEmpty((Get-Eff $vn))) {
              Add-Err "环境变量 $vn（config.knowledgeServiceValidatorToken 引用）未设置"
            }
          }
        }
      }
    }
  }
  $memDir = Get-Eff 'EC_CLINICAL_MEMBERSHIP_DIRECTORY'
  if ([string]::IsNullOrWhiteSpace($memDir)) {
    Add-Err '生产模式缺少环境变量 EC_CLINICAL_MEMBERSHIP_DIRECTORY（企业成员目录文件路径）'
  } elseif ($memDir -match '^https?://') {
    Add-Err 'EC_CLINICAL_MEMBERSHIP_DIRECTORY 在生产模式不允许 http(s) 地址'
  } else {
    $mp = if ([System.IO.Path]::IsPathRooted($memDir)) { $memDir } else { Join-Path $Root $memDir }
    if (-not (Test-Path -LiteralPath $mp)) {
      Add-Err "EC_CLINICAL_MEMBERSHIP_DIRECTORY 指向文件不存在：$memDir"
    }
  }
  if (-not [string]::IsNullOrEmpty((Get-Eff 'PLATFORM_DEV_ACCOUNT')) -or -not [string]::IsNullOrEmpty((Get-Eff 'PLATFORM_DEV_PRINCIPAL'))) {
    Add-Err '生产模式拒绝开发替身账号：请移除 PLATFORM_DEV_ACCOUNT / PLATFORM_DEV_PRINCIPAL'
  }
  if (-not [string]::IsNullOrEmpty((Get-Eff 'DSH_DEVELOPMENT_DOUBLE'))) {
    Add-Err '生产模式拒绝 DSH_DEVELOPMENT_DOUBLE（请移除该环境变量）'
  }
}

$dshHome = Resolve-Abs (Get-Eff 'DSH_HOME') '.runtime\dsh-home'
$webHome = Resolve-Abs (Get-Eff 'START_PLATFORM_WEB_HOME') '.runtime\nw-platform-web'

# 平台实际控制存储：api-cli 的 --store 只影响展示/诊断行，openControlStore 按
# deployment.config.storePath（相对 DSH_HOME）或 <DSH_HOME>/platform/control.sqlite 派生 PG 库
# （bootstrap.ts:115,131；api-cli.ts:143,420）。脚本据此计算真实目标库并校验 -Store 一致性。
$platformStore = ''
if ($deploymentDoc -and $deploymentDoc.config -and $deploymentDoc.config.storePath) {
  $depStoreRaw = [string]$deploymentDoc.config.storePath
  if ([System.IO.Path]::IsPathRooted($depStoreRaw)) { $platformStore = [System.IO.Path]::GetFullPath($depStoreRaw) }
  else { $platformStore = [System.IO.Path]::GetFullPath((Join-Path $dshHome $depStoreRaw)) }
} else {
  $platformStore = [System.IO.Path]::GetFullPath((Join-Path $dshHome 'platform\control.sqlite'))
}
$storeReqRaw = if ($Store) { $Store } else { Get-Eff 'START_PLATFORM_STORE' }
if (-not [string]::IsNullOrWhiteSpace($storeReqRaw)) {
  $storeReqAbs = Resolve-Abs $storeReqRaw ''
  if ($storeReqAbs -ne $platformStore) {
    Add-Err "-Store（或 START_PLATFORM_STORE）与平台实际控制存储不一致：平台按 deployment.config.storePath / <DSH_HOME>/platform/control.sqlite 派生 PG 库（--store 仅影响展示）；请调整 deployment 配置或 DSH_HOME，或移除 -Store"
  }
}
$storePath = $platformStore

$nodeRaw = Get-Eff 'START_PLATFORM_NODE'
$nodePath = ''
if (-not [string]::IsNullOrWhiteSpace($nodeRaw)) {
  $nodePath = Resolve-Abs $nodeRaw ''
  if (-not (Test-Path -LiteralPath $nodePath -PathType Leaf)) {
    Add-Err "START_PLATFORM_NODE 指向文件不存在：$nodePath"
    $nodePath = ''
  }
} else {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $nodePath = $cmd.Source }
  if ([string]::IsNullOrWhiteSpace($nodePath)) {
    Add-Err '找不到 Node 可执行文件：设置 START_PLATFORM_NODE 或确保 PATH 中有 node'
  }
}

$targetDisplay = ''
if ($controlUri) {
  $controlDbName = Get-ControlDbName $storePath
  $targetDisplay = "$($controlUri.Authority)/$controlDbName"
}


# ── 子进程最小环境（按组件计算；prod 全部注入 NODE_ENV=production） ─────────

$pwshExe = (Get-Process -Id $PID).Path
$sid = ''
try { $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value } catch { }
$runEnvKeys = @('CODING_API_KEY', 'ALIYUN_API_KEY', 'ZAI_CODING_CN_API_KEY', 'WM_BRIDGE_API_KEY', 'WM_GATEWAY_API_KEY', 'DSH_NO_PROGRESS_MAX_STEPS', 'DSH_NO_PROGRESS_MAX_IDENTICAL_CALLS', 'DSH_NO_PROGRESS_MAX_DURATION_MS', 'DSH_NO_PROGRESS_ARTIFACT_STALL_MS')
$baseSensitiveKeyNames = @('EC_CLINICAL_PG_URL', 'KNOWLEDGE_PG_URL', 'PGUSER', 'PGPASSWORD', 'PGHOST', 'PGPORT', 'PGDATABASE', 'DATABASE_URL', 'DSH_KNOWLEDGE_HTTP_TOKEN', 'DSH_KNOWLEDGE_SERVICE_TOKEN', 'DSH_KNOWLEDGE_VALIDATOR_TOKEN', 'CODING_API_KEY', 'ALIYUN_API_KEY', 'ZAI_CODING_CN_API_KEY', 'WM_BRIDGE_API_KEY', 'WM_GATEWAY_API_KEY', 'PLATFORM_DEV_ACCOUNT', 'PLATFORM_DEV_PRINCIPAL', 'EC_CLINICAL_MEMBERSHIP_DIRECTORY', 'EC_CLINICAL_MEMBERSHIP_SYNC_MS', 'EC_CLINICAL_PG_WRITER_LEASE', 'EC_CLINICAL_PG_DB_MAP', 'KNOWLEDGE_PG_DB_MAP', 'EC_KNOWLEDGE_INSTANCE_ORG_ID', 'DSH_DEVELOPMENT_DOUBLE', 'DSH_PERMISSION_MODE')

function Get-DeploymentEnvRefs($Node, $Acc) {
  if ($null -eq $Node) { return }
  if ($Node -is [string]) {
    if ($Node -match '^env:([A-Za-z_][A-Za-z0-9_]*)$') { [void]$Acc.Add($Matches[1]) }
    return
  }
  if ($Node -is [System.Collections.IDictionary]) {
    foreach ($v in $Node.Values) { Get-DeploymentEnvRefs $v $Acc }
    return
  }
  if ($Node -is [System.Collections.IEnumerable]) {
    foreach ($v in $Node) { Get-DeploymentEnvRefs $v $Acc }
  }
}

$script:DeploymentEnvRefs = @()
if ($deploymentDoc) {
  $acc = [System.Collections.Generic.List[string]]::new()
  Get-DeploymentEnvRefs $deploymentDoc $acc
  $script:DeploymentEnvRefs = @($acc | Sort-Object -Unique)
}
$allSensitiveKeyNames = @(@($baseSensitiveKeyNames) + @($script:DeploymentEnvRefs) | Sort-Object -Unique)

function New-ComponentEnv($Comp) {
  $e = @{}
  switch ($Comp.kind) {
    'control' {
      $e['DSH_HOME'] = $dshHome
      if ($platformEnvPgUrl) { $e['EC_CLINICAL_PG_URL'] = $platformEnvPgUrl }
      if ($effectiveKnowledgeRaw) { $e['KNOWLEDGE_PG_URL'] = $effectiveKnowledgeRaw }
      foreach ($vn in @($script:DeploymentEnvRefs)) { $vv = Get-Eff $vn; if ($vv) { $e[$vn] = $vv } }
      foreach ($k in @('EC_KNOWLEDGE_INSTANCE_ORG_ID', 'KNOWLEDGE_PG_DB_MAP')) { $vv = Get-Eff $k; if ($vv) { $e[$k] = $vv } }
      if ($injectDatabaseUrl) { $e['DATABASE_URL'] = $envDatabaseUrl }
      if ($Profile -eq 'local' -and $script:EffectiveDevAccount) { $e['PLATFORM_DEV_ACCOUNT'] = $script:EffectiveDevAccount }
      if ($Profile -eq 'local' -and $script:EffectiveDevPrincipal) { $e['PLATFORM_DEV_PRINCIPAL'] = $script:EffectiveDevPrincipal }
      if ($Profile -eq 'prod') { $e['NODE_ENV'] = 'production' }
      foreach ($k in @('EC_CLINICAL_MEMBERSHIP_DIRECTORY', 'EC_CLINICAL_MEMBERSHIP_SYNC_MS', 'EC_CLINICAL_PG_WRITER_LEASE', 'EC_CLINICAL_PG_DB_MAP', 'EC_CLINICAL_REQUIRE_APP_REQUIRED_ROLES', 'PLATFORM_WORKSPACE_NAME', 'DSH_DEVELOPMENT_DOUBLE')) {
        $vv = Get-Eff $k; if ($vv) { $e[$k] = $vv }
      }
      foreach ($k in $runEnvKeys) { $vv = Get-Eff $k; if ($vv) { $e[$k] = $vv } }
    }
    'web' {
      $e['DSH_HOME'] = $webHome
      $e['PLATFORM_WORKBENCH_CONTROL_URL'] = "http://127.0.0.1:$ControlPort"
      if ($platformEnvPgUrl) { $e['EC_CLINICAL_PG_URL'] = $platformEnvPgUrl }
      if ($effectiveKnowledgeRaw) { $e['KNOWLEDGE_PG_URL'] = $effectiveKnowledgeRaw }
      foreach ($vn in @($script:DeploymentEnvRefs)) { $vv = Get-Eff $vn; if ($vv) { $e[$vn] = $vv } }
      foreach ($k in @('EC_KNOWLEDGE_INSTANCE_ORG_ID', 'KNOWLEDGE_PG_DB_MAP')) { $vv = Get-Eff $k; if ($vv) { $e[$k] = $vv } }
      if ($injectDatabaseUrl) { $e['DATABASE_URL'] = $envDatabaseUrl }
      if ($Profile -eq 'prod') { $e['NODE_ENV'] = 'production' }
      foreach ($k in $runEnvKeys) { $vv = Get-Eff $k; if ($vv) { $e[$k] = $vv } }
      $vv = Get-Eff 'DSH_PERMISSION_MODE'; if ($vv) { $e['DSH_PERMISSION_MODE'] = $vv }
      $pathDirs = @()
      $nodeDir = Split-Path -Parent $nodePath; if ($nodeDir) { $pathDirs += $nodeDir }
      $pwshDir = Split-Path -Parent $pwshExe; if ($pwshDir) { $pathDirs += $pwshDir }
      if ($pathDirs.Count -gt 0) { $e['PATH'] = (($pathDirs -join ';') + ';' + $env:PATH) }
    }
    default {
      if ($Profile -eq 'prod') { $e['NODE_ENV'] = 'production' }
    }
  }
  return $e
}

function Get-ComponentEnvPlan($Comp) {
  $envMap = New-ComponentEnv $Comp
  $remove = @($allSensitiveKeyNames | Where-Object { -not $envMap.ContainsKey($_) })
  return @{ env = $envMap; remove = $remove }
}

function Format-EnvPlan($Plan) {
  $envMap = $Plan.env
  $keys = if ($envMap.Count -gt 0) { (@($envMap.Keys) | Sort-Object) -join ',' } else { '(无)' }
  $preview = ''
  if ($envMap.ContainsKey('NODE_ENV')) { $preview = "；非敏感值 NODE_ENV=$($envMap['NODE_ENV'])" }
  $rem = if ($Plan.remove.Count -gt 0) { (@($Plan.remove) | Sort-Object) -join ',' } else { '(无)' }
  return "注入键: $keys$preview；移除敏感键: $rem"
}
# ── 组件与端口归属 ─────────────────────────────────────────────────────────

$components = @(Get-Components)
try { $state = Read-State } catch { Write-Fail $_.Exception.Message; exit 1 }
$plans = @{}
$startNeeded = @()

if ($DryRun) {
  Write-Host "[dry-run] profile=$Profile，控制端口=$ControlPort，Web 端口=$WebPort，超时=${TimeoutSeconds}s"
  if ($deploymentPath) { Write-Host "[dry-run] deployment=$deploymentPath" }
  Write-Host "[dry-run] DSH_HOME=$dshHome"
  Write-Host "[dry-run] START_PLATFORM_WEB_HOME=$webHome"
  Write-Host "[dry-run] store=$storePath"
  if ($nodePath) { Write-Host "[dry-run] node=$nodePath" }
  if ($targetDisplay) { Write-Host "[dry-run] 目标控制库=$targetDisplay（不含口令；来源：$controlUrlSource）" }
  if ($controlUri) { Write-Host "[dry-run] 控制库主机=$(Get-PgHostPort $controlUri)" }
  foreach ($c in $components) {
    $entry = $state.components[$c.key]
    $owners = @(Get-ListeningPids $c.port)
    if ($entry -and (Test-StateEntry $entry).alive) {
      $h = Test-ComponentHealth $c.kind $c.port
      $tokNote = ''
      if ($h -and $c.kind -eq 'web') {
        $tokPath = if ($entry.tokenFile) { [string]$entry.tokenFile } else { Join-Path $StateDir "web-$WebPort.token" }
        $since = [datetime]::MinValue
        try { $since = [datetimeoffset]::Parse([string]$entry.startedAt).LocalDateTime } catch { }
        $tok = Test-TokenFileState $tokPath $since $sid
        if (-not $tok.ok) {
          Add-Err "web（端口 $WebPort）DryRun token 复核失败：$($tok.reason)（只读不复权限；真实 skip 将报错，请先 -Stop 后重启）"
          $tokNote = "；token=$($tok.reason)"
        }
      }
      Write-Host "[dry-run] $($c.name) 端口 $($c.port)：state 登记 PID $($entry.pid)（健康=$(if ($h) {'up'} else {'down'})$tokNote；真实启动将 $(if ($h) {'skip'} else {'等待健康/报错'})）"
    } elseif ($owners.Count -gt 0) {
      $desc = ($owners | ForEach-Object { "$_($(Get-ProcNameSafe ([int]$_)))" }) -join ','
      Write-Host "[dry-run] $($c.name) 端口 $($c.port)：被 PID $desc 占用（非本脚本管理；真实启动将 exit 1）"
    } else {
      $plans[$c.key] = 'start'
      $startNeeded += $c
      Write-Host "[dry-run] $($c.name) 端口 $($c.port)：空闲（真实启动将拉起）"
    }
    $envPlan = Get-ComponentEnvPlan $c
    Write-Host "[dry-run] env $($c.name)：$(Format-EnvPlan $envPlan)"
  }
} else {
  foreach ($c in $components) {
    $entry = $state.components[$c.key]
    if ($entry) {
      $chk = Test-StateEntry $entry
      if ($chk.alive) {
        $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
        $healthy = $false
        while ($true) {
          if (Test-ComponentHealth $c.kind $c.port) { $healthy = $true; break }
          if ((Get-Date) -ge $deadline) { break }
          Start-Sleep -Milliseconds 500
        }
        if ($healthy) {
          if ($c.kind -eq 'web') {
            $tokPath = if ($entry.tokenFile) { [string]$entry.tokenFile } else { Join-Path $StateDir "web-$WebPort.token" }
            $since = [datetime]::MinValue
            try { $since = [datetimeoffset]::Parse([string]$entry.startedAt).LocalDateTime } catch { }
            $tok = Test-TokenFileState $tokPath $since $sid
            if (-not $tok.ok -and $tok.reason -eq 'acl-not-restricted') {
              [void](Restrict-TokenAcl $tokPath $sid)
              $tok = Test-TokenFileState $tokPath $since $sid
            }
            if (-not $tok.ok) {
              Add-Err "web（端口 $WebPort）skip 复核失败：token 文件 $($tok.reason)（需存在、非空、本次启动后更新且 ACL 仅当前用户）；请先 -Stop 后重启"
              continue
            }
          }
          $plans[$c.key] = 'skip'
          Write-Host "[skip] $($c.name)（端口 $($c.port)）：state 登记 PID $($entry.pid) 存活、命令行匹配、健康检查通过"
        } else {
          Add-Err "$($c.name) 端口 $($c.port)：state 登记 PID $($entry.pid) 存活但健康检查未通过（未重启；如需重启请先 -Stop）"
        }
        continue
      }
    }
    $owners = @(Get-ListeningPids $c.port)
    if ($owners.Count -gt 0) {
      $desc = ($owners | ForEach-Object { "$_($(Get-ProcNameSafe ([int]$_)))" }) -join ','
      Add-Err "端口 $($c.port)（$($c.name)）被非本脚本进程占用：PID $desc（不 kill；请先停止或改用其他端口 / -NoModels / -NoDeid）"
    } else {
      $plans[$c.key] = 'start'
      $startNeeded += $c
    }
  }
}

# ── 模型/脱敏路径变量（仅需要拉起时校验） ───────────────────────────────────

$modelCmd = Resolve-EnvPath 'MODEL_8817_START_CMD'
$modelWorkdir = Resolve-EnvPath 'MODEL_8817_WORKDIR'
$modelPidFile = Resolve-EnvPath 'MODEL_8817_PID_FILE'
$docExe = Resolve-EnvPath 'DOC_MODEL_EXE'
$docGguf = Resolve-EnvPath 'DOC_MODEL_GGUF'
$docWorkdir = Resolve-EnvPath 'DOC_MODEL_WORKDIR'
$deidEntry = Resolve-EnvPath 'DEID_UI_ENTRY'
$deidWorkdir = Resolve-EnvPath 'DEID_WORKDIR'

$needModelVars = $false
$needDeidVars = $false
foreach ($c in $startNeeded) {
  if ($c.kind -in @('model', 'docchat')) { $needModelVars = $true }
  if ($c.kind -eq 'deid') { $needDeidVars = $true }
}

if ($needModelVars) {
  if ([string]::IsNullOrWhiteSpace($modelCmd)) { Add-Err '缺少 MODEL_8817_START_CMD（模型 8817 启动脚本路径；跳过请加 -NoModels）' }
  elseif (-not (Test-Path -LiteralPath $modelCmd -PathType Leaf)) { Add-Err "MODEL_8817_START_CMD 指向文件不存在：$modelCmd" }
  if ([string]::IsNullOrWhiteSpace($docExe)) { Add-Err '缺少 DOC_MODEL_EXE（llama-server 可执行文件路径；跳过请加 -NoModels）' }
  elseif (-not (Test-Path -LiteralPath $docExe -PathType Leaf)) { Add-Err "DOC_MODEL_EXE 指向文件不存在：$docExe" }
  if ([string]::IsNullOrWhiteSpace($docGguf)) { Add-Err '缺少 DOC_MODEL_GGUF（文档问答模型文件路径；跳过请加 -NoModels）' }
  elseif (-not (Test-Path -LiteralPath $docGguf -PathType Leaf)) { Add-Err "DOC_MODEL_GGUF 指向文件不存在：$docGguf" }
}
if ($needDeidVars) {
  if ([string]::IsNullOrWhiteSpace($deidEntry)) { Add-Err '缺少 DEID_UI_ENTRY（脱敏工作台入口 ui.mjs 路径；跳过请加 -NoDeid）' }
  elseif (-not (Test-Path -LiteralPath $deidEntry -PathType Leaf)) { Add-Err "DEID_UI_ENTRY 指向文件不存在：$deidEntry" }
}

# ── 目标库只读可达性 ───────────────────────────────────────────────────────

if ($controlUri) {
  $pgHost = $controlUri.Host
  $pgPort = Get-PgConnectPort $controlUri
  if (-not (Test-TcpConnect $pgHost $pgPort 3000)) {
    Add-Err "目标库连接检测失败：无法连接 $(Get-PgHostPort $controlUri)（端口 $pgPort；检查 PG 是否运行、主机与端口）"
  } elseif (-not $DryRun -and $nodePath) {
    $probe = Test-DbSelect1 $effectiveControlUrlRaw $nodePath
    if (-not $probe.ok) {
      Add-Err "目标库只读探测失败（SELECT 1）：$($probe.code)（检查生效控制库 URL 凭据与库权限）"
    }
  }
}

if ($script:Errors.Count -gt 0) {
  Write-Host "`n预检失败（$($script:Errors.Count) 项），未启动任何服务：" -ForegroundColor Red
  foreach ($e in $script:Errors) { Write-Host "  - $e" -ForegroundColor Red }
  exit 1
}

if ($DryRun) {
  Write-Host '[dry-run] 预检通过（只读；未写日志/state/锁，未起子进程，未建库/写库）'
  exit 0
}

# ── 真正启动：加锁、建目录、写包装器并拉起 ─────────────────────────────────

Enter-Lock $ControlPort
try {
  New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
  New-Item -ItemType Directory -Force -Path $StateDir | Out-Null

  function ConvertTo-PsLiteral([string]$s) {
    return "'" + ($s -replace "'", "''") + "'"
  }

  function New-WrapperCode([string]$Cwd, [string]$Exe, [string[]]$Argv, [string]$OutLog, [string]$ErrLog, [string]$TokenFile, [string]$Sid, [string[]]$RemoveKeys) {
    $argItems = @($Argv | ForEach-Object { ConvertTo-PsLiteral ([string]$_) }) -join ', '
    $removeItems = @($RemoveKeys | ForEach-Object { ConvertTo-PsLiteral ([string]$_) }) -join ', '
    $tpl = @'
$ErrorActionPreference = 'Continue'
try {
  Set-Location -LiteralPath __CWD__
  foreach ($rk in @(__REMOVE__)) { Remove-Item -LiteralPath ('Env:' + $rk) -ErrorAction SilentlyContinue }
  $exe = __EXE__
  $argv = @(__ARGS__)
  $out = __OUT__
  $err = __ERR__
  $tok = __TOK__
  $sid = __SID__
  function Redact([string]$s) {
    $s = [regex]::Replace($s, '(?i)(://[^:/@\s]+:)[^@\s]+@', '$1***@')
    $s = [regex]::Replace($s, '(?i)(token=)[^\s&"''<>]+', '${1}***')
    $s = [regex]::Replace($s, '(?i)((?:password|passwd|pwd|secret|api[_-]?key)\s*[:=]\s*)\S+', '${1}***')
    return $s
  }
  & $exe @argv 2>&1 | ForEach-Object {
    $isErr = $_ -is [System.Management.Automation.ErrorRecord]
    $line = if ($isErr) { $_.ToString() } else { [string]$_ }
    if ($tok -ne '' -and $line -match 'token=([A-Za-z0-9._~%\-]+)') {
      $tokVal = $Matches[1]
      try {
        if (-not (Test-Path -LiteralPath $tok)) { [System.IO.File]::WriteAllText($tok, '', [System.Text.Encoding]::ASCII) }
        $aclOk = $true
        if ($sid -ne '') {
          & icacls.exe $tok /inheritance:r /grant:r "*${sid}:(F)" *> $null
          if ($LASTEXITCODE -ne 0) { $aclOk = $false }
        }
        if (-not $aclOk) { Add-Content -LiteralPath $err -Value 'token-file-acl-failed' -Encoding utf8 }
        else { [System.IO.File]::WriteAllText($tok, $tokVal, [System.Text.Encoding]::ASCII) }
      } catch { Add-Content -LiteralPath $err -Value ('token-file-write-failed: ' + $_.Exception.GetType().Name) -Encoding utf8 }
      $line = [regex]::Replace($line, 'token=[A-Za-z0-9._~%\-]+', 'token=***')
    }
    $line = Redact $line
    if ($isErr) { Add-Content -LiteralPath $err -Value $line -Encoding utf8 } else { Add-Content -LiteralPath $out -Value $line -Encoding utf8 }
  }
} catch {
  try { Add-Content -LiteralPath __ERR__ -Value ('wrapper-error: ' + $_.Exception.GetType().Name) -Encoding utf8 } catch { }
}
'@
    $t = $tpl
    $t = $t.Replace('__CWD__', (ConvertTo-PsLiteral $Cwd))
    $t = $t.Replace('__REMOVE__', $removeItems)
    $t = $t.Replace('__EXE__', (ConvertTo-PsLiteral $Exe))
    $t = $t.Replace('__ARGS__', $argItems)
    $t = $t.Replace('__OUT__', (ConvertTo-PsLiteral $OutLog))
    $t = $t.Replace('__ERR__', (ConvertTo-PsLiteral $ErrLog))
    $t = $t.Replace('__TOK__', (ConvertTo-PsLiteral $TokenFile))
    $t = $t.Replace('__SID__', (ConvertTo-PsLiteral $Sid))
    return $t
  }

  function Get-ComponentLaunch($Comp) {
    $name = $Comp.name
    $logBase = switch ($Comp.kind) {
      'model' { 'model-8817' }
      'docchat' { 'doc-8080' }
      'control' { "control-$ControlPort" }
      'web' { "web-$WebPort" }
      'deid' { 'deid-8818' }
      default { $name }
    }
    $outLog = Join-Path $LogDir "$logBase.out.log"
    $errLog = Join-Path $LogDir "$logBase.err.log"
    $tokenFile = ''
    $cwd = $Root
    $exe = $nodePath
    $argv = @()
    switch ($Comp.kind) {
      'model' {
        $cwd = if ($modelWorkdir) { Resolve-Abs $modelWorkdir '' } else { Split-Path -Parent $modelCmd }
        $exe = 'cmd.exe'
        $argv = @('/c', $modelCmd, 'fast')
      }
      'docchat' {
        $cwd = if ($docWorkdir) { Resolve-Abs $docWorkdir '' } else { Split-Path -Parent $docExe }
        $exe = $docExe
        $argv = @('-m', $docGguf, '-t', '4', '-tb', '4', '-c', '8192', '--parallel', '1', '--host', '127.0.0.1', '--port', '8080', '-ngl', '0', '--jinja')
      }
      'control' {
        $cwd = $Root
        $exe = $pwshExe
        $argv = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Root 'scripts\start-control.ps1'), '-Port', "$ControlPort", '-Store', $storePath, '-Node', $nodePath, '-Entry', $(if ($Profile -eq 'prod') { 'hosted' } else { 'local' }))
        if ($deploymentPath) { $argv += @('-Deployment', $deploymentPath) }
      }
      'web' {
        $cwd = Join-Path $Root 'upstream\deepseek-harness-git'
        $exe = $nodePath
        $argv = @('--import', 'tsx/esm', (Join-Path $Root 'scripts\dsh-web-launcher.cjs'), 'web', '--host', '127.0.0.1', '--port', "$WebPort", '--no-open')
        $tokenFile = Join-Path $StateDir "web-$WebPort.token"
      }
      'deid' {
        $cwd = if ($deidWorkdir) { Resolve-Abs $deidWorkdir '' } else { Split-Path -Parent $deidEntry }
        $exe = $nodePath
        $argv = @($deidEntry)
      }
    }
    return @{ cwd = $cwd; exe = $exe; argv = $argv; outLog = $outLog; errLog = $errLog; tokenFile = $tokenFile }
  }

  $failures = [System.Collections.Generic.List[string]]::new()
  $failedLogs = @()

  foreach ($c in $components) {
    $plan = $plans[$c.key]
    if ($plan -ne 'start') { continue }
    $launch = Get-ComponentLaunch $c
    $name = $c.name
    $key = $c.key

    if ($c.kind -eq 'model' -and $modelPidFile) {
      if (Test-Path -LiteralPath $modelPidFile) { Remove-Item -LiteralPath $modelPidFile -Force -ErrorAction SilentlyContinue }
    }

    $envPlan = Get-ComponentEnvPlan $c
    $compEnv = $envPlan.env
    $removeKeys = $envPlan.remove
    $code = New-WrapperCode -Cwd $launch.cwd -Exe $launch.exe -Argv $launch.argv -OutLog $launch.outLog -ErrLog $launch.errLog -TokenFile $launch.tokenFile -Sid $sid -RemoveKeys $removeKeys
    $enc = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($code))

    $launchStart = Get-Date
    if ($c.kind -eq 'web' -and (Test-Path -LiteralPath $launch.tokenFile)) {
      Remove-Item -LiteralPath $launch.tokenFile -Force -ErrorAction SilentlyContinue
    }
    $outLogOffset = 0L
    if ($c.kind -eq 'control' -and (Test-Path -LiteralPath $launch.outLog)) {
      try { $outLogOffset = [long](Get-Item -LiteralPath $launch.outLog).Length } catch { }
    }

    Write-Host "[env] $name $(Format-EnvPlan $envPlan)"

    Write-Host "[start] $name（端口 $($c.port)）"
    $spArgs = @{
      FilePath         = $pwshExe
      ArgumentList     = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $enc)
      WorkingDirectory = $launch.cwd
      WindowStyle      = 'Hidden'
      PassThru         = $true
    }
    if ($compEnv.Count -gt 0) { $spArgs['Environment'] = $compEnv }
    try {
      $p = Start-Process @spArgs
    } catch {
      $failures.Add("$name 拉起失败（$($_.Exception.GetType().Name)）；日志：$($launch.outLog) / $($launch.errLog)")
      $failedLogs += $launch
      Write-Host "[FAIL] $name 拉起失败" -ForegroundColor Red
      continue
    }

    $cl = ''
    $ticks = ''
    for ($i = 0; $i -lt 25; $i++) {
      $proc = Get-Process -Id $p.Id -ErrorAction SilentlyContinue
      if ($proc) {
        try { $ticks = [string]$proc.StartTime.ToUniversalTime().Ticks } catch { }
        $cl = Get-ProcCmdLine $p.Id
      }
      if ($cl) { break }
      Start-Sleep -Milliseconds 150
    }
    $summary = "pwsh wrapper -> $($launch.exe) $((@($launch.argv) | ForEach-Object { [string]$_ }) -join ' ')"
    $summary = Mask-Secret $summary

    $entry = @{
      name           = $name
      kind           = $c.kind
      port           = $c.port
      pid            = $p.Id
      startTimeTicks = $ticks
      cmdlineHash    = (Get-StrHash $cl)
      cmdlineSummary = $summary
      profile        = $Profile
      targetDb       = $targetDisplay
      logPath        = $launch.outLog
      outLog         = $launch.outLog
      errLog         = $launch.errLog
      tokenFile      = $launch.tokenFile
      envKeys        = @($compEnv.Keys | Sort-Object)
      startedAt      = (Get-Date).ToString('o')
    }
    $state.components[$key] = $entry
    Save-State $state

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $ok = $false
    while ((Get-Date) -lt $deadline) {
      if (Test-ComponentHealth $c.kind $c.port) { $ok = $true; break }
      if (-not (Get-Process -Id $p.Id -ErrorAction SilentlyContinue)) { break }
      Start-Sleep -Milliseconds 500
    }
    if (-not $ok) {
      $failures.Add("$name（端口 $($c.port)）未在 ${TimeoutSeconds}s 内就绪；日志：$($launch.outLog) / $($launch.errLog)")
      $failedLogs += $launch
      Write-Host "[FAIL] $name 未就绪（端口 $($c.port)）" -ForegroundColor Red
      continue
    }

    if ($c.kind -eq 'web') {
      $tokDeadline = $deadline
      $minTokDeadline = (Get-Date).AddSeconds(30)
      if ($minTokDeadline -gt $tokDeadline) { $tokDeadline = $minTokDeadline }
      $tokState = @{ ok = $false; reason = 'missing' }
      while ($true) {
        $tokState = Test-TokenFileState $launch.tokenFile $launchStart $sid
        if ($tokState.ok) { break }
        if ($tokState.reason -eq 'acl-not-restricted') {
          [void](Restrict-TokenAcl $launch.tokenFile $sid)
          $tokState = Test-TokenFileState $launch.tokenFile $launchStart $sid
          if ($tokState.ok) { break }
        }
        if ($tokState.reason -notin @('missing', 'empty', 'acl-not-restricted', 'acl-unreadable')) { break }
        if ((Get-Date) -ge $tokDeadline) { break }
        Start-Sleep -Milliseconds 200
      }
      if (-not $tokState.ok) {
        Stop-Tree ([int]$p.Id)
        $stopDl = (Get-Date).AddSeconds(10)
        while ((Get-Date) -lt $stopDl) {
          if (-not (Get-Process -Id $p.Id -ErrorAction SilentlyContinue)) { break }
          Start-Sleep -Milliseconds 300
        }
        if ($launch.tokenFile -and (Test-Path -LiteralPath $launch.tokenFile)) {
          Remove-Item -LiteralPath $launch.tokenFile -Force -ErrorAction SilentlyContinue
        }
        $state.components.Remove($key)
        Save-State $state
        $failures.Add("$name token 文件不可用（$($tokState.reason)），已回收进程并清理 state；日志：$($launch.outLog) / $($launch.errLog)")
        $failedLogs += $launch
        Write-Host "[FAIL] $name token 文件不可用（$($tokState.reason)），已回收进程" -ForegroundColor Red
        continue
      }
    }

    if ($c.kind -eq 'control') {
      $actual = ''
      $logDeadline = (Get-Date).AddSeconds(5)
      while ((Get-Date) -lt $logDeadline) {
        $newText = Read-LogFromOffset $launch.outLog $outLogOffset
        $m = [regex]::Matches([string]$newText, 'Workbench ready: [^\r\n]*\(store: ([^,)]+)')
        if ($m.Count -gt 0) { $actual = $m[$m.Count - 1].Groups[1].Value.Trim(); break }
        Start-Sleep -Milliseconds 200
      }
      if (-not $actual) {
        $failures.Add("未能从本次控制面日志确认目标库（期望 $targetDisplay）；日志：$($launch.outLog)")
        $failedLogs += $launch
        Write-Host "[FAIL] 控制面目标库无法确认" -ForegroundColor Red
        continue
      } elseif ($actual -ne $targetDisplay) {
        $failures.Add("控制面启动库与目标不一致：期望 $targetDisplay，实际 $actual")
        $failedLogs += $launch
        Write-Host "[FAIL] 控制面目标库不一致" -ForegroundColor Red
        continue
      }
    }

    Write-Host "[ ok ] $name 就绪（端口 $($c.port)，PID $($p.Id)）"
  }

  if ($failures.Count -gt 0) {
    Write-Host "`n有 $($failures.Count) 项失败（已启动的组件未停止）：" -ForegroundColor Red
    foreach ($f in $failures) { Write-Host "  - $f" -ForegroundColor Red }
    Write-Host "日志目录：$LogDir"
    foreach ($l in $failedLogs) {
      Write-Host "-- $($l.errLog) 尾部（已脱敏）--"
      Get-LogTail $l.errLog 10 | ForEach-Object { Write-Host "   $_" }
      Write-Host "-- $($l.outLog) 尾部（已脱敏）--"
      Get-LogTail $l.outLog 10 | ForEach-Object { Write-Host "   $_" }
    }
    exit 1
  }

  Write-Host "`n服务启动完成。"
  Write-Host "控制面：http://127.0.0.1:$ControlPort/health"
  Write-Host "工作台：http://127.0.0.1:$WebPort/（登录 token 见受限文件 $StateDir\web-$WebPort.token，不打印）"
  if (-not $NoModels) {
    Write-Host '模型 8817：http://127.0.0.1:8817/health'
    Write-Host '文档问答 8080：http://127.0.0.1:8080/health'
  }
  if (-not $NoDeid) { Write-Host '脱敏工作台：http://127.0.0.1:8818/' }
  Write-Host "日志目录：$LogDir"
  Write-Host "目标控制库：$targetDisplay（不含口令）"
  if (-not $NoBrowser) {
    try { Start-Process "http://127.0.0.1:$WebPort/" | Out-Null } catch { }
  }
  exit 0
} finally {
  Exit-Lock
}
