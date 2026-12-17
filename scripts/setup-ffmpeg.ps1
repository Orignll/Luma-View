param(
    [switch]$Force
)

$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$VendorFfmpegDir = Join-Path $ProjectRoot "vendor\ffmpeg"
$FfmpegTarget = Join-Path $VendorFfmpegDir "ffmpeg.exe"
$FfprobeTarget = Join-Path $VendorFfmpegDir "ffprobe.exe"

if ((Test-Path $FfmpegTarget) -and (Test-Path $FfprobeTarget) -and (-not $Force)) {
    Write-Host "FFmpeg already bundled at $VendorFfmpegDir"
    & $FfmpegTarget -version | Select-Object -First 2
    exit 0
}

New-Item -ItemType Directory -Force -Path $VendorFfmpegDir | Out-Null

$LocalFfmpeg = "C:\ffmpeg\bin\ffmpeg.exe"
$LocalFfprobe = "C:\ffmpeg\bin\ffprobe.exe"

if ((Test-Path $LocalFfmpeg) -and (Test-Path $LocalFfprobe)) {
    Write-Host "Copying local FFmpeg binaries from C:\ffmpeg\bin to $VendorFfmpegDir..."
    Copy-Item -Force $LocalFfmpeg $FfmpegTarget
    Copy-Item -Force $LocalFfprobe $FfprobeTarget
    & $FfmpegTarget -version | Select-Object -First 2
    exit 0
}

$CacheDir = Join-Path $ProjectRoot ".cache"
$ZipPath = Join-Path $CacheDir "ffmpeg-essentials.zip"
$ExtractDir = Join-Path $CacheDir "ffmpeg-extract"
New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null

$Url = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
Write-Host "Downloading FFmpeg essentials from $Url..."
$CurlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
if ($CurlCmd) {
    & curl.exe -fL --progress-bar -o $ZipPath $Url
    if ($LASTEXITCODE -ne 0) { throw "curl download failed with exit code $LASTEXITCODE" }
} else {
    Invoke-WebRequest -Uri $Url -OutFile $ZipPath
}

if (Test-Path $ExtractDir) { Remove-Item -Recurse -Force $ExtractDir }
Expand-Archive -Path $ZipPath -DestinationPath $ExtractDir -Force

$FoundFfmpeg = Get-ChildItem -Path $ExtractDir -Recurse -Filter "ffmpeg.exe" | Select-Object -First 1
$FoundFfprobe = Get-ChildItem -Path $ExtractDir -Recurse -Filter "ffprobe.exe" | Select-Object -First 1

if (-not $FoundFfmpeg -or -not $FoundFfprobe) {
    throw "Could not locate ffmpeg.exe / ffprobe.exe inside downloaded archive."
}

Copy-Item -Force $FoundFfmpeg.FullName $FfmpegTarget
Copy-Item -Force $FoundFfprobe.FullName $FfprobeTarget

Remove-Item -Recurse -Force $ExtractDir -ErrorAction SilentlyContinue
Remove-Item -Force $ZipPath -ErrorAction SilentlyContinue

Write-Host "FFmpeg bundled successfully at $VendorFfmpegDir"
& $FfmpegTarget -version | Select-Object -First 2
