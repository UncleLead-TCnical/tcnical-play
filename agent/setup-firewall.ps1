#Requires -Version 5.1
#Requires -RunAsAdministrator
<#
.SYNOPSIS
    Locks down Windows Defender Firewall on a tcnical Play gaming PC (VLAN 50).

.DESCRIPTION
    Creates the rule group "tcnical Play" (all profiles) and persistent host
    routes, following docs/NETWORK.md sections 3.4, 5 and 5.6:

    Allow (inbound)
      * TCP 47800 (agent)            only from the portal (-BackendIp)
      * TCP 47990 (Sunshine API)     only from the portal (direct revoke fallback;
                                     omit with -NoBackendSunshineApi)
      * TCP 47984, 47989, 48010      only from the WireGuard peer pool
      * UDP 47998-48000, 48002, 48010 only from the WireGuard peer pool
      * the same stream ports plus ICMPv4 echo (ping) from trusted local
        networks, only when -LocalClientCidrs names them (off by default)

    Block (Windows Firewall block rules beat allow rules, so these also override
    Sunshine's own broad "allow from anywhere" rules)
      * agent / Sunshine API ports from every address except the portal
      * Moonlight stream ports from every address except the peer pool
      * every other TCP/UDP port from the peer pool and from the portal
      * all inbound and outbound traffic to private / CGNAT / link-local ranges
        except the gateway, the portal and the peer pool: this stops lateral
        movement to other gaming PCs (10.10.50.2-.99) and other internal subnets
      * IPv6 link-local / ULA TCP and UDP (lateral paths that bypass IPv4 rules)
      * outbound multicast (LAN discovery), unless -AllowMulticast

    Routes
      * one persistent route per CIDR block covering the peer pool, via the
        gateway (defence in depth next to OPNsense Proxy ARP)

    Re-running is safe: the group is rebuilt from scratch each time.

    Admin WinRM (enable-admin-winrm.ps1) survives a re-run: hosts in the
    enabled allow rule "tcnical Play - WinRM from management hosts" (group
    "tcnical Play admin", which this script never deletes) are left out of the
    lateral inbound block again. Hosts inside the gaming subnet are never
    exempted.

    Trusted local networks (-LocalClientCidrs) also survive a re-run: when the
    parameter is not given, the networks in the existing rule "tcnical Play -
    Moonlight stream from local networks (TCP)" are kept. -NoLocalClients
    drops them.

.PARAMETER BackendIp
    IPv4 address of the tcnical Play server as this PC sees it (BACKEND_SERVER_IP).
    Must be outside the gaming subnet.

.PARAMETER ExtraOutboundHosts
    Internal IPv4 hosts this PC may still open connections to, e.g. a DNS server
    that is not the gateway. Everything else internal stays blocked.

.PARAMETER LocalClientCidrs
    IPv4 networks (CIDR, e.g. 10.0.20.0/24) whose devices may stream with
    Moonlight directly, without WireGuard: stream ports and ping only. The
    agent and Sunshine API stay portal-only and every other port stays
    blocked. Networks may not overlap the gaming subnet or hold the portal.
    Access from these networks is not tied to a booking: any device there
    that is paired in Sunshine can connect. Omit to keep the networks set by
    an earlier run.

.PARAMETER NoLocalClients
    Remove trusted local networks set by an earlier -LocalClientCidrs run.

.PARAMETER Remove
    Delete the "tcnical Play" rule group and the peer-pool routes.

.EXAMPLE
    .\setup-firewall.ps1 -BackendIp 192.168.10.5

.EXAMPLE
    .\setup-firewall.ps1 -BackendIp 192.168.10.5 -LocalClientCidrs 10.0.20.0/24, 10.0.0.0/24

.EXAMPLE
    .\setup-firewall.ps1 -Remove
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$BackendIp = '',
    [string]$GatewayIp = '10.10.50.1',
    [string]$LanCidr = '10.10.50.0/24',
    [string]$PeerPoolStart = '10.10.50.100',
    [string]$PeerPoolEnd = '10.10.50.250',
    [int]$AgentPort = 47800,
    [int]$SunshineApiPort = 47990,
    [int[]]$StreamTcpPorts = @(47984, 47989, 48010),
    [string[]]$StreamUdpPorts = @('47998-48000', '48002', '48010'),
    [string]$InterfaceAlias = '',
    [string[]]$ExtraOutboundHosts = @(),
    [string[]]$LocalClientCidrs = @(),
    [switch]$NoLocalClients,
    [switch]$NoBackendSunshineApi,
    [switch]$AllowMulticast,
    [switch]$SkipRoutes,
    [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$Group = 'tcnical Play'
$Prefix = 'tcnical Play - '

# -----------------------------------------------------------------------------
# Address and port range helpers (Int64 math: no UInt32 overflow surprises)
# -----------------------------------------------------------------------------
function ConvertTo-TcnIpNumber {
    param([string]$Ip)
    $addr = [Net.IPAddress]::Parse($Ip)
    if ($addr.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) { throw "$Ip is not an IPv4 address." }
    $b = $addr.GetAddressBytes()
    return ([int64]$b[0] * 16777216) + ([int64]$b[1] * 65536) + ([int64]$b[2] * 256) + [int64]$b[3]
}

function ConvertFrom-TcnIpNumber {
    param([int64]$Value)
    $o1 = [math]::Floor($Value / 16777216) % 256
    $o2 = [math]::Floor($Value / 65536) % 256
    $o3 = [math]::Floor($Value / 256) % 256
    $o4 = $Value % 256
    return ('{0}.{1}.{2}.{3}' -f $o1, $o2, $o3, $o4)
}

function New-TcnRange {
    param([int64]$Start, [int64]$End)
    return (New-Object PSObject -Property @{ Start = $Start; End = $End })
}

function ConvertTo-TcnCidrRange {
    param([string]$Cidr)
    $parts = $Cidr.Split('/')
    $base = ConvertTo-TcnIpNumber $parts[0]
    if ($parts[1].Contains('.')) {
        # Windows reports rule addresses as 10.0.20.0/255.255.255.0
        $mask = ConvertTo-TcnIpNumber $parts[1]
        $bits = 32 - [int][math]::Round([math]::Log(4294967296 - $mask, 2))
    } else {
        $bits = [int]$parts[1]
    }
    if (($bits -lt 0) -or ($bits -gt 32)) { throw "$Cidr is not an IPv4 CIDR block." }
    $size = [int64][math]::Pow(2, 32 - $bits)
    $start = $base - ($base % $size)
    return (New-TcnRange $start ($start + $size - 1))
}

function Remove-TcnRanges {
    param([object[]]$From, [object[]]$Subtract)
    $result = @($From)
    foreach ($r in $Subtract) {
        $next = New-Object System.Collections.ArrayList
        foreach ($f in $result) {
            if (($r.End -lt $f.Start) -or ($r.Start -gt $f.End)) { [void]$next.Add($f); continue }
            if ($r.Start -gt $f.Start) { [void]$next.Add((New-TcnRange $f.Start ($r.Start - 1))) }
            if ($r.End -lt $f.End) { [void]$next.Add((New-TcnRange ($r.End + 1) $f.End)) }
        }
        $result = @($next)
    }
    return $result
}

function Format-TcnIpRanges {
    param([object[]]$Ranges)
    $out = @()
    foreach ($r in $Ranges) {
        if ($r.Start -eq $r.End) { $out += (ConvertFrom-TcnIpNumber $r.Start) }
        else { $out += ('{0}-{1}' -f (ConvertFrom-TcnIpNumber $r.Start), (ConvertFrom-TcnIpNumber $r.End)) }
    }
    return $out
}

function Format-TcnPortRanges {
    param([object[]]$Ranges)
    $out = @()
    foreach ($r in $Ranges) {
        if ($r.Start -eq $r.End) { $out += [string]$r.Start } else { $out += ('{0}-{1}' -f $r.Start, $r.End) }
    }
    return $out
}

function ConvertTo-TcnPortRanges {
    param([string[]]$Ports)
    $out = @()
    foreach ($p in $Ports) {
        $text = [string]$p
        if ($text.Contains('-')) {
            $a = $text.Split('-')
            $out += (New-TcnRange ([int64]$a[0]) ([int64]$a[1]))
        } else {
            $out += (New-TcnRange ([int64]$text) ([int64]$text))
        }
    }
    return $out
}

function Get-TcnPortComplement {
    param([string[]]$Ports)
    return (Format-TcnPortRanges (Remove-TcnRanges @(New-TcnRange 1 65535) (ConvertTo-TcnPortRanges $Ports)))
}

# Smallest list of CIDR blocks covering Start..End (docs/NETWORK.md: 9 blocks for .100-.250).
function Get-TcnCidrCover {
    param([int64]$Start, [int64]$End)
    $blocks = @()
    $cur = $Start
    while ($cur -le $End) {
        $size = [int64]1
        while ((($cur % ($size * 2)) -eq 0) -and (($cur + ($size * 2) - 1) -le $End)) { $size = $size * 2 }
        $bits = 32 - [int][math]::Round([math]::Log($size, 2))
        $blocks += ('{0}/{1}' -f (ConvertFrom-TcnIpNumber $cur), $bits)
        $cur = $cur + $size
    }
    return $blocks
}

# -----------------------------------------------------------------------------
# Rule helpers
# -----------------------------------------------------------------------------
function Add-TcnRule {
    param([hashtable]$Params)
    $Params['Group'] = $Group
    $Params['Profile'] = 'Any'
    $Params['Enabled'] = 'True'
    $Params['DisplayName'] = $Prefix + $Params['DisplayName']
    if ($PSCmdlet.ShouldProcess($Params['DisplayName'], 'New-NetFirewallRule')) {
        $null = New-NetFirewallRule @Params
        Write-Host ('  + {0}' -f $Params['DisplayName'])
    }
}

function Remove-TcnFirewallGroup {
    $existing = @(Get-NetFirewallRule -Group $Group -ErrorAction SilentlyContinue)
    if ($existing.Count -gt 0 -and $PSCmdlet.ShouldProcess($Group, 'Remove-NetFirewallRule')) {
        $existing | Remove-NetFirewallRule
        Write-Host ('Removed {0} existing rule(s) in group "{1}".' -f $existing.Count, $Group)
    }
}

function Get-TcnPeerRoutes {
    param([string[]]$Cidrs)
    $found = @()
    foreach ($c in $Cidrs) {
        $found += @(Get-NetRoute -DestinationPrefix $c -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.NextHop -eq $GatewayIp })
    }
    return $found
}

# -----------------------------------------------------------------------------
# Inputs
# -----------------------------------------------------------------------------
$lan = ConvertTo-TcnCidrRange $LanCidr
$poolStart = ConvertTo-TcnIpNumber $PeerPoolStart
$poolEnd = ConvertTo-TcnIpNumber $PeerPoolEnd
$pool = New-TcnRange $poolStart $poolEnd
$poolText = '{0}-{1}' -f $PeerPoolStart, $PeerPoolEnd
$peerCidrs = @(Get-TcnCidrCover $poolStart $poolEnd)

if ($Remove) {
    Remove-TcnFirewallGroup
    $routes = @(Get-TcnPeerRoutes $peerCidrs)
    foreach ($r in $routes) {
        if ($PSCmdlet.ShouldProcess($r.DestinationPrefix, 'Remove-NetRoute')) {
            Remove-NetRoute -DestinationPrefix $r.DestinationPrefix -NextHop $GatewayIp -InterfaceIndex $r.InterfaceIndex -Confirm:$false -ErrorAction SilentlyContinue
        }
    }
    Write-Host ('Removed {0} peer-pool route(s). Firewall rules from other software were not touched.' -f $routes.Count)
    return
}

if (-not $BackendIp -or $BackendIp.StartsWith('YOUR_')) { throw 'Pass -BackendIp <portal server IPv4> (BACKEND_SERVER_IP in .env).' }
$backend = ConvertTo-TcnIpNumber $BackendIp
$gateway = ConvertTo-TcnIpNumber $GatewayIp
if (($backend -ge $lan.Start) -and ($backend -le $lan.End)) { throw "BackendIp $BackendIp is inside $LanCidr; the portal must sit outside the gaming subnet (docs/NETWORK.md)." }
if (($poolStart -lt $lan.Start) -or ($poolEnd -gt $lan.End) -or ($poolStart -gt $poolEnd)) { throw "Peer pool $poolText must lie inside $LanCidr." }

# Interface that holds this PC's address in the gaming subnet.
$ipObj = $null
if ($InterfaceAlias) {
    $ipObj = Get-NetIPAddress -AddressFamily IPv4 -InterfaceAlias $InterfaceAlias -ErrorAction SilentlyContinue | Select-Object -First 1
} else {
    foreach ($a in @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue)) {
        $n = ConvertTo-TcnIpNumber $a.IPAddress
        if (($n -ge $lan.Start) -and ($n -le $lan.End)) { $ipObj = $a; break }
    }
}
if (-not $ipObj) { throw "No network adapter has an address in $LanCidr. Give the PC its static VLAN 50 address first, or pass -InterfaceAlias." }
$pcIp = $ipObj.IPAddress
$pcNum = ConvertTo-TcnIpNumber $pcIp
if (($pcNum -ge $poolStart) -and ($pcNum -le $poolEnd)) { throw "This PC's address $pcIp is inside the peer pool $poolText. PCs use .10-.99." }

Write-Host ''
Write-Host ('tcnical Play firewall for {0} ({1}, ifIndex {2})' -f $pcIp, $ipObj.InterfaceAlias, $ipObj.InterfaceIndex)
Write-Host ('  portal {0}, gateway {1}, peer pool {2}' -f $BackendIp, $GatewayIp, $poolText)
Write-Host ''

# Address sets
$allV4 = @(New-TcnRange 0 4294967295)
$notBackend = @(Format-TcnIpRanges (Remove-TcnRanges $allV4 @((New-TcnRange $backend $backend))))
$notPool = @(Format-TcnIpRanges (Remove-TcnRanges $allV4 @($pool)))
$internalRanges = @(
    (ConvertTo-TcnCidrRange '10.0.0.0/8'),
    (ConvertTo-TcnCidrRange '172.16.0.0/12'),
    (ConvertTo-TcnCidrRange '192.168.0.0/16'),
    (ConvertTo-TcnCidrRange '100.64.0.0/10'),
    (ConvertTo-TcnCidrRange '169.254.0.0/16')
)
# Admin WinRM exception from enable-admin-winrm.ps1: its allow rule lives in a
# separate group, so it outlives the rebuild below; keep its hosts out of the
# lateral block or the allow rule would never match (block beats allow).
$adminWinrmRule = 'tcnical Play - WinRM from management hosts'
$adminHosts = @()
foreach ($r in @(Get-NetFirewallRule -DisplayName $adminWinrmRule -ErrorAction SilentlyContinue)) {
    if (([string]$r.Enabled -ne 'True') -or ([string]$r.Action -ne 'Allow')) { continue }
    foreach ($a in @(($r | Get-NetFirewallAddressFilter).RemoteAddress)) {
        $text = [string]$a
        $parsed = $null
        if (-not [Net.IPAddress]::TryParse($text, [ref]$parsed)) { continue }
        if (($parsed.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) -or ($parsed.ToString() -ne $text)) { continue }
        $n = ConvertTo-TcnIpNumber $text
        if (($n -ge $lan.Start) -and ($n -le $lan.End)) {
            Write-Warning ('Admin WinRM host {0} is inside {1}; not exempting it from the lateral block.' -f $text, $LanCidr)
            continue
        }
        if ($adminHosts -notcontains $text) { $adminHosts += $text }
    }
}
# Trusted local networks (-LocalClientCidrs): Moonlight without WireGuard.
# Kept from the previous run unless given again or -NoLocalClients.
$localRuleTcp = 'tcnical Play - Moonlight stream from local networks (TCP)'
$localSource = 'parameter'
if ($NoLocalClients) {
    $LocalClientCidrs = @()
} elseif (-not $PSBoundParameters.ContainsKey('LocalClientCidrs')) {
    $localSource = 'kept from previous run'
    $LocalClientCidrs = @()
    foreach ($r in @(Get-NetFirewallRule -DisplayName $localRuleTcp -ErrorAction SilentlyContinue)) {
        foreach ($a in @(($r | Get-NetFirewallAddressFilter).RemoteAddress)) {
            $text = [string]$a
            if ($text -match '^\d+\.\d+\.\d+\.\d+$') { $text = $text + '/32' }
            if ($text -notmatch '^\d+\.\d+\.\d+\.\d+/[\d.]+$') { continue }
            $range = ConvertTo-TcnCidrRange $text
            $bits = 32 - [int][math]::Round([math]::Log($range.End - $range.Start + 1, 2))
            $LocalClientCidrs += ('{0}/{1}' -f (ConvertFrom-TcnIpNumber $range.Start), $bits)
        }
    }
}
$localNets = @()
$localRanges = @()
foreach ($c in @($LocalClientCidrs | ForEach-Object { ([string]$_).Split(',') } | ForEach-Object { $_.Trim() } | Where-Object { $_ })) {
    if ($c -notmatch '^\d+\.\d+\.\d+\.\d+/\d+$') { throw "LocalClientCidrs: '$c' is not an IPv4 CIDR block such as 10.0.20.0/24." }
    $range = ConvertTo-TcnCidrRange $c
    if (($range.Start -le $lan.End) -and ($range.End -ge $lan.Start)) { throw "LocalClientCidrs: $c overlaps the gaming subnet $LanCidr; other PCs and peers must stay blocked." }
    if (($range.Start -le $backend) -and ($range.End -ge $backend)) { throw "LocalClientCidrs: $c contains the portal $BackendIp; name the client networks only." }
    $norm = '{0}/{1}' -f (ConvertFrom-TcnIpNumber $range.Start), $c.Split('/')[1]
    if ($localNets -notcontains $norm) { $localNets += $norm; $localRanges += $range }
}

$lateralKeep = @((New-TcnRange $backend $backend), (New-TcnRange $gateway $gateway), $pool)
foreach ($h in $adminHosts) { $hn = ConvertTo-TcnIpNumber $h; $lateralKeep += (New-TcnRange $hn $hn) }
$lateralKeep += $localRanges
$lateralIn = @(Format-TcnIpRanges (Remove-TcnRanges $internalRanges $lateralKeep))
Write-Verbose ('Lateral inbound block: {0}' -f ($lateralIn -join ','))
$outKeep = @((New-TcnRange $gateway $gateway), $pool)
foreach ($h in $ExtraOutboundHosts) { $hn = ConvertTo-TcnIpNumber $h; $outKeep += (New-TcnRange $hn $hn) }
$lateralOut = @(Format-TcnIpRanges (Remove-TcnRanges $internalRanges $outKeep))
$v6Lateral = @('fe80::/10', 'fc00::/7')
$v6All = @('fe80::/10', 'fc00::/7', '2000::/3')

$apiPorts = @([string]$AgentPort)
if (-not $NoBackendSunshineApi) { $apiPorts += [string]$SunshineApiPort }
$streamTcp = @($StreamTcpPorts | ForEach-Object { [string]$_ })
$streamUdp = @($StreamUdpPorts)
$guardedTcp = @($streamTcp + @([string]$AgentPort, [string]$SunshineApiPort))

if ($adminHosts.Count -gt 0) {
    Write-Host ('Keeping admin WinRM exception (enable-admin-winrm.ps1) for: {0}' -f ($adminHosts -join ', '))
    Write-Host ''
}
if ($localNets.Count -gt 0) {
    Write-Host ('Trusted local networks, Moonlight without WireGuard ({0}): {1}' -f $localSource, ($localNets -join ', '))
    Write-Host ''
}
# Stream ports: blocked from everyone except the peer pool and the trusted
# local networks.
$notStreamClients = @(Format-TcnIpRanges (Remove-TcnRanges $allV4 (@($pool) + $localRanges)))
# Every other port stays blocked from the trusted local networks, except for
# admin WinRM hosts that happen to sit in one of them.
$adminRanges = @()
foreach ($h in $adminHosts) { $hn = ConvertTo-TcnIpNumber $h; $adminRanges += (New-TcnRange $hn $hn) }
$localBlock = @()
if ($localRanges.Count -gt 0) { $localBlock = @(Format-TcnIpRanges (Remove-TcnRanges $localRanges $adminRanges)) }

Remove-TcnFirewallGroup
Write-Host 'Creating rules:'

# --- Allow -------------------------------------------------------------------
Add-TcnRule @{ DisplayName = 'Agent from portal (TCP)'; Direction = 'Inbound'; Action = 'Allow'; Protocol = 'TCP'; LocalPort = [string]$AgentPort; RemoteAddress = $BackendIp
    Description = 'tcnical Play agent (HMAC signed) reachable only from BACKEND_SERVER_IP.' }
if (-not $NoBackendSunshineApi) {
    Add-TcnRule @{ DisplayName = 'Sunshine API from portal (TCP)'; Direction = 'Inbound'; Action = 'Allow'; Protocol = 'TCP'; LocalPort = [string]$SunshineApiPort; RemoteAddress = $BackendIp
        Description = 'Direct Sunshine revoke fallback (SUNSHINE_REVOKE_VIA=agent-then-direct). Never open to peers.' }
}
Add-TcnRule @{ DisplayName = 'Moonlight stream from peers (TCP)'; Direction = 'Inbound'; Action = 'Allow'; Protocol = 'TCP'; LocalPort = $streamTcp; RemoteAddress = $poolText
    Description = 'Moonlight/Sunshine TCP from WireGuard peers only; OPNsense narrows this to the booked peer.' }
Add-TcnRule @{ DisplayName = 'Moonlight stream from peers (UDP)'; Direction = 'Inbound'; Action = 'Allow'; Protocol = 'UDP'; LocalPort = $streamUdp; RemoteAddress = $poolText
    Description = 'Moonlight/Sunshine UDP from WireGuard peers only.' }
if ($localNets.Count -gt 0) {
    Add-TcnRule @{ DisplayName = 'Moonlight stream from local networks (TCP)'; Direction = 'Inbound'; Action = 'Allow'; Protocol = 'TCP'; LocalPort = $streamTcp; RemoteAddress = $localNets
        Description = 'Moonlight without WireGuard from trusted local networks (-LocalClientCidrs). Not tied to a booking: any paired device there can connect.' }
    Add-TcnRule @{ DisplayName = 'Moonlight stream from local networks (UDP)'; Direction = 'Inbound'; Action = 'Allow'; Protocol = 'UDP'; LocalPort = $streamUdp; RemoteAddress = $localNets
        Description = 'Moonlight without WireGuard from trusted local networks (-LocalClientCidrs).' }
    Add-TcnRule @{ DisplayName = 'Ping from local networks'; Direction = 'Inbound'; Action = 'Allow'; Protocol = 'ICMPv4'; IcmpType = '8'; RemoteAddress = $localNets
        Description = 'ICMPv4 echo request from trusted local networks (-LocalClientCidrs).' }
}

# --- Block: guarded ports from everyone else ---------------------------------
if ($NoBackendSunshineApi) {
    Add-TcnRule @{ DisplayName = 'Block agent port except portal (TCP)'; Direction = 'Inbound'; Action = 'Block'; Protocol = 'TCP'; LocalPort = [string]$AgentPort; RemoteAddress = $notBackend }
    Add-TcnRule @{ DisplayName = 'Block Sunshine API from all remotes (TCP)'; Direction = 'Inbound'; Action = 'Block'; Protocol = 'TCP'; LocalPort = [string]$SunshineApiPort; RemoteAddress = 'Any' }
} else {
    Add-TcnRule @{ DisplayName = 'Block agent and Sunshine API except portal (TCP)'; Direction = 'Inbound'; Action = 'Block'; Protocol = 'TCP'; LocalPort = $apiPorts; RemoteAddress = $notBackend }
}
Add-TcnRule @{ DisplayName = 'Block Moonlight TCP except peers'; Direction = 'Inbound'; Action = 'Block'; Protocol = 'TCP'; LocalPort = $streamTcp; RemoteAddress = $notStreamClients }
Add-TcnRule @{ DisplayName = 'Block Moonlight UDP except peers'; Direction = 'Inbound'; Action = 'Block'; Protocol = 'UDP'; LocalPort = $streamUdp; RemoteAddress = $notStreamClients }
Add-TcnRule @{ DisplayName = 'Block guarded ports over IPv6 (TCP)'; Direction = 'Inbound'; Action = 'Block'; Protocol = 'TCP'; LocalPort = $guardedTcp; RemoteAddress = $v6All }
Add-TcnRule @{ DisplayName = 'Block Moonlight UDP over IPv6'; Direction = 'Inbound'; Action = 'Block'; Protocol = 'UDP'; LocalPort = $streamUdp; RemoteAddress = $v6All }

# --- Block: peers and portal may use nothing else ----------------------------
Add-TcnRule @{ DisplayName = 'Block peers on other TCP ports'; Direction = 'Inbound'; Action = 'Block'; Protocol = 'TCP'; LocalPort = @(Get-TcnPortComplement $streamTcp); RemoteAddress = $poolText }
Add-TcnRule @{ DisplayName = 'Block peers on other UDP ports'; Direction = 'Inbound'; Action = 'Block'; Protocol = 'UDP'; LocalPort = @(Get-TcnPortComplement $streamUdp); RemoteAddress = $poolText }
Add-TcnRule @{ DisplayName = 'Block portal on other TCP ports'; Direction = 'Inbound'; Action = 'Block'; Protocol = 'TCP'; LocalPort = @(Get-TcnPortComplement $apiPorts); RemoteAddress = $BackendIp }
Add-TcnRule @{ DisplayName = 'Block portal UDP'; Direction = 'Inbound'; Action = 'Block'; Protocol = 'UDP'; RemoteAddress = $BackendIp }
if ($localBlock.Count -gt 0) {
    Add-TcnRule @{ DisplayName = 'Block local networks on other TCP ports'; Direction = 'Inbound'; Action = 'Block'; Protocol = 'TCP'; LocalPort = @(Get-TcnPortComplement $streamTcp); RemoteAddress = $localBlock
        Description = 'Trusted local networks get the stream ports and ping only (agent, Sunshine API, RDP and SMB stay closed).' }
    Add-TcnRule @{ DisplayName = 'Block local networks on other UDP ports'; Direction = 'Inbound'; Action = 'Block'; Protocol = 'UDP'; LocalPort = @(Get-TcnPortComplement $streamUdp); RemoteAddress = $localBlock }
}

# --- Block: lateral movement --------------------------------------------------
Add-TcnRule @{ DisplayName = 'Block inbound from other internal hosts'; Direction = 'Inbound'; Action = 'Block'; Protocol = 'Any'; RemoteAddress = $lateralIn
    Description = 'Other gaming PCs (.2-.99), .251-.255 and every other private/CGNAT/link-local subnet. Gateway, portal, peer pool and trusted local networks (-LocalClientCidrs) are handled by the rules above; admin WinRM hosts (enable-admin-winrm.ps1) are left out.' }
Add-TcnRule @{ DisplayName = 'Block outbound to other internal hosts'; Direction = 'Outbound'; Action = 'Block'; Protocol = 'Any'; RemoteAddress = $lateralOut
    Description = 'No new connections from this PC to other PCs or internal subnets. Internet traffic via the gateway is unaffected; replies to allowed inbound flows are unaffected.' }
Add-TcnRule @{ DisplayName = 'Block inbound IPv6 link-local/ULA (TCP)'; Direction = 'Inbound'; Action = 'Block'; Protocol = 'TCP'; RemoteAddress = $v6Lateral }
Add-TcnRule @{ DisplayName = 'Block inbound IPv6 link-local/ULA (UDP)'; Direction = 'Inbound'; Action = 'Block'; Protocol = 'UDP'; LocalPort = @(Get-TcnPortComplement @('546')); RemoteAddress = $v6Lateral
    Description = 'UDP 546 (DHCPv6 client) stays open.' }
Add-TcnRule @{ DisplayName = 'Block outbound IPv6 link-local/ULA (TCP)'; Direction = 'Outbound'; Action = 'Block'; Protocol = 'TCP'; RemoteAddress = $v6Lateral }
Add-TcnRule @{ DisplayName = 'Block outbound IPv6 link-local/ULA (UDP)'; Direction = 'Outbound'; Action = 'Block'; Protocol = 'UDP'; RemotePort = @(Get-TcnPortComplement @('53', '547')); RemoteAddress = $v6Lateral
    Description = 'DNS (53) and DHCPv6 (547) to the router stay open.' }
if (-not $AllowMulticast) {
    Add-TcnRule @{ DisplayName = 'Block outbound multicast discovery'; Direction = 'Outbound'; Action = 'Block'; Protocol = 'UDP'; RemoteAddress = '224.0.0.0-239.255.255.255'
        Description = 'mDNS / SSDP / LLMNR announcements to other PCs on the VLAN.' }
}

# --- Profiles ------------------------------------------------------------------
if ($PSCmdlet.ShouldProcess('Domain, Private, Public', 'Enable firewall, default inbound Block')) {
    Set-NetFirewallProfile -Profile Domain, Private, Public -Enabled True -DefaultInboundAction Block -DefaultOutboundAction Allow
}

# --- Routes --------------------------------------------------------------------
if (-not $SkipRoutes) {
    Write-Host ''
    Write-Host ('Persistent routes for the peer pool via {0}:' -f $GatewayIp)
    foreach ($c in $peerCidrs) {
        $saved = @(Get-NetRoute -DestinationPrefix $c -AddressFamily IPv4 -PolicyStore PersistentStore -ErrorAction SilentlyContinue | Where-Object { $_.NextHop -eq $GatewayIp })
        if ($saved.Count -gt 0) { Write-Host ('  = {0} (exists)' -f $c); continue }
        if ($PSCmdlet.ShouldProcess($c, 'New-NetRoute')) {
            # An active-only copy (e.g. from an older version of this script) would make
            # New-NetRoute fail; drop it. Without -PolicyStore, New-NetRoute writes the
            # route to both the active and the persistent store; -PolicyStore
            # PersistentStore alone is rejected ("Invalid parameter") on Windows 11.
            Remove-NetRoute -DestinationPrefix $c -NextHop $GatewayIp -Confirm:$false -ErrorAction SilentlyContinue
            $null = New-NetRoute -DestinationPrefix $c -InterfaceIndex $ipObj.InterfaceIndex -NextHop $GatewayIp -RouteMetric 1
            Write-Host ('  + {0}' -f $c)
        }
    }
}

# --- Verification --------------------------------------------------------------
Write-Host ''
Write-Host 'Verification:'
$rules = @(Get-NetFirewallRule -Group $Group -ErrorAction SilentlyContinue)
Write-Host ('  rules in group "{0}": {1}' -f $Group, $rules.Count)
$profiles = Get-NetFirewallProfile -Profile Domain, Private, Public
foreach ($p in $profiles) { Write-Host ('  profile {0}: Enabled={1} DefaultInbound={2}' -f $p.Name, $p.Enabled, $p.DefaultInboundAction) }
if (-not $SkipRoutes) {
    $persist = @()
    foreach ($c in $peerCidrs) { $persist += @(Get-NetRoute -DestinationPrefix $c -PolicyStore PersistentStore -ErrorAction SilentlyContinue) }
    Write-Host ('  persistent peer routes: {0} of {1}' -f $persist.Count, $peerCidrs.Count)
    $sample = ConvertFrom-TcnIpNumber ([int64][math]::Floor(($poolStart + $poolEnd) / 2))
    $hop = Find-NetRoute -RemoteIPAddress $sample -ErrorAction SilentlyContinue | Where-Object { $_.NextHop } | Select-Object -First 1
    if ($hop) { Write-Host ('  route to {0} goes via {1}' -f $sample, $hop.NextHop) }
}
Write-Host ''
Write-Host 'Check from this PC (expected results):'
Write-Host ('  Get-NetFirewallRule -Group "{0}" | Format-Table DisplayName, Direction, Action' -f $Group)
Write-Host ('  Test-NetConnection 10.10.50.11 -Port 445      -> TcpTestSucceeded False (other PCs blocked)')
Write-Host ('  Test-NetConnection {0} -Port 53 -InformationLevel Quiet  -> True only if the gateway serves DNS over TCP' -f $GatewayIp)
Write-Host ('  From the portal server: curl -s -o /dev/null -w "%{{http_code}}" http://{0}:{1}/health  -> 401 (reachable, unsigned)' -f $pcIp, $AgentPort)
