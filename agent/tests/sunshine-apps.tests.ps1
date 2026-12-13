#Requires -Version 5.1
<#
.SYNOPSIS
    Tests for the Sunshine app provisioning in agent.ps1 (agent 1.4).

.DESCRIPTION
    Loads only the app functions and the catalog from agent.ps1 (nothing runs,
    no listener starts). Sunshine is a stub that saves, sorts and deletes like
    Sunshine 2026.9: no request reaches the real Sunshine, nothing is launched.

    Run on any Windows PC with Windows PowerShell 5.1, no admin needed:
        powershell -NoProfile -ExecutionPolicy Bypass -File agent\tests\sunshine-apps.tests.ps1
    Exit code = number of failed checks.
#>
param([string]$AgentPath = (Join-Path $PSScriptRoot '..\agent.ps1'))
$ErrorActionPreference = 'Stop'

$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path $AgentPath).Path, [ref]$null, [ref]$errors)
if ($errors.Count -gt 0) { Write-Host ('[FAIL] agent.ps1 parses: {0}' -f $errors[0].Message); exit 100 }

$wanted = @('Get-TcnField', 'Get-TcnSetting', 'Write-TcnJsonFile', 'Test-TcnSunshineStatusTrue', 'ConvertTo-TcnCanonical', 'Read-TcnAppxInfo', 'Get-TcnIconArea', 'Find-TcnApp',
    'New-TcnAppEntry', 'New-TcnAppImage', 'Get-TcnSunshineApps', 'Read-TcnAppState', 'Find-TcnAppIndex', 'Find-TcnSameApp',
    'Get-TcnAppDecision', 'Invoke-TcnAppSync', 'Update-TcnAppsWhenIdle', 'Install-TcnXboxModeHelper')
$defs = $ast.FindAll({ param($n) ($n -is [Management.Automation.Language.FunctionDefinitionAst]) -and ($wanted -contains $n.Name) }, $true)
foreach ($d in $defs) { . ([scriptblock]::Create($d.Extent.Text)) }
$assign = $ast.FindAll({ param($n) ($n -is [Management.Automation.Language.AssignmentStatementAst]) -and (@('$script:AppCatalog', '$TcnNativeSource', '$script:XboxModeSource', '$script:XboxModeVersion') -contains $n.Left.Extent.Text) }, $true)
foreach ($a in $assign) { . ([scriptblock]::Create($a.Extent.Text)) }

$failed = 0
function Check {
    param([string]$Name, [bool]$Ok, [string]$Detail = '')
    if ($Ok) { Write-Host ('[PASS] ' + $Name) } else { $script:failed++; Write-Host ('[FAIL] {0} {1}' -f $Name, $Detail) }
}

# Stubs.
$script:Logs = @()
function Write-TcnLog { param([string]$Level, [string]$Message) $script:Logs += ('{0} {1}' -f $Level, $Message) }
function New-TcnError { param([int]$Status, [string]$Code, [string]$Message) return (New-Object Exception ('{0} {1} {2}' -f $Status, $Code, $Message)) }
$script:Busy = $false
function Test-TcnAppsBusy { return $script:Busy }
$script:Store = $null
$script:StoreError = $false
function Get-AppxPackage {
    [CmdletBinding()] param([switch]$AllUsers, [string]$Name)
    if ($script:StoreError) { throw 'store broken' }
    return $script:Store
}
$script:AppsJson = ''
$script:Writes = 0
function Set-FakeApps { param([object[]]$List) $script:AppsJson = ConvertTo-Json -InputObject @{ env = @{}; apps = @($List | Sort-Object -Property name) } -Depth 6 }
function Invoke-TcnSunshine {
    param([string]$Method, [string]$Path, $Body)
    $data = $script:AppsJson | ConvertFrom-Json
    if ($Method -eq 'GET') { return @{ Status = 200; Data = $data } }
    $script:Writes++
    $list = @($data.apps)
    if ($Method -eq 'DELETE') {
        $n = [int]$Path.Split('/')[-1]
        $keep = @(); for ($i = 0; $i -lt $list.Count; $i++) { if ($i -ne $n) { $keep += $list[$i] } }
        Set-FakeApps $keep
    } else {
        # Through JSON with the agent's real depth, as on the wire.
        $new = (ConvertTo-Json -InputObject $Body -Compress -Depth 4) | ConvertFrom-Json
        $n = [int]$new.index
        $new.PSObject.Properties.Remove('index')
        if ($n -lt 0) { $list += $new } else { $list[$n] = $new }
        Set-FakeApps $list
    }
    return @{ Status = 200; Data = ('{"status":true}' | ConvertFrom-Json) }
}
function Get-FakeApp { param([string]$Name) return (($script:AppsJson | ConvertFrom-Json).apps | Where-Object { $_.name -eq $Name } | Select-Object -First 1) }
function Get-FakeNames { return (@(($script:AppsJson | ConvertFrom-Json).apps | ForEach-Object { $_.name }) -join ',') }
function Get-Action { param($Results, [string]$Id) return ($Results | Where-Object { $_.id -eq $Id }).action }

$tmp = Join-Path ([IO.Path]::GetTempPath()) ('tcn-apps-test-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $tmp
$script:Utf8NoBom = New-Object Text.UTF8Encoding($false)
$script:AppStateFile = Join-Path $tmp 'sunshine-apps.json'
$script:AppImageDir = Join-Path $tmp 'app-images'
$script:AppPaths = $null
$script:AppExclude = @()
$script:AppXboxMode = $false
$script:XboxModeExe = Join-Path $tmp 'bin dir\TcnXboxMode.exe'

try {
    Check 'all app functions found in agent.ps1' ($defs.Count -eq $wanted.Count) ('found {0} of {1}' -f $defs.Count, $wanted.Count)
    $compiled = $true
    try { if (-not ('TcnNative.Icons' -as [type])) { Add-Type -TypeDefinition $TcnNativeSource -ReferencedAssemblies 'System', 'System.Core' } } catch { $compiled = $false; $why = $_.Exception.Message }
    Check 'native helpers compile' $compiled $why

    # Only what this test installs may be found, whatever the PC has.
    $bin = Join-Path $tmp 'Program Files (x86)'
    $null = New-Item -ItemType Directory -Path $bin
    foreach ($d in $script:AppCatalog) {
        $d.PerUser = $null
        if ($d.Kind -ne 'store') { $d.Paths = @((Join-Path $bin ([IO.Path]::GetFileName($d.Paths[0])))) }
    }
    $real = Join-Path $env:SystemRoot 'System32\notepad.exe'
    Copy-Item -LiteralPath $real -Destination (Join-Path $bin 'Playnite.FullscreenApp.exe')
    Copy-Item -LiteralPath $real -Destination (Join-Path $bin 'EpicGamesLauncher.exe')
    $pkgDir = Join-Path $tmp 'xboxpkg'
    $null = New-Item -ItemType Directory -Path $pkgDir
    [IO.File]::WriteAllText((Join-Path $pkgDir 'AppxManifest.xml'), '<Package xmlns="urn:a" xmlns:uap="urn:b"><Applications><Application Id="Microsoft.Xbox.App" Executable="bin\XboxTest.exe"><uap:VisualElements Square150x150Logo="Assets\Logo.png"/></Application></Applications></Package>')
    $script:Store = [pscustomobject]@{ Name = 'Microsoft.GamingApp'; Version = '2.0.0.0'; PackageFamilyName = 'Microsoft.GamingApp_8wekyb3d8bbwe'; InstallLocation = $pkgDir }
    $desktop = [pscustomobject]@{ name = 'Desktop'; 'image-path' = 'desktop.png' }
    $steam = [pscustomobject]@{ name = 'Steam Big Picture'; cmd = 'steam://open/bigpicture'; 'auto-detach' = $true; 'wait-all' = $true; 'image-path' = 'steam.png'; 'prep-cmd' = @([pscustomobject]@{ do = ''; undo = 'steam://close/bigpicture' }) }
    Set-FakeApps @($desktop, $steam)
    $steamBefore = ConvertTo-TcnCanonical (Get-FakeApp 'Steam Big Picture')

    # Preview.
    $r = Invoke-TcnAppSync -Preview
    Check 'preview reports the additions' (((Get-Action $r 'xbox') -eq 'add') -and ((Get-Action $r 'epic') -eq 'add') -and ((Get-Action $r 'gog') -eq 'none'))
    Check 'preview writes nothing' (($script:Writes -eq 0) -and -not (Test-Path -LiteralPath $script:AppStateFile) -and -not (Test-Path -LiteralPath $script:AppImageDir))

    # First sync.
    $null = Invoke-TcnAppSync
    Check 'installed launchers are added, missing ones are not' ((Get-FakeNames) -eq 'Desktop,Epic Games Launcher,Playnite,Steam Big Picture,Xbox') (Get-FakeNames)
    Check 'Steam entry is untouched' ((ConvertTo-TcnCanonical (Get-FakeApp 'Steam Big Picture')) -ceq $steamBefore)
    $x = Get-FakeApp 'Xbox'
    Check 'Xbox starts detached, so explorer.exe cannot end the stream' ((-not $x.cmd) -and (@($x.detached)[0] -eq 'explorer.exe shell:AppsFolder\Microsoft.GamingApp_8wekyb3d8bbwe!Microsoft.Xbox.App')) (@($x.detached)[0])
    Check 'quitting Xbox closes its processes' (@($x.'prep-cmd')[0].undo -eq 'taskkill.exe /F /T /IM XboxPcApp.exe /IM XboxPcAppCE.exe /IM XboxPcAppFT.exe /IM XboxPcTray.exe /IM XboxTest.exe') (@($x.'prep-cmd')[0].undo)
    $e = Get-FakeApp 'Epic Games Launcher'
    Check 'launcher path with spaces is quoted' ((@($e.detached)[0] -like '"*Program Files (x86)*EpicGamesLauncher.exe"') -and -not $e.cmd) (@($e.detached)[0])
    $p = Get-FakeApp 'Playnite'
    Check 'Playnite is tracked' (($p.cmd -like '"*Playnite.FullscreenApp.exe"') -and $p.'wait-all' -and $p.'auto-detach' -and ($p.'working-dir' -eq $bin)) $p.cmd
    $img = [string]$p.'image-path'
    $png = [byte[]]@(); if ($img -and (Test-Path -LiteralPath $img)) { $png = [IO.File]::ReadAllBytes($img) }
    Check 'tile is a real PNG' (($png.Length -gt 1000) -and ($png[0] -eq 0x89) -and ($png[1] -eq 0x50)) ('{0} bytes; {1}' -f $png.Length, ($script:Logs -join ' | '))

    # Icon trimming: a logo on a plate, a round logo, an empty border.
    Add-Type -AssemblyName System.Drawing
    function New-TestIcon { param([bool]$Plate, [int]$From, [int]$Size)
        $b = New-Object Drawing.Bitmap(256, 256); $g = [Drawing.Graphics]::FromImage($b)
        if ($Plate) { $g.FillRectangle((New-Object Drawing.SolidBrush([Drawing.Color]::FromArgb(8, 8, 8))), 8, 8, 240, 240) }
        $g.FillEllipse([Drawing.Brushes]::Lime, $From, $From, $Size, $Size); $g.Dispose(); return $b }
    $a = Get-TcnIconArea (New-TestIcon $true 64 128)
    Check 'logo on a plate: plate colour found, logo measured' ($a.Plate -and ($a.Plate.R -eq 8) -and ([Math]::Abs($a.Size - 0.5) -lt 0.03) -and ([Math]::Abs($a.X - 0.25) -lt 0.03)) ('size {0} x {1} plate {2}' -f $a.Size, $a.X, $a.Plate)
    $a = Get-TcnIconArea (New-TestIcon $false 64 128)
    Check 'round logo with empty border: trimmed, no plate' ((-not $a.Plate) -and ([Math]::Abs($a.Size - 0.5) -lt 0.03)) ('size {0} plate {1}' -f $a.Size, $a.Plate)
    $a = Get-TcnIconArea (New-Object Drawing.Bitmap(64, 64))
    Check 'empty icon is left as it is' (($a.Size -eq 1) -and (-not $a.Plate))

    # Xbox mode: the same tile is updated in place to start the helper.
    $script:AppXboxMode = $true
    $r = Invoke-TcnAppSync
    $x = Get-FakeApp 'Xbox'
    Check 'Xbox tile switches to Xbox mode' (((Get-Action $r 'xbox') -eq 'update') -and (@($x.detached)[0] -eq ('"{0}" on' -f $script:XboxModeExe))) (($script:Logs -join ' | ') + (@($x.detached)[0]))
    $undo = @($x.'prep-cmd' | ForEach-Object { $_.undo })
    Check 'quitting leaves Xbox mode first, then closes the app' (($undo.Count -eq 2) -and ($undo[1] -eq ('"{0}" off' -f $script:XboxModeExe)) -and ($undo[0] -like 'taskkill.exe*')) ($undo -join ' ; ')
    $exeOk = (Test-Path -LiteralPath $script:XboxModeExe) -and ((Get-Item -LiteralPath $script:XboxModeExe).VersionInfo.FileVersion -eq $script:XboxModeVersion)
    Check 'Xbox mode helper is built' $exeOk
    if ($exeOk) {
        # Never 'on' here: it would switch this PC. No argument does nothing.
        $proc = Start-Process -FilePath $script:XboxModeExe -PassThru -Wait
        Check 'helper without an argument changes nothing' ($proc.ExitCode -eq 2) $proc.ExitCode
        $stamp = (Get-Item -LiteralPath $script:XboxModeExe).LastWriteTimeUtc
        $null = Install-TcnXboxModeHelper
        Check 'current helper is not rebuilt' ($stamp -eq (Get-Item -LiteralPath $script:XboxModeExe).LastWriteTimeUtc)
    }

    # Idempotent.
    $script:Writes = 0
    $before = $script:AppsJson
    $null = Invoke-TcnAppSync
    Check 'second sync changes nothing' (($script:Writes -eq 0) -and ($script:AppsJson -ceq $before)) ('{0} writes' -f $script:Writes)

    # An entry the admin edited belongs to the admin.
    $list = @(($script:AppsJson | ConvertFrom-Json).apps)
    ($list | Where-Object { $_.name -eq 'Playnite' }).cmd = 'D:\mine\Playnite.FullscreenApp.exe'
    Set-FakeApps $list
    $script:Writes = 0
    $null = Invoke-TcnAppSync
    Check 'edited entry is kept' (($script:Writes -eq 0) -and ((Get-FakeApp 'Playnite').cmd -eq 'D:\mine\Playnite.FullscreenApp.exe'))

    # An entry the admin deleted stays deleted.
    Set-FakeApps @(($script:AppsJson | ConvertFrom-Json).apps | Where-Object { $_.name -ne 'Xbox' })
    $null = Invoke-TcnAppSync
    Check 'deleted entry is not added again' (-not (Get-FakeApp 'Xbox'))

    # Store not readable: nothing changes. Uninstalled: our entry goes, edited ones stay.
    $script:StoreError = $true
    Check 'unreadable Store changes nothing' ((Get-Action (Invoke-TcnAppSync) 'xbox') -eq 'none')
    $script:StoreError = $false
    Remove-Item -LiteralPath (Join-Path $bin 'EpicGamesLauncher.exe'), (Join-Path $bin 'Playnite.FullscreenApp.exe')
    $null = Invoke-TcnAppSync
    Check 'uninstalled launcher is removed, edited and foreign entries stay' ((Get-FakeNames) -eq 'Desktop,Playnite,Steam Big Picture') (Get-FakeNames)

    # No duplicates of entries that were there first; single games are not launchers.
    Remove-Item -LiteralPath $script:AppStateFile
    Copy-Item -LiteralPath $real -Destination (Join-Path $bin 'EpicGamesLauncher.exe')
    Set-FakeApps @($desktop, [pscustomobject]@{ name = 'My Xbox tile'; detached = @('explorer.exe shell:AppsFolder\Microsoft.GamingApp_8wekyb3d8bbwe!Microsoft.Xbox.App') },
        [pscustomobject]@{ name = 'Some game'; cmd = 'com.epicgames.launcher://apps/abc?action=launch&silent=true' })
    $null = Invoke-TcnAppSync
    Check 'own Xbox entry gets no duplicate, an Epic game does not hide the launcher' ((Get-FakeNames) -eq 'Desktop,Epic Games Launcher,My Xbox tile,Some game') (Get-FakeNames)

    # Definition changed (new path): updated in place. Excluded: removed.
    $epic = $script:AppCatalog | Where-Object { $_.Id -eq 'epic' }
    $moved = Join-Path $tmp 'EpicGamesLauncher.exe'
    Copy-Item -LiteralPath $real -Destination $moved
    $epic.Paths = @($moved)
    $r = Invoke-TcnAppSync
    Check 'changed path updates the entry' (((Get-Action $r 'epic') -eq 'update') -and (@((Get-FakeApp 'Epic Games Launcher').detached)[0] -eq ('"' + $moved + '"')))
    $script:AppExclude = @('epic')
    $null = Invoke-TcnAppSync
    Check 'excluded launcher is removed' (-not (Get-FakeApp 'Epic Games Launcher'))
    $script:AppExclude = @()

    # An empty app list is valid; never change it while somebody plays.
    Set-FakeApps @()
    $script:Busy = $true
    $script:Writes = 0
    $threw = $false
    try { $null = Invoke-TcnAppSync } catch { $threw = $_.Exception.Message -like '*SUNSHINE_BUSY*' }
    Check 'refuses while somebody is playing' ($threw -and $script:Writes -eq 0)
    $script:AppSyncAttempts = 0
    $script:AppSyncAt = (Get-Date).AddSeconds(-1)
    Update-TcnAppsWhenIdle
    Check 'background sync waits while somebody is playing' (($script:Writes -eq 0) -and ($script:AppSyncAttempts -eq 0) -and $script:AppSyncAt)
    $script:Busy = $false
    $script:AppSyncAt = (Get-Date).AddSeconds(-1)
    Update-TcnAppsWhenIdle
    Check 'background sync runs once when idle, also on an empty list' ((Get-FakeApp 'Epic Games Launcher') -and (-not $script:AppSyncAt)) ($script:Logs[-1])
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ('{0} failed' -f $failed)
exit $failed
