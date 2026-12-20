# Exercise only the ordinary Open File confirmation for this job's verified installer.
# Never act on SmartScreen, an unknown publisher, elevation, or a block dialog.
param([int] $OwnerId, [string] $Installer, [string] $ExpectedHash)
$ErrorActionPreference = 'Stop'
if ($env:TEST_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
    throw 'Disposable Windows runner required'
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
function Invoke-FileButton($button, $dialog) {
    $action = $null
    if ($button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$action)) {
        $action.Invoke()
        return
    }
    # On the hosted desktop UI Automation exposes Win32 buttons as panes.
    # Only click a real enabled button in this exact verified Open File dialog.
    Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class OpenFileDialogTest {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetClassName(IntPtr hwnd, StringBuilder name, int count);
    [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent, IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
    public static void Click(IntPtr parent, IntPtr hwnd) {
        var name = new StringBuilder(128);
        if (!IsChild(parent, hwnd) || !IsWindowEnabled(hwnd) ||
            GetClassName(hwnd, name, name.Capacity) == 0 ||
            !String.Equals(name.ToString(), "Button", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Expected an enabled native button in the Open File dialog");
        const uint BM_CLICK = 0x00F5;
        if (!PostMessage(hwnd, BM_CLICK, IntPtr.Zero, IntPtr.Zero))
            throw new InvalidOperationException("Unable to click Open File button");
    }
}
'@
    [OpenFileDialogTest]::Click([IntPtr]$dialog.Current.NativeWindowHandle, [IntPtr]$button.Current.NativeWindowHandle)
}
$root = [System.Windows.Automation.AutomationElement]::RootElement
$top = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($w in $top) {
    if (!$w.Current.ProcessId) { continue }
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
                        if ($info.ControlType.ProgrammaticName -in @('ControlType.Button','ControlType.Pane') -and
                            $info.ProcessId -eq $OwnerId -and $info.IsEnabled) {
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
                    Invoke-FileButton $button[0] $w
                    return
                }
                if ($checks.owner -and $checks.file -and $cancel.Count -eq 1) {
                    Invoke-FileButton $cancel[0] $w
                    throw 'Cancelled the test because the verified download confirmation checks did not pass'
                }
            }
        }
    }
}
