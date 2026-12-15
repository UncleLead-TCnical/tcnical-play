#Requires -Version 5.1
<#
.SYNOPSIS
    Tests for the HDR/SDR colour profile helpers in agent.ps1 (agent 1.6).

.DESCRIPTION
    Loads only those functions (nothing runs, no listener starts). Monitors and
    their EDIDs are stubbed with made-up bytes: no display or registry changes.

        powershell -NoProfile -ExecutionPolicy Bypass -File agent\tests\color-profile.tests.ps1
    Exit code = number of failed checks.
#>
param([string]$AgentPath = (Join-Path $PSScriptRoot '..\agent.ps1'))
$ErrorActionPreference = 'Stop'
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path $AgentPath).Path, [ref]$null, [ref]$errors)
if ($errors.Count -gt 0) { Write-Host ('[FAIL] agent.ps1 parses: {0}' -f $errors[0].Message); exit 100 }
$wanted = @('Get-TcnField', 'ConvertFrom-TcnLuminanceCode', 'ConvertFrom-TcnEdid', 'Get-TcnDisplayCaps', 'Resolve-TcnColor', 'Invoke-TcnColorProfile')
foreach ($d in $ast.FindAll({ param($n) ($n -is [Management.Automation.Language.FunctionDefinitionAst]) -and ($wanted -contains $n.Name) }, $true)) { . ([scriptblock]::Create($d.Extent.Text)) }
foreach ($a in $ast.FindAll({ param($n) ($n -is [Management.Automation.Language.AssignmentStatementAst]) -and ($n.Left.Extent.Text -match '^\$script:(VirtualMonitorPattern|DisplayCapsTtlSeconds|DisplayCapsCache|ColorModes)$') }, $false)) { . ([scriptblock]::Create($a.Extent.Text)) }
$v = $ast.Find({ param($n) ($n -is [Management.Automation.Language.AssignmentStatementAst]) -and $n.Left.Extent.Text -eq '$AgentVersion' }, $false)

# A made-up EDID: 1 detailed timing, a name, and optionally a CTA-861 block with HDR and colorimetry.
function New-TestEdid {
    param([string]$Name = 'TEST', [int]$W = 1920, [int]$H = 1080, [int]$HBlank = 280, [int]$VBlank = 45, [int]$Clock = 14850, [switch]$Cta, [int]$Eotf = 0x01, [int]$MaxCode = 0, [int]$Colorimetry = 0)
    $b = New-Object byte[] $(if ($Cta) { 256 } else { 128 })
    @(0x00, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x00) | ForEach-Object -Begin { $i = 0 } -Process { $b[$i++] = $_ }
    $b[54] = $Clock -band 0xFF; $b[55] = ($Clock -shr 8) -band 0xFF
    $b[56] = $W -band 0xFF; $b[57] = $HBlank -band 0xFF; $b[58] = ((($W -shr 8) -band 0x0F) -shl 4) -bor (($HBlank -shr 8) -band 0x0F)
    $b[59] = $H -band 0xFF; $b[60] = $VBlank -band 0xFF; $b[61] = ((($H -shr 8) -band 0x0F) -shl 4) -bor (($VBlank -shr 8) -band 0x0F)
    $b[75] = 0xFC
    $text = ($Name + "`n").PadRight(13, ' ')
    for ($i = 0; $i -lt 13; $i++) { $b[77 + $i] = [byte][char]$text[$i] }
    if ($Cta) {
        $b[126] = 1
        $b[128] = 0x02; $b[129] = 0x03; $b[130] = 15
        $hdrBlock = @(0xE6, 0x06, $Eotf, 0x01, $MaxCode, 0x00, 0x00)
        $colBlock = @(0xE3, 0x05, $Colorimetry, 0x00)
        $p = 132
        foreach ($x in ($hdrBlock + $colBlock)) { $b[$p++] = [byte]$x }
    }
    return , $b
}

# Stubs.
$script:Monitors = @()
$script:Edids = @{}
$script:VdInstalled = $false
function Write-TcnLog { param([string]$Level, [string]$Message) }
function Test-TcnVirtualDisplayInstalled { return $script:VdInstalled }
function Get-PnpDevice { [CmdletBinding()] param([string]$Class, [string]$Status) foreach ($m in $script:Monitors) { $m } }
function Get-ItemProperty {
    [CmdletBinding()] param([string]$LiteralPath, [string]$Name)
    $id = ($LiteralPath -replace '^HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\', '') -replace '\\Device Parameters$', ''
    if (-not $script:Edids.ContainsKey($id)) { throw 'no EDID' }
    return [pscustomobject]@{ EDID = $script:Edids[$id] }
}
function Use-Monitors {
    param([hashtable]$Map)   # instance id -> EDID bytes or $null
    $script:Monitors = @($Map.Keys | ForEach-Object { [pscustomobject]@{ InstanceId = $_; FriendlyName = 'Generic monitor' } })
    $script:Edids = @{}
    foreach ($k in $Map.Keys) { if ($null -ne $Map[$k]) { $script:Edids[$k] = $Map[$k] } }
    $script:DisplayCapsCache = $null
}

$failed = 0
function Check {
    param([string]$Name, [bool]$Ok, [string]$Detail = '')
    if ($Ok) { Write-Host ('[PASS] ' + $Name) } else { $script:failed++; Write-Host ('[FAIL] {0} {1}' -f $Name, $Detail) }
}

Check 'agent version is 1.6.0' ($v -and $v.Right.Extent.Text -eq "'1.6.0'") $v.Right.Extent.Text

# ---- EDID ---------------------------------------------------------------------
$sdr = ConvertFrom-TcnEdid (New-TestEdid -Name 'UGREEN')
Check 'name, size and refresh rate from the first timing' ($sdr.name -eq 'UGREEN' -and $sdr.width -eq 1920 -and $sdr.height -eq 1080 -and $sdr.refreshHz -eq 60) ('{0} {1}x{2}@{3}' -f $sdr.name, $sdr.width, $sdr.height, $sdr.refreshHz)
Check 'no CTA block: SDR' ((-not $sdr.hdr) -and (-not $sdr.cta))

$wcg = ConvertFrom-TcnEdid (New-TestEdid -Cta -Eotf 0x01 -Colorimetry 0xC0)
Check 'wide gamut without PQ is still SDR (the UGREEN case)' ((-not $wcg.hdr) -and $wcg.bt2020 -and $wcg.cta)

$hdr = ConvertFrom-TcnEdid (New-TestEdid -Name 'VX3218C' -W 2560 -H 1440 -HBlank 160 -VBlank 41 -Clock 24150 -Cta -Eotf 0x05 -MaxCode 96 -Colorimetry 0x80)
Check 'PQ in the HDR static metadata block: HDR' ($hdr.hdr -and (-not $hdr.hlg) -and $hdr.bt2020)
Check 'desired max luminance code 96 = 400 nits' ($hdr.maxLuminance -eq 400) ([string]$hdr.maxLuminance)
Check '2560x1440 timing' ($hdr.width -eq 2560 -and $hdr.height -eq 1440 -and [Math]::Abs($hdr.refreshHz - 59.95) -lt 0.1) ([string]$hdr.refreshHz)
$hlg = ConvertFrom-TcnEdid (New-TestEdid -Cta -Eotf 0x09)
Check 'HLG alone is not HDR10' ((-not $hlg.hdr) -and $hlg.hlg)

$broken = New-TestEdid -Cta -Eotf 0x05
$broken[130] = 200   # DTD offset past the block
Check 'a bad CTA offset does not throw' ($null -ne (ConvertFrom-TcnEdid $broken))
Check 'not an EDID: $null' (($null -eq (ConvertFrom-TcnEdid ([byte[]](1..128)))) -and ($null -eq (ConvertFrom-TcnEdid $null)) -and ($null -eq (ConvertFrom-TcnEdid ([byte[]](0, 255)))))

# ---- Monitors -------------------------------------------------------------------
Use-Monitors @{ 'DISPLAY\UGR0001\5&1&UID4352' = (New-TestEdid -Name 'UGREEN' -Cta -Colorimetry 0xC0) }
$c = Get-TcnDisplayCaps -Fresh
Check 'SDR dummy plug: hdrCapable is false' ($c.hdrCapable -eq $false -and $c.outputs.Count -eq 1 -and $c.outputs[0].name -eq 'UGREEN') ('{0} {1}' -f $c.hdrCapable, $c.outputs.Count)

$script:VdInstalled = $true
Use-Monitors @{ 'DISPLAY\UGR0001\5&1&UID4352' = (New-TestEdid -Name 'UGREEN'); 'DISPLAY\MTT1337\1&0&0&UID256' = (New-TestEdid -Name 'VDD') }
$c = Get-TcnDisplayCaps -Fresh
Check 'the virtual display is HDR but does not count as a physical HDR display' ($c.hdrCapable -eq $false -and @($c.outputs | Where-Object { $_.virtual -and $_.hdr }).Count -eq 1 -and $c.virtualDisplay.installed)

Use-Monitors @{ 'DISPLAY\UGR0001\5&1&UID4352' = (New-TestEdid -Name 'UGREEN'); 'DISPLAY\VSC1234\5&1&UID4353' = (New-TestEdid -Name 'VX3218C' -Cta -Eotf 0x05 -MaxCode 96) }
Check 'one HDR monitor is enough' ((Get-TcnDisplayCaps -Fresh).hdrCapable -eq $true)

Use-Monitors @{ 'DISPLAY\XYZ0001\5&1&UID1' = $null }
$c = Get-TcnDisplayCaps -Fresh
Check 'an unreadable EDID: unknown, not SDR' ($null -eq $c.hdrCapable -and $c.outputs[0].name -eq 'Generic monitor')
Use-Monitors @{}
Check 'no monitor at all: false' ((Get-TcnDisplayCaps -Fresh).hdrCapable -eq $false)

$script:Monitors = @([pscustomobject]@{ InstanceId = 'DISPLAY\NEW'; FriendlyName = 'x' })
Check 'cached between heartbeats' ((Get-TcnDisplayCaps).outputs.Count -eq 0)

# ---- Rules: the same table as server/test/color-profiles.test.js -----------------
$table = @(
    @('sdr', $true, $true, 'sdr/chosen-sdr'),
    @('sdr', $null, $false, 'sdr/chosen-sdr'),
    @('auto', $true, $true, 'hdr/auto-hdr'),
    @('auto', $true, $null, 'hdr/auto-hdr!host-unknown'),
    @('auto', $true, $false, 'sdr/host-sdr-only!host-sdr-only'),
    @('auto', $false, $true, 'sdr/client-sdr'),
    @('auto', $null, $true, 'follow-client/client-unknown'),
    @('auto', $null, $false, 'sdr/host-sdr-only'),
    @('hdr', $true, $true, 'hdr/chosen-hdr'),
    @('hdr', $false, $true, 'hdr/hdr-unconfirmed!hdr-unconfirmed'),
    @('hdr', $null, $null, 'hdr/chosen-hdr!host-unknown'),
    @('hdr', $true, $false, 'sdr/host-sdr-only!host-sdr-only'),
    @('bogus', $null, $true, 'follow-client/client-unknown')
)
foreach ($t in $table) {
    $r = Resolve-TcnColor -Mode $t[0] -ClientHdr $t[1] -HostHdr $t[2]
    $got = '{0}/{1}{2}' -f $r.effective, $r.reason, $(if ($r.warnings.Count) { '!' + ($r.warnings -join '+') } else { '' })
    Check ('rule {0} client={1} host={2}' -f $t[0], $t[1], $t[2]) ($got -eq $t[3]) $got
}

# ---- Prepare --------------------------------------------------------------------
Use-Monitors @{ 'DISPLAY\UGR0001\5&1&UID4352' = (New-TestEdid -Name 'UGREEN') }
$req = '{"mode":"hdr","effective":"hdr","reason":"chosen-hdr","clientHdr":true,"hdrPeakNits":600,"sdrWhiteNits":9999}' | ConvertFrom-Json
$r = Invoke-TcnColorProfile -Requested $req -DisplayResult $null -SessionId 1
Check 'SDR-only PC: the agent overrules the portal' ($r.effective -eq 'sdr' -and $r.reason -eq 'host-sdr-only' -and $r.hostHdr -eq $false) ('{0} {1}' -f $r.effective, $r.reason)
Check 'valid nits are echoed, bad ones flagged' ($r.hdrPeakNits -eq 600 -and -not $r.Contains('sdrWhiteNits') -and ($r.warnings -contains 'bad-sdrWhiteNits'))
Check 'outputs are listed with their HDR state' ($r.outputs -contains 'UGREEN (SDR)') ($r.outputs -join ',')
$r = Invoke-TcnColorProfile -Requested $req -DisplayResult ([ordered]@{ enabled = $true }) -SessionId 2
Check 'with the virtual display on: HDR' ($r.effective -eq 'hdr' -and $r.virtualDisplay -and $r.hostHdr -eq $true)
$r = Invoke-TcnColorProfile -Requested $req -DisplayResult ([ordered]@{ enabled = $false; error = 'x' }) -SessionId 3
Check 'virtual display failed to start: back to SDR' ($r.effective -eq 'sdr')
$json = ConvertTo-Json -InputObject $r -Depth 6 -Compress
Check 'the answer serialises' ($json -match '"effective":"sdr"') $json

Write-Host ''
Write-Host $(if ($failed -eq 0) { 'All checks passed.' } else { "$failed check(s) failed." })
exit $failed
