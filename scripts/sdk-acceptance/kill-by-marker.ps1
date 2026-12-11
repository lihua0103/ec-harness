param([string]$Marker)
# Match the dsh child process spawned by the suite by its unique command-line marker.
# The caller passes the absolute overlay path, so the match is the "--patch <abs path>"
# fragment rather than a bare file name (avoids matching unrelated same-named files).
# NOTE: keep this file pure ASCII. Windows PowerShell 5.1 decodes -File scripts as
# ANSI(936) on zh-CN hosts; a non-ASCII comment can swallow the trailing 0x0a and
# merge the next code line into the comment, which silently breaks the pipeline.
# Output contract: one bare PID per line (used by the caller to taskkill), plus
# "# MATCH <pid> <name> <commandline>" diagnostic lines on stdout.
# The caller polls up to 10 times with a 500 ms gap, so a single miss is not fatal.
$names = @('node.exe', 'node', 'tsx', 'tsx.exe')
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
  Where-Object {
    $_.CommandLine -and
    $_.CommandLine.Contains($Marker) -and
    $_.CommandLine.Contains('--patch') -and
    ($names -contains $_.Name)
  } |
  ForEach-Object {
    '# MATCH {0} {1} {2}' -f $_.ProcessId, $_.Name, $_.CommandLine
    $_.ProcessId
  }
