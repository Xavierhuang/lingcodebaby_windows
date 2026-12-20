# Observe the disposable runner's installer UI. Do not dismiss security prompts.
$ErrorActionPreference = 'Continue'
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
        }
    }
}
