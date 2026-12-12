#Requires -Version 5.1
<#
.SYNOPSIS
    Tests for the co-op helpers in agent.ps1 (agent 1.3).

.DESCRIPTION
    Loads only the unpair and maxClients functions from agent.ps1 (nothing runs,
    no listener starts). Sunshine is stubbed: no request reaches the real
    Sunshine, and the config read is a temporary file.

    Run on any Windows PC with Windows PowerShell 5.1, no admin needed:
        powershell -NoProfile -ExecutionPolicy Bypass -File agent\tests\coop.tests.ps1
    Exit code = number of failed checks.
#>
param([string]$AgentPath = (Join-Path $PSScriptRoot '..\agent.ps1'))
$ErrorActionPreference = 'Stop'

$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path $AgentPath).Path, [ref]$null, [ref]$errors)
if ($errors.Count -gt 0) { Write-Host ('[FAIL] agent.ps1 parses: {0}' -f $errors[0].Message); exit 100 }

$wanted = @('Get-TcnField', 'Invoke-TcnSunshineUnpair', 'Get-TcnSunshineMaxClients')
$defs = $ast.FindAll({ param($n) ($n -is [Management.Automation.Language.FunctionDefinitionAst]) -and ($wanted -contains $n.Name) }, $true)
foreach ($d in $defs) { . ([scriptblock]::Create($d.Extent.Text)) }

# Stubs.
$script:Logs = @()
function Write-TcnLog { param([string]$Level, [string]$Message) $script:Logs += ('{0} {1}' -f $Level, $Message) }
function New-TcnError { param([int]$Status, [string]$Code, [string]$Message) return (New-Object Exception ('{0} {1}' -f $Status, $Code)) }
function Test-TcnSunshineStatusFalse { param($R) return $false }
$script:Clients = @()
$script:Unpaired = @()
function Get-TcnSunshineClients { return $script:Clients }
function Invoke-TcnSunshine {
    param([string]$Method, [string]$Path, $Body)
    if ($Path -eq '/api/clients/unpair') { $script:Unpaired += $Body.uuid }
    if ($Path -eq '/api/clients/unpair-all') { $script:Unpaired += '*' }
    return @{ Status = 200 }
}
$script:ClientPrefix = 'tcnical-'
$script:RemoveStaleClients = $true

$failed = 0
function Check {
    param([string]$Name, [bool]$Ok, [string]$Detail = '')
    if ($Ok) { Write-Host ('[PASS] ' + $Name) } else { $script:failed++; Write-Host ('[FAIL] {0} {1}' -f $Name, $Detail) }
}
function Reset-Clients {
    $script:Unpaired = @()
    $script:Clients = @(
        [pscustomobject]@{ uuid = 'u-owner'; name = 'tcnical-s7' },
        [pscustomobject]@{ uuid = 'u-guest'; name = 'tcnical-s7c3' },
        [pscustomobject]@{ uuid = 'u-old'; name = 'tcnical-s5' },
        [pscustomobject]@{ uuid = 'u-admin'; name = 'admin-laptop' }
    )
}
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('tcn-coop-test-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tmp

try {
    Check 'all co-op functions found in agent.ps1' ($defs.Count -eq $wanted.Count) ("found {0} of {1}" -f $defs.Count, $wanted.Count)

    # mode client: exactly one client, no stale sweep (the owner keeps streaming).
    Reset-Clients
    $r = Invoke-TcnSunshineUnpair ([pscustomobject]@{ mode = 'client'; sessionId = 7; clientUuid = 'u-guest'; clientName = 'tcnical-s7c3' })
    Check 'mode client removes only the guest' (($script:Unpaired -join ',') -eq 'u-guest') ($script:Unpaired -join ',')
    Check 'mode client reports one removal' ($r.removed -eq 1)
    Reset-Clients
    $null = Invoke-TcnSunshineUnpair ([pscustomobject]@{ mode = 'client'; clientName = 'tcnical-s7c3' })
    Check 'mode client by name only' (($script:Unpaired -join ',') -eq 'u-guest') ($script:Unpaired -join ',')

    $threw = $false
    try { $null = Invoke-TcnSunshineUnpair ([pscustomobject]@{ mode = 'client' }) } catch { $threw = $_.Exception.Message -like '*CLIENT_REQUIRED*' }
    Check 'mode client without a client is refused' $threw
    Reset-Clients
    $threw = $false
    try { $null = Invoke-TcnSunshineUnpair ([pscustomobject]@{ mode = 'bogus' }) } catch { $threw = $_.Exception.Message -like '*INVALID_MODE*' }
    Check 'unknown mode is refused' ($threw -and $script:Unpaired.Count -eq 0)

    # session-client keeps its old behaviour: own client plus stale tcnical-* ones, never others.
    Reset-Clients
    $null = Invoke-TcnSunshineUnpair ([pscustomobject]@{ sessionId = 7; clientUuid = 'u-owner' })
    $got = ($script:Unpaired | Sort-Object) -join ','
    Check 'session-client still sweeps tcnical-* clients' ($got -eq 'u-guest,u-old,u-owner') $got
    Check 'session-client never touches non-tcnical clients' (-not ($script:Unpaired -contains 'u-admin'))

    # maxClients from sunshine.conf channels.
    $conf = Join-Path $tmp 'sunshine.conf'
    [IO.File]::WriteAllText($conf, "gamepad_driver = all`r`n")
    $script:SunshineConfigPath = $conf
    $script:SunshineMaxClientsCache = @{ Value = 1; At = [datetime]::MinValue }
    Check 'maxClients defaults to 1 without channels' ((Get-TcnSunshineMaxClients '') -eq 1)
    [IO.File]::WriteAllText($conf, "gamepad_driver = all`r`nchannels = 3`r`n")
    Check 'maxClients is cached for 5 minutes' ((Get-TcnSunshineMaxClients '') -eq 1)
    $script:SunshineMaxClientsCache = @{ Value = 1; At = [datetime]::MinValue }
    Check 'maxClients reads channels' ((Get-TcnSunshineMaxClients '') -eq 3)
    $script:SunshineConfigPath = ''
    $exeDir = Join-Path $tmp 'Sunshine'
    $null = New-Item -ItemType Directory -Path (Join-Path $exeDir 'config')
    [IO.File]::WriteAllText((Join-Path $exeDir 'config\sunshine.conf'), "channels=2`n")
    $script:SunshineMaxClientsCache = @{ Value = 1; At = [datetime]::MinValue }
    Check 'maxClients finds config next to sunshine.exe' ((Get-TcnSunshineMaxClients (Join-Path $exeDir 'sunshine.exe')) -eq 2)
    $script:SunshineMaxClientsCache = @{ Value = 1; At = [datetime]::MinValue }
    Check 'maxClients is 1 when the config is missing' ((Get-TcnSunshineMaxClients (Join-Path $tmp 'nowhere\sunshine.exe')) -eq 1)
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ('{0} failed' -f $failed)
exit $failed
