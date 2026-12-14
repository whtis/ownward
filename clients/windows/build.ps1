param(
  [Parameter(Mandatory = $false)]
  [string]$Version = "",
  [Parameter(Mandatory = $false)]
  [string]$BuildNumber = "",
  [Parameter(Mandatory = $false)]
  [string]$OutDir = "",
  [switch]$SkipInstaller,
  [switch]$InternalAiBundle
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir "..\..")).Path
$PkgJson = Get-Content -Raw -LiteralPath (Join-Path $RepoRoot "package.json") | ConvertFrom-Json

if ([string]::IsNullOrWhiteSpace($Version)) {
  $Version = [string]$PkgJson.version
}
if ([string]::IsNullOrWhiteSpace($BuildNumber)) {
  $BuildNumber = (Get-Date).ToUniversalTime().ToString("yyyyMMdd") + "1"
}
if ([string]::IsNullOrWhiteSpace($OutDir)) {
  $OutDir = Join-Path $RepoRoot "dist"
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path
$StageDir = Join-Path $OutDir "windows-stage"
if (Test-Path -LiteralPath $StageDir) { Remove-Item -Recurse -Force $StageDir }
New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

function Invoke-CodeSignIfConfigured([string]$TargetExe) {
  $CertPfxB64 = $env:WINDOWS_SIGN_CERT_PFX_BASE64
  $CertPass = $env:WINDOWS_SIGN_CERT_PASSWORD
  $DlibPath = $env:WINDOWS_AZURE_SIGN_DLIB
  $DlibMeta = $env:WINDOWS_AZURE_SIGN_METADATA
  $TimestampUrl = if ($env:WINDOWS_SIGN_TIMESTAMP_URL) { $env:WINDOWS_SIGN_TIMESTAMP_URL } else { "http://timestamp.digicert.com" }

  if (-not [string]::IsNullOrWhiteSpace($DlibPath) -and -not [string]::IsNullOrWhiteSpace($DlibMeta)) {
    Write-Host "== Signing $TargetExe via Azure Trusted Signing =="
    & signtool.exe sign /v /debug /fd SHA256 /tr "http://timestamp.acs.microsoft.com" /td SHA256 /dlib $DlibPath /dmdf $DlibMeta $TargetExe
    if ($LASTEXITCODE -ne 0) { throw "Azure Trusted Signing failed for $TargetExe" }
    return
  }

  if (-not [string]::IsNullOrWhiteSpace($CertPfxB64)) {
    $TempPfx = Join-Path ([System.IO.Path]::GetTempPath()) ("ownward-sign-" + [guid]::NewGuid().ToString("N") + ".pfx")
    try {
      [System.IO.File]::WriteAllBytes($TempPfx, [Convert]::FromBase64String($CertPfxB64))
      Write-Host "== Signing $TargetExe via PFX certificate =="
      & signtool.exe sign /fd SHA256 /f $TempPfx /p $CertPass /tr $TimestampUrl /td SHA256 $TargetExe
      if ($LASTEXITCODE -ne 0) { throw "signtool PFX signing failed for $TargetExe" }
    } finally {
      Remove-Item -Force $TempPfx -ErrorAction SilentlyContinue
    }
  }
}

Write-Host "== Step 1/4: Bundling Ownward runtime ($Version / build $BuildNumber) =="
$BundleArgs = @{ OutDir = $StageDir }
if ($InternalAiBundle) { $BundleArgs["InternalAiBundle"] = $true }
& (Join-Path $ScriptDir "bundle-runtime.ps1") @BundleArgs

Write-Host "== Step 2/4: Compiling Rust Tauri shell and detached updater helper =="
$env:OWNWARD_APP_VERSION = $Version
$env:OWNWARD_BUILD_NUMBER = $BuildNumber
& cargo build --release --manifest-path (Join-Path $ScriptDir "Cargo.toml") --bins
if ($LASTEXITCODE -ne 0) { throw "cargo build --release failed" }

$TargetRelease = Join-Path $ScriptDir "target\release"
Copy-Item -LiteralPath (Join-Path $TargetRelease "Ownward.exe") -Destination (Join-Path $StageDir "Ownward.exe") -Force
Copy-Item -LiteralPath (Join-Path $TargetRelease "ownward-updater-helper.exe") -Destination (Join-Path $StageDir "ownward-updater-helper.exe") -Force

Invoke-CodeSignIfConfigured (Join-Path $StageDir "ownward-updater-helper.exe")
Invoke-CodeSignIfConfigured (Join-Path $StageDir "Ownward.exe")

$BuildInfo = @{
  version = $Version
  build = [int64]$BuildNumber
  arch = "x64"
  builtAt = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
} | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText((Join-Path $StageDir "BUILD-INFO.json"), $BuildInfo + "`n", (New-Object System.Text.UTF8Encoding($false)))

Write-Host "== Step 3/4: Creating atomic self-update archive Ownward-Windows-x64.zip =="
$UpdateZip = Join-Path $OutDir "Ownward-Windows-x64.zip"
if (Test-Path -LiteralPath $UpdateZip) { Remove-Item -Force $UpdateZip }
Compress-Archive -Path (Join-Path $StageDir "*") -DestinationPath $UpdateZip -CompressionLevel Optimal
$ZipHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $UpdateZip).Hash.ToLowerInvariant()
[System.IO.File]::WriteAllText("$UpdateZip.sha256", "$ZipHash  Ownward-Windows-x64.zip`n", (New-Object System.Text.UTF8Encoding($false)))

if (-not $SkipInstaller) {
  Write-Host "== Step 4/4: Building Inno Setup installer Ownward-Windows-x64-Setup.exe =="
  $Iscc = Get-Command ISCC.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
  if (-not $Iscc) {
    foreach ($cand in @(
      "$env:LOCALAPPDATA\Programs\Inno Setup 7\ISCC.exe",
      "C:\Program Files (x86)\Inno Setup 7\ISCC.exe",
      "C:\Program Files\Inno Setup 7\ISCC.exe",
      "C:\Program Files (x86)\Inno Setup 6\ISCC.exe"
    )) {
      if (Test-Path -LiteralPath $cand) { $Iscc = $cand; break }
    }
  }
  if (-not $Iscc) { throw "Inno Setup compiler (ISCC.exe) not found" }

  & $Iscc "/DAppVersion=$Version" "/DAppBuild=$BuildNumber" "/DStageDir=$StageDir" "/DOutputDir=$OutDir" (Join-Path $ScriptDir "installer.iss")
  if ($LASTEXITCODE -ne 0) { throw "ISCC.exe failed" }

  $SetupExe = Join-Path $OutDir "Ownward-Windows-x64-Setup.exe"
  Invoke-CodeSignIfConfigured $SetupExe
  $SetupHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $SetupExe).Hash.ToLowerInvariant()
  [System.IO.File]::WriteAllText("$SetupExe.sha256", "$SetupHash  Ownward-Windows-x64-Setup.exe`n", (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "Installer ready: $SetupExe ($SetupHash)"
}

Write-Host "Update archive ready: $UpdateZip ($ZipHash)"
