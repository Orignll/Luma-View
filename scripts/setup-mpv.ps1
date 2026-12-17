param(
    [switch]$Force
)

$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$VendorMpvDir = Join-Path $ProjectRoot "vendor\mpv"
$MpvExe = Join-Path $VendorMpvDir "mpv.exe"
$CacheDir = Join-Path $ProjectRoot ".cache"
$ArchivePath = Join-Path $CacheDir "mpv-win64.7z"

if ((Test-Path $MpvExe) -and (-not $Force)) {
    Write-Host "mpv already installed at $MpvExe"
    & $MpvExe --version | Select-Object -First 2
    exit 0
}

New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
New-Item -ItemType Directory -Force -Path $VendorMpvDir | Out-Null

Write-Host "Fetching latest shinchiro/mpv-winbuild-cmake release metadata..."
$Release = Invoke-RestMethod `
    -Uri "https://api.github.com/repos/shinchiro/mpv-winbuild-cmake/releases/latest" `
    -Headers @{ "User-Agent" = "LumaView-Setup" }

$Asset = $Release.assets | Where-Object { $_.name -match '^mpv-x86_64-\d{8}-git-.*\.7z$' } | Select-Object -First 1
if (-not $Asset) {
    throw "Could not find standard mpv-x86_64 portable .7z asset in latest release."
}

Write-Host "Downloading $($Asset.name) ($([math]::Round($Asset.size / 1MB, 1)) MB)..."
$CurlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
if ($CurlCmd) {
    & curl.exe -fL --progress-bar -o $ArchivePath $Asset.browser_download_url
    if ($LASTEXITCODE -ne 0) { throw "curl download failed with exit code $LASTEXITCODE" }
} else {
    Invoke-WebRequest -Uri $Asset.browser_download_url -OutFile $ArchivePath
}

$SevenZip = Join-Path $ProjectRoot "node_modules\7zip-bin\win\x64\7za.exe"
if (-not (Test-Path $SevenZip)) {
    $Cmd7z = Get-Command 7z -ErrorAction SilentlyContinue
    if ($Cmd7z) {
        $SevenZip = $Cmd7z.Source
    } else {
        throw "7za.exe not found at $SevenZip. Run 'npm install' first."
    }
}

Write-Host "Extracting to $VendorMpvDir..."
if (Test-Path $VendorMpvDir) {
    Remove-Item -Recurse -Force $VendorMpvDir
    New-Item -ItemType Directory -Force -Path $VendorMpvDir | Out-Null
}

& $SevenZip x $ArchivePath "-o$VendorMpvDir" -y | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "7za extraction failed with exit code $LASTEXITCODE"
}

Remove-Item -Force $ArchivePath -ErrorAction SilentlyContinue

if (-not (Test-Path $MpvExe)) {
    throw "Extraction completed but mpv.exe was not found in $VendorMpvDir"
}

Write-Host "mpv installed successfully:"
& $MpvExe --version | Select-Object -First 2
