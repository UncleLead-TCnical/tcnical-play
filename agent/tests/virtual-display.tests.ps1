#Requires -Version 5.1
<#
.SYNOPSIS
    Tests for the virtual display helpers in agent.ps1 (agent 1.5).

.DESCRIPTION
    Loads only those functions (nothing runs, no listener starts). The device
    cmdlets are stubbed and files go to a temporary folder: no display changes.

        powershell -NoProfile -ExecutionPolicy Bypass -File agent\tests\virtual-display.tests.ps1
    Exit code = number of failed checks.
#>
param([string]$AgentPath = (Join-Path $PSScriptRoot '..\agent.ps1'))
$ErrorActionPreference = 'Stop'
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path $AgentPath).Path, [ref]$null, [ref]$errors)
if ($errors.Count -gt 0) { Write-Host ('[FAIL] agent.ps1 parses: {0}' -f $errors[0].Message); exit 100 }
$wanted = @('Test-TcnVirtualDisplayInstalled', 'Get-TcnVirtualDisplayDevice', 'Test-TcnDisplayMode', 'Get-TcnDisplayModes', 'New-TcnDisplaySettings', 'Enable-TcnVirtualDisplay', 'Disable-TcnVirtualDisplay')
foreach ($d in $ast.FindAll({ param($n) ($n -is [Management.Automation.Language.FunctionDefinitionAst]) -and ($wanted -contains $n.Name) }, $true)) { . ([scriptblock]::Create($d.Extent.Text)) }
foreach ($a in $ast.FindAll({ param($n) ($n -is [Management.Automation.Language.AssignmentStatementAst]) -and ($n.Left.Extent.Text -match '^\$script:VirtualDisplay(HardwareId|MaxRequested|MaxModes|Sizes|Rates)$') }, $false)) { . ([scriptblock]::Create($a.Extent.Text)) }

# Stubs.
$script:Calls = @()
$script:DeviceOn = $false
$script:MonitorUp = $true
$script:HasDevice = $true
function Write-TcnLog { param([string]$Level, [string]$Message) }
function Get-PnpDevice {
    [CmdletBinding()] param([string]$Class, [string]$Status)
    if ($Class -eq 'Monitor') { if ($script:DeviceOn -and $script:MonitorUp) { return [pscustomobject]@{ InstanceId = 'DISPLAY\MTT1337\1&0&0&UID256' } }; return }
    [pscustomobject]@{ InstanceId = 'PCI\GPU'; HardwareID = @('PCI\GPU'); Status = 'OK'; Problem = 'CM_PROB_NONE' }
    if ($script:HasDevice) { [pscustomobject]@{ InstanceId = 'ROOT\DISPLAY\0000'; HardwareID = @('Root\MttVDD'); Status = $(if ($script:DeviceOn) { 'OK' } else { 'Error' }); Problem = $(if ($script:DeviceOn) { 'CM_PROB_NONE' } else { 'CM_PROB_DISABLED' }) } }
}
function Enable-PnpDevice { [CmdletBinding(SupportsShouldProcess = $true)] param([string]$InstanceId) $script:Calls += "on $InstanceId"; $script:DeviceOn = $true }
$script:FailOff = 0
function Disable-PnpDevice { [CmdletBinding(SupportsShouldProcess = $true)] param([string]$InstanceId) if ($script:FailOff -gt 0) { $script:FailOff--; throw 'Generic failure' }; $script:Calls += "off $InstanceId"; $script:DeviceOn = $false }

$failed = 0
function Check {
    param([string]$Name, [bool]$Ok, [string]$Detail = '')
    if ($Ok) { Write-Host ('[PASS] ' + $Name) } else { $script:failed++; Write-Host ('[FAIL] {0} {1}' -f $Name, $Detail) }
}
function Keys { param($List) return @($List.Modes | ForEach-Object { '{0}x{1}@{2}' -f $_[0], $_[1], $_[2] }) }

$tmp = Join-Path ([IO.Path]::GetTempPath()) ('tcn-vd-test-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tmp
try {
    $req = '[{"width":2960,"height":1848,"refreshHz":120},{"width":3840,"height":2160,"refreshHz":59.94},{"width":1080,"height":2400,"refreshHz":90}]' | ConvertFrom-Json
    $l = Get-TcnDisplayModes $req
    $k = Keys $l
    Check 'the player''s modes come first, fractional rates are rounded' (($k[0..2] -join ' ') -eq '2960x1848@120 3840x2160@60 1080x2400@90') ($k[0..2] -join ' ')
    Check 'a player''s size also gets the common rates' ($k -contains '1080x2400@60')
    Check 'common sizes are always offered' (($k -contains '1920x1080@60') -and ($k -contains '2732x2048@120') -and ($k -contains '2800x1752@30') -and ($k -contains '1920x1080@30'))
    Check 'no duplicates' (@($k | Sort-Object -Unique).Count -eq $k.Count)
    $many = Get-TcnDisplayModes (@(1..20 | ForEach-Object { [pscustomobject]@{ width = 1000 + 2 * $_; height = 700; refreshHz = 75 } }))
    Check 'never more than 96 modes (Windows crashes the driver above 100)' (($l.Modes.Count -le 96) -and ((Get-TcnDisplayModes $null).Modes.Count -le 96) -and ($many.Modes.Count -eq 96))
    Check 'nothing requested: common modes only' ((Keys (Get-TcnDisplayModes $null))[0] -eq '1920x1080@60')

    $bad = '[{"width":1921,"height":1080,"refreshHz":60},{"width":15360,"height":8640,"refreshHz":60},{"width":7680,"height":4320,"refreshHz":240},{"width":1920,"height":1080,"refreshHz":540},{"width":"<x>","height":1080,"refreshHz":60},{"width":-5,"height":1080,"refreshHz":60},{}]' | ConvertFrom-Json
    $l = Get-TcnDisplayModes $bad
    Check 'odd, oversized, overflowing and malformed modes are left out' ($l.Skipped.Count -eq 7) ($l.Skipped -join ' ')
    Check 'the request is capped' ((Get-TcnDisplayModes (@(1..50 | ForEach-Object { [pscustomobject]@{ width = 1000 + 2 * $_; height = 700; refreshHz = 75 } }))).Modes.Where({ $_[2] -eq 75 }).Count -eq 20)

    $x = [xml](New-TcnDisplaySettings (Get-TcnDisplayModes $req).Modes)
    $first = @($x.vdd_settings.resolutions.resolution)[0]
    Check 'settings are valid XML with the preferred mode first' ($first.width -eq '2960' -and $first.refresh_rate -eq '120')

    $script:VirtualDisplayDir = $tmp
    $script:VirtualDisplayRegKey = $tmp
    $script:VirtualDisplayEnabled = $true
    Check 'installed' (Test-TcnVirtualDisplayInstalled)
    $r = Enable-TcnVirtualDisplay -Requested $req -SessionId 1
    Check 'enable writes the modes and turns the device on' ($r.enabled -and ($script:Calls -join ',') -eq 'on ROOT\DISPLAY\0000' -and (Test-Path (Join-Path $tmp 'vdd_settings.xml'))) ($r.error + ' ' + ($script:Calls -join ','))
    $script:Calls = @()
    $r = Enable-TcnVirtualDisplay -Requested $req -SessionId 1
    Check 'a repeated prepare does not restart the display' ($r.enabled -and $script:Calls.Count -eq 0)
    $r = Enable-TcnVirtualDisplay -Requested $null -SessionId 2
    Check 'other modes restart it' (($script:Calls -join ',') -eq 'off ROOT\DISPLAY\0000,on ROOT\DISPLAY\0000')
    $script:FailOff = 1
    Check 'a busy device is retried' (Disable-TcnVirtualDisplay)
    $script:DeviceOn = $true
    $script:Calls = @()
    Check 'disable turns only the virtual display off' ((Disable-TcnVirtualDisplay) -and ($script:Calls -join ',') -eq 'off ROOT\DISPLAY\0000')
    Check 'disable again does nothing' ((-not (Disable-TcnVirtualDisplay)) -and $script:Calls.Count -eq 1)

    $script:MonitorUp = $false
    $r = Enable-TcnVirtualDisplay -Requested $null -SessionId 3
    Check 'no monitor: reported, and the device is turned off again' ((-not $r.enabled) -and $r.error -and -not $script:DeviceOn)
    $script:MonitorUp = $true
    $script:HasDevice = $false
    Check 'missing device: reported, no exception' (-not (Enable-TcnVirtualDisplay -Requested $null -SessionId 4).enabled)
    $script:HasDevice = $true
    $script:VirtualDisplayEnabled = $false
    $script:Calls = @()
    Check 'virtualDisplay.enabled=false: never turned on' ((-not (Enable-TcnVirtualDisplay -Requested $null -SessionId 5).enabled) -and $script:Calls.Count -eq 0)
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Host ''
Write-Host $(if ($failed -eq 0) { 'All checks passed.' } else { "$failed check(s) failed." })
exit $failed
