#Requires -Version 5.1
#Requires -RunAsAdministrator
<#
.SYNOPSIS
    Installs, shows or removes the virtual display used by tcnical Play sessions.

.DESCRIPTION
    Installs the open-source "Virtual Display Driver" (github.com/VirtualDrivers,
    user-mode IddCx driver, HDR10 capable) from a pinned release. The download
    must match the pinned SHA-256 and its catalog the pinned signer, otherwise
    nothing is installed.

    The device is left DISABLED: no extra monitor exists until agent.ps1 enables
    it for a portal session (virtualDisplay.enabled in agent.config.json).

    Settings live in "C:\Program Files\TcnicalPlay\VirtualDisplay", which players
    and the driver can read but not write. The driver's control pipe accepts
    commands from every local user; with read-only settings those commands cannot
    change the configuration, and the pipe only exists while the device is on.

    Sunshine is pointed at the virtual display by its device ID (output_name) and
    told to follow the resolution, refresh rate and HDR setting of the Moonlight
    client. While the display is off Sunshine streams the normal one. The old
    values are kept in sunshine-before.json and put back by -Action Remove.
    Sunshine is restarted, so nothing may be streaming.

    The signer is added to TrustedPublisher only while the driver is installed
    (Windows otherwise asks on the desktop) and removed again afterwards.

.PARAMETER Action
    Status (default)  show driver, device and folder; changes nothing
    Install           install the driver, set up Sunshine, leave the device disabled (repeatable)
    Remove            put Sunshine's settings back; remove device, driver, settings and registry key

.PARAMETER DriverZip
    Use this copy of the release zip instead of downloading it (same hash check).

.PARAMETER SunshineDir
    Sunshine's folder.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File install-virtual-display.ps1 -Action Install
#>
[CmdletBinding()]
param(
    [ValidateSet('Status', 'Install', 'Remove')]
    [string]$Action = 'Status',
    [string]$DriverZip = '',
    [string]$SunshineDir = (Join-Path $env:ProgramFiles 'Sunshine')
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Release = '26.12.3'
$ZipUrl = 'https://github.com/VirtualDrivers/Virtual-Display-Driver/releases/download/26.12.3/VirtualDisplayDriver-x64.Driver.Only.zip'
$ZipSha256 = '9238068C6288E05445381E7BFB111D71E1A554D44F5F9293D5156D181C83C066'
$SignerName = 'CN=SignPath Foundation, O=SignPath Foundation, L=Lewes, S=Delaware, C=US'
$HardwareId = 'Root\MttVDD'
$Dir = Join-Path $env:ProgramFiles 'TcnicalPlay\VirtualDisplay'
$SunshineConf = Join-Path $SunshineDir 'config\sunshine.conf'
$SunshineLog = Join-Path $SunshineDir 'config\sunshine.log'
$SunshineBefore = Join-Path $Dir 'sunshine-before.json'
$SunshineKeys = @('output_name', 'dd_configuration_option', 'dd_resolution_option', 'dd_refresh_rate_option', 'dd_hdr_option', 'dd_config_revert_on_disconnect')
$RegKey = 'HKLM:\SOFTWARE\MikeTheTech\VirtualDisplayDriver'

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class TcnDevice
{
    [StructLayout(LayoutKind.Sequential)]
    struct DevInfo { public int cbSize; public Guid ClassGuid; public uint DevInst; public IntPtr Reserved; }
    [DllImport("setupapi.dll", SetLastError = true)]
    static extern IntPtr SetupDiCreateDeviceInfoList(ref Guid cls, IntPtr hwnd);
    [DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool SetupDiCreateDeviceInfoW(IntPtr set, string name, ref Guid cls, string desc, IntPtr hwnd, uint flags, ref DevInfo info);
    [DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool SetupDiSetDeviceRegistryPropertyW(IntPtr set, ref DevInfo info, uint prop, byte[] buf, uint size);
    [DllImport("setupapi.dll", SetLastError = true)]
    static extern bool SetupDiCallClassInstaller(uint function, IntPtr set, ref DevInfo info);
    [DllImport("setupapi.dll")]
    static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);
    [DllImport("newdev.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool UpdateDriverForPlugAndPlayDevicesW(IntPtr hwnd, string hwid, string inf, uint flags, out bool reboot);

    static Win32Exception Err(string what) { int e = Marshal.GetLastWin32Error(); return new Win32Exception(e, what + ": 0x" + e.ToString("X8") + " " + new Win32Exception(e).Message); }

    // Same as "devcon install": register a root-enumerated device.
    public static void Create(string hwid)
    {
        Guid cls = new Guid("4d36e968-e325-11ce-bfc1-08002be10318");
        IntPtr set = SetupDiCreateDeviceInfoList(ref cls, IntPtr.Zero);
        if (set == new IntPtr(-1)) throw Err("SetupDiCreateDeviceInfoList");
        try
        {
            DevInfo info = new DevInfo();
            info.cbSize = Marshal.SizeOf(typeof(DevInfo));
            if (!SetupDiCreateDeviceInfoW(set, "Display", ref cls, null, IntPtr.Zero, 1, ref info)) throw Err("SetupDiCreateDeviceInfo");
            byte[] ids = Encoding.Unicode.GetBytes(hwid + "\0\0");
            if (!SetupDiSetDeviceRegistryPropertyW(set, ref info, 1, ids, (uint)ids.Length)) throw Err("SetupDiSetDeviceRegistryProperty");
            if (!SetupDiCallClassInstaller(0x19, set, ref info)) throw Err("DIF_REGISTERDEVICE");
        }
        finally { SetupDiDestroyDeviceInfoList(set); }
    }

    // INSTALLFLAG_FORCE | INSTALLFLAG_NONINTERACTIVE: fail instead of asking.
    public static bool Update(string hwid, string inf)
    {
        bool reboot;
        if (!UpdateDriverForPlugAndPlayDevicesW(IntPtr.Zero, hwid, inf, 5, out reboot)) throw Err("UpdateDriverForPlugAndPlayDevices");
        return reboot;
    }
}
'@

function Get-VdDevice {
    return @(Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | Where-Object { $_.HardwareID -contains $HardwareId })
}

function Get-VdPackage {
    return @(Get-WindowsDriver -Online | Where-Object { $_.OriginalFileName -like '*\mttvdd.inf' })
}

function Show-Status {
    $dev = @(Get-VdDevice)
    if ($dev.Count -eq 0) { Write-Host 'device:   not installed' }
    foreach ($d in $dev) { Write-Host ('device:   {0} {1} (problem {2})' -f $d.InstanceId, $d.Status, $d.Problem) }
    $pkg = @(Get-VdPackage)
    if ($pkg.Count -eq 0) { Write-Host 'driver:   not installed' }
    foreach ($p in $pkg) { Write-Host ('driver:   {0} {1}' -f $p.Driver, $p.Version) }
    Write-Host ('settings: {0} ({1})' -f $Dir, $(if (Test-Path -LiteralPath (Join-Path $Dir 'vdd_settings.xml')) { 'present' } else { 'missing' }))
}

function Assert-Idle {
    $ports = @(Get-NetUDPEndpoint -ErrorAction SilentlyContinue | Where-Object { @(47998, 47999, 48000) -contains [int]$_.LocalPort })
    if ($ports.Count -gt 0) { throw 'A Moonlight stream is running. Changing display drivers would blank it; try again when the PC is idle.' }
}

function Read-SunshineConf {
    $v = @{}
    if (Test-Path -LiteralPath $SunshineConf) {
        foreach ($line in [IO.File]::ReadAllLines($SunshineConf)) { if ($line -match '^\s*([A-Za-z_]+)\s*=\s*(.*?)\s*$') { $v[$Matches[1]] = $Matches[2] } }
    }
    return $v
}

# Changes only the given keys; an empty value removes the line.
function Write-SunshineConf {
    param([hashtable]$Values)
    $lines = @()
    if (Test-Path -LiteralPath $SunshineConf) {
        $lines = @([IO.File]::ReadAllLines($SunshineConf) | Where-Object { -not ($_ -match '^\s*([A-Za-z_]+)\s*=' -and $Values.ContainsKey($Matches[1])) })
    }
    foreach ($k in $SunshineKeys) { if ($Values.ContainsKey($k) -and $Values[$k]) { $lines += ('{0} = {1}' -f $k, $Values[$k]) } }
    [IO.File]::WriteAllLines($SunshineConf, [string[]]$lines, (New-Object Text.UTF8Encoding($false)))
}

# Sunshine makes up its own display IDs and prints them in its log at start.
function Get-SunshineDisplayId {
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 1
        $fs = [IO.File]::Open($SunshineLog, 'Open', 'Read', 'ReadWrite, Delete')
        try { $text = (New-Object IO.StreamReader($fs)).ReadToEnd() } finally { $fs.Close() }
        if ($text -match '(?s)"device_id": "(\{[0-9a-f-]{36}\})",\s*"display_name": "[^"]*",(?:(?!"device_id").)*?"friendly_name": "VDD by MTT"') { return $Matches[1] }
    }
    return ''
}

function Set-SunshineDisplay {
    $svc = Get-Service -Name 'SunshineService' -ErrorAction SilentlyContinue
    if (-not $svc -or -not (Test-Path -LiteralPath $SunshineConf)) { Write-Host 'Sunshine was not found; its display settings were not changed.'; return }
    $before = Read-SunshineConf
    $want = @{
        dd_configuration_option = 'ensure_only_display'; dd_resolution_option = 'auto'; dd_refresh_rate_option = 'auto'
        dd_hdr_option = 'auto'; dd_config_revert_on_disconnect = 'enabled'
    }
    $same = [bool]$before['output_name'] -and (Test-Path -LiteralPath $SunshineBefore)
    foreach ($k in $want.Keys) { if ($before[$k] -ne $want[$k]) { $same = $false } }
    if ($same) { Write-Host 'Sunshine already streams the virtual display.'; return }

    $dev = Get-VdDevice | Select-Object -First 1
    $wasOff = ([string]$dev.Status -ne 'OK')
    try {
        if ($wasOff) { Enable-PnpDevice -InstanceId $dev.InstanceId -Confirm:$false; Start-Sleep -Seconds 4 }
        Restart-Service -Name 'SunshineService' -WarningAction SilentlyContinue
        $id = Get-SunshineDisplayId
        if (-not $id) { throw 'Sunshine does not list the virtual display; its settings were not changed.' }
        $want['output_name'] = $id
        if (-not (Test-Path -LiteralPath $SunshineBefore)) {
            $old = [ordered]@{}
            foreach ($k in $SunshineKeys) { $old[$k] = [string]$before[$k] }
            [IO.File]::WriteAllText($SunshineBefore, (ConvertTo-Json -InputObject $old))
        }
        Write-SunshineConf $want
        Write-Host "Sunshine streams the virtual display $id while it is on."
    } finally {
        if ($wasOff) { Disable-PnpDevice -InstanceId $dev.InstanceId -Confirm:$false }
        Restart-Service -Name 'SunshineService' -WarningAction SilentlyContinue
    }
}

function Restore-SunshineDisplay {
    if (-not (Test-Path -LiteralPath $SunshineBefore)) { return }
    $old = [IO.File]::ReadAllText($SunshineBefore) | ConvertFrom-Json
    $values = @{}
    foreach ($k in $SunshineKeys) { $values[$k] = [string]$old.$k }
    Write-SunshineConf $values
    Remove-Item -LiteralPath $SunshineBefore
    Restart-Service -Name 'SunshineService' -WarningAction SilentlyContinue
    Write-Host "Sunshine's display settings were put back."
}

function Install-VirtualDisplay {
    Assert-Idle
    if (@(Get-VdDevice).Count -gt 0 -and @(Get-VdPackage | Where-Object { $_.Version -like "$Release.*" }).Count -gt 0) {
        Write-Host "Virtual display driver $Release is already installed."
        Set-SunshineDisplay
        return
    }
    $tmp = Join-Path $env:SystemRoot ('Temp\tcn-vdd-' + [guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $tmp
    $null = & icacls.exe $tmp /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'
    $addedCert = $null
    $created = $false
    try {
        $zip = Join-Path $tmp 'driver.zip'
        if ($DriverZip) { Copy-Item -LiteralPath $DriverZip -Destination $zip }
        else {
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
            Invoke-WebRequest -Uri $ZipUrl -OutFile $zip -UseBasicParsing
        }
        $hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash
        if ($hash -ne $ZipSha256) { throw "The driver download has SHA-256 $hash, expected $ZipSha256. Nothing was installed." }
        $src = Join-Path $tmp 'driver'
        Expand-Archive -LiteralPath $zip -DestinationPath $src
        $cat = Get-ChildItem -LiteralPath $src -Recurse -Filter 'MttVDD.cat' | Select-Object -First 1
        $sig = Get-AuthenticodeSignature -LiteralPath $cat.FullName
        if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -ne $SignerName) {
            throw ("The driver catalog is not signed by the expected publisher (status {0}, signer '{1}'). Nothing was installed." -f $sig.Status, $sig.SignerCertificate.Subject)
        }

        if (-not (Test-Path -LiteralPath $Dir)) { $null = New-Item -ItemType Directory -Path $Dir -Force }
        # Read-only for everyone but SYSTEM and Administrators.
        $null = & icacls.exe $Dir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' '*S-1-5-19:(OI)(CI)RX'
        if ($LASTEXITCODE -ne 0) { throw "Could not set the permissions of $Dir." }
        if (-not (Test-Path -LiteralPath (Join-Path $Dir 'vdd_settings.xml'))) {
            Copy-Item -LiteralPath (Join-Path $cat.DirectoryName 'vdd_settings.xml') -Destination $Dir
        }
        if (-not (Test-Path -LiteralPath $RegKey)) { $null = New-Item -Path $RegKey -Force }
        $null = New-ItemProperty -LiteralPath $RegKey -Name 'VDDPATH' -PropertyType String -Value $Dir -Force

        $store = New-Object Security.Cryptography.X509Certificates.X509Store('TrustedPublisher', 'LocalMachine')
        $store.Open('ReadWrite')
        if (@($store.Certificates | Where-Object { $_.Thumbprint -eq $sig.SignerCertificate.Thumbprint }).Count -eq 0) {
            $store.Add($sig.SignerCertificate)
            $addedCert = $sig.SignerCertificate
        }
        $store.Close()

        $inf = Join-Path $cat.DirectoryName 'MttVDD.inf'
        if (@(Get-VdDevice).Count -eq 0) {
            [TcnDevice]::Create($HardwareId)
            $created = $true
        }
        $reboot = [TcnDevice]::Update($HardwareId, $inf)
        foreach ($d in @(Get-VdDevice | Where-Object { [string]$_.Problem -ne 'CM_PROB_DISABLED' })) { Disable-PnpDevice -InstanceId $d.InstanceId -Confirm:$false }
        Write-Host ('Virtual display driver {0} installed; the display is off until a session needs it.' -f $Release)
        Set-SunshineDisplay
        if ($reboot) { Write-Host 'Windows asks for a restart to finish the installation.' }
    } catch {
        if ($created) { foreach ($d in (Get-VdDevice)) { $null = & pnputil.exe /remove-device $d.InstanceId } }
        throw
    } finally {
        if ($addedCert) {
            $store = New-Object Security.Cryptography.X509Certificates.X509Store('TrustedPublisher', 'LocalMachine')
            $store.Open('ReadWrite')
            $store.Remove($addedCert)
            $store.Close()
        }
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Remove-VirtualDisplay {
    Assert-Idle
    Restore-SunshineDisplay
    foreach ($d in (Get-VdDevice)) {
        $null = & pnputil.exe /remove-device $d.InstanceId
        if ($LASTEXITCODE -ne 0) { throw ('pnputil could not remove {0} (exit {1}).' -f $d.InstanceId, $LASTEXITCODE) }
    }
    foreach ($p in (Get-VdPackage)) {
        $null = & pnputil.exe /delete-driver $p.Driver /uninstall /force
        if ($LASTEXITCODE -ne 0) { throw ('pnputil could not delete {0} (exit {1}).' -f $p.Driver, $LASTEXITCODE) }
    }
    if (Test-Path -LiteralPath $RegKey) { Remove-Item -LiteralPath $RegKey -Recurse -Force }
    if (Test-Path -LiteralPath $Dir) { Remove-Item -LiteralPath $Dir -Recurse -Force }
    Write-Host 'Virtual display driver removed.'
}

switch ($Action) {
    'Install' { Install-VirtualDisplay; Show-Status }
    'Remove' { Remove-VirtualDisplay; Show-Status }
    default { Show-Status }
}
