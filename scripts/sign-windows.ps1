# Authenticode-sign one or more files with Azure Artifact Signing (formerly
# Trusted Signing). Used two ways in CI (.github/workflows/release.yml):
#
#   * As Tauri's bundle.windows.signCommand, which calls it once per file
#     (the app exe, NSIS plugins, the uninstaller, the installer).
#   * Directly, for the frozen Quinny bundle under src-tauri/binaries/quinny,
#     which Tauri ships as a resource and does NOT sign itself.
#
# Smart App Control blocks every unsigned .exe/.dll a process loads, so all of
# them need a signature that chains to Microsoft's Trusted Root Program.
#
# Environment (set by the "Set up Artifact Signing" workflow step):
#   SIGNTOOL                   path to the Windows SDK x64 signtool.exe
#   ARTIFACT_SIGNING_DLIB      path to Azure.CodeSigning.Dlib.dll (x64)
#   ARTIFACT_SIGNING_METADATA  path to metadata.json (endpoint/account/profile)
# Credentials come from the Azure CLI session left by azure/login (OIDC).
param(
    [Parameter(Mandatory = $true, ValueFromRemainingArguments = $true)]
    [string[]] $Path
)
$ErrorActionPreference = 'Stop'

foreach ($name in 'SIGNTOOL', 'ARTIFACT_SIGNING_DLIB', 'ARTIFACT_SIGNING_METADATA') {
    $value = [Environment]::GetEnvironmentVariable($name)
    if (-not $value -or -not (Test-Path $value)) {
        throw "sign-windows.ps1: $name is not set or does not exist ('$value')."
    }
}

foreach ($file in $Path) {
    if (-not (Test-Path $file)) { throw "sign-windows.ps1: no such file '$file'." }
    # The timestamp and signing services are remote; retry transient failures
    # instead of failing a 10-minute release build on one dropped request.
    $signed = $false
    for ($attempt = 1; $attempt -le 4 -and -not $signed; $attempt++) {
        & $env:SIGNTOOL sign /fd SHA256 /tr 'http://timestamp.acs.microsoft.com' /td SHA256 `
            /dlib $env:ARTIFACT_SIGNING_DLIB /dmdf $env:ARTIFACT_SIGNING_METADATA $file
        if ($LASTEXITCODE -eq 0) {
            $signed = $true
        } elseif ($attempt -lt 4) {
            Write-Warning "signtool failed for '$file' (exit $LASTEXITCODE), retry $attempt of 3 in $(5 * $attempt)s"
            Start-Sleep -Seconds (5 * $attempt)
        }
    }
    if (-not $signed) { throw "sign-windows.ps1: could not sign '$file'." }

    $status = (Get-AuthenticodeSignature -FilePath $file).Status
    if ($status -ne 'Valid') {
        throw "sign-windows.ps1: '$file' signature status is $status after signing."
    }
    Write-Host "signed: $file"
}
