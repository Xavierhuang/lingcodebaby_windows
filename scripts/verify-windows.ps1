# Tauri restores the unsigned Cargo executable after bundling. Verify the
# installer and the actual NSIS contents, including plugins and uninstaller.
param(
    [Parameter(Mandatory)][string] $Installer,
    [Parameter(Mandatory)][ValidateSet('x64','arm64')][string] $Arch
)
$ErrorActionPreference = 'Stop'
$setup = Get-Item -LiteralPath $Installer
$payload = Join-Path $env:RUNNER_TEMP ("LingCodeBaby-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $payload | Out-Null

function Test-PublisherSignature {
    param([System.IO.FileInfo] $File)
    $sig = Get-AuthenticodeSignature -LiteralPath $File.FullName
    if ($sig.Status -ne 'Valid' -or !$sig.TimeStamperCertificate -or
        $sig.SignerCertificate.GetNameInfo('SimpleName', $false) -ne 'lingcode') {
        throw "Expected a valid, timestamped lingcode signature on $($File.Name). Status $($sig.Status)."
    }
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $File.FullName).Hash
    Write-Host "Verified publisher and timestamp for $($File.Name) SHA256 $hash"
}

Test-PublisherSignature $setup
& 7z x -y "-o$payload" $setup.FullName '*.exe' '*.dll' '*.pyd' -r
if ($LASTEXITCODE -ne 0) { throw "NSIS extraction failed for $($setup.Name)." }

$app = Get-Item -LiteralPath (Join-Path $payload 'lingcodebaby.exe')
Test-PublisherSignature $app
Test-PublisherSignature (Get-Item -LiteralPath (Join-Path $payload 'uninstall.exe'))
$bytes = [IO.File]::ReadAllBytes($app.FullName)
$pe = [BitConverter]::ToInt32($bytes, 0x3C)
$expected = if ($Arch -eq 'arm64') { 0xAA64 } else { 0x8664 }
if ([BitConverter]::ToUInt16($bytes, $pe + 4) -ne $expected) {
    throw "The packaged app does not match $Arch."
}

# Some runtimes arrive signed by their original publishers.
$files = @(Get-ChildItem -LiteralPath $payload -Recurse -File -Force)
foreach ($file in $files) {
    $sig = Get-AuthenticodeSignature -LiteralPath $file.FullName
    if ($sig.Status -ne 'Valid') {
        throw "Invalid signature on $($file.FullName) ($($sig.Status))."
    }
}
Write-Host "All $($files.Count + 1) Windows binaries are validly signed."
