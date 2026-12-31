param(
  [Parameter(Mandatory = $false)]
  [string]$OutDir = "",
  [switch]$InternalAiBundle
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir "..\..")).Path
if ([string]::IsNullOrWhiteSpace($OutDir)) {
  $OutDir = Join-Path $ScriptDir "stage-bundle"
}

$StageRuntime = Join-Path ([System.IO.Path]::GetTempPath()) ("ownward-win-rt-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $StageRuntime | Out-Null
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path
New-Item -ItemType Directory -Force -Path (Join-Path $OutDir "bin") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $OutDir "resources") | Out-Null

try {
  Write-Host "== Archiving committed release tree from HEAD =="
  $ArchiveTar = Join-Path ([System.IO.Path]::GetTempPath()) ("ownward-head-" + [guid]::NewGuid().ToString("N") + ".tar")
  & git -C $RepoRoot archive --format=tar -o $ArchiveTar HEAD -- src prompts scripts bin web web-next package.json bun.lock config.default.json examples LICENSE
  if ($LASTEXITCODE -ne 0) { throw "git archive failed with code $LASTEXITCODE" }
  & tar -xf $ArchiveTar -C $StageRuntime
  Remove-Item -Force $ArchiveTar -ErrorAction SilentlyContinue
  if ($LASTEXITCODE -ne 0) { throw "tar extract failed with code $LASTEXITCODE" }

  Push-Location $StageRuntime
  try {
    Write-Host "== Building web workbench assets =="
    & bun install --frozen-lockfile --ignore-scripts
    if ($LASTEXITCODE -ne 0) { throw "bun install (dev) failed" }
    & bun run build:web
    if ($LASTEXITCODE -ne 0) { throw "bun run build:web failed" }

    Remove-Item -Recurse -Force (Join-Path $StageRuntime "node_modules") -ErrorAction SilentlyContinue
    Remove-Item -Recurse -Force (Join-Path $StageRuntime "web\src") -ErrorAction SilentlyContinue
    Remove-Item -Recurse -Force (Join-Path $StageRuntime "web-next\src") -ErrorAction SilentlyContinue

    & bun install --frozen-lockfile --production --ignore-scripts
    if ($LASTEXITCODE -ne 0) { throw "bun install --production failed" }

    Get-ChildItem -Path (Join-Path $StageRuntime "src"), (Join-Path $StageRuntime "scripts") -Recurse -Filter "*.test.ts" -File |
      Remove-Item -Force
    Remove-Item -Recurse -Force (Join-Path $StageRuntime "src\testing") -ErrorAction SilentlyContinue
  } finally {
    Pop-Location
  }

  # 1. Forward privacy guard: strictly forbid private files from entering runtime.zip
  $ForbiddenPaths = @(
    "config.json",
    "prompts\owner.md",
    "data",
    ".git",
    ".env"
  )
  foreach ($rel in $ForbiddenPaths) {
    $candidate = Join-Path $StageRuntime $rel
    if (Test-Path -LiteralPath $candidate) {
      throw "Privacy check failed: forbidden path present in runtime bundle: $rel"
    }
  }

  # 2. Reverse source completeness guard: ensure every non-test src/**/*.ts from HEAD exists
  $TrackedSrc = & git -C $RepoRoot ls-files "src"
  foreach ($file in $TrackedSrc) {
    $norm = $file -replace "/", "\"
    if ($norm -like "*.test.ts" -or $norm -like "src\testing\*") { continue }
    if ($norm -like "*.ts") {
      $stagedFile = Join-Path $StageRuntime $norm
      if (-not (Test-Path -LiteralPath $stagedFile)) {
        throw "Completeness check failed: missing source file in runtime bundle: $file"
      }
    }
  }

  # 3. Copy MIT-licensed Bun executable and generate license notices
  $BunCmd = Get-Command bun -ErrorAction Stop
  $BunSource = $BunCmd.Source
  $BunTarget = Join-Path $OutDir "bin\bun.exe"
  Copy-Item -LiteralPath $BunSource -Destination $BunTarget -Force
  Copy-Item -LiteralPath (Join-Path $RepoRoot "bin\own.cmd") -Destination (Join-Path $OutDir "bin\own.cmd") -Force

  $BunVersion = (& $BunSource --version).Trim()
  $BunRevision = (& $BunSource --revision).Trim()
  $BunLicenseUrl = "https://raw.githubusercontent.com/oven-sh/bun/bun-v$BunVersion/LICENSE.md"
  try {
    Invoke-WebRequest -Uri $BunLicenseUrl -OutFile (Join-Path $StageRuntime "BUN-LICENSE.md") -UseBasicParsing
  } catch {
    Set-Content -LiteralPath (Join-Path $StageRuntime "BUN-LICENSE.md") -Value "Bun is MIT licensed: https://bun.com/docs/project/license" -Encoding Ascii
  }

  $Notices = @(
    "Bun runtime $BunRevision",
    "Bun is MIT licensed. JavaScriptCore, WebKit and other dependencies have additional licenses.",
    "Source and build instructions: https://github.com/oven-sh/bun",
    "Third-party licenses and relinking: https://bun.com/docs/project/license"
  ) -join "`n"
  [System.IO.File]::WriteAllText((Join-Path $StageRuntime "BUN-NOTICES.txt"), $Notices + "`n", (New-Object System.Text.UTF8Encoding($false)))

  if ($InternalAiBundle) {
    Write-Warning "InternalAiBundle requested: public releases MUST NOT bundle third-party closed-source AI CLIs."
    $InternalScript = Join-Path $ScriptDir "prepare-internal-ai.ps1"
    if (Test-Path -LiteralPath $InternalScript) {
      & $InternalScript -OutDir $OutDir
    }
  }

  $RuntimeZip = Join-Path $OutDir "resources\runtime.zip"
  if (Test-Path -LiteralPath $RuntimeZip) { Remove-Item -Force $RuntimeZip }
  Write-Host "== Compressing runtime.zip =="
  Compress-Archive -Path (Join-Path $StageRuntime "*") -DestinationPath $RuntimeZip -CompressionLevel Optimal
  if (-not (Test-Path -LiteralPath $RuntimeZip)) {
    throw "Failed to create runtime.zip"
  }
  Write-Host "Runtime bundle ready: $RuntimeZip"
} finally {
  Remove-Item -Recurse -Force $StageRuntime -ErrorAction SilentlyContinue
}
