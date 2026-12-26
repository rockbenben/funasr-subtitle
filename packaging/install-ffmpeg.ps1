<#
  Download, SHA-256 verify, and extract pinned FFmpeg Essentials binaries
  plus their GPLv3 license files into a target directory.

  ASCII-only on purpose (Windows PowerShell 5.1 mojibake rule).
#>
param(
    [Parameter(Mandatory=$true)][string]$Destination,
    [Parameter(Mandatory=$true)][string]$CacheDir,
    [string]$Version = "9.1",
    # https://github.com/GyanD/codexffmpeg/releases/tag/9.1 (Essentials ZIP SHA-256)
    [string]$Sha256 = "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd",
    [string]$SourceUrl = "",
    [string]$LicenseNotice = ""
)
$ErrorActionPreference = "Stop"

# Windows PowerShell launched by pwsh can inherit an incompatible module path.
if ($PSVersionTable.PSEdition -eq "Desktop") {
    $env:PSModulePath = "$PSHOME\Modules;$env:PSModulePath"
}

if (-not $LicenseNotice) {
    $LicenseNotice = Join-Path $PSScriptRoot "ffmpeg-README-LICENSE.txt"
}
if (-not (Test-Path -LiteralPath $LicenseNotice -PathType Leaf)) {
    throw "Missing FFmpeg license notice: $LicenseNotice"
}

$name = "ffmpeg-$Version-essentials_build"
if (-not $SourceUrl) {
    $SourceUrl = "https://github.com/GyanD/codexffmpeg/releases/download/$Version/$name.zip"
}

New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
$cachedZip = Join-Path $CacheDir "$name.zip"
$work = Join-Path $CacheDir ("ffmpeg-work-" + [guid]::NewGuid().ToString("N"))

try {
    New-Item -ItemType Directory -Force -Path $work | Out-Null
    # Hash the private copy that will be extracted so concurrent writes cannot race.
    $zip = Join-Path $work "$name.zip"
    if (Test-Path -LiteralPath $cachedZip -PathType Leaf) {
        Copy-Item -LiteralPath $cachedZip -Destination $zip -Force
    }
    $hashOk = (Test-Path -LiteralPath $zip -PathType Leaf) -and (
        (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ieq $Sha256
    )
    if (-not $hashOk) {
        if (Test-Path -LiteralPath $zip -PathType Leaf) {
            Write-Warning "FFmpeg cache SHA-256 mismatch; re-downloading pinned archive."
            Remove-Item -LiteralPath $zip -Force
        }
        Write-Host "    downloading FFmpeg $Version Essentials..." -ForegroundColor Gray
        Invoke-WebRequest -Uri $SourceUrl -OutFile $zip -UseBasicParsing -TimeoutSec 300
        $actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash
        if ($actual -ine $Sha256) {
            throw "FFmpeg download SHA-256 mismatch: expected $Sha256, got $actual"
        }
        Copy-Item -LiteralPath $zip -Destination $cachedZip -Force
    }

    Expand-Archive -LiteralPath $zip -DestinationPath $work -Force
    $extracted = Join-Path $work $name
    if (-not (Test-Path -LiteralPath $extracted -PathType Container)) {
        throw "Unexpected FFmpeg archive layout: missing $name/"
    }

    New-Item -ItemType Directory -Force -Path $Destination | Out-Null
    foreach ($exe in @("ffmpeg.exe", "ffprobe.exe")) {
        $src = Join-Path $extracted "bin\$exe"
        if (-not (Test-Path -LiteralPath $src -PathType Leaf)) {
            throw "Missing $exe inside FFmpeg archive"
        }
        Copy-Item -LiteralPath $src -Destination (Join-Path $Destination $exe) -Force
    }
    $licenseSrc = Join-Path $extracted "LICENSE"
    if (-not (Test-Path -LiteralPath $licenseSrc -PathType Leaf)) {
        throw "Missing LICENSE inside FFmpeg archive"
    }
    Copy-Item -LiteralPath $licenseSrc -Destination (Join-Path $Destination "COPYING.GPLv3.txt") -Force
    Copy-Item -LiteralPath $LicenseNotice -Destination (Join-Path $Destination "README-LICENSE.txt") -Force
    Write-Host "    FFmpeg $Version verified (SHA-256) + GPLv3 license bundled" -ForegroundColor Green
} finally {
    if (Test-Path -LiteralPath $work) {
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
}
