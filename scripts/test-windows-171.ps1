# Exercise only the official public 1.7.1 builds on disposable GitHub VMs.
param([Parameter(Mandatory)][ValidateSet('x64','arm64')][string] $Arch,
    [Parameter(Mandatory)][ValidateSet('PowerShell','InternetPrompt')][string] $Source)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:TEST_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
    throw 'This integration test requires a disposable GitHub-hosted Windows runner.'
}
$os = Get-CimInstance Win32_OperatingSystem
Write-Host "System $($os.Caption) build $($os.BuildNumber) runner $env:RUNNER_ARCH installer $Arch"
$hashes = @{
    x64 = '4acb37be71c1e4829b7e8b02a683ae8cbfffcbcdbab36a6218edeef730cb4cbf'
    arm64 = 'f138611043b0e1d2f35c77ed733d87e4d078c533bded22b38170444198114f7e'
}
$file = "LingCodeBaby_1.7.1_$Arch-setup.exe"
$url = "https://lingcode.dev/lingcodebaby/$file"
$setup = Join-Path $env:RUNNER_TEMP $file
$dir = Join-Path $env:LOCALAPPDATA 'LingCodeBaby171Test'
$app = Join-Path $dir 'lingcodebaby.exe'
$uninstall = Join-Path $dir 'uninstall.exe'
$log = 'Microsoft-Windows-CodeIntegrity/Operational'
function Assert-Publisher([string]$Path) {
    $sig = Get-AuthenticodeSignature -LiteralPath $Path
    if ($sig.Status -ne 'Valid' -or !$sig.TimeStamperCertificate -or
        $sig.SignerCertificate.GetNameInfo('SimpleName',$false) -ne 'lingcode') {
        throw "Unexpected signature on $Path ($($sig.Status))"
    }
    Write-Host "TRUSTED $([IO.Path]::GetFileName($Path)) lingcode with timestamp"
}
function Get-ActivePolicies {
    if (!(Get-Command CiTool.exe -ErrorAction SilentlyContinue)) { return }
    $list = CiTool.exe -lp -json | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0) { throw 'CiTool could not query policy state' }
    foreach ($p in $list.Policies) {
        if ("$($p.IsEnforced)" -eq 'True') { $p.FriendlyName }
    }
}
function Test-Policy {
    $policies = @(Get-ActivePolicies)
    if ($policies -contains 'VerifiedAndReputableDesktop') { return 'ENFORCEMENT' }
    if ($policies -contains 'VerifiedAndReputableDesktopEvaluationAuditNoISG') { return 'AUDIT_NO_ISG' }
    if ($policies -contains 'VerifiedAndReputableDesktopEvaluationAudit') { return 'AUDIT' }
    return 'NO_ACTIVE_SAC_TEST_POLICY'
}

Invoke-WebRequest $url -OutFile $setup
if ((Get-FileHash $setup -Algorithm SHA256).Hash -ne $hashes[$Arch]) { throw 'Download hash mismatch' }
# Preserve an internet-zone marker on the installer, as a browser would.
if ($Source -eq 'InternetPrompt') {
    Set-Content -LiteralPath $setup -Stream Zone.Identifier -Encoding ascii -Value @('[ZoneTransfer]','ZoneId=3',"HostUrl=$url")
}
$zone = Get-Content -LiteralPath $setup -Stream Zone.Identifier -ErrorAction SilentlyContinue | Where-Object {$_ -like 'ZoneId=*'}
Write-Host "SCENARIO $Source zone=$zone"
Assert-Publisher $setup
if (Test-Path $dir) { throw 'The install target must be new' }
$mode = Test-Policy
Write-Host "Initial active policies: $((Get-ActivePolicies) -join ', ')"
if ($mode -eq 'NO_ACTIVE_SAC_TEST_POLICY' -and (Get-Command CiTool.exe -ErrorAction SilentlyContinue)) {
    # Microsoft's extra audit policy checks signatures without using cloud reputation.
    # Never remove, disable or replace existing protections.
    try {
        $zip = Join-Path $env:RUNNER_TEMP 'sac.zip'
        $polDir = Join-Path $env:RUNNER_TEMP 'sac'
        Invoke-WebRequest 'https://download.microsoft.com/download/b/4/5/b45e7463-6ae0-461d-95ff-89cec7ce5159/SAC%20Audit%20Policies.zip' -OutFile $zip
        if ((Get-FileHash $zip).Hash -ne 'd7d729412da6d1b759b460043b401961ef125f1b194574dfff1f53dd985b07c7') {
            throw 'Unrecognized audit policy archive'
        }
        Expand-Archive $zip -DestinationPath $polDir
        $audit = Join-Path $polDir 'SmartAppControlAuditNoISG.bin'
        if ((Get-FileHash $audit).Hash -ne '90f45f0f469b2ceadbfa8ff3e9641f22a1e15400f313a8763d4cc7539d9c91c4') {
            throw 'Unrecognized audit policy'
        }
        $cip = Join-Path $polDir '{5283AC0F-FFF1-49AE-ADA1-8A933130CAD6}.cip'
        Copy-Item $audit $cip
        CiTool.exe -up $cip
        if ($LASTEXITCODE -ne 0) { throw "Audit policy activation returned $LASTEXITCODE" }
        CiTool.exe -r
        Start-Sleep -Seconds 3
        $mode = Test-Policy
    } catch { Write-Warning "Audit policy unavailable: $_" }
}
Write-Host "POLICY BEFORE INSTALL $mode"
$logEnabled = (Get-WinEvent -ListLog $log -ErrorAction Stop).IsEnabled
if (!$logEnabled) { throw 'Code Integrity event log is disabled' }
if ($mode -eq 'AUDIT_NO_ISG') {
    # Prove the audit policy really logs an unsigned file on this VM.
    $control = Join-Path $env:RUNNER_TEMP 'UnsignedAuditControl.exe'
    $src = Join-Path $env:RUNNER_TEMP 'UnsignedAuditControl.cs'
    Set-Content $src -Encoding ascii -Value 'class UnsignedAuditControl { public static int Main() { return 0; } }'
    $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    & $csc /nologo /target:exe "/out:$control" $src
    if ($LASTEXITCODE -ne 0 -or (Get-AuthenticodeSignature $control).Status -ne 'NotSigned') {
        throw 'Failed to construct unsigned control'
    }
    $beforeControl = Get-Date
    & $control
    $observed = $false
    for ($i=0; $i -lt 12 -and !$observed; $i++) {
        Start-Sleep -Seconds 1
        $controlEvents = @(Get-WinEvent -FilterHashtable @{LogName=$log;StartTime=$beforeControl;Id=3076} -ErrorAction SilentlyContinue)
        foreach ($e in $controlEvents) {
            $xml = $e.ToXml()
            if ($xml -match 'UnsignedAuditControl\.exe') {
                Write-Host "AUDIT control 3076 $($e.Message -replace '\s+',' ')"
                if ($xml -match '5283AC0F-FFF1-49AE-ADA1-8A933130CAD6|VerifiedAndReputableDesktopEvaluationAuditNoISG') { $observed = $true }
            }
        }
    }
    if (!$observed) { throw 'Did not see a Smart App Control 3076 event for the unsigned control' }
    Write-Host 'AUDIT confirmed a would-block event for unsigned control'
}
$start = Get-Date
function Invoke-Setup([string]$Path,[string]$Arguments) {
    Write-Host "STAGE requesting launch of $([IO.Path]::GetFileName($Path))"
    $proc = Start-Process -FilePath $Path -ArgumentList $Arguments -PassThru -ErrorAction Stop
    Write-Host "STAGE process started $($proc.Id)"
    if (!$proc.WaitForExit(95000)) { throw "Timeout running $Path" }
    Write-Host "PROCESS $([IO.Path]::GetFileName($Path)) exit $($proc.ExitCode)"
    if ($proc.ExitCode -ne 0) { throw "Failed to run $Path" }
}

function Test-InternetPrompt {
    if ($zone -ne 'ZoneId=3') { throw 'Expected an Internet-zone download' }
    Write-Host 'SCENARIO Inspect the publisher and Run option only. Installation is tested in separate jobs.'
    # Keep the prompt in a dedicated launcher so this job can stop at the confirmation.
    $env:CHECK_INSTALLER = $setup
    $launcher = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList @(
        '-NoProfile', '-Command', 'Start-Process -FilePath $env:CHECK_INSTALLER -Wait'
    ) -PassThru
    try {
        powershell.exe -NoProfile -File ./scripts/observe-launch.ps1 -OwnerId $launcher.Id -Installer $setup
        if ($LASTEXITCODE -ne 0) { throw 'Windows publisher confirmation check failed' }
    } finally {
        if (!$launcher.HasExited) { $launcher.Kill(); $launcher.WaitForExit() }
    }
}
function Test-Install {
    Invoke-Setup $setup "/S /D=$dir"
    Assert-Publisher $app
    Assert-Publisher $uninstall
    $installed = (Get-Item -LiteralPath $app).VersionInfo.ProductVersion
    if ($installed -notlike '1.7.1*') { throw "Unexpected installed version $installed" }
    Write-Host "INSTALLED $installed"
    $gui = Start-Process -FilePath $app -WorkingDirectory $dir -PassThru
    for ($i=0; $i -lt 30; $i++) {
        Start-Sleep -Seconds 1
        $gui.Refresh()
        if ($gui.HasExited) { throw "App exited early with $($gui.ExitCode)" }
        if ($gui.MainWindowHandle -ne 0 -and $gui.Responding) { break }
    }
    Start-Sleep -Seconds 5
    $gui.Refresh()
    $web = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe' AND ParentProcessId=$($gui.Id)")
    Write-Host "LAUNCH responding=$($gui.Responding) window=$($gui.MainWindowHandle) webview2=$($web.Count)"
    if ($gui.HasExited -or !$gui.Responding -or $gui.MainWindowHandle -eq [IntPtr]::Zero -or !$web.Count) {
        throw 'Could not confirm a responsive app window with a WebView2 process'
    }
    if (!$gui.CloseMainWindow() -or !$gui.WaitForExit(20000)) { throw 'Window did not close cleanly' }
    Invoke-Setup $uninstall '/S'
    for ($i=0; $i -lt 30 -and (Test-Path $app); $i++) { Start-Sleep -Seconds 1 }
    if (Test-Path $app) { throw 'Application remains installed after uninstall' }
    Write-Host 'UNINSTALLED'
}

try {
    if ($Source -eq 'InternetPrompt') { Test-InternetPrompt } else { Test-Install }
} finally {
    Start-Sleep -Seconds 4
    $after = Test-Policy
    Write-Host "POLICY AFTER TEST $after"
    $errorsInQuery = @()
    $events = @(Get-WinEvent -FilterHashtable @{LogName=$log;StartTime=$start;Id=3076,3077,3033,3034} -ErrorAction SilentlyContinue -ErrorVariable errorsInQuery)
    $queryFailed = @($errorsInQuery | Where-Object { $_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*' })
    if ($queryFailed.Count -or !$logEnabled) { throw 'Code Integrity event log unavailable' }
    foreach ($event in $events) {
        Write-Host "EVENT $($event.Id) $($event.Message -replace '\s+',' ')"
    }
    Write-Host "CODE INTEGRITY events=$($events.Count)"
    if ($events.Message -match '(?i)lingcodebaby|nsis|ns[A-Za-z0-9]+\.tmp|uninstall\.exe|claude\.exe|quinny\.exe|msedgewebview2\.exe') {
        throw 'Potential code integrity event for the installer or app. Inspect the log.'
    }
}
if ($mode -ne $after -or $mode -eq 'NO_ACTIVE_SAC_TEST_POLICY') {
    throw 'Install test completed without a confirmed Smart App Control test policy'
} elseif ($Source -eq 'InternetPrompt') {
    Write-Host "RESULT $mode Internet-zone publisher confirmation passed. Stopped before Run."
} else {
    Write-Host "RESULT $mode installation, launch and uninstallation passed"
}
