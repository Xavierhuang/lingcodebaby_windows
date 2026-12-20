# Inspect the standard publisher confirmation without interacting with security UI.
param([Parameter(Mandatory)][int] $OwnerId, [Parameter(Mandatory)][string] $Installer)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$any = [System.Windows.Automation.Condition]::TrueCondition
for ($attempt = 0; $attempt -lt 25; $attempt++) {
    Start-Sleep 1
    foreach ($w in $root.FindAll([System.Windows.Automation.TreeScope]::Children, $any)) {
        if ($w.Current.ProcessId -ne $OwnerId -or $w.Current.Name -ne 'Open File - Security Warning') { continue }
        $labels = @()
        $run = 0
        foreach ($child in $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $any)) {
            $info = $child.Current
            $labels += ([string]$info.Name).Trim()
            if ($info.Name -ceq 'Run' -and $info.ProcessId -eq $OwnerId -and $info.IsEnabled) { $run++ }
        }
        if ($labels -contains 'Do you want to run this file?' -and $labels -contains $Installer -and
            $labels -contains 'Publisher:' -and $labels -contains '<A>lingcode</A>' -and $run -eq 1) {
            Write-Output "WINDOW Open File - Security Warning, publisher lingcode, Run enabled for $Installer"
            exit 0
        }
    }
}
throw 'No verified lingcode publisher prompt with an enabled Run option was observed'
