<#
.SYNOPSIS
  Safe auto-updater for Flow Team Hub standalone bundle on Windows.

.DESCRIPTION
  Compares GitHub Latest Release against the local Flow Team Hub /api/hub/health version.
  When a newer version is available:
    1. Downloads flow-hub-standalone.mjs and SHA256SUMS.txt into a staging directory.
    2. Verifies SHA-256 checksum and JS syntax before touching the running service.
    3. Stops the Windows Scheduled Task (if present) and any process listening on the Hub port (default 4318).
    4. Creates rolling backups of data/hub.sqlite (keeping the latest 5) and the previous bundle (keeping the latest 5).
    5. Replaces the bundle, restarts the Hub, and verifies /api/hub/health reports the new version.
    6. Automatically rolls back to the previous bundle and restarts if startup or health check fails.

  Supports both unattended silent runs via Windows Task Scheduler (-Silent) and manual one-click runs.

.EXAMPLE
  # Manual one-click update
  pwsh -ExecutionPolicy Bypass -File .\update-hub.ps1

.EXAMPLE
  # Silent scheduled task run
  powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:\FlowHub\update-hub.ps1" -InstallDir "C:\FlowHub" -TaskName "FlowTeamHub" -Silent
#>
[CmdletBinding()]
param(
  [string]$Repo = "jiangzuojiben/Flow",
  [string]$InstallDir = "",
  [string]$BundleName = "flow-hub-standalone.mjs",
  [string]$DataDir = "",
  [string]$HubBindHost = "",
  [int]$Port = 0,
  [string]$HubName = "",
  [string]$PairCode = "",
  [string]$TaskName = "FlowTeamHub",
  [string]$HealthUrl = "",
  [string]$ReleaseApiUrl = "",
  [string]$GitHubToken = "",
  [string]$NodePath = "",
  [string]$LogFile = "",
  [int]$KeepBackups = 5,
  [int]$HealthTimeoutSec = 30,
  [switch]$Force,
  [switch]$Silent,
  [switch]$SkipScheduledTask
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# Ensure TLS 1.2 for Windows PowerShell 5.1 when calling GitHub APIs
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # Ignore on platforms where ServicePointManager is unsupported
}

# Resolve defaults cleanly (PowerShell 5.1 & 7+ compatible)
if ([string]::IsNullOrWhiteSpace($InstallDir)) {
  if ($PSScriptRoot -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot $BundleName))) {
    $InstallDir = $PSScriptRoot
  } elseif (-not [string]::IsNullOrWhiteSpace($env:FLOW_HUB_INSTALL_DIR)) {
    $InstallDir = $env:FLOW_HUB_INSTALL_DIR
  } else {
    $InstallDir = Join-Path $HOME ".flow-hub"
  }
}
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)

if ([string]::IsNullOrWhiteSpace($DataDir)) {
  if (-not [string]::IsNullOrWhiteSpace($env:FLOW_HUB_DATA_DIR)) {
    $DataDir = $env:FLOW_HUB_DATA_DIR
  } else {
    $DataDir = Join-Path $InstallDir "data"
  }
}
$DataDir = [System.IO.Path]::GetFullPath($DataDir)

if ($Port -le 0) {
  if (-not [string]::IsNullOrWhiteSpace($env:FLOW_HUB_PORT) -and ($env:FLOW_HUB_PORT -match '^\d+$')) {
    $Port = [int]$env:FLOW_HUB_PORT
  } else {
    $Port = 4318
  }
}

if ([string]::IsNullOrWhiteSpace($HubBindHost)) {
  if (-not [string]::IsNullOrWhiteSpace($env:FLOW_HUB_HOST)) {
    $HubBindHost = $env:FLOW_HUB_HOST
  } else {
    $HubBindHost = "0.0.0.0"
  }
}

if ([string]::IsNullOrWhiteSpace($HubName) -and -not [string]::IsNullOrWhiteSpace($env:FLOW_HUB_NAME)) {
  $HubName = $env:FLOW_HUB_NAME
}

if ([string]::IsNullOrWhiteSpace($HealthUrl)) {
  $probeHost = $HubBindHost
  if ($probeHost -eq "0.0.0.0" -or $probeHost -eq "::" -or [string]::IsNullOrWhiteSpace($probeHost)) {
    $probeHost = "127.0.0.1"
  }
  $HealthUrl = "http://${probeHost}:${Port}/api/hub/health"
}

if ([string]::IsNullOrWhiteSpace($ReleaseApiUrl)) {
  $ReleaseApiUrl = "https://api.github.com/repos/$Repo/releases/latest"
}

if ([string]::IsNullOrWhiteSpace($GitHubToken)) {
  if (-not [string]::IsNullOrWhiteSpace($env:GITHUB_TOKEN)) {
    $GitHubToken = $env:GITHUB_TOKEN
  } elseif (-not [string]::IsNullOrWhiteSpace($env:GH_TOKEN)) {
    $GitHubToken = $env:GH_TOKEN
  }
}

if ([string]::IsNullOrWhiteSpace($LogFile)) {
  $LogFile = Join-Path (Join-Path $InstallDir "logs") "update-hub.log"
}

if ($KeepBackups -lt 1) {
  $KeepBackups = 5
}

function Ensure-Directory {
  param([string]$Path)
  if (-not (Test-Path -LiteralPath $Path)) {
    New-Item -ItemType Directory -Path $Path -Force | Out-Null
  }
}

function Write-Log {
  param(
    [ValidateSet("INFO", "WARN", "ERROR")]
    [string]$Level = "INFO",
    [string]$Message
  )
  $ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
  $line = "[$ts] [$Level] $Message"
  try {
    $logParent = Split-Path -Parent $LogFile
    if (-not [string]::IsNullOrWhiteSpace($logParent)) {
      Ensure-Directory -Path $logParent
    }
    Add-Content -LiteralPath $LogFile -Value $line -Encoding utf8
  } catch {
    # Never fail an update solely due to log file contention
  }
  if (-not $Silent) {
    switch ($Level) {
      "ERROR" { Write-Host $line -ForegroundColor Red }
      "WARN"  { Write-Host $line -ForegroundColor Yellow }
      default { Write-Host $line }
    }
  }
}

function Normalize-Version {
  param([object]$Raw)
  if ($null -eq $Raw) { return $null }
  $text = ([string]$Raw).Trim()
  if ([string]::IsNullOrWhiteSpace($text)) { return $null }
  if ($text.StartsWith("v") -or $text.StartsWith("V")) {
    $text = $text.Substring(1)
  }
  return $text
}

function Parse-SemVer {
  param([string]$Raw)
  $v = Normalize-Version $Raw
  if ([string]::IsNullOrWhiteSpace($v)) { return $null }
  if ($v -match '^(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.(\d+))?$') {
    $preRank = 99
    $preNum = 0
    if ($Matches[4]) {
      switch ($Matches[4]) {
        "alpha" { $preRank = 1 }
        "beta"  { $preRank = 2 }
        "rc"    { $preRank = 3 }
      }
      $preNum = [int]$Matches[5]
    }
    return @{
      Raw     = $v
      Major   = [int]$Matches[1]
      Minor   = [int]$Matches[2]
      Patch   = [int]$Matches[3]
      PreRank = $preRank
      PreNum  = $preNum
    }
  }
  return $null
}

function Compare-SemVer {
  param([string]$Left, [string]$Right)
  $a = Parse-SemVer $Left
  $b = Parse-SemVer $Right
  if ($null -eq $a -or $null -eq $b) {
    if ((Normalize-Version $Left) -eq (Normalize-Version $Right)) { return 0 }
    return -1
  }
  foreach ($key in @("Major", "Minor", "Patch", "PreRank", "PreNum")) {
    if ($a[$key] -gt $b[$key]) { return 1 }
    if ($a[$key] -lt $b[$key]) { return -1 }
  }
  return 0
}

function Invoke-HttpJson {
  param(
    [string]$Uri,
    [hashtable]$Headers = @{},
    [int]$TimeoutSec = 15
  )
  $params = @{
    Uri        = $Uri
    Method     = "Get"
    Headers    = $Headers
    TimeoutSec = $TimeoutSec
  }
  if ($PSVersionTable.PSVersion.Major -lt 6) {
    $params["UseBasicParsing"] = $true
  }
  return Invoke-RestMethod @params
}

function Invoke-HttpDownload {
  param(
    [string]$Uri,
    [string]$OutFile,
    [hashtable]$Headers = @{},
    [int]$TimeoutSec = 120
  )
  $params = @{
    Uri        = $Uri
    OutFile    = $OutFile
    Headers    = $Headers
    TimeoutSec = $TimeoutSec
  }
  if ($PSVersionTable.PSVersion.Major -lt 6) {
    $params["UseBasicParsing"] = $true
  }
  Invoke-WebRequest @params | Out-Null
}

function Get-HubHealth {
  param([int]$TimeoutSec = 5)
  try {
    $data = Invoke-HttpJson -Uri $HealthUrl -TimeoutSec $TimeoutSec
    if ($null -ne $data -and $data.ok -eq $true) {
      return $data
    }
  } catch {
    return $null
  }
  return $null
}

function Get-Sha256Hex {
  param([string]$FilePath)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $stream = [System.IO.File]::OpenRead($FilePath)
  try {
    $hashBytes = $sha.ComputeHash($stream)
    return ([System.BitConverter]::ToString($hashBytes)).Replace("-", "").ToLowerInvariant()
  } finally {
    $stream.Dispose()
    $sha.Dispose()
  }
}

function Get-ExpectedSha256 {
  param(
    [string]$ChecksumsPath,
    [string]$TargetFileName
  )
  $lines = Get-Content -LiteralPath $ChecksumsPath -Encoding utf8
  foreach ($line in $lines) {
    $trimmed = $line.Trim()
    if ([string]::IsNullOrWhiteSpace($trimmed)) { continue }
    if ($trimmed -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
      $digest = $Matches[1].ToLowerInvariant()
      $entryName = [System.IO.Path]::GetFileName($Matches[2].Trim())
      if ($entryName -ieq $TargetFileName) {
        return $digest
      }
    }
  }
  return $null
}

function Get-ListeningPidsOnPort {
  param([int]$TargetPort)
  $pids = New-Object System.Collections.Generic.List[int]
  if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) {
    try {
      $conns = @(Get-NetTCPConnection -LocalPort $TargetPort -State Listen -ErrorAction SilentlyContinue)
      foreach ($c in $conns) {
        if ($null -ne $c -and $c.OwningProcess -gt 0 -and -not $pids.Contains([int]$c.OwningProcess)) {
          $pids.Add([int]$c.OwningProcess)
        }
      }
    } catch {
      # Fallback to netstat below
    }
  }
  if ($pids.Count -eq 0) {
    $lines = & netstat -ano -p TCP 2>$null
    foreach ($line in $lines) {
      if ($line -match "^\s*TCP\s+\S+:${TargetPort}\s+\S+\s+LISTENING\s+(\d+)\s*$") {
        $procId = [int]$Matches[1]
        if ($procId -gt 0 -and -not $pids.Contains($procId)) {
          $pids.Add($procId)
        }
      }
    }
  }
  return @($pids.ToArray())
}

function Quote-ProcessArg {
  param([string]$Value)
  if ([string]::IsNullOrEmpty($Value)) { return '""' }
  if ($Value -notmatch '[\s"]') { return $Value }
  $escaped = $Value -replace '(\\*)"', '$1$1\"'
  $escaped = $escaped -replace '(\\+)$', '$1$1'
  return '"' + $escaped + '"'
}

function Resolve-NodeBinary {
  if (-not [string]::IsNullOrWhiteSpace($NodePath)) {
    if (-not (Test-Path -LiteralPath $NodePath)) {
      throw "Configured NodePath does not exist: $NodePath"
    }
    return $NodePath
  }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($null -eq $cmd) {
    throw "Unable to locate 'node' in PATH. Pass -NodePath explicitly."
  }
  return $cmd.Source
}

function Prune-Backups {
  param(
    [string]$Directory,
    [string]$Filter,
    [int]$Keep,
    [switch]$WithSqliteSidecars
  )
  if (-not (Test-Path -LiteralPath $Directory)) { return }
  $items = @(
    Get-ChildItem -LiteralPath $Directory -File -Filter $Filter |
      Sort-Object -Property @{ Expression = "LastWriteTimeUtc"; Descending = $true }, @{ Expression = "Name"; Descending = $true }
  )
  if ($items.Count -le $Keep) { return }
  $toRemove = @($items | Select-Object -Skip $Keep)
  foreach ($item in $toRemove) {
    Remove-Item -LiteralPath $item.FullName -Force -ErrorAction SilentlyContinue
    if ($WithSqliteSidecars) {
      foreach ($suffix in @("-wal", "-shm")) {
        $sidecar = $item.FullName + $suffix
        if (Test-Path -LiteralPath $sidecar) {
          Remove-Item -LiteralPath $sidecar -Force -ErrorAction SilentlyContinue
        }
      }
    }
    Write-Log -Level INFO -Message "Pruned old backup: $($item.Name)"
  }
}

function Stop-HubService {
  param(
    [ref]$TaskExistsRef,
    [ref]$TaskWasEnabledRef
  )
  $TaskExistsRef.Value = $false
  $TaskWasEnabledRef.Value = $false

  if (-not $SkipScheduledTask -and -not [string]::IsNullOrWhiteSpace($TaskName)) {
    if (Get-Command Get-ScheduledTask -ErrorAction SilentlyContinue) {
      $task = $null
      try {
        $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
      } catch {
        $task = $null
      }
      if ($null -ne $task) {
        $TaskExistsRef.Value = $true
        $TaskWasEnabledRef.Value = ($task.State -ne "Disabled")
        Write-Log -Level INFO -Message "Stopping Windows Scheduled Task '$TaskName' (state=$($task.State))..."
        if ($TaskWasEnabledRef.Value) {
          try {
            Disable-ScheduledTask -TaskName $TaskName -ErrorAction Stop | Out-Null
          } catch {
            Write-Log -Level WARN -Message "Could not disable scheduled task '$TaskName': $($_.Exception.Message)"
          }
        }
        try {
          Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        } catch {
          Write-Log -Level WARN -Message "Stop-ScheduledTask '$TaskName' reported: $($_.Exception.Message)"
        }
        Start-Sleep -Milliseconds 600
      }
    }
  }

  $pids = @(Get-ListeningPidsOnPort -TargetPort $Port)
  if ($pids.Count -gt 0) {
    Write-Log -Level INFO -Message "Stopping process(es) listening on port ${Port}: $($pids -join ', ')"
    foreach ($procId in $pids) {
      if ($procId -eq $PID) { continue }
      try {
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
      } catch {
        Write-Log -Level WARN -Message "Failed to stop PID ${procId}: $($_.Exception.Message)"
      }
    }
  }

  $deadline = (Get-Date).AddSeconds(12)
  while ((Get-Date) -lt $deadline) {
    $remaining = @(Get-ListeningPidsOnPort -TargetPort $Port)
    if ($remaining.Count -eq 0) {
      # Allow brief grace for SQLite WAL close & file handle release
      Start-Sleep -Milliseconds 300
      return
    }
    Start-Sleep -Milliseconds 250
  }

  $stillOpen = @(Get-ListeningPidsOnPort -TargetPort $Port)
  throw "Port $Port is still occupied after stop timeout (PIDs: $($stillOpen -join ', '))."
}

function Start-HubService {
  param(
    [string]$BundlePath,
    [string]$ResolvedNode,
    [bool]$UseScheduledTask,
    [bool]$ReEnableScheduledTask
  )
  if ($UseScheduledTask -and -not $SkipScheduledTask) {
    if ($ReEnableScheduledTask) {
      try {
        Enable-ScheduledTask -TaskName $TaskName -ErrorAction Stop | Out-Null
      } catch {
        Write-Log -Level WARN -Message "Could not re-enable scheduled task '$TaskName': $($_.Exception.Message)"
      }
    }
    Write-Log -Level INFO -Message "Starting Windows Scheduled Task '$TaskName'..."
    Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    return $null
  }

  $logsDir = Join-Path $InstallDir "logs"
  Ensure-Directory -Path $logsDir
  $stdoutLog = Join-Path $logsDir "hub-stdout.log"
  $stderrLog = Join-Path $logsDir "hub-stderr.log"

  $argTokens = @(
    $BundlePath,
    "--host", $HubBindHost,
    "--port", [string]$Port,
    "--data-dir", $DataDir
  )
  if (-not [string]::IsNullOrWhiteSpace($HubName)) {
    $argTokens += @("--name", $HubName)
  }
  if (-not [string]::IsNullOrWhiteSpace($PairCode)) {
    $argTokens += @("--pair-code", $PairCode)
  }
  $argLine = ($argTokens | ForEach-Object { Quote-ProcessArg $_ }) -join " "

  Write-Log -Level INFO -Message "Starting Hub process directly on ${HubBindHost}:${Port}..."
  $proc = Start-Process `
    -FilePath $ResolvedNode `
    -ArgumentList $argLine `
    -WorkingDirectory $InstallDir `
    -WindowStyle Hidden `
    -RedirectStandardOutput $stdoutLog `
    -RedirectStandardError $stderrLog `
    -PassThru
  return $proc
}

function Wait-HubHealthy {
  param(
    [string]$ExpectedVersion,
    [int]$TimeoutSec,
    [System.Diagnostics.Process]$StartedProcess = $null
  )
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    if ($null -ne $StartedProcess -and $StartedProcess.HasExited) {
      Write-Log -Level ERROR -Message "Hub process exited prematurely with code $($StartedProcess.ExitCode)."
      return $null
    }
    $health = Get-HubHealth -TimeoutSec 3
    if ($null -ne $health) {
      $reportedVer = Normalize-Version $health.version
      if ([string]::IsNullOrWhiteSpace($ExpectedVersion) -or ($reportedVer -eq $ExpectedVersion)) {
        return $health
      }
      Write-Log -Level WARN -Message "Health endpoint returned version '$reportedVer' (waiting for '$ExpectedVersion')..."
    }
    Start-Sleep -Milliseconds 500
  }
  return $null
}

# Acquire exclusive update lock to avoid overlapping scheduled task and manual runs
Ensure-Directory -Path $InstallDir
$lockPath = Join-Path $InstallDir ".update-hub.lock"
$lockStream = $null
try {
  $lockStream = [System.IO.File]::Open($lockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
} catch {
  Write-Log -Level WARN -Message "Another update-hub.ps1 instance is already running ($lockPath). Skipping."
  exit 0
}

$stagingDir = $null
$taskExists = $false
$taskWasEnabled = $false

try {
  $resolvedNode = Resolve-NodeBinary
  $targetBundlePath = Join-Path $InstallDir $BundleName

  # Step 1: Query local Hub health
  $currentHealth = Get-HubHealth -TimeoutSec 5
  $currentVersion = $null
  if ($null -ne $currentHealth) {
    $currentVersion = Normalize-Version $currentHealth.version
    $verLabel = if ([string]::IsNullOrWhiteSpace($currentVersion)) { "<legacy/unversioned>" } else { $currentVersion }
    $schemaLabel = if ($null -ne $currentHealth.PSObject.Properties["schemaVersion"]) { [string]$currentHealth.schemaVersion } else { "<legacy>" }
    Write-Log -Level INFO -Message "Local Hub healthy at $HealthUrl (version=$verLabel, schemaVersion=$schemaLabel)."
  } else {
    Write-Log -Level WARN -Message "Local Hub health endpoint unreachable at $HealthUrl."
  }

  # Step 2: Query GitHub Latest Release
  $apiHeaders = @{
    "User-Agent" = "Flow-Team-Hub-Updater"
    "Accept"     = "application/vnd.github+json"
  }
  if (-not [string]::IsNullOrWhiteSpace($GitHubToken)) {
    $apiHeaders["Authorization"] = "Bearer $GitHubToken"
  }

  Write-Log -Level INFO -Message "Checking latest release from $ReleaseApiUrl..."
  $release = Invoke-HttpJson -Uri $ReleaseApiUrl -Headers $apiHeaders -TimeoutSec 20
  $latestVersion = Normalize-Version $release.tag_name
  if ([string]::IsNullOrWhiteSpace($latestVersion)) {
    throw "Release metadata did not include a valid tag_name."
  }

  $assets = @($release.assets)
  $bundleAsset = $assets | Where-Object { $_.name -eq $BundleName } | Select-Object -First 1
  $checksumAsset = $assets | Where-Object { $_.name -eq "SHA256SUMS.txt" } | Select-Object -First 1
  if ($null -eq $bundleAsset -or [string]::IsNullOrWhiteSpace($bundleAsset.browser_download_url)) {
    throw "Release $($release.tag_name) does not contain asset '$BundleName'."
  }
  if ($null -eq $checksumAsset -or [string]::IsNullOrWhiteSpace($checksumAsset.browser_download_url)) {
    throw "Release $($release.tag_name) does not contain asset 'SHA256SUMS.txt'."
  }

  # Step 3: Compare versions
  if (-not $Force -and -not [string]::IsNullOrWhiteSpace($currentVersion)) {
    $cmp = Compare-SemVer -Left $currentVersion -Right $latestVersion
    if ($cmp -ge 0) {
      Write-Log -Level INFO -Message "Flow Team Hub is already up to date (current=$currentVersion, latest=$latestVersion)."
      exit 0
    }
  }

  $fromDisplay = if ([string]::IsNullOrWhiteSpace($currentVersion)) { "legacy/stopped" } else { $currentVersion }
  Write-Log -Level INFO -Message "New version detected: $fromDisplay -> $latestVersion. Downloading assets..."

  # Step 4: Download into staging directory & verify SHA-256 before touching running service
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss-fff"
  $stagingDir = Join-Path $InstallDir ".update-staging-$stamp"
  Ensure-Directory -Path $stagingDir

  $stagedChecksums = Join-Path $stagingDir "SHA256SUMS.txt"
  $stagedBundle = Join-Path $stagingDir $BundleName

  $downloadHeaders = @{ "User-Agent" = "Flow-Team-Hub-Updater" }
  if (-not [string]::IsNullOrWhiteSpace($GitHubToken)) {
    $downloadHeaders["Authorization"] = "Bearer $GitHubToken"
  }

  Invoke-HttpDownload -Uri $checksumAsset.browser_download_url -OutFile $stagedChecksums -Headers $downloadHeaders
  Invoke-HttpDownload -Uri $bundleAsset.browser_download_url -OutFile $stagedBundle -Headers $downloadHeaders

  $expectedHash = Get-ExpectedSha256 -ChecksumsPath $stagedChecksums -TargetFileName $BundleName
  if ([string]::IsNullOrWhiteSpace($expectedHash)) {
    throw "SHA256SUMS.txt does not contain a valid SHA-256 entry for '$BundleName'."
  }
  $actualHash = Get-Sha256Hex -FilePath $stagedBundle
  if ($actualHash -ne $expectedHash) {
    throw "SHA-256 mismatch for '$BundleName': expected $expectedHash, got $actualHash. Aborting update."
  }
  Write-Log -Level INFO -Message "SHA-256 verified for $BundleName ($actualHash)."

  # Syntax pre-check via node --check before stopping the live Hub
  $syntaxOut = & $resolvedNode --check $stagedBundle 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "Syntax check failed for downloaded bundle: $($syntaxOut -join ' ')"
  }

  # Step 5: Stop Scheduled Task & port process so SQLite WAL flushes cleanly before backup & swap
  $backupRoot = Join-Path $InstallDir "backups"
  $bundleBackupDir = Join-Path $backupRoot "bundles"
  $sqliteBackupDir = Join-Path $backupRoot "sqlite"
  Ensure-Directory -Path $bundleBackupDir
  Ensure-Directory -Path $sqliteBackupDir

  $rollbackBundlePath = $null
  if (Test-Path -LiteralPath $targetBundlePath) {
    $safeOldVer = if ([string]::IsNullOrWhiteSpace($currentVersion)) { "unknown" } else { ($currentVersion -replace '[^a-zA-Z0-9._-]', '_') }
    $rollbackBundlePath = Join-Path $bundleBackupDir "flow-hub-standalone-$stamp-$safeOldVer.mjs"
    Copy-Item -LiteralPath $targetBundlePath -Destination $rollbackBundlePath -Force
    Write-Log -Level INFO -Message "Backed up existing bundle to $rollbackBundlePath."
    Prune-Backups -Directory $bundleBackupDir -Filter "flow-hub-standalone-*.mjs" -Keep $KeepBackups
  }

  Stop-HubService -TaskExistsRef ([ref]$taskExists) -TaskWasEnabledRef ([ref]$taskWasEnabled)

  # Rolling backup of data/hub.sqlite (keep latest $KeepBackups = 5)
  $sqlitePath = Join-Path $DataDir "hub.sqlite"
  if (Test-Path -LiteralPath $sqlitePath) {
    $sqliteBackupPath = Join-Path $sqliteBackupDir "hub-$stamp.sqlite"
    Copy-Item -LiteralPath $sqlitePath -Destination $sqliteBackupPath -Force
    foreach ($suffix in @("-wal", "-shm")) {
      $sidecar = $sqlitePath + $suffix
      if (Test-Path -LiteralPath $sidecar) {
        Copy-Item -LiteralPath $sidecar -Destination ($sqliteBackupPath + $suffix) -Force
      }
    }
    Write-Log -Level INFO -Message "Backed up SQLite database to $sqliteBackupPath."
    Prune-Backups -Directory $sqliteBackupDir -Filter "hub-*.sqlite" -Keep $KeepBackups -WithSqliteSidecars
  } else {
    Write-Log -Level INFO -Message "No existing SQLite database found at $sqlitePath; skipping DB backup."
  }

  # Step 6 & 7: Swap bundle, start service, health check, and rollback automatically on failure
  $startedProc = $null
  try {
    Copy-Item -LiteralPath $stagedBundle -Destination $targetBundlePath -Force
    Write-Log -Level INFO -Message "Installed new bundle at $targetBundlePath."

    $startedProc = Start-HubService `
      -BundlePath $targetBundlePath `
      -ResolvedNode $resolvedNode `
      -UseScheduledTask $taskExists `
      -ReEnableScheduledTask $taskWasEnabled

    $newHealth = Wait-HubHealthy -ExpectedVersion $latestVersion -TimeoutSec $HealthTimeoutSec -StartedProcess $startedProc
    if ($null -eq $newHealth) {
      throw "Health check failed after upgrading to $latestVersion (timeout=${HealthTimeoutSec}s at $HealthUrl)."
    }

    $newSchema = if ($null -ne $newHealth.PSObject.Properties["schemaVersion"]) { [string]$newHealth.schemaVersion } else { "unknown" }
    Write-Log -Level INFO -Message "Upgrade succeeded: Flow Team Hub is now running version $($newHealth.version) (schemaVersion=$newSchema)."
    exit 0
  } catch {
    $upgradeErr = $_.Exception.Message
    Write-Log -Level ERROR -Message "Upgrade failed: $upgradeErr. Initiating automatic rollback..."

    # Stop any broken process / task before restoring previous bundle
    if ($null -ne $startedProc -and -not $startedProc.HasExited) {
      try { Stop-Process -Id $startedProc.Id -Force -ErrorAction SilentlyContinue } catch {}
    }
    $dummyExists = $false
    $dummyEnabled = $false
    try {
      Stop-HubService -TaskExistsRef ([ref]$dummyExists) -TaskWasEnabledRef ([ref]$dummyEnabled)
    } catch {
      Write-Log -Level WARN -Message "Rollback stop warning: $($_.Exception.Message)"
    }

    if (-not [string]::IsNullOrWhiteSpace($rollbackBundlePath) -and (Test-Path -LiteralPath $rollbackBundlePath)) {
      Copy-Item -LiteralPath $rollbackBundlePath -Destination $targetBundlePath -Force
      Write-Log -Level WARN -Message "Restored previous bundle from $rollbackBundlePath."

      $rollbackProc = Start-HubService `
        -BundlePath $targetBundlePath `
        -ResolvedNode $resolvedNode `
        -UseScheduledTask $taskExists `
        -ReEnableScheduledTask $taskWasEnabled

      $rollbackHealth = Wait-HubHealthy -ExpectedVersion $currentVersion -TimeoutSec $HealthTimeoutSec -StartedProcess $rollbackProc
      if ($null -ne $rollbackHealth) {
        $rbVer = if ([string]::IsNullOrWhiteSpace([string]$rollbackHealth.version)) { "<legacy>" } else { [string]$rollbackHealth.version }
        Write-Log -Level WARN -Message "Rollback succeeded: previous Flow Team Hub ($rbVer) is back online."
      } else {
        Write-Log -Level ERROR -Message "Rollback attempted, but previous Flow Team Hub did not pass health check at $HealthUrl."
      }
    } else {
      Write-Log -Level ERROR -Message "No previous bundle backup available for rollback."
      if ($taskExists -and $taskWasEnabled -and -not $SkipScheduledTask) {
        try { Enable-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null } catch {}
      }
    }

    exit 1
  }
} catch {
  Write-Log -Level ERROR -Message "Update aborted: $($_.Exception.Message)"
  if ($taskExists -and $taskWasEnabled -and -not $SkipScheduledTask) {
    try { Enable-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null } catch {}
  }
  exit 1
} finally {
  if (-not [string]::IsNullOrWhiteSpace($stagingDir) -and (Test-Path -LiteralPath $stagingDir)) {
    Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  if ($null -ne $lockStream) {
    try { $lockStream.Close() } catch {}
    try { $lockStream.Dispose() } catch {}
  }
}
