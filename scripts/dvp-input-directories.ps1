#Requires -Version 5.1
# DVP9DIR1 r3 - fixed read-only offline probe of static input directories.
# Scope: static DIRECTORIES only. This probe is not a file approval control and
# approves nothing: trainingAuthorized stays false in every run.
# Hard limits: accepts no parameters and no paths, never enumerates directories,
# never follows links or reparse points, never spawns child processes, never
# writes or deletes anything, and never touches any raw-file tree.
# Only the fixed literal names below are probed, level by level from the drive
# root, using [IO.File]::GetAttributes exclusively. A reparse point, a
# non-directory, or an unexpected error at any level stops that chain: entries
# below it are reported as skipped and are not probed at all.
# Exit codes: 64 extra arguments rejected; 2 any probed level is not exactly
# exists (missing, denied, unsafe, error, skipped and unknown all fail closed);
# 3 every probed level is exists but the approval list is missing (training
# not authorized). This script never exits 0.
$ErrorActionPreference = "Stop"

# No-argument gate, checked before anything else. No param block and no
# CmdletBinding on purpose: implicit common parameters therefore do not exist,
# so -Verbose or -ErrorAction cannot slip past this gate, and any leftover
# positional or named argument lands in $args and is rejected with 64.
if ($args.Count -gt 0) {
    [Console]::Error.WriteLine("DVP9DIR1 extra arguments rejected")
    exit 64
}

# Fixed literals issued by the user, in this exact order. Never derived from
# the filesystem and never re-listed or extended at runtime.
$driveRoot = "D:\"
$ancestorNames = @("project", "company", "epro", "Project", "EC-DVP-DSH")
$projectNames = @(
    "2021-CP101-DVP-DSH",
    "3486-DVP-DSH",
    "ADG126-DVP-DSH",
    "BMD-J-001",
    "DXP-604-DSH",
    "GL-GZR-DVP-DSH",
    "HMM0110",
    "SHC-DVP-DSH",
    "zs-01-DVP-DSH"
)
$subDirNames = @("1-Protocal", "2-ALS", "3-CRF")

# Probe exactly one path. GetAttributes only: no traversal, no enumeration,
# no link following, no child process, no file content access.
function Get-ProbeState([string]$Path) {
    try {
        $attr = [IO.File]::GetAttributes($Path)
    } catch [System.FileNotFoundException] {
        return "missing"
    } catch [System.DirectoryNotFoundException] {
        return "missing"
    } catch [System.UnauthorizedAccessException] {
        return "denied"
    } catch {
        return "error"
    }
    if (($attr -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        return "unsafe"
    }
    if (($attr -band [IO.FileAttributes]::Directory) -eq 0) {
        return "unsafe"
    }
    return "exists"
}

# Fail-closed: only an exact exists is clean. missing, denied, unsafe, error,
# skipped or any unknown state counts as bad and must fail with exit 2.
function Test-IsBadState([string]$State) {
    ($State -ne "exists")
}

# Shared ancestor chain, drive root first. First bad state freezes everything
# below: nine projects and all 27 directories then report skipped.
$anyBad = $false
$ancestorAlive = $true
$ancestorStates = @()
$ancestorPath = $driveRoot
$rootState = Get-ProbeState $ancestorPath
if (Test-IsBadState $rootState) { $anyBad = $true }
if ($rootState -ne "exists") { $ancestorAlive = $false }
foreach ($name in $ancestorNames) {
    if ($ancestorAlive) {
        $ancestorPath = Join-Path $ancestorPath $name
        $st = Get-ProbeState $ancestorPath
        if (Test-IsBadState $st) { $anyBad = $true }
        if ($st -ne "exists") { $ancestorAlive = $false }
    } else {
        $st = "skipped"
    }
    $ancestorStates += ,([ordered]@{ name = $name; state = $st })
}

# One chain per project: the project directory, then each fixed subdirectory.
# A bad state stops that chain; sibling subdirectories are still probed.
$projectStates = @()
foreach ($pname in $projectNames) {
    if ($ancestorAlive) {
        $projectPath = Join-Path $ancestorPath $pname
        $pstate = Get-ProbeState $projectPath
        if (Test-IsBadState $pstate) { $anyBad = $true }
    } else {
        $pstate = "skipped"
    }
    $projectAlive = ($pstate -eq "exists")
    $dirStates = [ordered]@{}
    foreach ($dname in $subDirNames) {
        if ($projectAlive) {
            $dirPath = Join-Path $projectPath $dname
            $dstate = Get-ProbeState $dirPath
            if (Test-IsBadState $dstate) { $anyBad = $true }
        } else {
            $dstate = "skipped"
        }
        $dirStates[$dname] = $dstate
    }
    $projectStates += ,([ordered]@{ name = $pname; state = $pstate; directories = $dirStates })
}

# Stable JSON output: fixed key order, user-issued order preserved, nine
# projects and 27 directory states with exists, missing, denied, skipped,
# unsafe and error clearly distinguished. No absolute paths and no exception
# text are ever emitted.
$exitCode = 3
if ($anyBad) { $exitCode = 2 }
$result = [ordered]@{
    trainingAuthorized = $false
    exitCode = $exitCode
    ancestors = @($ancestorStates)
    projects = @($projectStates)
}
[Console]::Out.WriteLine((ConvertTo-Json -InputObject $result -Depth 6))
exit $exitCode
