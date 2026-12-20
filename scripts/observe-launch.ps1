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
        Write-Output "WINDOW $name $title"
        if ($title -match 'Warning|SmartScreen|Smart App|Security|LingCode|Setup|Windows protected|Open File|Defender|App Control|File Download|Windows cannot|Publisher|User Account Control' -or $name -eq 'smartscreen') {
            $controls = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
            foreach ($c in $controls) {
                $label = $c.Current.Name
                if ($label -and $label.Length -lt 320 -and $label -match 'lingcode|publish|reputation|trust|protect|verify|run|unsafe|block|warning|SmartScreen|app control|More info|Microsoft Defender|security|malicious') {
                    Write-Output "WINDOW $label"
                }
            }
            if ($OwnerId -and $w.Current.ProcessId -eq $OwnerId -and $name -eq 'pwsh' -and
                $title -eq 'Open File - Security Warning' -and $Installer -and $ExpectedHash) {
                $labels = @($controls | ForEach-Object { $_.Current.Name })
                $button = @($controls | Where-Object { $_.Current.Name -ceq 'Run' -and
                    $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $_.Current.IsEnabled })
                $sig = Get-AuthenticodeSignature -LiteralPath $Installer
                if ($labels -contains 'Do you want to run this file?' -and $labels -contains $Installer -and
                    $labels -contains 'Publisher:' -and $labels -contains '<A>lingcode</A>' -and
                    $button.Count -eq 1 -and $sig.Status -eq 'Valid' -and $sig.TimeStamperCertificate -and
                    $sig.SignerCertificate.GetNameInfo('SimpleName',$false) -eq 'lingcode' -and
                    (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash -eq $ExpectedHash) {
                    Write-Output 'WINDOW Confirming Run for the verified lingcode installer'
                    $action = $button[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
                    $action.Invoke()
                    return
                }
            }
        }
    }
}
