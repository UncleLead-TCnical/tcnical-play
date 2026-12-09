# Windows host agent (Phase 4)

Files in `agent/`, installed to `C:\ProgramData\TcnicalAgent` on each gaming PC:

| File | Purpose |
|------|---------|
| `agent.ps1` | The agent: HMAC-signed HTTP listener on TCP 47800, run as SYSTEM by the scheduled task `\tcnical\TcnicalAgent`. Also `-Mode SelfTest`, `ConfigureAdminAutoLogon`, `ClearAutoLogon`, `ProtectConfig`. |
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
| `ptadmin` (configurable) | Local administrator and "parking" account. Winlogon auto-logs it on (`AutoAdminLogon`, `ForceAutoLogon`; password in the LSA secret `DefaultPassword`, never in the registry) and `\tcnical\TcnicalLockAdmin` locks it 3 s later. Idle PCs therefore show the lock screen. |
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
`capabilities: ["input-profile"]`; agent 1.0 reports none, and the portal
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
| `TouchKeyboardTapInvoke` | DWORD 2 | agent 1.2+, Windows 11 *Show the touch keyboard: Always*, so it also opens when the PC has a physical keyboard plugged in (0 never, 1 only when no keyboard is attached) |

`standard` removes these values again. Nothing machine-wide changes.

The hive is only loaded while the player is signed in, so a fresh account is
handled on the agent's tick: the profile waits as pending for up to
10 minutes and is applied as soon as the hive appears. The response says
which: `inputProfile: { requested, applied, deferred, error }`. A failure
never fails the session; Moonlight and the stream are unaffected either way.
Teardown drops any pending profile; the player account is disabled anyway.

## Keyboard on demand (agent 1.2)

`GET /health` adds the capability `"host-keyboard"`. `POST /session/keyboard
{ sessionId, username, keyboard }` opens or hides a keyboard on the player's
desktop, for a tablet with no keyboard:

| `keyboard` | What it toggles |
|------------|-----------------|
| `touch` (default) | the Windows touch keyboard (TabTip). Started if it is not running, otherwise shown or hidden through its `ITipInvocation` COM interface |
| `osk` | the classic On-Screen Keyboard (`osk.exe`), a normal window, handy with a pen: started, or closed if it is open |

The agent runs as SYSTEM in session 0, so it starts a short, fixed
PowerShell script in the player's own console session
(`TcnNative.Wts.RunAsSessionUser`: `WTSQueryUserToken` plus
`CreateProcessAsUser` on `winsta0\default`, `CREATE_NO_WINDOW`, so nothing
flashes on screen). Both keyboards are uiAccess programs, which Windows only
starts through `ShellExecute`, so the script uses `Start-Process`. Only the
validated keyboard name reaches the command line.

Checks: the player must be an account this agent manages (404
`USER_NOT_MANAGED`) and signed in on the console (409 `PLAYER_NOT_SIGNED_IN`).
A second request within 1.5 s is answered `skipped: true`, so a double tap
does not open and close the keyboard at once. A helper that fails exits
non-zero: 502 `HOST_KEYBOARD_FAILED`. The portal offers this only with
`HOST_TOUCH_HELPERS=true` and to the session's own player.

## Pen and touch

Moonlight sends a tablet's touch and pen to Sunshine, which injects them as
real Windows touch and pen input (pressure, tilt, hover) when its *native
pen/touch* setting is on (the default; `native_pen_touch` in
`sunshine.conf`). When it is off, they arrive as mouse input. `SelfTest`
reports the setting (`Sunshine native pen/touch`) and warns when it is
disabled. The agent never changes it.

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
- `/sunshine/close-app`: `POST /api/apps/close`.
- Sunshine unreachable or wrong credentials: HTTP 502 (`SUNSHINE_UNREACHABLE`,
  `SUNSHINE_AUTH_FAILED`), so the portal falls back to calling Sunshine
  directly when `SUNSHINE_REVOKE_VIA=agent-then-direct`.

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
