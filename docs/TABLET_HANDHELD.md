# Tablet & handheld mode

A second UI profile for the portal, for touch tablets (iPad, Android,
Windows 2-in-1) and handhelds with game controllers (Steam Deck, ROG Ally,
Legion Go, a phone with a clip-on pad). It makes the portal easy to use by
touch or controller. It does **not** change streaming: WireGuard,
Moonlight/Sunshine, booking rules and revocation work the same in both
profiles.

| Profile | What the player gets |
|---------|----------------------|
| `standard` | the desktop layout, unchanged |
| `tablet` | 48 px touch targets, 16 px inputs (no zoom-on-focus), bottom quick-action bar, controller navigation, optional touch keyboard on the gaming PC |

## Which profile a device uses

First match wins (`web/src/lib/uiProfile.js`, `resolveProfile`):

1. Server `TABLET_HANDHELD_MODE=off`: `standard` for everyone.
2. **This device**, chosen in *Display & controller* (stored in the
   browser's `localStorage`, key `tcnical.uiProfile`).
3. **Account default** (`users.ui_profile`), when not `auto`.
4. **Auto-detect**: a touch-first screen (`(pointer: coarse)` plus no hover or
   touch points) or a connected controller gives `tablet`.
5. Otherwise `standard`.

A laptop with a touch screen keeps `standard` (its primary pointer is the
mouse). A Windows 2-in-1 switches when the keyboard is detached and back when
it is reattached. Browsers only reveal a controller after its first button
press, so a handheld in desktop mode switches the moment you press a button.

The active profile is on `<html data-ui-profile="tablet|standard">`; all
tablet styles are scoped to it (`web/src/styles/theme.css`, end of file).

## Configuration

| Setting | Where | Default | Meaning |
|---------|-------|---------|---------|
| `TABLET_HANDHELD_MODE` | server `.env` | `auto` | `auto`: devices choose as above. `off`: everyone gets `standard`, controller navigation is off, session profiles are not recorded. |
| `HOST_TOUCH_HELPERS` | server `.env` | `false` | `true`: sessions started from a tablet-profile device ask the Windows agent (1.1+) to turn on the touch keyboard for that player. |
| `users.ui_profile` | *Display & controller*, `PUT /api/me/preferences` | `auto` | account default: `auto`, `standard` or `tablet` |
| `users.force_tablet_mode` | *Display & controller* > *Force Windows tablet mode on the gaming PC*, `PUT /api/me/preferences` | off | ask the Windows agent (1.2+) to force tablet mode for this user's sessions; shown only when `HOST_TOUCH_HELPERS=true`. A session start may override it (`forceTabletMode`); the value used is kept as `sessions.tablet_mode` |
| Device layout | *Display & controller* | Automatic | per browser override |
| Controller navigation | *Display & controller* | on | per browser (`tcnical.controllerNav`) |
| `pcs.host_os` | Admin > PC Fleet > advanced | `windows` | `linux` is accepted but refuses sessions (`HOST_OS_UNSUPPORTED`) |

**Backward compatibility.** Migration `003_tablet_handheld.sql` only adds
columns with defaults. With the defaults, the only visible change for a
mouse-and-keyboard user is a new *Display & controller* menu item. Agent 1.0
keeps working: the portal sends it the same `/session/prepare` body as
before unless `HOST_TOUCH_HELPERS=true`, and agent 1.0 ignores unknown fields
anyway. Clients that send no `clientProfile` (older portal builds, scripts)
get `inputProfile: null`.

## Touch

- Buttons, menu items, tabs, segmented controls and inputs are at least
  44 to 48 px tall; checkboxes are 22 px; dialog footer buttons stretch.
- `touch-action: manipulation` (no double-tap zoom delay) and
  `overscroll-behavior` contain (no pull-to-refresh while scrolling a list).
- **Quick-action bar** (`QuickActionBar.jsx`), fixed to the bottom and inside
  the safe area: Fleet, Book, Bookings, the live session, Keyboard (when a
  controller is connected) and Display. It is not rendered in `standard`.

## Controller

Standard-mapping pads (Xbox, PlayStation, most SDL pads) in Chromium, Edge,
Firefox and Safari:

| Button | Action |
|--------|--------|
| D-pad / left stick | move focus to the nearest control that way (repeats when held) |
| A / Cross | select |
| B / Circle | back: closes the open dialog or menu (sends Escape) |
| LB / RB | previous / next page in the main navigation |
| X / Square | open your live session |
| Y / Triangle | focus the first text field, which brings up the on-screen keyboard |
| Start / Menu | jump to the quick-action bar |

Focus stays inside the topmost open dialog or menu. Inside a text field,
left/right move the caret.

**The portal never competes with the game for the controller.** The navigator
(`web/src/lib/gamepad/navigator.js`) acts only while the portal tab is visible
**and** focused. When Moonlight or a game is in front, the browser is hidden
or blurred and the portal ignores the pad. Buttons still held when you come
back (for example the one that closed Moonlight) are ignored until released.
Any element with `data-gamepad-passthrough` also turns navigation off while it
has focus, ready for an in-page player. The gaming PC never sees portal input:
Moonlight sends the controller to Sunshine directly.

## Host side (Windows)

With `HOST_TOUCH_HELPERS=true` and agent 1.1, a session started from a
tablet-profile device turns on the Windows touch keyboard for that player
only (auto-open on text fields plus the taskbar button). See
[AGENT.md](AGENT.md#input-profiles-agent-11). The admin console shows what
each agent supports under `hostCapabilities`.

**Force Windows tablet mode** (agent 1.2, migration `004_force_tablet_mode.sql`)
is a separate, explicit switch in *Display & controller*, for stylus
tablets without a keyboard. It applies from the next session start and is
undone at teardown. Windows 10 gets real tablet mode; Windows 11 has none,
so it gets the slate posture (visible only on touch convertibles) plus the
touch keyboard, touch-optimised taskbar and item check boxes. The session
dialog shows *tablet mode forced*; the audit entry
`session.provision.agent_prepared` holds the agent's result and warnings.
Details: [AGENT.md](AGENT.md#forced-tablet-mode-agent-12).

Server side this goes through the host platform layer
(`server/src/platform/`):

| File | Role |
|------|------|
| `index.js` | the platform contract, `createPlatforms(config)`, `hostPlatformFor(platforms, pc)` |
| `windows.js` | sessions supported; forwards `inputProfile` and `tabletMode: true` only when `HOST_TOUCH_HELPERS=true` |
| `linux.js` | stub: refuses sessions with `HOST_OS_UNSUPPORTED` (503) before any peer, booking or account is created |
| `constants.js` | host OS list, input profiles, capability names |

`SessionService` asks the PC's platform whether sessions are supported and
which extra fields `/session/prepare` gets, so adding Linux means adding one
module and an agent, without changing the session flow.

## Verifying on Windows

1. **Portal, no host change.** Deploy the build. On a Windows laptop with a
   mouse, check that the layout is unchanged and that the user menu has
   *Display & controller*. On a Windows tablet or 2-in-1 with the keyboard
   detached (or with Edge DevTools device emulation), check that the
   quick-action bar appears and controls are larger.
2. **Override.** In *Display & controller*, set *This device* to *Standard*,
   then *Tablet & handheld*: the layout changes immediately and survives a
   reload. Set *Account default* on one device and check that another
   device set to *Automatic* follows it after sign-in.
3. **Controller.** Connect an Xbox or PlayStation pad over USB or Bluetooth
   and press a button. The dialog should show it as detected. Walk the fleet
   grid with the D-pad, open *Connect now* with A, close it with B, switch
   pages with LB/RB.
4. **Pass-through.** Start a session and open it in Moonlight. In the game,
   press A, B and the D-pad: nothing in the portal must change. Close
   Moonlight while holding A: the portal must not click anything.
5. **Session record.** Start a session from the tablet profile. The session
   (`GET /api/sessions/:id`) shows `inputProfile: "tablet"`, and the audit
   log entry `session.provisioning` includes it.
6. **Touch keyboard (optional, changes the gaming PC).** Upgrade the agent on
   the PC (elevated PowerShell, from the folder with the new `agent.ps1`):

   ```powershell
   Stop-ScheduledTask -TaskPath \tcnical\ -TaskName TcnicalAgent
   Copy-Item .\agent.ps1 C:\ProgramData\TcnicalAgent\agent.ps1 -Force
   Start-ScheduledTask -TaskPath \tcnical\ -TaskName TcnicalAgent
   & 'C:\ProgramData\TcnicalAgent\agent.ps1' -Mode SelfTest
   ```

   In the portal, *Check* the PC: `hostCapabilities` lists `input-profile`.
   Set `HOST_TOUCH_HELPERS=true` in the server `.env`, restart the service,
   and start a session from a tablet. The audit entry
   `session.provision.agent_prepared` shows `inputProfile.applied: true`, or
   `deferred: true` on a first sign-in (then applied within a tick). On the
   PC, as the player:

   ```powershell
   Get-ItemProperty 'HKCU:\Software\Microsoft\TabletTip\1.7' |
       Select-Object EnableDesktopModeAutoInvoke, TipbandDesiredVisibility, TouchKeyboardTapInvoke   # 1, 1, 2
   ```

   Tapping a text field in the stream opens the touch keyboard. A session
   from a `standard` device removes the three values again.

   **Rollback:** set `HOST_TOUCH_HELPERS=false` (the agent is then never
   asked), or put agent 1.0 back the same way.
7. **Forced tablet mode (optional, changes the gaming PC).** Install agent
   1.2 as in step 6; *Check* the PC: `hostCapabilities` lists `tablet-mode`.
   Run `agent\tests\tablet-mode.tests.ps1` once on the PC (no admin, uses a
   test key only). In *Display & controller* tick *Force Windows tablet mode
   on the gaming PC* and start a session. The session dialog shows
   *tablet mode forced*; the audit entry `session.provision.agent_prepared`
   shows `tabletMode.applied` (or `deferred`) and the warnings. On the PC:

   ```powershell
   Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\PriorityControl' | Select-Object ConvertibleSlateMode   # 0
   Get-Content C:\ProgramData\TcnicalAgent\tablet-mode.state.json                                                    # original value
   ```

   As the player (Windows 11): `ExpandableTaskbar` and `AutoCheckSelect` are
   1 under `HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced`.
   End the session: the state file is gone and `ConvertibleSlateMode` is
   back to its saved value. **Rollback:** untick the box, or set
   `HOST_TOUCH_HELPERS=false`, or put the previous agent back.

## Linux: what remains

The portal side (profiles, touch, controller) already works in Linux
browsers, including Steam Deck desktop mode. Linux as a **gaming host** needs:

1. **Agent.** A port of the `agent.ps1` HTTP contract (`docs/API.md`, Windows
   host agent table) as a systemd service, with the same HMAC signing.
2. **Accounts.** `useradd`/`usermod -L`, autologin through GDM
   (`/etc/gdm3/custom.conf`) or SDDM, logging out with `loginctl`.
3. **Sunshine.** The same API on Linux. The player needs the `input` group
   or a uinput udev rule for virtual controllers, and a KMS/Wayland capture
   setup.
4. **Touch keyboard.** GNOME: `gsettings set org.gnome.desktop.a11y.applications screen-keyboard-enabled true`
   for the player. KDE Plasma: Maliit (`org.kde.plasma.keyboard`).
5. **Firewall.** nftables equivalents of `setup-firewall.ps1`.
6. **Platform module.** In `server/src/platform/linux.js`, set
   `sessionsSupported = true` and map `inputProfile` once the agent reports
   `input-profile`. Add an `agent-contract` test for the Linux agent.

## Phone and tablet layout

- **Slide-in menu** (`web/src/components/MenuSurface.jsx`): in a window up to 720 px wide, on a touch-first device or in tablet mode,
  the user menu and notifications slide in from the right. Elsewhere they stay dropdowns.
- **Swipes** (`web/src/lib/swipe.js`): swipe left, starting in the right third of the screen, opens the menu; swipe right closes it.
  Fields, dialogs and anything that scrolls sideways keep their own gesture. Mark other areas with `data-no-swipe`.
- **Dialogs** (`Modal` in `web/src/components/ui.jsx`) render into `<body>`. Keep it that way: the top bar has a `backdrop-filter`, and
  a `position: fixed` element inside such a parent is placed relative to the parent, not the screen.
- **Scroll areas**: add new scrolling containers to the selector list under "Scroll areas" in `theme.css` to get the visible scrollbar.
- Sizes worth checking: 320x568, 360x740, 412x915, 740x360, 768x1024, 1024x768, 1400x876.
