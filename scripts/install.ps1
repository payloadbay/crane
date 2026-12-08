<#
.SYNOPSIS
Install the standalone Payload Bay Crane for Windows from a GitHub Release, verifying its checksum first.

.DESCRIPTION
Downloads crane-windows-x64.exe (crane-windows-arm64.exe on ARM64) and SHA256SUMS from
https://github.com/<Repo>/releases/download/<tag>/ over HTTPS (TLS 1.2), checks the binary against SHA256SUMS BEFORE
installing (a mismatch or a missing entry aborts and deletes everything), then installs it atomically as
crane.exe. It needs no administrator rights, does not change PATH (it prints the command to do so) and
never runs a downloaded file except the installed binary, once, with --version.

Works in Windows PowerShell 5.1 and PowerShell 7+.

.PARAMETER Version
Required. A release tag such as v0.1.0-alpha.1, or 'latest' for the newest STABLE release. Prereleases are never
picked implicitly: name them.

.PARAMETER Dir
Install directory. Default: $env:LOCALAPPDATA\crane (created when missing).

.PARAMETER Name
The installed file name without .exe. Default: crane. Use another one, such as payloadbay-crane, when a different
crane is already on PATH (Google's container registry tool has the same name).

.PARAMETER Repo
The GitHub repository to download from. Default: payloadbay/crane.

.PARAMETER DryRun
Print what would be downloaded and installed, then stop.

.PARAMETER VerifyAttestation
Also run 'gh attestation verify' on the binary (needs the GitHub CLI; the install fails if it is missing or fails).

.NOTES
Test-only overrides: PAYLOADBAY_INSTALL_BASE_URL and PAYLOADBAY_INSTALL_API_URL are honoured ONLY when they are exactly
http://127.0.0.1:<port>[/path]; any other value is rejected. A warning is printed whenever one is in use.
#>
[CmdletBinding()]
param(
    [string]$Version,
    [string]$Dir,
    [string]$Name = 'crane',
    [string]$Repo = 'payloadbay/crane',
    [switch]$DryRun,
    [switch]$VerifyAttestation
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

$TagRegex = '^v[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?$'
$StableTagRegex = '^v[0-9]+\.[0-9]+\.[0-9]+$'
$RepoRegex = '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'
$NameRegex = '^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$'
$LocalUrlRegex = '^http://127\.0\.0\.1:[0-9]+(/[A-Za-z0-9._/-]*)?$'
# A 32-bit PowerShell on 64-bit Windows reports the real architecture in PROCESSOR_ARCHITEW6432.
$Asset = if ($env:PROCESSOR_ARCHITEW6432 -eq 'ARM64' -or $env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'crane-windows-arm64.exe' } else { 'crane-windows-x64.exe' }

function Fail([string]$Message) {
    [Console]::Error.WriteLine("install.ps1: error: $Message")
    exit 1
}

# -cmatch is case sensitive; a value with a line break never matches ($ would otherwise accept a trailing newline).
function Test-Match([string]$Pattern, [string]$Value) {
    if ($Value -match "[\r\n]") { return $false }
    return ($Value -cmatch $Pattern)
}

if (-not $Version) {
    Fail "a version is required: pass -Version <tag> (for example v0.1.0-alpha.1) or -Version latest"
}
if (-not (Test-Match $RepoRegex $Repo) -or $Repo.Split('/')[0] -match '^\.+$' -or $Repo.Split('/')[1] -match '^\.+$') {
    Fail "-Repo must look like owner/name (got: $Repo)"
}
if (-not (Test-Match $NameRegex $Name)) {
    Fail "-Name must be a plain file name of letters, digits, dots, dashes or underscores (got: $Name)"
}
if ($Version -ne 'latest' -and -not (Test-Match $TagRegex $Version)) {
    Fail "the version must look like v1.2.3 or v1.2.3-alpha.1, or be 'latest' (got: $Version)"
}
if (-not $Dir) {
    if (-not $env:LOCALAPPDATA) { Fail 'LOCALAPPDATA is not set; pass -Dir' }
    $Dir = Join-Path $env:LOCALAPPDATA 'crane'
}

$overrideBase = [Environment]::GetEnvironmentVariable('PAYLOADBAY_INSTALL_BASE_URL')
$overrideApi = [Environment]::GetEnvironmentVariable('PAYLOADBAY_INSTALL_API_URL')
$baseUrl = "https://github.com/$Repo/releases/download"
$apiUrl = "https://api.github.com/repos/$Repo/releases/latest"
$plainHttp = $false
foreach ($pair in @(@('PAYLOADBAY_INSTALL_BASE_URL', $overrideBase), @('PAYLOADBAY_INSTALL_API_URL', $overrideApi))) {
    if ($pair[1]) {
        if (-not (Test-Match $LocalUrlRegex $pair[1])) {
            Fail "$($pair[0]) is a test-only override and must be http://127.0.0.1:<port>[/path]"
        }
        [Console]::Error.WriteLine("install.ps1: warning: $($pair[0]) is set; downloading from $($pair[1]) (test-only, not for normal use)")
        $plainHttp = $true
    }
}
if ($overrideBase) { $baseUrl = $overrideBase.TrimEnd('/') }
if ($overrideApi) { $apiUrl = $overrideApi }

# TLS 1.2 or newer for HTTPS; Windows PowerShell 5.1 defaults to older protocols.
if ($PSVersionTable.PSVersion.Major -lt 6) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}
$ProgressPreference = 'SilentlyContinue'

function Get-File([string]$Url, [string]$Destination) {
    if (-not $plainHttp -and -not $Url.StartsWith('https://')) { Fail "refusing a non-HTTPS URL: $Url" }
    # Redirects (GitHub serves release assets from another host) are allowed but must stay on HTTPS.
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Destination -MaximumRedirection 5 | Out-Null
}

$tmp = $null
try {
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("payloadbay-install-" + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmp | Out-Null

    if ($Version -eq 'latest') {
        try { Get-File $apiUrl (Join-Path $tmp 'latest.json') } catch { Fail "could not look up the latest release of ${Repo}: $($_.Exception.Message)" }
        $json = Get-Content -Raw -Path (Join-Path $tmp 'latest.json') | ConvertFrom-Json
        $tag = [string]$json.tag_name
        if (-not (Test-Match $StableTagRegex $tag)) {
            Fail "the latest release of $Repo is not a stable version tag (got: $tag); pass an explicit -Version"
        }
    } else {
        $tag = $Version
    }

    $target = Join-Path $Dir ($Name + '.exe')
    $assetUrl = "$baseUrl/$tag/$Asset"
    $sumsUrl = "$baseUrl/$tag/SHA256SUMS"

    if ($DryRun) {
        Write-Output 'Dry run: nothing will be downloaded or installed.'
        Write-Output "  release:     $Repo $tag"
        Write-Output "  binary:      $assetUrl"
        Write-Output "  checksums:   $sumsUrl"
        Write-Output "  install to:  $target"
        if ($VerifyAttestation) { Write-Output '  attestation: gh attestation verify would run before the install' }
        exit 0
    }

    if ($VerifyAttestation -and -not (Get-Command gh -ErrorAction SilentlyContinue)) {
        Fail '-VerifyAttestation needs the GitHub CLI (gh) on PATH'
    }
    if (Test-Path -LiteralPath $target -PathType Container) { Fail "$target is a directory; refusing to replace it" }

    Write-Output "Installing $Name $tag ($Asset)"
    $sumsFile = Join-Path $tmp 'SHA256SUMS'
    $binFile = Join-Path $tmp $Asset
    try { Get-File $sumsUrl $sumsFile } catch { Fail "could not download ${sumsUrl}: $($_.Exception.Message)" }
    try { Get-File $assetUrl $binFile } catch { Fail "could not download ${assetUrl} (is there a $Asset build for ${tag}?): $($_.Exception.Message)" }

    # Look the file up by its exact name.
    $entries = @(Get-Content -Path $sumsFile | ForEach-Object {
            if ($_ -match '^([0-9A-Fa-f]{64})\s+\*?(.+?)\s*$' -and $Matches[2] -ceq $Asset) { $Matches[1] }
        })
    if ($entries.Count -eq 0) { Fail "SHA256SUMS has no entry for $Asset; nothing was installed" }
    if ($entries.Count -gt 1) { Fail "SHA256SUMS has more than one entry for $Asset; nothing was installed" }
    $expected = $entries[0].ToLowerInvariant()
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $binFile).Hash.ToLowerInvariant()
    if ($actual -ne $expected) {
        Fail "checksum mismatch for $Asset (expected $expected, got $actual); the download was discarded and nothing was installed"
    }
    Write-Output "Checksum verified (sha256 $actual)"

    if ($VerifyAttestation) {
        & gh attestation verify $binFile --repo $Repo
        if ($LASTEXITCODE -ne 0) { Fail 'attestation verification failed; nothing was installed' }
    }

    if (-not (Test-Path -LiteralPath $Dir -PathType Container)) { New-Item -ItemType Directory -Path $Dir | Out-Null }
    # Atomic install: stage next to the target on the same volume, then rename over it.
    $stage = Join-Path $Dir ("." + $Name + "." + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        Copy-Item -LiteralPath $binFile -Destination $stage
        Move-Item -LiteralPath $stage -Destination $target -Force
    } finally {
        if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Force -ErrorAction SilentlyContinue }
    }
    Write-Output "Installed $target"

    # PowerShell 7 can run on Linux or macOS (the tests do); a Windows .exe needs no execute bit, other systems do.
    $isWindowsVar = Get-Variable -Name IsWindows -ErrorAction SilentlyContinue
    if ($isWindowsVar -and -not $isWindowsVar.Value) { & chmod 755 $target }

    # The only thing this script ever runs from the download.
    $output = & $target --version 2>&1
    if ($LASTEXITCODE -ne 0) { Fail "$target was installed but '--version' failed" }
    Write-Output "$Name $output"

    $onPath = @($env:PATH -split ';') -contains $Dir
    if (-not $onPath) {
        Write-Output ''
        Write-Output 'The install directory is not on PATH. To add it for your user, run:'
        Write-Output "  [Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path', 'User') + ';$Dir', 'User')"
    }
} finally {
    if ($tmp -and (Test-Path -LiteralPath $tmp)) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
}
