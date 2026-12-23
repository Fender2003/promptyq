<#
.SYNOPSIS
    PromptyQ Open-Source Thin Client Installer for Windows (PowerShell 5.1+ / pwsh 7+, zero admin privileges).

.DESCRIPTION
    Installs or upgrades the MIT-licensed PromptyQ thin client (pure Python 3.10+ stdlib, zero external deps),
    writes %USERPROFILE%\.local\bin\pq.cmd and pq-run.cmd shims, adds %USERPROFILE%\.local\bin to your User PATH
    idempotently, and configures Claude Code, Codex CLI, and Gemini CLI hooks with zero-signup anonymous auth.

.EXAMPLE
    irm https://raw.githubusercontent.com/Fender2003/promptyq/main/install.ps1 | iex

.EXAMPLE
    .\install.ps1 -Server https://your-promptyq-server.example.com

.EXAMPLE
    .\install.ps1 -Local

.EXAMPLE
    .\install.ps1 -Uninstall
    .\install.ps1 -Uninstall -Purge
#>
[CmdletBinding()]
param(
    [string]$Server = "",
    [switch]$Local,
    [string]$Dir = "",
    [string]$Branch = "main",
    [string]$Repo = "https://github.com/Fender2003/promptyq.git",
    [switch]$Uninstall,
    [switch]$Purge,
    [switch]$Help
)

$ErrorActionPreference = "Stop"

$DefaultHostedServerUrl = "https://v3.92-5-14-65.sslip.io"
$LocalServerUrl = "http://127.0.0.1:8765"
$UserHome = $env:USERPROFILE
if ([string]::IsNullOrWhiteSpace($UserHome)) {
    $UserHome = [Environment]::GetFolderPath("UserProfile")
}
$PromptyqHome = Join-Path $UserHome ".promptyq"
$LocalBinDir = Join-Path $UserHome ".local\bin"
$DirExplicit = -not [string]::IsNullOrWhiteSpace($Dir)
$InstallDir = if ($DirExplicit) { $Dir.Trim() } else { Join-Path $PromptyqHome "app" }

function Write-Info([string]$Message) {
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Write-Ok([string]$Message) {
    Write-Host "  [ok] $Message" -ForegroundColor Green
}

function Write-Warn([string]$Message) {
    Write-Warning $Message
}

function Fail([string]$Message) {
    Write-Error $Message
    exit 1
}

function Show-Usage {
    @"
PromptyQ Thin Client Installer for Windows (MIT Open Source, zero admin, pure Python stdlib)

Usage:
  install.ps1 [options]

Options:
  -Server <url>    PromptyQ server URL (default: $DefaultHostedServerUrl)
  -Local           Point at a local self-hosted PromptyQ server ($LocalServerUrl)
  -Dir <path>      Clone/install directory (default: %USERPROFILE%\.promptyq\app)
  -Branch <name>   Git branch to install when cloning (default: main)
  -Repo <url>      Git repository URL (default: https://github.com/Fender2003/promptyq.git)
  -Uninstall       Remove client checkout, shims, and hooks (keeps local config/spool)
  -Purge           With -Uninstall, also delete %USERPROFILE%\.promptyq config, registry, and SQLite spool
  -Help            Show this help message
"@ | Write-Host
}

function Test-SafeServerUrl([string]$Url) {
    if ([string]::IsNullOrWhiteSpace($Url)) {
        return $false
    }
    $clean = $Url.Trim().TrimEnd("/")
    try {
        $uri = [System.Uri]$clean
    } catch {
        return $false
    }
    if (-not [string]::IsNullOrEmpty($uri.UserInfo)) {
        return $false
    }
    if ($uri.Scheme -eq "https" -and -not [string]::IsNullOrWhiteSpace($uri.Host)) {
        return $true
    }
    if ($uri.Scheme -eq "http") {
        $h = $uri.Host.ToLowerInvariant()
        if ($h -eq "127.0.0.1" -or $h -eq "localhost" -or $h -eq "::1" -or $h -eq "[::1]") {
            return $true
        }
    }
    return $false
}

function Test-SafeRepoUrl([string]$RepoUrl) {
    if ([string]::IsNullOrWhiteSpace($RepoUrl)) {
        return $false
    }
    if (Test-Path -LiteralPath $RepoUrl -PathType Container) {
        return $true
    }
    if ($RepoUrl -match '^(https://|git@|file://|http://127\.0\.0\.1(:|/)|http://localhost(:|/))') {
        return $true
    }
    return $false
}

function Get-ExistingServerUrl {
    $cfgFile = Join-Path $PromptyqHome "config.json"
    if (-not (Test-Path -LiteralPath $cfgFile -PathType Leaf)) {
        return ""
    }
    try {
        $raw = Get-Content -LiteralPath $cfgFile -Raw -Encoding UTF8
        if ([string]::IsNullOrWhiteSpace($raw)) {
            return ""
        }
        $obj = $raw | ConvertFrom-Json
        if ($null -ne $obj -and $null -ne $obj.PSObject.Properties["server_url"]) {
            $val = [string]$obj.server_url
            if (-not [string]::IsNullOrWhiteSpace($val)) {
                $clean = $val.Trim().TrimEnd("/")
                if (Test-SafeServerUrl $clean) {
                    return $clean
                }
            }
        }
    } catch {
        return ""
    }
    return ""
}

function Find-Python310 {
    $probeCode = "import sys; print(sys.executable + '|' + '.'.join(str(x) for x in sys.version_info[:3])) if sys.version_info >= (3, 10) else sys.exit(1)"
    $candidates = @(
        @{ Cmd = "py"; Args = @("-3") },
        @{ Cmd = "python3"; Args = @() },
        @{ Cmd = "python"; Args = @() }
    )

    foreach ($cand in $candidates) {
        $cmdInfo = Get-Command $cand.Cmd -ErrorAction SilentlyContinue
        if ($null -eq $cmdInfo) {
            continue
        }
        $prevPref = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            $allArgs = @()
            $allArgs += $cand.Args
            $allArgs += @("-c", $probeCode)
            $out = & $cmdInfo.Source @allArgs 2>$null
            $code = $LASTEXITCODE
        } catch {
            $out = $null
            $code = 1
        } finally {
            $ErrorActionPreference = $prevPref
        }
        if ($code -eq 0 -and -not [string]::IsNullOrWhiteSpace($out)) {
            $line = ($out | Select-Object -First 1).ToString().Trim()
            $parts = $line.Split("|", 2)
            if ($parts.Count -eq 2 -and (Test-Path -LiteralPath $parts[0] -PathType Leaf)) {
                return @{
                    Executable = $parts[0]
                    Version = $parts[1]
                }
            }
        }
    }
    return $null
}

function Find-LocalCheckout {
    $candidates = @()
    if (-not [string]::IsNullOrWhiteSpace($PSScriptRoot)) {
        $candidates += $PSScriptRoot
    }
    $candidates += (Get-Location).Path

    foreach ($root in $candidates) {
        if ([string]::IsNullOrWhiteSpace($root)) {
            continue
        }
        $pyproj = Join-Path $root "pyproject.toml"
        $cliPy = Join-Path $root "promptyq_client\cli.py"
        if ((Test-Path -LiteralPath $pyproj -PathType Leaf) -and (Test-Path -LiteralPath $cliPy -PathType Leaf)) {
            return (Resolve-Path -LiteralPath $root).Path
        }
    }
    return ""
}

function Sync-Repo([string]$TargetDir, [string]$RepoUrl, [string]$TargetBranch) {
    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if ($null -eq $gitCmd) {
        Fail "git is required to install PromptyQ. Install Git for Windows (winget install Git.Git or https://git-scm.com/download/win) and re-run."
    }

    $gitDir = Join-Path $TargetDir ".git"
    if (Test-Path -LiteralPath $gitDir) {
        Write-Info "Updating existing checkout in $TargetDir..."
        & $gitCmd.Source -C $TargetDir fetch --depth 1 origin $TargetBranch
        if ($LASTEXITCODE -ne 0) {
            Fail "git fetch failed in $TargetDir."
        }
        $prevPref = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        & $gitCmd.Source -C $TargetDir merge --ff-only FETCH_HEAD 2>$null
        $ffExit = $LASTEXITCODE
        $ErrorActionPreference = $prevPref
        if ($ffExit -ne 0) {
            & $gitCmd.Source -C $TargetDir checkout -q -B $TargetBranch FETCH_HEAD
            if ($LASTEXITCODE -ne 0) {
                Fail "Failed to fast-forward update $TargetDir to origin/$TargetBranch."
            }
        }
        Write-Ok "Updated $TargetDir ($TargetBranch)"
        return
    }

    if (Test-Path -LiteralPath $TargetDir) {
        $existingItems = Get-ChildItem -LiteralPath $TargetDir -Force -ErrorAction SilentlyContinue
        if ($existingItems -and $existingItems.Count -gt 0) {
            Fail "Install directory '$TargetDir' already exists and is not a git checkout. Remove it or pass -Dir <path>."
        }
    }

    $parentDir = Split-Path -Path $TargetDir -Parent
    if (-not [string]::IsNullOrWhiteSpace($parentDir) -and -not (Test-Path -LiteralPath $parentDir)) {
        New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
    }

    Write-Info "Cloning PromptyQ thin client into $TargetDir..."
    & $gitCmd.Source clone --depth 1 --branch $TargetBranch -- $RepoUrl $TargetDir
    if ($LASTEXITCODE -ne 0) {
        Fail "git clone failed for $RepoUrl."
    }
    Write-Ok "Cloned into $TargetDir"
}

function Write-CmdShim([string]$ShimPath, [string]$PythonExe, [string]$AppSrc, [string]$ModuleName) {
    $lines = @(
        "@echo off",
        "setlocal",
        "set `"PROMPTYQ_APP_DIR=$AppSrc`"",
        "if defined PYTHONPATH (",
        "  set `"PYTHONPATH=%PROMPTYQ_APP_DIR%;%PYTHONPATH%`"",
        ") else (",
        "  set `"PYTHONPATH=%PROMPTYQ_APP_DIR%`"",
        ")",
        "`"$PythonExe`" -m $ModuleName %*",
        "exit /b %ERRORLEVEL%"
    )
    $content = ($lines -join "`r`n") + "`r`n"
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($ShimPath, $content, $utf8NoBom)
}

function Remove-ShimIfOurs([string]$ShimPath) {
    if (-not (Test-Path -LiteralPath $ShimPath -PathType Leaf)) {
        return
    }
    try {
        $text = Get-Content -LiteralPath $ShimPath -Raw -ErrorAction SilentlyContinue
        if ($text -and $text.IndexOf("promptyq_client", [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            Remove-Item -LiteralPath $ShimPath -Force
            Write-Ok "Removed shim $ShimPath"
        }
    } catch {
        # Best-effort cleanup
    }
}

function Ensure-UserPathEntry([string]$EntryDir) {
    $normTarget = $EntryDir.Trim().TrimEnd("\")
    $currentUserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $entries = @()
    if (-not [string]::IsNullOrWhiteSpace($currentUserPath)) {
        $entries = $currentUserPath.Split(";") | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    }

    $alreadyInUserPath = $false
    foreach ($item in $entries) {
        if ($item.Trim().TrimEnd("\") -ieq $normTarget) {
            $alreadyInUserPath = $true
            break
        }
    }

    if (-not $alreadyInUserPath) {
        $newUserPath = if ([string]::IsNullOrWhiteSpace($currentUserPath)) {
            $normTarget
        } else {
            ($currentUserPath.TrimEnd(";")) + ";" + $normTarget
        }
        [Environment]::SetEnvironmentVariable("Path", $newUserPath, "User")
        Write-Ok "Added $normTarget to User PATH"
    } else {
        Write-Ok "$normTarget is already in User PATH"
    }

    # Also update current PowerShell session PATH so `pq` works immediately.
    $sessionEntries = ($env:Path -split ";") | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    $inSession = $false
    foreach ($item in $sessionEntries) {
        if ($item.Trim().TrimEnd("\") -ieq $normTarget) {
            $inSession = $true
            break
        }
    }
    if (-not $inSession) {
        $env:Path = "$normTarget;$env:Path"
    }
}

function Invoke-Uninstall {
    Write-Info "Uninstalling PromptyQ Thin Client..."

    $pqCmd = Join-Path $LocalBinDir "pq.cmd"
    if (Test-Path -LiteralPath $pqCmd -PathType Leaf) {
        $prevPref = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            & $pqCmd init --uninstall *> $null
            Write-Ok "Removed PromptyQ hooks and managed skills"
        } catch {
            # Ignore hook uninstall errors during cleanup
        } finally {
            $ErrorActionPreference = $prevPref
        }
    }

    Remove-ShimIfOurs (Join-Path $LocalBinDir "pq.cmd")
    Remove-ShimIfOurs (Join-Path $LocalBinDir "pq-run.cmd")

    if (Test-Path -LiteralPath $InstallDir) {
        Remove-Item -LiteralPath $InstallDir -Recurse -Force
        Write-Ok "Removed $InstallDir"
    }

    if ($Purge) {
        $purgeFiles = @(
            "spool.sqlite3",
            "spool.sqlite3-wal",
            "spool.sqlite3-shm",
            "tailer_offsets.sqlite3",
            "tailer_offsets.sqlite3-wal",
            "tailer_offsets.sqlite3-shm",
            "config.json",
            "projects.json",
            "receipt_hmac.key",
            "pq-hooks.log",
            "pq-tailer.log"
        )
        foreach ($name in $purgeFiles) {
            $p = Join-Path $PromptyqHome $name
            if (Test-Path -LiteralPath $p -PathType Leaf) {
                Remove-Item -LiteralPath $p -Force
            }
        }
        Write-Ok "Purged local spool, config, and registry under $PromptyqHome"
    } else {
        Write-Ok "Preserved local config and spool under $PromptyqHome (pass -Purge with -Uninstall to delete)"
    }

    Write-Host ""
    Write-Host "PromptyQ Thin Client uninstalled cleanly." -ForegroundColor Green
}

# --------------------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------------------

if ($Help) {
    Show-Usage
    exit 0
}

if ([string]::IsNullOrWhiteSpace($UserHome) -or $UserHome -eq "\" -or $UserHome -eq "/") {
    Fail "USERPROFILE must be set to a valid user home directory."
}

if ([string]::IsNullOrWhiteSpace($InstallDir) -or $InstallDir -match '^[A-Za-z]:\\?$' -or $InstallDir.StartsWith("-")) {
    Fail "Invalid -Dir '$InstallDir'."
}

if ([string]::IsNullOrWhiteSpace($Branch) -or $Branch.StartsWith("-")) {
    Fail "Invalid -Branch '$Branch'."
}

if (-not (Test-SafeRepoUrl $Repo)) {
    Fail "Invalid -Repo '$Repo'. Use an https://, git@, loopback http://, or local directory path."
}

if ($Uninstall) {
    Invoke-Uninstall
    exit 0
}

$ServerExplicit = $false
$ResolvedServerUrl = $DefaultHostedServerUrl

if ($Local) {
    $ResolvedServerUrl = $LocalServerUrl
    $ServerExplicit = $true
} elseif (-not [string]::IsNullOrWhiteSpace($Server)) {
    $ResolvedServerUrl = $Server.Trim().TrimEnd("/")
    $ServerExplicit = $true
} elseif (-not [string]::IsNullOrWhiteSpace($env:PROMPTYQ_SERVER_URL)) {
    $ResolvedServerUrl = $env:PROMPTYQ_SERVER_URL.Trim().TrimEnd("/")
    $ServerExplicit = $true
}

if (-not (Test-SafeServerUrl $ResolvedServerUrl)) {
    Fail "Invalid -Server '$ResolvedServerUrl'. Remote servers must use https:// (plain http:// is allowed only for loopback)."
}

Write-Info "Checking Python (>= 3.10)..."
$pyInfo = Find-Python310
if ($null -eq $pyInfo) {
    Fail "Python 3.10+ is required. Install Python from https://www.python.org/downloads/ or run 'winget install Python.Python.3.12' (ensure 'Add python.exe to PATH' is checked), then re-run this installer."
}
Write-Ok "Found Python $($pyInfo.Version) ($($pyInfo.Executable))"

$AppSrc = ""
if (-not $DirExplicit) {
    $localCheckout = Find-LocalCheckout
    if (-not [string]::IsNullOrWhiteSpace($localCheckout)) {
        $AppSrc = $localCheckout
        Write-Info "Using local PromptyQ checkout: $AppSrc"
    }
}
if ([string]::IsNullOrWhiteSpace($AppSrc)) {
    if ($DirExplicit -and (Test-Path -LiteralPath (Join-Path $InstallDir "pyproject.toml") -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $InstallDir "promptyq_client\cli.py") -PathType Leaf)) {
        $AppSrc = (Resolve-Path -LiteralPath $InstallDir).Path
        Write-Info "Using existing PromptyQ checkout: $AppSrc"
    } else {
        Sync-Repo -TargetDir $InstallDir -RepoUrl $Repo -TargetBranch $Branch
        $AppSrc = (Resolve-Path -LiteralPath $InstallDir).Path
    }
}

if (-not (Test-Path -LiteralPath $PromptyqHome)) {
    New-Item -ItemType Directory -Path $PromptyqHome -Force | Out-Null
}
if (-not (Test-Path -LiteralPath $LocalBinDir)) {
    New-Item -ItemType Directory -Path $LocalBinDir -Force | Out-Null
}

$PqCmdPath = Join-Path $LocalBinDir "pq.cmd"
$PqRunCmdPath = Join-Path $LocalBinDir "pq-run.cmd"
Write-Info "Installing pq and pq-run command shims in $LocalBinDir..."
Write-CmdShim -ShimPath $PqCmdPath -PythonExe $pyInfo.Executable -AppSrc $AppSrc -ModuleName "promptyq_client.cli"
Write-CmdShim -ShimPath $PqRunCmdPath -PythonExe $pyInfo.Executable -AppSrc $AppSrc -ModuleName "promptyq_client.pq_run"
Write-Ok "Wrote $PqCmdPath and $PqRunCmdPath"

Ensure-UserPathEntry -EntryDir $LocalBinDir

$existingServerUrl = ""
if (-not $ServerExplicit) {
    $existingServerUrl = Get-ExistingServerUrl
}

if (-not $ServerExplicit -and -not [string]::IsNullOrWhiteSpace($existingServerUrl)) {
    $ResolvedServerUrl = $existingServerUrl
    Write-Info "Configuring agent hooks (Claude Code, Codex CLI, Gemini CLI) -> preserving $ResolvedServerUrl..."
} else {
    Write-Info "Configuring agent hooks (Claude Code, Codex CLI, Gemini CLI) -> $ResolvedServerUrl..."
}

& $PqCmdPath init --server $ResolvedServerUrl
if ($LASTEXITCODE -ne 0) {
    Fail "pq init failed with exit code $LASTEXITCODE."
}
Write-Ok "Configured hooks and anonymous auth with strict per-project opt-in"

Write-Host ""
Write-Host "PromptyQ Thin Client is ready on Windows!" -ForegroundColor Green
Write-Host "  Server     : $ResolvedServerUrl"
Write-Host "  Shims      : $LocalBinDir\pq.cmd, pq-run.cmd"
Write-Host "  Next steps :"
Write-Host "    1. cd <your-repo> && pq enable"
Write-Host "    2. Prompt in Claude Code, Codex CLI, or Gemini CLI"
Write-Host "    3. pq score          (view live Craft, Efficiency & Mastery in your terminal)"
Write-Host ""
Write-Host "Tip: Open a new PowerShell or Command Prompt window if 'pq' is not immediately recognized." -ForegroundColor DarkGray
