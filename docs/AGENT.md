# Windows host agent (Phase 4)

Files in `agent/`, installed to `C:\ProgramData\TcnicalAgent` on each gaming PC:

| File | Purpose |
|------|---------|
| `agent.ps1` | The agent: HMAC-signed HTTP listener on TCP 47800, run as SYSTEM by the scheduled task `\tcnical\TcnicalAgent`. Also `-Mode SelfTest`, `ConfigureAdminAutoLogon`, `ClearAutoLogon`, `ProtectConfig`, `SyncApps`, `PreviewApps`. |
| `agent.config.example.json` | Template with `YOUR_*` placeholders. The installer turns it into `agent.config.json` and encrypts every secret with DPAPI (`dpapi:...`, LocalMachine scope). |
| `users.example.json` | Shape of `users.json`, which the agent writes itself: one entry per player account it created, with its generated password (DPAPI). |
| `setup-firewall.ps1` | Windows Defender Firewall lock-down and persistent peer-pool routes (NETWORK.md 3.4, 5.6). |
| `install-agent.ps1` | Unattended installer, verification and `-Uninstall`. |

Everything is Windows PowerShell 5.1 compatible and pure ASCII. Nothing in
these scripts contacts OPNsense or any other machine; the portal calls the
agent, never the other way round.

## Authentication: HMAC, not a bearer token

Every request carries `X-Tcnical-Timestamp`, `X-Tcnical-Nonce` and
`X-Tcnical-Signature = hex(HMAC-SHA256(secret, METHOD\nPATH\nTIMESTAMP\nNONCE\nhex(SHA256(body))))`,
exactly as `server/src/adapters/agent.js` sends them. The agent also rejects:

- source addresses other than `allowedRemoteAddresses` (the portal) and loopback (403)
- clock skew over `clockSkewSeconds` (60 s) and reused nonces (401)
- bodies over 16 KB (413)

A static bearer token was considered and rejected: the agent port is plain
HTTP on the VLAN, so a bearer token would cross the wire in clear text and
could be replayed by anyone who sees one request. With HMAC the secret never
leaves the portal and each signature is valid once, for one method, path and
body. The secret is `AGENT_SHARED_SECRET` or the PC's own token from
Admin > PC Fleet > Rotate token.

`server/test/agent-contract.test.js` keeps the two sides in step: same
routes, documented fields, and HMAC test vectors that `agent.ps1 -Mode
SelfTest` re-checks on the PC.

## Accounts and session switching

| Account | Role |
|---------|------|
| `ptadmin` (configurable) | Local administrator and "parking" account. Winlogon auto-logs it on (`AutoAdminLogon`, `ForceAutoLogon`; password in the LSA secret `DefaultPassword`, never in the registry) and `\tcnical\TcnicalLockAdmin` locks it 3 s later. Idle PCs therefore show the lock screen. `ForceAutoLogon` would unlock that lock straight away, so the agent clears it before locking the parking session and sets it again before every console logoff (agent 1.1.3; older agents re-locked every 10 s for 3 minutes after boot and teardown, then left the session unlocked). |
| players (`alex`, ...) | Standard local users (group `Users` only) created on first launch with the display name chosen in the portal. Random 24-character password generated and kept by the agent; the portal never sends or sees passwords. Disabled between sessions (`session.disableUsersBetweenSessions`). |

`/session/prepare` (portal timeout 30 s):

1. Validate `username` (`^[a-z][a-z0-9]{0,19}$`, not reserved, not an
   administrator, not an existing account the agent did not create).
2. Create the account (`New-LocalUser -FullName displayName`, `Users` group)
   or refresh it (display name, password, enable).
3. Point auto-logon at the player, log the console session off. Winlogon
   signs the player in on the console, which Sunshine streams.
4. Wait up to `switchWaitSeconds` (20 s) for the player's session, then point
   auto-logon back at `ptadmin`. First sign-ins can take longer (profile
   creation); the agent finishes step 4 in the background and the response
   says `switched: false`.

Refusals: `CONSOLE_BUSY` (someone not managed by the agent is signed in
locally), `CONSOLE_NOT_READY` (nobody signed in and no disconnected
`ptadmin` session to reattach; restart the PC once), `USERNAME_TAKEN`,
`USER_IS_ADMIN`, `ADMIN_NOT_CONFIGURED`.

`/session/teardown` points auto-logon at `ptadmin`, logs off every session of
the player, disables the account and makes sure the returning `ptadmin`
session gets locked (logon task, with the agent as a fallback for two
minutes). Unknown users are ignored (`managed: false`), so the agent never
logs off accounts it does not own.

## Input profiles (agent 1.1)

Part of [tablet & handheld mode](TABLET_HANDHELD.md). `GET /health` reports
`capabilities: ["input-profile"]` (1.2 adds `"tablet-mode"`); agent 1.0 reports none, and the portal
keeps working with it unchanged.

`/session/prepare` accepts an optional `inputProfile` (`standard` or
`tablet`). The portal sends it only when `HOST_TOUCH_HELPERS=true` and the
player started the session from a device in the tablet profile. For `tablet`
the agent writes, in the player's own hive
(`HKU\<SID>\Software\Microsoft\TabletTip\1.7`):

| Value | Data | Effect |
|-------|------|--------|
| `EnableDesktopModeAutoInvoke` | DWORD 1 | touch keyboard opens when a text field gets focus, even without tablet posture |
| `TipbandDesiredVisibility` | DWORD 1 | keyboard button on the taskbar |
| `TouchKeyboardTapInvoke` | DWORD 2 | Windows 11 *Show the touch keyboard: Always* (agent 1.2.1). The default, *when no keyboard attached*, never fires on a gaming PC with a USB keyboard plugged in; Windows 10 ignores the value |

`standard` removes these values again. Nothing machine-wide changes.

The hive is only loaded while the player is signed in, so a fresh account is
handled on the agent's tick: the profile waits as pending for up to
10 minutes and is applied as soon as the hive appears. The response says
which: `inputProfile: { requested, applied, deferred, error }`. A failure
never fails the session; Moonlight and the stream are unaffected either way.
Teardown drops any pending profile; the player account is disabled anyway.

## Forced tablet mode (agent 1.2)

`GET /health` adds the capability `tablet-mode`. `/session/prepare` accepts
`tabletMode: true` when the player turned on *Force Windows tablet mode on
the gaming PC* (account preference, or per session); the portal sends it
only with `HOST_TOUCH_HELPERS=true` and never sends `false`.

| Windows | Per player (`HKU\<SID>`) | Machine (`HKLM`) |
|---------|---------------------------|------------------|
| 10 (build < 22000) | `...\ImmersiveShell` `TabletMode=1`, `SignInMode=1` (tablet mode at sign-in) + touch keyboard values | `PriorityControl\ConvertibleSlateMode=0` |
| 11 (build 22000+) | `...\Explorer\Advanced` `ExpandableTaskbar=1` (touch-optimised taskbar), `AutoCheckSelect=1` (item check boxes) + touch keyboard values | `PriorityControl\ConvertibleSlateMode=0` (slate posture) |

Windows 11 has **no Tablet Mode**. It shows its tablet posture (collapsed
taskbar, touch spacing) only on touch-capable convertibles, so on a desktop
PC such as PC1 the slate value changes nothing visible and the player gets
the touch settings only. The response carries this as `warnings` (it also
names a desktop chassis). Windows 10 `SignInMode` takes effect at sign-in;
the values are written before the console switch where possible.

Order and safety:

- The slate value is written **before** the console switches to the player,
  so the player's shell starts with it. The original value (or "absent") is
  saved once in `C:\ProgramData\TcnicalAgent\tablet-mode.state.json`.
- Per-player values follow the input-profile rules: written when the hive is
  loaded, otherwise pending for up to 10 minutes and applied on the tick;
  they are written after the input profile so `standard` cannot undo them.
- Teardown removes the per-player values while the player is still signed
  in, then restores the saved slate value and deletes the state file. A
  prepare without `tabletMode`, and agent start-up with no managed player on
  the console, also restore a value left by a crash or reboot.
- Nothing here throws: a missing key or access error is reported in the
  response (`error`, `slateMode.error`) and the session goes ahead.

`users.json` records `tabletMode` per player so teardown knows what to undo
after an agent restart. Tests: `agent\tests\tablet-mode.tests.ps1` (any
Windows PC, no admin; uses a throw-away `HKCU` key, never the real one).

## Virtual display (agent 1.5)

`GET /health` adds the capability `virtual-display` when
`install-virtual-display.ps1` has been run. `/session/prepare` accepts
`virtualDisplay: { modes: [{ width, height, refreshHz }] }` and turns on an HDR
capable virtual monitor with those modes; teardown turns it off. Setup, limits
and rollback: [VIRTUAL_DISPLAY.md](VIRTUAL_DISPLAY.md).

## HDR/SDR colour profiles (agent 1.6)

`GET /health` adds the capability `color-profile` and `display: { hdrCapable,
outputs[] }`, read from every monitor's EDID (HDR = PQ in the CTA-861 HDR
static metadata block; wide gamut alone is not HDR). `/session/prepare`
accepts `colorProfile` and answers whether the session can stream HDR. It never
switches HDR: Sunshine follows the Moonlight client. `-Mode SelfTest` prints
each display. Tests: `agent\tests\color-profile.tests.ps1` (any Windows PC, no
admin, synthetic EDIDs). Details: [HDR_COLOR_PROFILES.md](HDR_COLOR_PROFILES.md).

## Sunshine

The agent calls Sunshine on `https://localhost:47990` with Basic auth,
TLS 1.2 + 1.3 (`[Net.ServicePointManager]::SecurityProtocol`). The
self-signed certificate is accepted only on loopback, or pinned with
`sunshine.certSha256`.

- `/sunshine/pair`: on Sunshine 2026.x, waits up to 10 s for Moonlight's
  request to appear in `GET /api/pin`, picks the one from the session's
  `peerAddress` (or `pairingId`), and posts `POST /api/pin {pairing_id, pin,
  name}`. Older Sunshine (no `GET /api/pin`): `POST /api/pin {pin, name}`.
  Then finds the new client's uuid in `/api/clients/list`. Refusal: HTTP 400
  `PIN_REJECTED`; nothing from this session waiting: 409
  `NO_PENDING_PAIRING`; Moonlight did not finish the handshake within 30 s
  (Sunshine answers `POST /api/pin` only then): 409 `PAIRING_TIMEOUT`. The
  portal shows these and does not try its direct fallback. Without the `pairing_id`, Sunshine 2026.x refuses the
  PIN and Moonlight's request stays pending, so a retry from the same device
  fails with "A pairing session with this uniqueid already exists".
- Every state-changing Sunshine call sends `X-CSRF-Token` from
  `GET /api/csrf-token` (Sunshine 2026.x; skipped when the endpoint is 404).
- `/sunshine/unpair`: `session-client` removes the session's client (by uuid,
  else by name) and, with `removeStaleClients`, any other leftover
  `tcnical-*` client. `all` calls `/api/clients/unpair-all`. Your own
  non-`tcnical-` Moonlight clients are kept in `session-client` mode.
  `client` (agent 1.3, co-op) removes only the named client and never
  sweeps, because the session owner is still streaming.
- `/health` reports `sunshine.maxClients`, read from `channels` in
  `sunshine.conf` next to `sunshine.exe` (or the `sunshine.configPath`
  setting), default 1, re-read every 5 minutes. Co-op needs 2 or more
  ([COOP.md](COOP.md)).
- `/sunshine/close-app`: `POST /api/apps/close`.
- Sunshine unreachable or wrong credentials: HTTP 502 (`SUNSHINE_UNREACHABLE`,
  `SUNSHINE_AUTH_FAILED`), so the portal falls back to calling Sunshine
  directly when `SUNSHINE_REVOKE_VIA=agent-then-direct`.

## Sunshine apps (agent 1.4)

Moonlight shows one tile per entry in Sunshine's app list. A fresh Sunshine has
*Desktop* and *Steam Big Picture*; the agent adds the launchers it finds on the
PC, through Sunshine's own API (`GET`/`POST`/`DELETE /api/apps`).

| Tile | Id | Found at | Started |
|------|----|----------|---------|
| Xbox | `xbox` | Store package `Microsoft.GamingApp` | detached |
| Playnite | `playnite` | `Playnite` in Program Files or `C:\` (fullscreen mode) | tracked |
| RetroArch | `retroarch` | `C:\RetroArch-Win64`, `C:\RetroArch` or Program Files | tracked |
| Epic Games Launcher | `epic` | Program Files | detached |
| GOG Galaxy | `gog` | Program Files | detached |
| EA app | `ea` | Program Files | detached |
| Ubisoft Connect | `ubisoft` | Program Files | detached |

**Tracked** works like Steam Big Picture: closing the program ends the stream,
and quitting in Moonlight closes the program. **Detached** is for programs that
hand over to a running copy, restart after an update or hide in the tray.
Sunshine would take that for "closed" and end the stream. Xbox needs it because
Windows starts Store apps outside Sunshine's control. Closing a detached
launcher leaves the desktop on screen; quitting in Moonlight closes the launcher
(`taskkill`) and the games it started itself. Games from the Xbox app are started
by Windows and keep running until the player disconnects and is signed out.

### Xbox mode

The Xbox tile opens Windows 11's **Xbox mode** (the full screen experience,
controller first), as Steam's tile opens Big Picture. Quitting in Moonlight
returns to the desktop and closes the app.

Windows enters Xbox mode only for a player who has a home app, so the tile starts
a small helper, `C:\Program Files\TcnicalPlay\TcnXboxMode.exe`. The agent builds it
on the PC from source in `agent.ps1`. Running as the player, it sets these values in
`HKCU\Software\Microsoft\Windows\CurrentVersion\GamingConfiguration`:

| Value | Data | Effect |
|-------|------|--------|
| `GamingHomeApp` | the Xbox app | what *Settings > Gaming > Xbox mode* needs; another home app chosen by the player is kept |
| `SystemDialogResults\EnterGamingPostureConfirmation_NoReboot` | 1 | no question when entering |
| `SystemDialogResults\ExitGamingPostureConfirmation`, `..._Minimal` | 1 | no question when leaving |

Then it calls `SetGamingFullScreenExperience` (`gamingexperience.h`). If Windows has
no Xbox mode or refuses, the normal Xbox app opens instead. The registry values are
not documented by Microsoft, so a Windows update may change them. What happened is in
the player's `%LOCALAPPDATA%\TcnicalPlay\xbox-mode.log`. `"xboxMode": false` goes back
to the normal app.

### Provisioning

When it runs: in `install-agent.ps1`, and once after each agent start as soon as
nobody is playing. Saving an app resets Sunshine's running app, so the agent
never does it while a player is signed in or a stream is open.

What it leaves alone:

- *Desktop*, *Steam Big Picture* and every entry you made. If one of yours already
  starts the same launcher or has its name, no second one is added.
- An entry you edited in Sunshine: it is yours from then on.
- An entry you deleted: it is not added again. To get it back, remove its id from
  `C:\ProgramData\TcnicalAgent\sunshine-apps.json` and run `SyncApps`.

Its own untouched entries follow the PC: updated when the path changes, removed
when the launcher is uninstalled. Tiles show the program's own icon, trimmed
and made on the PC in `app-images\`.

Settings in `agent.config.json` (kept when the installer runs again):

```json
"apps": { "enabled": true, "xboxMode": true, "exclude": ["ubisoft"], "paths": { "playnite": "D:\\Playnite\\Playnite.FullscreenApp.exe" } }
```

`-SkipApps` on the installer sets `enabled` to `false`. `-Uninstall` leaves the
entries in Sunshine.

```powershell
& C:\ProgramData\TcnicalAgent\agent.ps1 -Mode PreviewApps   # shows the plan, changes nothing
& C:\ProgramData\TcnicalAgent\agent.ps1 -Mode SyncApps      # applies it; refused while somebody plays
```

Good to know:

- **Install launchers for all users.** Every player has their own Windows
  account. Playnite's installer defaults to the current user's profile, which
  other players cannot open: choose `C:\Program Files\Playnite`. `PreviewApps`
  says so when it finds such a copy.
- Each player signs in to Xbox, Epic and the others once, in their own account.
- Players are standard users. A launcher that wants to update itself may ask for
  an administrator; update it from `ptadmin`.

Tests: `agent\tests\sunshine-apps.tests.ps1` (any Windows PC, no admin, Sunshine
is a stub).

## Power

`/power/shutdown` and `/power/restart` schedule the action inside the agent,
show a notice in every session (`msg.exe`, Pro/Enterprise), and run
`Stop-Computer -Force` / `Restart-Computer -Force` when the delay ends.
`/power/cancel` clears it. `GET /health` reports the pending action as
`pendingShutdown: { action, scheduledAt }` (or `null`).

## Firewall (`setup-firewall.ps1`)

All rules sit in the group `tcnical Play`, profile Any. Windows Firewall
block rules win over allow rules, so the blocks are written as "everyone
except": this also neutralises Sunshine's own allow-from-anywhere rules.

| Traffic | From | Result |
|---------|------|--------|
| TCP 47800 (agent) | portal | allow |
| TCP 47990 (Sunshine API) | portal | allow (direct revoke fallback; `-NoBackendSunshineApi` closes it) |
| TCP 47984, 47989, 48010 / UDP 47998-48000, 48002, 48010 | peer pool .100-.250 | allow |
| same stream ports, ICMPv4 echo | trusted local networks (`-LocalClientCidrs`, off by default) | allow |
| any other port | trusted local networks | block |
| agent / API ports | anyone else | block |
| stream ports | anyone else | block |
| any other port | peer pool or portal | block |
| anything | other private, CGNAT and link-local hosts (other PCs .2-.99, other subnets) | block in and out |
| TCP/UDP | IPv6 link-local / ULA | block in and out (DHCPv6, DNS kept) |
| outbound multicast | this PC | block (`-AllowMulticast` to keep) |

It also adds nine persistent routes (`.100/30` ... `.250/32`) via
`10.10.50.1`, and sets every profile to enabled with default inbound Block.
`-ExtraOutboundHosts` lets the PC reach an internal DNS server that is not
the gateway. `-Remove` undoes everything.

### Moonlight without WireGuard (`-LocalClientCidrs`)

By default only WireGuard peers can stream. To let devices on trusted local
networks (for example Home `10.0.20.0/24` and OOB `10.0.0.0/24`) stream
directly, name the networks once:

```powershell
& C:\ProgramData\TcnicalAgent\setup-firewall.ps1 -BackendIp 10.0.40.25 `
    -LocalClientCidrs 10.0.20.0/24, 10.0.0.0/24
```

- Those networks get the Moonlight stream ports and ping, and are left out of
  *Block inbound from other internal hosts*. Every other port, including the
  agent (47800), the Sunshine API and web UI (47990), RDP and SMB, stays
  blocked. Outbound connections from the PC to them stay blocked (replies to
  their streams are allowed).
- Networks that overlap the gaming subnet or contain the portal are refused.
- Later runs keep the networks when `-LocalClientCidrs` is not given (the
  script prints "kept from previous run"), so `install-agent.ps1` re-runs
  keep them too. `-NoLocalClients` removes them.
- **Not tied to bookings.** The portal grants and revokes access by
  WireGuard peer; a device on a trusted network is not. Any device there that
  is paired in Sunshine can stream whenever the PC is on. With
  `SUNSHINE_UNPAIR_MODE=session-client` such a pairing survives sessions
  (`all` would remove it at every session end).
- The portal's PIN flow pairs the session's WireGuard address only. Pair a
  local device once on the PC itself (Sunshine web UI at
  `https://localhost:47990`, PIN tab) or from an admin shell.
- The network firewall must also pass the networks to the PC (OPNsense: pass
  rule on the Home / OOB interface to the PC address).

## Optional: admin WinRM (`enable-admin-winrm.ps1`)

The portal never needs WinRM. For automation from one management host
(for example pywinrm on an ops VM), `enable-admin-winrm.ps1` opens TCP 5985
to the hosts you name and to nobody else:

- WinRM service plus HTTP listener; `Auth/Basic` and `AllowUnencrypted` stay
  **off**, so clients must use NTLM or Kerberos with message encryption
  (pywinrm: `transport="ntlm"`; its default `plaintext` is refused).
- Windows' built-in *Windows Remote Management (HTTP-In)* rules are turned
  off; one rule, *tcnical Play - WinRM from management hosts* (group
  *tcnical Play admin*), allows 5985 from `-ManagementHost` only.
- Those hosts are cut out of *tcnical Play - Block inbound from other
  internal hosts*. Block rules beat allow rules, so without this the allow
  rule never matches. Every other address stays blocked.
- The portal address (`allowedRemoteAddresses`) is refused.

The previous state is saved to
`C:\ProgramData\TcnicalAgent\admin-winrm.state.json`, and `-Remove` restores
it. Re-running `setup-firewall.ps1` or `install-agent.ps1` keeps the
exception: `setup-firewall.ps1` reads the hosts from the enabled allow rule
and leaves them out of the block rule it rebuilds (it prints "Keeping admin
WinRM exception ..."; hosts inside the gaming subnet are never exempted).
`-Remove` also works after such a re-run: it blocks the hosts again. The
network firewall must also pass the host to TCP 5985 (OPNsense: one pass
rule, source host /32 to the PC /32, port 5985).

Pull and run it on the PC, in an elevated Windows PowerShell. Replace
`COMMIT` with the commit to trust (the repository is public). Compare the
printed hash with the one for that commit before running:

```powershell
[Net.ServicePointManager]::SecurityProtocol = 'Tls12'
$f = Join-Path $env:TEMP 'enable-admin-winrm.ps1'
Invoke-WebRequest -UseBasicParsing -OutFile $f `
    -Uri 'https://raw.githubusercontent.com/UncleLead-TCnical/tcnical-play/COMMIT/agent/enable-admin-winrm.ps1'
(Get-FileHash $f -Algorithm SHA256).Hash
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $f -ManagementHost 10.0.40.30
```

Undo: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File $f -Remove`.

## Install, verify, uninstall

Run on the PC in an elevated 64-bit Windows PowerShell, from the folder with
the four files (Phase 5's runbook has the full sequence):

```powershell
Set-ExecutionPolicy -Scope Process Bypass -Force
$admin = Read-Host 'ptadmin password' -AsSecureString
$sun   = Read-Host 'Sunshine password' -AsSecureString
$sec   = Read-Host 'Agent secret (AGENT_SHARED_SECRET)' -AsSecureString
.\install-agent.ps1 -BackendIp YOUR_BACKEND_SERVER_IP -AgentSecret $sec `
    -SunshineUsername YOUR_SUNSHINE_USERNAME -SunshinePassword $sun -AdminPassword $admin
Restart-Computer
```

Verification after the restart:

```powershell
& 'C:\ProgramData\TcnicalAgent\agent.ps1' -Mode SelfTest   # every line PASS
Get-ScheduledTask -TaskPath \tcnical\ | Format-Table TaskName, State
Get-Content C:\ProgramData\TcnicalAgent\logs\agent.log -Tail 20
```

From the portal server (`401` proves the port is reachable and signing is enforced):

```bash
curl -s http://10.10.50.10:47800/health   # {"ok":false,"error":"MISSING_SIGNATURE",...}
```

Then Admin > PC Fleet > Check in the portal shows the agent online.

Uninstall: `.\install-agent.ps1 -Uninstall [-RemovePlayerAccounts] [-KeepData]`.
