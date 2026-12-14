param(
  [switch]$NoStart,
  [switch]$EnableAutostart
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir "..")).Path

Write-Host "== Ownward Windows Developer Bootstrap =="
Write-Host "RepoRoot: $RepoRoot"

if ($RepoRoot -match "(?i)\\OneDrive\\") {
  Write-Warning "Repository is inside a OneDrive synced folder ($RepoRoot). OneDrive file locking can interfere with git worktrees and SQLite/JSONL writes. Moving to C:\workspace is strongly recommended."
}

$BunCmd = Get-Command bun -ErrorAction SilentlyContinue
if (-not $BunCmd) {
  throw "bun was not found in PATH. Install Bun first: powershell -c `"irm bun.sh/install.ps1 | iex`""
}
$GitCmd = Get-Command git -ErrorAction SilentlyContinue
if (-not $GitCmd) {
  throw "git was not found in PATH. Install Git for Windows first: https://git-scm.com/download/win"
}

& git config --global core.longpaths true 2>$null

Push-Location $RepoRoot
try {
  & bun install --frozen-lockfile --ignore-scripts
  if ($LASTEXITCODE -ne 0) { throw "bun install failed" }
  & bun run build:web
  if ($LASTEXITCODE -ne 0) { throw "bun run build:web failed" }

  $ConfigFile = Join-Path $RepoRoot "config.json"
  if (-not (Test-Path -LiteralPath $ConfigFile)) {
    $DefaultText = [System.IO.File]::ReadAllText((Join-Path $RepoRoot "config.default.json"), [System.Text.Encoding]::UTF8)
    [System.IO.File]::WriteAllText($ConfigFile, $DefaultText, (New-Object System.Text.UTF8Encoding($false)))
  }

  $OwnerFile = Join-Path $RepoRoot "prompts\owner.md"
  if (-not (Test-Path -LiteralPath $OwnerFile)) {
    New-Item -ItemType Directory -Force -Path (Join-Path $RepoRoot "prompts") | Out-Null
    $ExampleOwner = Join-Path $RepoRoot "examples\owner.example.md"
    if (Test-Path -LiteralPath $ExampleOwner) {
      $OwnerText = [System.IO.File]::ReadAllText($ExampleOwner, [System.Text.Encoding]::UTF8)
      [System.IO.File]::WriteAllText($OwnerFile, $OwnerText, (New-Object System.Text.UTF8Encoding($false)))
    }
  }

  & bun (Join-Path $RepoRoot "scripts\config-bootstrap.ts") $ConfigFile $RepoRoot
  if ($LASTEXITCODE -ne 0) { throw "config-bootstrap.ts failed" }

  $CfgObj = Get-Content -Raw -LiteralPath $ConfigFile | ConvertFrom-Json
  $VaultRoot = if ($CfgObj.vault -and $CfgObj.vault.root) { [string]$CfgObj.vault.root } else { "$env:USERPROFILE\Documents\ownward-vault" }
  if ($VaultRoot.StartsWith("~")) {
    $VaultRoot = Join-Path $env:USERPROFILE $VaultRoot.Substring(1).TrimStart('\', '/')
  }
  if ($VaultRoot -match "(?i)\\OneDrive\\") {
    Write-Warning "Vault path ($VaultRoot) points inside OneDrive. Consider setting vault.root in config.json to a non-OneDrive local path."
  }
  New-Item -ItemType Directory -Force -Path $VaultRoot | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $RepoRoot "data\logs") | Out-Null

  $BinDir = Join-Path $RepoRoot "bin"
  $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not $UserPath) { $UserPath = "" }
  $Parts = $UserPath.Split(";", [System.StringSplitOptions]::RemoveEmptyEntries)
  if (-not ($Parts | Where-Object { $_.TrimEnd('\') -ieq $BinDir.TrimEnd('\') })) {
    $NextPath = if ($UserPath.Trim()) { "$UserPath;$BinDir" } else { $BinDir }
    [Environment]::SetEnvironmentVariable("Path", $NextPath, "User")
    Write-Host "Added $BinDir to user PATH."
  }

  if ($EnableAutostart) {
    $RunKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
    $PsRunner = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`""
    Set-ItemProperty -Path $RunKey -Name "OwnwardSourceDev" -Value $PsRunner
    Write-Host "Registered user logon autostart in $RunKey"
  }

  if (-not $NoStart) {
    $Port = if ($CfgObj.dashboard -and $CfgObj.dashboard.port) { [int]$CfgObj.dashboard.port } else { 4517 }
    Get-CimInstance Win32_Process -Filter "Name='bun.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($RepoRoot, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and ($_.CommandLine -match "daemon\.ts|runner[\\/]entry\.ts") } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

    $env:HOME = $env:USERPROFILE
    $RunnerLog = Join-Path $RepoRoot "data\logs\runner-v4.log"
    $DaemonLog = Join-Path $RepoRoot "data\logs\daemon-v4.log"

    Start-Process -FilePath $BunCmd.Source -ArgumentList @("src/runner/entry.ts") -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $RunnerLog -RedirectStandardError (Join-Path $RepoRoot "data\logs\runner-v4.err.log") | Out-Null
    Start-Sleep -Milliseconds 600
    Start-Process -FilePath $BunCmd.Source -ArgumentList @("src/daemon.ts") -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $DaemonLog -RedirectStandardError (Join-Path $RepoRoot "data\logs\daemon-v4.err.log") | Out-Null

    $Ready = $false
    for ($i = 0; $i -lt 30; $i++) {
      Start-Sleep -Milliseconds 500
      try {
        $Resp = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/api/state" -UseBasicParsing -TimeoutSec 2
        if ($Resp.StatusCode -eq 200) { $Ready = $true; break }
      } catch {}
    }
    if (-not $Ready) {
      throw "Ownward daemon did not respond on http://127.0.0.1:$Port/api/state within 15s. Check $DaemonLog"
    }
    Write-Host "Ownward is running at http://127.0.0.1:$Port/"
  }
} finally {
  Pop-Location
}
