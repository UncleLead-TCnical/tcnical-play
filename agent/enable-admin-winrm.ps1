#Requires -Version 5.1
#Requires -RunAsAdministrator
<#
.SYNOPSIS
    Opens WinRM (HTTP 5985) on a gaming PC to named management hosts only.

.DESCRIPTION
    Optional admin access for automation (for example pywinrm with NTLM).
    Not needed for the portal: the portal only uses the signed agent API.

      1. Starts WinRM with an HTTP listener (Enable-PSRemoting). Basic auth and
         unencrypted traffic stay OFF: clients must use NTLM or Kerberos with
         WinRM message encryption.
      2. Turns off Windows' built-in "Windows Remote Management (HTTP-In)"
         rules and adds one rule: TCP 5985 from -ManagementHost only.
      3. Removes exactly those hosts from setup-firewall.ps1's rule
         "tcnical Play - Block inbound from other internal hosts". Block rules
         beat allow rules in Windows Firewall, so without this step the allow
         rule never matches. Every other address stays blocked.

    The previous state is saved once in
    C:\ProgramData\TcnicalAgent\admin-winrm.state.json; -Remove restores it.

    setup-firewall.ps1 (also run by install-agent.ps1) reads the hosts from
    the allow rule and keeps them out of the block rule it rebuilds, so the
    exception survives a re-run.
    The network firewall must also allow the host to reach TCP 5985.

.PARAMETER ManagementHost
    IPv4 address(es) allowed to use WinRM, e.g. 10.0.40.30. The portal (the
    agent's allowedRemoteAddresses) is refused on purpose: it only needs the
    signed agent API.

.PARAMETER Remove
    Undo everything: drop the rule, restore the block rule, put WinRM and the
    built-in rules back as they were.

.EXAMPLE
    .\enable-admin-winrm.ps1 -ManagementHost 10.0.40.30
.EXAMPLE
    .\enable-admin-winrm.ps1 -Remove
#>
[CmdletBinding()]
param(
    [string[]]$ManagementHost = @(),
    [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$StateDir = Join-Path $env:ProgramData 'TcnicalAgent'
$StateFile = Join-Path $StateDir 'admin-winrm.state.json'
$BlockName = 'tcnical Play - Block inbound from other internal hosts'
$AllowName = 'tcnical Play - WinRM from management hosts'
$AllowGroup = 'tcnical Play admin'
$BuiltinRules = @('WINRM-HTTP-In-TCP', 'WINRM-HTTP-In-TCP-PUBLIC', 'WINRM-HTTP-In-TCP-NoScope')
$PolicyKey = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'

function ConvertTo-TcnNum([string]$Ip) {
    $b = ([Net.IPAddress]::Parse($Ip)).GetAddressBytes()
    if ($b.Length -ne 4) { throw "Not an IPv4 address: $Ip" }
    return ([int64]$b[0] * 16777216) + ([int64]$b[1] * 65536) + ([int64]$b[2] * 256) + [int64]$b[3]
}

function ConvertTo-TcnIp([int64]$N) {
    return '{0}.{1}.{2}.{3}' -f [int64][math]::Floor($N / 16777216), ([int64][math]::Floor($N / 65536) % 256), ([int64][math]::Floor($N / 256) % 256), ($N % 256)
}

function Format-TcnRange([int64]$Start, [int64]$End) {
    if ($Start -eq $End) { return (ConvertTo-TcnIp $Start) }
    return ('{0}-{1}' -f (ConvertTo-TcnIp $Start), (ConvertTo-TcnIp $End))
}

# Firewall address entry -> @(start, end), or $null for keywords / IPv6.
function Get-TcnEntryRange([string]$Entry) {
    $ip = '\d{1,3}(?:\.\d{1,3}){3}'
    if ($Entry -match "^($ip)-($ip)$") { return @((ConvertTo-TcnNum $Matches[1]), (ConvertTo-TcnNum $Matches[2])) }
    if ($Entry -match "^($ip)$") { $n = ConvertTo-TcnNum $Matches[1]; return @($n, $n) }
    if ($Entry -match "^($ip)/(\d{1,2})$") {
        $size = [int64][math]::Pow(2, 32 - [int]$Matches[2])
        $s = (ConvertTo-TcnNum $Matches[1]) - ((ConvertTo-TcnNum $Matches[1]) % $size)
        return @($s, ($s + $size - 1))
    }
    if ($Entry -match "^($ip)/($ip)$") {
        $mask = ConvertTo-TcnNum $Matches[2]
        $size = 4294967296 - $mask
        $s = (ConvertTo-TcnNum $Matches[1]) - ((ConvertTo-TcnNum $Matches[1]) % $size)
        return @($s, ($s + $size - 1))
    }
    return $null
}

# Remove single addresses from a list of firewall address entries.
function Remove-TcnHosts([string[]]$Entries, [int64[]]$Hosts) {
    $out = New-Object System.Collections.Generic.List[string]
    foreach ($e in $Entries) {
        $r = Get-TcnEntryRange $e
        if ($null -eq $r) { $out.Add($e); continue }
        $pieces = @(, $r)
        foreach ($h in $Hosts) {
            $next = @()
            foreach ($p in $pieces) {
                if ($h -lt $p[0] -or $h -gt $p[1]) { $next += , $p; continue }
                if ($h -gt $p[0]) { $next += , @($p[0], ($h - 1)) }
                if ($h -lt $p[1]) { $next += , @(($h + 1), $p[1]) }
            }
            $pieces = $next
        }
        if ($pieces.Count -eq 1 -and $pieces[0][0] -eq $r[0] -and $pieces[0][1] -eq $r[1]) { $out.Add($e); continue }
        foreach ($p in $pieces) { $out.Add((Format-TcnRange $p[0] $p[1])) }
    }
    return , $out.ToArray()
}

function Test-TcnCovered([string[]]$Entries, [int64]$HostNum) {
    foreach ($e in $Entries) {
        $r = Get-TcnEntryRange $e
        if ($null -ne $r -and $HostNum -ge $r[0] -and $HostNum -le $r[1]) { return $true }
    }
    return $false
}

function Get-TcnBlockRule {
    $rule = Get-NetFirewallRule -DisplayName $BlockName -ErrorAction SilentlyContinue
    if (-not $rule) { throw "Firewall rule '$BlockName' not found. Run setup-firewall.ps1 first." }
    return $rule
}

function Get-TcnBlockAddresses {
    return @((Get-TcnBlockRule | Get-NetFirewallAddressFilter).RemoteAddress)
}

function Show-TcnStatus {
    $svc = Get-Service -Name WinRM
    Write-Host ''
    Write-Host ('WinRM service ....... {0} ({1})' -f $svc.Status, $svc.StartType)
    if ($svc.Status -eq 'Running') {
        $listener = @(Get-ChildItem WSMan:\localhost\Listener -ErrorAction SilentlyContinue | Where-Object { $_.Keys -contains 'Transport=HTTP' })
        Write-Host ('HTTP listener ....... {0}' -f $(if ($listener.Count -gt 0) { 'present' } else { 'MISSING' }))
        Write-Host ('Basic auth .......... {0}' -f (Get-Item WSMan:\localhost\Service\Auth\Basic).Value)
        Write-Host ('AllowUnencrypted .... {0}' -f (Get-Item WSMan:\localhost\Service\AllowUnencrypted).Value)
    }
    $allow = Get-NetFirewallRule -DisplayName $AllowName -ErrorAction SilentlyContinue
    if ($allow) {
        Write-Host ('Allow rule .......... TCP 5985 from {0}' -f ((@(($allow | Get-NetFirewallAddressFilter).RemoteAddress)) -join ', '))
    } else {
        Write-Host 'Allow rule .......... none'
    }
    foreach ($n in $BuiltinRules) {
        $r = Get-NetFirewallRule -Name $n -ErrorAction SilentlyContinue
        if ($r) { Write-Host ('Built-in {0} enabled: {1}' -f $n, $r.Enabled) }
    }
}

# -----------------------------------------------------------------------------
if ($Remove) {
    if (-not (Test-Path -LiteralPath $StateFile)) {
        Write-Host 'Nothing to undo (no saved state).'
        Show-TcnStatus
        return
    }
    $state = [IO.File]::ReadAllText($StateFile) | ConvertFrom-Json
    $allowRule = Get-NetFirewallRule -DisplayName $AllowName -ErrorAction SilentlyContinue
    $exempt = @()
    if ($allowRule) {
        foreach ($a in @(($allowRule | Get-NetFirewallAddressFilter).RemoteAddress)) {
            $r = Get-TcnEntryRange ([string]$a)
            if ($null -ne $r -and $r[0] -eq $r[1]) { $exempt += $r[0] }
        }
        $allowRule | Remove-NetFirewallRule
    }
    $block = Get-NetFirewallRule -DisplayName $BlockName -ErrorAction SilentlyContinue
    if ($block) {
        $current = @(($block | Get-NetFirewallAddressFilter).RemoteAddress)
        $saved = @($state.blockRemoteAddress)
        if ($saved.Count -gt 0 -and ((Remove-TcnHosts $saved $exempt) -join ',') -eq ($current -join ',')) {
            # Unchanged since this script carved the hosts out: put the original back.
            $block | Set-NetFirewallRule -RemoteAddress $saved
        } else {
            # setup-firewall.ps1 rebuilt the rule since then: block the hosts again.
            $add = @()
            foreach ($h in $exempt) { if (-not (Test-TcnCovered $current $h)) { $add += (ConvertTo-TcnIp $h) } }
            if ($add.Count -gt 0) { $block | Set-NetFirewallRule -RemoteAddress @($current + $add) }
        }
    }
    foreach ($b in @($state.builtinRules)) {
        $r = Get-NetFirewallRule -Name $b.name -ErrorAction SilentlyContinue
        if ($r) { Set-NetFirewallRule -Name $b.name -Enabled $b.enabled }
    }
    if ($null -eq $state.localAccountTokenFilterPolicy) {
        Remove-ItemProperty -Path $PolicyKey -Name LocalAccountTokenFilterPolicy -ErrorAction SilentlyContinue
    } else {
        Set-ItemProperty -Path $PolicyKey -Name LocalAccountTokenFilterPolicy -Value ([int]$state.localAccountTokenFilterPolicy) -Type DWord
    }
    if ($state.winrmStatus -ne 'Running') {
        Get-ChildItem WSMan:\localhost\Listener -ErrorAction SilentlyContinue | Where-Object { $_.Keys -contains 'Transport=HTTP' } | Remove-Item -Recurse -Force
        Stop-Service -Name WinRM -Force
    }
    Set-Service -Name WinRM -StartupType $state.winrmStartType
    Remove-Item -LiteralPath $StateFile -Force
    Write-Host 'WinRM admin access removed; previous state restored.'
    Show-TcnStatus
    return
}

if ($ManagementHost.Count -eq 0) { throw 'Pass -ManagementHost <IPv4> (for example -ManagementHost 10.0.40.30), or -Remove.' }
$hostNums = @()
foreach ($h in $ManagementHost) {
    $n = ConvertTo-TcnNum $h
    if ((ConvertTo-TcnIp $n) -ne $h) { throw "Write $h as a plain dotted IPv4 address." }
    $hostNums += $n
}

# The portal must never get WinRM: it only needs the signed agent API.
$cfgPath = Join-Path $StateDir 'agent.config.json'
if (Test-Path -LiteralPath $cfgPath) {
    $cfg = [IO.File]::ReadAllText($cfgPath) | ConvertFrom-Json
    foreach ($backend in @($cfg.allowedRemoteAddresses)) {
        if ($backend -and ($ManagementHost -contains [string]$backend)) { throw "$backend is the portal (agent allowedRemoteAddresses); it must not get WinRM." }
    }
}

# 0. Save the original state once, so -Remove can put it back.
$blockNow = Get-TcnBlockAddresses
if (-not (Test-Path -LiteralPath $StateFile)) {
    $svc = Get-Service -Name WinRM
    $policy = (Get-ItemProperty -Path $PolicyKey -Name LocalAccountTokenFilterPolicy -ErrorAction SilentlyContinue).LocalAccountTokenFilterPolicy
    $builtin = @()
    foreach ($n in $BuiltinRules) {
        $r = Get-NetFirewallRule -Name $n -ErrorAction SilentlyContinue
        if ($r) { $builtin += [ordered]@{ name = $n; enabled = [string]$r.Enabled } }
    }
    $state = [ordered]@{
        savedAt                       = (Get-Date).ToString('o')
        winrmStatus                   = [string]$svc.Status
        winrmStartType                = [string]$svc.StartType
        localAccountTokenFilterPolicy = $policy
        builtinRules                  = $builtin
        blockRemoteAddress            = $blockNow
    }
    if (-not (Test-Path -LiteralPath $StateDir)) { $null = New-Item -ItemType Directory -Path $StateDir }
    [IO.File]::WriteAllText($StateFile, ($state | ConvertTo-Json -Depth 4))
    Write-Host "Saved previous state to $StateFile"
}

# 1. WinRM service and HTTP listener; keep Basic and unencrypted off.
Enable-PSRemoting -SkipNetworkProfileCheck -Force | Out-Null
Set-Service -Name WinRM -StartupType Automatic
Start-Service -Name WinRM
Set-Item WSMan:\localhost\Service\Auth\Basic -Value $false -Force
Set-Item WSMan:\localhost\Service\AllowUnencrypted -Value $false -Force

# 2. Only our scoped rule lets 5985 in.
foreach ($n in $BuiltinRules) {
    if (Get-NetFirewallRule -Name $n -ErrorAction SilentlyContinue) { Set-NetFirewallRule -Name $n -Enabled False }
}
Get-NetFirewallRule -DisplayName $AllowName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
$null = New-NetFirewallRule -DisplayName $AllowName -Group $AllowGroup -Direction Inbound -Action Allow -Protocol TCP `
    -LocalPort 5985 -RemoteAddress $ManagementHost -Profile Any -Enabled True `
    -Description 'Admin WinRM (enable-admin-winrm.ps1). Pairs with the exception in the lateral block rule.'

# 3. Exception in the lateral block for exactly these hosts.
$newBlock = Remove-TcnHosts $blockNow $hostNums
if (($newBlock -join ',') -ne ($blockNow -join ',')) { Get-TcnBlockRule | Set-NetFirewallRule -RemoteAddress $newBlock }
$after = Get-TcnBlockAddresses
foreach ($i in 0..($hostNums.Count - 1)) {
    if (Test-TcnCovered $after $hostNums[$i]) { throw ('{0} is still inside the lateral block rule; check its addresses.' -f $ManagementHost[$i]) }
}

Write-Host ('WinRM open on TCP 5985 for {0} only.' -f ($ManagementHost -join ', '))
Show-TcnStatus
Write-Host ''
Write-Host 'Undo with: .\enable-admin-winrm.ps1 -Remove'
