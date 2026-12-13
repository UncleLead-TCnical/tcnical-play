#Requires -Version 5.1
#Requires -RunAsAdministrator
<#
.SYNOPSIS
    Unattended installer for the tcnical Play Windows host agent.

.DESCRIPTION
    Run from the folder that holds agent.ps1, setup-firewall.ps1 and
    agent.config.example.json. The installer:

      1. checks Windows PowerShell 5.1+ (64-bit) and administrator rights
      2. copies the scripts to C:\ProgramData\TcnicalAgent and restricts the
         folder to SYSTEM and Administrators
      3. creates or verifies the local administrator account (default ptadmin)
      4. writes agent.config.json from agent.config.example.json (or from
         -ConfigFile) and encrypts every secret with DPAPI (LocalMachine)
      5. makes the admin account the auto-logon "parking" account (password in
         the LSA secret, never in the registry) and disables the first-logon
         animation / privacy wizard for new players
      6. registers \tcnical\TcnicalLockAdmin (locks the admin session at logon)
      7. registers \tcnical\TcnicalAgent (SYSTEM, at startup + every 5 minutes
         as a watchdog, single instance)
      8. runs setup-firewall.ps1
      9. adds installed launchers (Xbox, Playnite, RetroArch, Epic, ...) to
         Sunshine's app list; your own entries are kept (-SkipApps: off)
     10. starts the agent and runs agent.ps1 -Mode SelfTest (signed GET /health)

    Nothing in this script contacts the router or any other machine.

.EXAMPLE
    # Fully unattended
    $admin = Read-Host 'ptadmin password' -AsSecureString
    $sun   = Read-Host 'Sunshine password' -AsSecureString
    $sec   = Read-Host 'Agent secret' -AsSecureString
    .\install-agent.ps1 -BackendIp 192.168.10.5 -AgentSecret $sec -SunshineUsername sunadmin `
        -SunshinePassword $sun -AdminPassword $admin

.EXAMPLE
    # From a pre-filled config (no prompts); the file is encrypted after install
    .\install-agent.ps1 -ConfigFile .\agent.config.local.json

.EXAMPLE
    .\install-agent.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [string]$BackendIp = '',
    [Security.SecureString]$AgentSecret,
    [string]$SunshineUsername = '',
    [Security.SecureString]$SunshinePassword,
    [string]$SunshineCertSha256 = '',
    [string]$AdminUser = 'ptadmin',
    [Security.SecureString]$AdminPassword,
    [int]$Port = 47800,
    [string]$InstallDir = (Join-Path $env:ProgramData 'TcnicalAgent'),
    [string]$ConfigFile = '',
    [string[]]$ExtraOutboundHosts = @(),
    [switch]$SkipFirewall,
    [switch]$SkipApps,
    [switch]$NoReboot,
    [switch]$Uninstall,
    [switch]$RemovePlayerAccounts,
    [switch]$KeepData
)

$ErrorActionPreference = 'Stop'
$TaskPath = '\tcnical\'
$AgentTask = 'TcnicalAgent'
$LockTask = 'TcnicalLockAdmin'
$PsExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$Utf8NoBom = New-Object Text.UTF8Encoding($false)
$SourceDir = $PSScriptRoot
$AgentPath = Join-Path $InstallDir 'agent.ps1'
$ConfigPath = Join-Path $InstallDir 'agent.config.json'

function Write-Step { param([string]$Text) Write-Host ''; Write-Host ('==> ' + $Text) -ForegroundColor Cyan }
function Write-Ok { param([string]$Text) Write-Host ('    OK  ' + $Text) -ForegroundColor Green }
function Write-Note { param([string]$Text) Write-Host ('    ..  ' + $Text) }

function ConvertFrom-TcnSecure {
    param([Security.SecureString]$Value)
    if ($null -eq $Value) { return '' }
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Value)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

function Read-TcnRequired {
    param([string]$Current, [string]$Prompt, [switch]$Secret)
    if ($Current -and -not $Current.StartsWith('YOUR_')) { return $Current }
    if (-not [Environment]::UserInteractive) { throw "$Prompt is required for an unattended install." }
    if ($Secret) { return (ConvertFrom-TcnSecure (Read-Host -Prompt $Prompt -AsSecureString)) }
    return (Read-Host -Prompt $Prompt)
}

function Set-TcnProp {
    param($Object, [string]$Name, $Value)
    if ($Object.PSObject.Properties[$Name]) { $Object.$Name = $Value }
    else { $Object | Add-Member -NotePropertyName $Name -NotePropertyValue $Value }
}

function Invoke-TcnAgentMode {
    param([string]$Mode)
    & $PsExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $AgentPath -Mode $Mode -ConfigPath $ConfigPath
    return $LASTEXITCODE
}

function Test-TcnAdminMember {
    param([string]$UserName)
    $groupName = (Get-LocalGroup -SID 'S-1-5-32-544').Name
    $group = [ADSI]('WinNT://{0}/{1},group' -f $env:COMPUTERNAME, $groupName)
    foreach ($m in @($group.psbase.Invoke('Members'))) {
        if ([string]$m.GetType().InvokeMember('Name', 'GetProperty', $null, $m, $null) -ieq $UserName) { return $true }
    }
    return $false
}

# -----------------------------------------------------------------------------
# Uninstall
# -----------------------------------------------------------------------------
if ($Uninstall) {
    Write-Step 'Stopping and removing scheduled tasks'
    foreach ($name in @($AgentTask, $LockTask)) {
        $t = Get-ScheduledTask -TaskPath $TaskPath -TaskName $name -ErrorAction SilentlyContinue
        if ($t) {
            Stop-ScheduledTask -TaskPath $TaskPath -TaskName $name -ErrorAction SilentlyContinue
            Unregister-ScheduledTask -TaskPath $TaskPath -TaskName $name -Confirm:$false
            Write-Ok "removed $TaskPath$name"
        }
    }
    if (Test-Path -LiteralPath $AgentPath) {
        Write-Step 'Switching Winlogon auto-logon off'
        $null = Invoke-TcnAgentMode 'ClearAutoLogon'
        Write-Ok 'auto-logon cleared, LSA secret deleted'
    }
    $fw = Join-Path $InstallDir 'setup-firewall.ps1'
    if (Test-Path -LiteralPath $fw) {
        Write-Step 'Removing firewall rules and peer routes'
        & $fw -Remove
    }
    if ($RemovePlayerAccounts) {
        Write-Step 'Removing player accounts created by the agent'
        $usersFile = Join-Path $InstallDir 'users.json'
        if (Test-Path -LiteralPath $usersFile) {
            $users = ([IO.File]::ReadAllText($usersFile) | ConvertFrom-Json).users
            foreach ($p in @($users.PSObject.Properties)) {
                $u = Get-LocalUser -Name $p.Name -ErrorAction SilentlyContinue
                if ($u -and $u.Description -like 'tcnical Play player*') {
                    $sid = $u.SID.Value
                    Remove-LocalUser -Name $p.Name
                    Get-CimInstance -ClassName Win32_UserProfile -Filter ("SID='{0}'" -f $sid) -ErrorAction SilentlyContinue | Remove-CimInstance -ErrorAction SilentlyContinue
                    Write-Ok ('removed {0} and its profile' -f $p.Name)
                }
            }
        }
    }
    if (-not $KeepData -and (Test-Path -LiteralPath $InstallDir)) {
        Remove-Item -LiteralPath $InstallDir -Recurse -Force
        Write-Ok "deleted $InstallDir"
    }
    Write-Host ''
    Write-Host 'Uninstalled. The admin account and Sunshine were left as they are.'
    return
}

# -----------------------------------------------------------------------------
# 1. Pre-flight
# -----------------------------------------------------------------------------
Write-Step 'Pre-flight checks'
if ($PSVersionTable.PSVersion.Major -lt 5 -or ($PSVersionTable.PSVersion.Major -eq 5 -and $PSVersionTable.PSVersion.Minor -lt 1)) { throw 'Windows PowerShell 5.1 or newer is required.' }
if (-not [Environment]::Is64BitProcess) { throw 'Run this from 64-bit Windows PowerShell (not the x86 shell).' }
foreach ($f in @('agent.ps1', 'setup-firewall.ps1', 'agent.config.example.json')) {
    if (-not (Test-Path -LiteralPath (Join-Path $SourceDir $f))) { throw "Missing $f next to install-agent.ps1." }
}
if (-not (Get-Command New-LocalUser -ErrorAction SilentlyContinue)) { throw 'The LocalAccounts module is missing (needs 64-bit Windows PowerShell 5.1).' }
$osCaption = (Get-CimInstance -ClassName Win32_OperatingSystem).Caption
Write-Ok ('{0}, PowerShell {1}' -f $osCaption, $PSVersionTable.PSVersion)
if ($osCaption -match 'Home') { Write-Note 'Windows Home has no msg.exe: power notices will not pop up, shutdown still works.' }

# -----------------------------------------------------------------------------
# 2. Files and folder permissions
# -----------------------------------------------------------------------------
Write-Step "Installing files to $InstallDir"
foreach ($d in @($InstallDir, (Join-Path $InstallDir 'logs'))) {
    if (-not (Test-Path -LiteralPath $d)) { $null = New-Item -ItemType Directory -Path $d -Force }
}
$existing = Get-ScheduledTask -TaskPath $TaskPath -TaskName $AgentTask -ErrorAction SilentlyContinue
if ($existing) { Stop-ScheduledTask -TaskPath $TaskPath -TaskName $AgentTask -ErrorAction SilentlyContinue; Start-Sleep -Seconds 2 }
foreach ($f in @('agent.ps1', 'setup-firewall.ps1', 'agent.config.example.json')) {
    $src = Join-Path $SourceDir $f
    $dst = Join-Path $InstallDir $f
    if ((Resolve-Path -LiteralPath $src).Path -ne $dst) { Copy-Item -LiteralPath $src -Destination $dst -Force }
    Unblock-File -LiteralPath $dst
}
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) {
    $id = New-Object Security.Principal.SecurityIdentifier($sid)
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($id, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
}
Set-Acl -LiteralPath $InstallDir -AclObject $acl
# Reset only the contents so they inherit the ACL above. Resetting the folder
# itself would re-enable inheritance from C:\ProgramData (Users: read + write).
$null = & icacls.exe (Join-Path $InstallDir '*') /reset /T /C /Q
$extra = @((Get-Acl -LiteralPath $InstallDir).Access | Where-Object { @('S-1-5-18', 'S-1-5-32-544') -notcontains $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value })
if ((-not (Get-Acl -LiteralPath $InstallDir).AreAccessRulesProtected) -or $extra.Count -gt 0) { throw "Could not restrict $InstallDir to SYSTEM and Administrators." }
Write-Ok 'files copied; folder limited to SYSTEM and Administrators'

# -----------------------------------------------------------------------------
# 3 + 4. Configuration and admin account
# -----------------------------------------------------------------------------
Write-Step 'Writing agent.config.json'
$templatePath = if ($ConfigFile) { (Resolve-Path -LiteralPath $ConfigFile).Path } else { Join-Path $InstallDir 'agent.config.example.json' }
$cfg = [IO.File]::ReadAllText($templatePath) | ConvertFrom-Json
if (-not $ConfigFile -and (Test-Path -LiteralPath $ConfigPath)) {
    # Upgrades keep the app list choices (apps.enabled, exclude, paths).
    $previous = [IO.File]::ReadAllText($ConfigPath) | ConvertFrom-Json
    if ($previous.PSObject.Properties['apps']) { Set-TcnProp $cfg 'apps' $previous.apps }
    Copy-Item -LiteralPath $ConfigPath -Destination ($ConfigPath + '.bak') -Force
    Write-Note 'previous agent.config.json saved as agent.config.json.bak'
}

$secretPlain = ConvertFrom-TcnSecure $AgentSecret
if (-not $secretPlain) { $secretPlain = [string]$cfg.agentSecret }
$secretPlain = Read-TcnRequired $secretPlain 'Agent secret (AGENT_SHARED_SECRET or this PC''s token)' -Secret
if (-not $secretPlain.StartsWith('dpapi:') -and $secretPlain.Length -lt 32) { throw 'The agent secret must be at least 32 characters (openssl rand -hex 32).' }

$allowed = @($cfg.allowedRemoteAddresses | Where-Object { $_ -and -not ([string]$_).StartsWith('YOUR_') })
if ($BackendIp) { $allowed = @($BackendIp) }
if ($allowed.Count -eq 0) { $allowed = @(Read-TcnRequired '' 'Portal server IP (BACKEND_SERVER_IP)') }
$null = [Net.IPAddress]::Parse([string]$allowed[0])
$BackendIp = [string]$allowed[0]

$sunUser = if ($SunshineUsername) { $SunshineUsername } else { [string]$cfg.sunshine.username }
$sunUser = Read-TcnRequired $sunUser 'Sunshine web UI username'
$sunPass = ConvertFrom-TcnSecure $SunshinePassword
if (-not $sunPass) { $sunPass = [string]$cfg.sunshine.password }
$sunPass = Read-TcnRequired $sunPass 'Sunshine web UI password' -Secret

if ($AdminUser -eq 'ptadmin' -and $cfg.admin.username) { $AdminUser = [string]$cfg.admin.username }
$AdminUser = $AdminUser.Split('\')[-1]
$adminPass = ConvertFrom-TcnSecure $AdminPassword
if (-not $adminPass) { $adminPass = [string]$cfg.admin.password }
$adminPass = Read-TcnRequired $adminPass ("Password for local administrator '$AdminUser'") -Secret

Set-TcnProp $cfg.listen 'port' $Port
Set-TcnProp $cfg.listen 'prefix' ('http://+:{0}/' -f $Port)
Set-TcnProp $cfg 'agentSecret' $secretPlain
Set-TcnProp $cfg 'allowedRemoteAddresses' @($allowed)
Set-TcnProp $cfg.sunshine 'username' $sunUser
Set-TcnProp $cfg.sunshine 'password' $sunPass
if ($SunshineCertSha256) { Set-TcnProp $cfg.sunshine 'certSha256' $SunshineCertSha256 }
Set-TcnProp $cfg.admin 'username' $AdminUser
Set-TcnProp $cfg.admin 'password' $adminPass
if ($SkipApps) {
    if (-not $cfg.PSObject.Properties['apps']) { Set-TcnProp $cfg 'apps' (New-Object PSObject) }
    Set-TcnProp $cfg.apps 'enabled' $false
}

$json = ConvertTo-Json -InputObject $cfg -Depth 10
[IO.File]::WriteAllText($ConfigPath, $json, $Utf8NoBom)
$protect = Invoke-TcnAgentMode 'ProtectConfig'
if ($protect -ne 0) { throw 'agent.ps1 -Mode ProtectConfig failed; see the output above.' }
$check = [IO.File]::ReadAllText($ConfigPath) | ConvertFrom-Json
if (-not ([string]$check.agentSecret).StartsWith('dpapi:')) { throw 'agentSecret was not encrypted.' }
Write-Ok 'agent.config.json written; secrets stored as dpapi:... (LocalMachine)'
if ($ConfigFile) { Write-Note ("delete or secure the plain-text source file now: $ConfigFile") }

Write-Step "Local administrator account '$AdminUser'"
$adminSecure = ConvertTo-SecureString -String $adminPass -AsPlainText -Force
$adminAccount = Get-LocalUser -Name $AdminUser -ErrorAction SilentlyContinue
if (-not $adminAccount) {
    $null = New-LocalUser -Name $AdminUser -Password $adminSecure -FullName 'tcnical Play admin' -Description 'tcnical Play parking/admin account' -PasswordNeverExpires -AccountNeverExpires
    Write-Ok "created $AdminUser"
} else {
    Add-Type -AssemblyName System.DirectoryServices.AccountManagement
    $ctx = New-Object DirectoryServices.AccountManagement.PrincipalContext([DirectoryServices.AccountManagement.ContextType]::Machine)
    try { $valid = $ctx.ValidateCredentials($AdminUser, $adminPass) } finally { $ctx.Dispose() }
    if (-not $valid) { throw "The password given for existing account '$AdminUser' is wrong (nothing was changed)." }
    if (-not $adminAccount.Enabled) { Enable-LocalUser -Name $AdminUser }
    Set-LocalUser -Name $AdminUser -PasswordNeverExpires $true
    Write-Ok "$AdminUser exists and the password is correct"
}
if (-not (Test-TcnAdminMember $AdminUser)) {
    Add-LocalGroupMember -SID 'S-1-5-32-544' -Member $AdminUser
    Write-Ok "$AdminUser added to Administrators"
} else {
    Write-Ok "$AdminUser is in Administrators"
}

# -----------------------------------------------------------------------------
# 5. Auto-logon parking account + logon policies
# -----------------------------------------------------------------------------
Write-Step 'Auto-logon parking account'
$rc = Invoke-TcnAgentMode 'ConfigureAdminAutoLogon'
if ($rc -ne 0) { throw 'agent.ps1 -Mode ConfigureAdminAutoLogon failed; see the output above.' }
Write-Ok "Winlogon auto-logs on $AdminUser (LSA secret), first-logon animation and privacy wizard off"

# -----------------------------------------------------------------------------
# 6 + 7. Scheduled tasks
# -----------------------------------------------------------------------------
Write-Step 'Scheduled tasks'
$lockAction = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\rundll32.exe') -Argument 'user32.dll,LockWorkStation'
$lockTrigger = New-ScheduledTaskTrigger -AtLogOn -User ('{0}\{1}' -f $env:COMPUTERNAME, $AdminUser)
$lockTrigger.Delay = 'PT3S'
$lockPrincipal = New-ScheduledTaskPrincipal -UserId ('{0}\{1}' -f $env:COMPUTERNAME, $AdminUser) -LogonType Interactive -RunLevel Limited
$lockSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
$null = Register-ScheduledTask -TaskPath $TaskPath -TaskName $LockTask -Action $lockAction -Trigger $lockTrigger -Principal $lockPrincipal -Settings $lockSettings `
    -Description 'tcnical Play: lock the admin parking session right after auto-logon.' -Force
Write-Ok "$TaskPath$LockTask (at logon of $AdminUser)"

$agentArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $AgentPath
$agentAction = New-ScheduledTaskAction -Execute $PsExe -Argument $agentArgs -WorkingDirectory $InstallDir
$bootTrigger = New-ScheduledTaskTrigger -AtStartup
try {
    $watchdog = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
} catch {
    $watchdog = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
}
$agentPrincipal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$agentSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
$null = Register-ScheduledTask -TaskPath $TaskPath -TaskName $AgentTask -Action $agentAction -Trigger @($bootTrigger, $watchdog) -Principal $agentPrincipal -Settings $agentSettings `
    -Description 'tcnical Play host agent (HMAC-signed HTTP on port 47800).' -Force
Write-Ok "$TaskPath$AgentTask (SYSTEM, at startup + 5-minute watchdog)"

# -----------------------------------------------------------------------------
# 8. Firewall
# -----------------------------------------------------------------------------
if (-not $SkipFirewall) {
    Write-Step 'Windows Defender Firewall'
    & (Join-Path $InstallDir 'setup-firewall.ps1') -BackendIp $BackendIp -AgentPort $Port -ExtraOutboundHosts $ExtraOutboundHosts
} else {
    Write-Note 'firewall skipped (-SkipFirewall)'
}

# -----------------------------------------------------------------------------
# 9. Sunshine app list
# -----------------------------------------------------------------------------
if (-not $SkipApps) {
    Write-Step 'Sunshine apps'
    $rc = Invoke-TcnAgentMode 'SyncApps' | ForEach-Object { if ($_ -is [int]) { $_ } else { Write-Host ('    ' + $_) } }
    if ($rc -ne 0) { Write-Note 'app list not updated now; the agent tries again when the PC is idle' }
} else {
    Write-Note 'Sunshine apps skipped (-SkipApps)'
}

# -----------------------------------------------------------------------------
# 10. Start + verify
# -----------------------------------------------------------------------------
Write-Step 'Starting the agent'
Start-ScheduledTask -TaskPath $TaskPath -TaskName $AgentTask
$listening = $false
for ($i = 0; $i -lt 30 -and -not $listening; $i++) {
    Start-Sleep -Seconds 1
    $listening = [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
}
if ($listening) { Write-Ok "listening on TCP $Port" } else { Write-Note ('not listening yet; see {0}' -f (Join-Path $InstallDir 'logs\agent.log')) }

Write-Step 'Self test'
$failed = Invoke-TcnAgentMode 'SelfTest'

Write-Host ''
Write-Host 'Verification checklist' -ForegroundColor Cyan
Write-Host ('  1. Self test above shows no FAIL lines (exit code {0}).' -f $failed)
Write-Host '  2. Get-ScheduledTask -TaskPath \tcnical\ | Format-Table TaskName, State   -> TcnicalAgent Running'
Write-Host ('  3. Get-Content "{0}" -Tail 20                                             -> "listening on http://+:{1}/"' -f (Join-Path $InstallDir 'logs\agent.log'), $Port)
Write-Host ('  4. From the portal server: curl -s http://<this-pc-ip>:{0}/health                -> {{"ok":false,"error":"MISSING_SIGNATURE",...}}' -f $Port)
Write-Host '  5. Portal: Admin > PC Fleet > this PC > Check                                  -> agent online, Sunshine running'
Write-Host '  6. After the reboot the console shows the lock screen (admin parked and locked).'
Write-Host ''
if (-not $NoReboot) {
    Write-Host 'Restart the PC once so the admin auto-logon and lock take effect:  Restart-Computer' -ForegroundColor Yellow
}
if ($failed -ne 0) { exit 1 }
