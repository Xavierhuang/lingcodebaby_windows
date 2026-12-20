# Exercise only the ordinary Open File confirmation for this job's verified installer.
# Never act on SmartScreen, an unknown publisher, elevation, or a block dialog.
param([int] $OwnerId, [string] $Installer, [string] $ExpectedHash)
$ErrorActionPreference = 'Stop'
if ($env:TEST_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
    throw 'Disposable Windows runner required'
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$top = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($w in $top) {
    $title = $w.Current.Name
    $name = (Get-Process -Id $w.Current.ProcessId -ErrorAction SilentlyContinue).ProcessName
    if ($title -match 'Warning|SmartScreen|Smart App|Security|LingCode|Setup|Windows protected|Open File|Defender|App Control|File Download|Windows cannot|Publisher|User Account Control' -or $name -match 'SmartScreen|LingCodeBaby|consent|SecurityHealth|powershell|pwsh') {
        Write-Output "WINDOW $name $title owner=$($w.Current.ProcessId) expected=$OwnerId"
        if ($title -match 'Warning|SmartScreen|Smart App|Security|LingCode|Setup|Windows protected|Open File|Defender|App Control|File Download|Windows cannot|Publisher|User Account Control' -or $name -eq 'smartscreen') {
            $controls = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
            foreach ($c in $controls) {
                $label = $c.Current.Name
                if ($label -and $label.Length -lt 320 -and $label -match 'lingcode|publish|reputation|trust|protect|verify|run|unsafe|block|warning|SmartScreen|app control|More info|Microsoft Defender|security|malicious') {
                    Write-Output "WINDOW $label"
                }
            }
            if ($OwnerId -and $name -eq 'pwsh' -and $title -eq 'Open File - Security Warning' -and $Installer -and $ExpectedHash) {
                $labels = @()
                $button = @()
                $cancel = @()
                foreach ($child in $controls) {
                    $info = $child.Current
                    $labels += ([string]$info.Name).Trim()
                    if ($info.Name -in @('Run','Cancel')) {
                        Write-Output "DIAG $($info.Name) $($info.ControlType.ProgrammaticName) enabled=$($info.IsEnabled)"
                        if ($info.ControlType.ProgrammaticName -eq 'ControlType.Button' -and $info.IsEnabled) {
                            if ($info.Name -ceq 'Run') { $button += $child }
                            if ($info.Name -ceq 'Cancel') { $cancel += $child }
                        }
                    }
                }
                $sig = Get-AuthenticodeSignature -LiteralPath $Installer
                $checks = [ordered]@{
                    owner = $w.Current.ProcessId -eq $OwnerId
                    question = $labels -contains 'Do you want to run this file?'
                    file = $labels -contains $Installer
                    caption = $labels -contains 'Publisher:'
                    verifiedName = $labels -contains '<A>lingcode</A>'
                    run = $button.Count -eq 1
                    signature = $sig.Status -eq 'Valid'
                    timestamp = $null -ne $sig.TimeStamperCertificate
                    publisher = $sig.SignerCertificate.GetNameInfo('SimpleName',$false) -eq 'lingcode'
                    pinned = (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash -eq $ExpectedHash
                }
                Write-Output "DIAG Open File checks $(ConvertTo-Json $checks -Compress)"
                if ($checks.Values -notcontains $false) {
                    Write-Output 'WINDOW Confirming Run for the verified lingcode installer'
                    $action = $button[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
                    $action.Invoke()
                    return
                }
                if ($checks.owner -and $checks.file -and $cancel.Count -eq 1) {
                    $cancel[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
                    throw 'Cancelled the test because the verified download confirmation checks did not pass'
                }
            }
        }
    }
}
