#Requires -Version 5.1
<#
.SYNOPSIS
    Tests for the forced tablet mode helpers in agent.ps1 (agent 1.2).

.DESCRIPTION
    Loads only the tablet-mode functions from agent.ps1 (nothing runs, no
    listener starts) and exercises them against a throw-away registry key
    under HKCU:\Software\TcnicalAgentTest and a temporary folder. The real
    HKLM PriorityControl key and player hives are never touched.

    Run on any Windows PC with Windows PowerShell 5.1, no admin needed:
        powershell -NoProfile -ExecutionPolicy Bypass -File agent\tests\tablet-mode.tests.ps1
    Exit code = number of failed checks.
#>
param([string]$AgentPath = (Join-Path $PSScriptRoot '..\agent.ps1'))
$ErrorActionPreference = 'Stop'

$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path $AgentPath).Path, [ref]$null, [ref]$errors)
if ($errors.Count -gt 0) { Write-Host ('[FAIL] agent.ps1 parses: {0}' -f $errors[0].Message); exit 100 }

$wanted = @('ConvertTo-TcnIsoTime', 'Write-TcnJsonFile', 'Get-TcnWindowsBuild', 'Get-TcnTabletModeStateFile',
    'Get-TcnTabletModeUserValues', 'Read-TcnTabletModeState', 'Set-TcnSlateMode', 'Get-TcnTabletModeWarnings')
$defs = $ast.FindAll({ param($n) ($n -is [Management.Automation.Language.FunctionDefinitionAst]) -and ($wanted -contains $n.Name) }, $true)
foreach ($d in $defs) { . ([scriptblock]::Create($d.Extent.Text)) }

# Stubs and sandbox.
$script:Logs = @()
function Write-TcnLog { param([string]$Level, [string]$Message) $script:Logs += ('{0} {1}' -f $Level, $Message) }
$script:Utf8NoBom = New-Object Text.UTF8Encoding($false)
$script:TabletTipSubKey = 'Software\Microsoft\TabletTip\1.7'
$script:Win11Build = 22000
$sandbox = 'HKCU:\Software\TcnicalAgentTest'
$script:SlateKey = $sandbox + '\PriorityControl'
$script:InstallDir = Join-Path ([IO.Path]::GetTempPath()) ('tcn-tablet-test-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $script:InstallDir

$failed = 0
function Check {
    param([string]$Name, [bool]$Ok, [string]$Detail = '')
    if ($Ok) { Write-Host ('[PASS] ' + $Name) } else { $script:failed++; Write-Host ('[FAIL] {0} {1}' -f $Name, $Detail) }
}
function Get-Slate {
    $p = Get-ItemProperty -LiteralPath $script:SlateKey -ErrorAction SilentlyContinue
    if ($p -and ($p.PSObject.Properties.Name -contains 'ConvertibleSlateMode')) { return [int]$p.ConvertibleSlateMode }
    return $null
}
function Reset-Sandbox {
    Remove-Item -LiteralPath $sandbox -Recurse -Force -ErrorAction SilentlyContinue
    $null = New-Item -Path $script:SlateKey -Force
    Remove-Item -LiteralPath (Get-TcnTabletModeStateFile) -Force -ErrorAction SilentlyContinue
}

try {
    Check 'all tablet-mode functions found in agent.ps1' ($defs.Count -eq $wanted.Count) ("found {0} of {1}" -f $defs.Count, $wanted.Count)

    # Per-user values differ between Windows 10 and Windows 11.
    $w10 = @(Get-TcnTabletModeUserValues 19045 | ForEach-Object { $_.Name })
    $w11 = @(Get-TcnTabletModeUserValues 26300 | ForEach-Object { $_.Name })
    Check 'Windows 10 sets TabletMode and SignInMode' (($w10 -contains 'TabletMode') -and ($w10 -contains 'SignInMode') -and -not ($w10 -contains 'ExpandableTaskbar')) ($w10 -join ',')
    Check 'Windows 11 sets touch taskbar and check boxes, no TabletMode' (($w11 -contains 'ExpandableTaskbar') -and ($w11 -contains 'AutoCheckSelect') -and -not ($w11 -contains 'TabletMode')) ($w11 -join ',')
    Check 'both turn on the touch keyboard' (($w10 -contains 'EnableDesktopModeAutoInvoke') -and ($w11 -contains 'EnableDesktopModeAutoInvoke'))
    $tap = @(Get-TcnTabletModeUserValues 26300 | Where-Object { $_.Name -eq 'TouchKeyboardTapInvoke' })
    Check 'touch keyboard shows even with a keyboard attached (TouchKeyboardTapInvoke=2)' (($tap.Count -eq 1) -and ($tap[0].Value -eq 2))

    # Slate posture: value absent before.
    Reset-Sandbox
    $r = Set-TcnSlateMode -Enable $true
    Check 'absent value: enable sets 0' (((Get-Slate) -eq 0) -and $r.changed -and -not $r.error) ($r | ConvertTo-Json -Compress)
    $state = Read-TcnTabletModeState
    Check 'absent value: state remembers "none"' (($null -ne $state) -and ($null -eq $state.convertibleSlateMode))
    $r = Set-TcnSlateMode -Enable $false
    Check 'absent value: disable deletes it again' (($null -eq (Get-Slate)) -and ($null -eq (Read-TcnTabletModeState))) ($r | ConvertTo-Json -Compress)

    # Slate posture: laptop value 1 before, enable twice (idempotent).
    Reset-Sandbox
    $null = New-ItemProperty -LiteralPath $script:SlateKey -Name 'ConvertibleSlateMode' -PropertyType DWord -Value 1 -Force
    $null = Set-TcnSlateMode -Enable $true
    $r = Set-TcnSlateMode -Enable $true
    Check 'enable twice keeps 0 and does not re-save' (((Get-Slate) -eq 0) -and -not $r.changed -and ((Read-TcnTabletModeState).convertibleSlateMode -eq 1))
    $r = Set-TcnSlateMode -Enable $false
    Check 'disable restores the original 1' (((Get-Slate) -eq 1) -and $r.changed -and ($null -eq (Read-TcnTabletModeState)))

    # Already 0 (like a PC whose OEM default is slate): nothing changes either way.
    Reset-Sandbox
    $null = New-ItemProperty -LiteralPath $script:SlateKey -Name 'ConvertibleSlateMode' -PropertyType DWord -Value 0 -Force
    $a = Set-TcnSlateMode -Enable $true
    $b = Set-TcnSlateMode -Enable $false
    Check 'already 0: no change on enable or restore' ((-not $a.changed) -and (-not $b.changed) -and ((Get-Slate) -eq 0))

    # Disable without a saved state is a no-op.
    Reset-Sandbox
    $null = New-ItemProperty -LiteralPath $script:SlateKey -Name 'ConvertibleSlateMode' -PropertyType DWord -Value 1 -Force
    $r = Set-TcnSlateMode -Enable $false
    Check 'disable without saved state leaves the value alone' ((-not $r.changed) -and ((Get-Slate) -eq 1))

    # A missing key (registry API absent / access denied) reports an error, never throws.
    Reset-Sandbox
    $script:SlateKey = $sandbox + '\Missing\PriorityControl'
    $r = $null; $threw = $false
    try { $r = Set-TcnSlateMode -Enable $true } catch { $threw = $true }
    Check 'missing key: no exception, error reported' ((-not $threw) -and ($null -ne $r) -and [bool]$r.error) ($r | ConvertTo-Json -Compress)
    $script:SlateKey = $sandbox + '\PriorityControl'

    # Warnings name the Windows generation.
    Check 'Windows 11 warning explains the missing tablet mode' ((@(Get-TcnTabletModeWarnings 26300) -join ' ') -match 'Windows 11 has no Tablet Mode')
    Check 'Windows 10 warning mentions sign-in' ((@(Get-TcnTabletModeWarnings 19045) -join ' ') -match 'Windows 10 tablet mode')
} finally {
    Remove-Item -LiteralPath $sandbox -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $script:InstallDir -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ''
if ($failed -eq 0) { Write-Host 'All tablet-mode checks passed.' } else { Write-Host ('{0} check(s) failed.' -f $failed) }
exit $failed
