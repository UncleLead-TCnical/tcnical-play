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
| `tablet` | 48 px touch targets, 16 px inputs (no zoom-on-focus), pressed states instead of hover, bottom quick-action bar with a Keyboard button, on-screen keyboard handling, pen support, controller navigation, optional touch keyboard on the gaming PC |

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
  the safe area: Fleet, Book, Bookings, the live session, Keyboard and
  Display. It is not rendered in `standard`, and hides while the on-screen
  keyboard is open.

## No physical keyboard

Tablets are often used without a keyboard. The portal and the stream both
work with the device's on-screen keyboard.

**In the portal** (`web/src/lib/virtualKeyboard.js`, `web/src/lib/inputHints.js`):

- Every text field asks for the right on-screen keyboard (`inputMode`):
  number pad for the Moonlight PIN and minutes, `@` keyboard for e-mail
  addresses, digits and dot for IP addresses. Codes, slugs and addresses
  switch off auto-capitalisation, autocorrect and spell check; free text
  keeps them. The Enter key is labelled for what it does (`enterKeyHint`:
  *Go* on the PIN, *Search* on filters, *Done* on notes).
- Opening a dialog by touch or pen does **not** focus its first text field,
  so the keyboard does not slide over a dialog you have not read yet. Tap
  the field when you want to type. Keyboard and controller users still get
  the first field focused.
- While the on-screen keyboard is open, `<html data-vkb="open">` and
  `--vkb-inset` (the pixels it covers) are set: the quick-action bar hides,
  dialogs end above the keyboard with their buttons pinned to the bottom,
  and the focused field is scrolled into view. Chrome and Edge on Android
  resize the page themselves (`interactive-widget=resizes-content` in
  `index.html`); Safari on iPad and Firefox need the measurement.
- The quick-action bar's **Keyboard** button focuses the first text field
  of the open dialog or page, which brings up the keyboard. With no field on
  the page it says how to type on the PC instead.

**On the gaming PC, while streaming:**

- **Moonlight**: tap the stream with **three fingers** to open the tablet's
  own keyboard; what you type goes to the PC. This always works and needs
  nothing on the PC.
- **Keyboard on the PC** (session dialog, needs `HOST_TOUCH_HELPERS=true`
  and agent 1.2): *Keyboard on the PC* opens or hides the Windows touch
  keyboard, *On-Screen Keyboard* the classic one (a movable window, good with
  a pen). The session's `hostKeyboard` says whether this PC offers it, and
  only the session's player can use it (`POST /api/sessions/:id/keyboard`).
- **Automatic**: with the tablet profile the touch keyboard also opens by
  itself when you tap a text field in the stream (see *Host side* below).

## Pen / stylus

- **Portal.** Pen taps are their own input type (`<html data-input="pen">`,
  set before the tapped control's handlers run). Nothing depends on hover:
  every control has a pressed state, hover looks do not stick after a tap,
  and touch targets are 44 to 48 px. A focused control gets a visible ring.
  On the booking calendar a **pen stroke selects a time range** while a
  finger scrolls; after switching from pen to finger, the first finger swipe
  on the calendar may still select instead of scrolling (browsers decide
  scrolling before the page sees the new input type).
- **Stream.** Moonlight passes pen pressure, tilt and hover to Sunshine,
  which injects real Windows pen input when *native pen/touch* is on (the
  default). The agent's `SelfTest` reports the setting. Ink in Windows
  Ink-aware apps (Whiteboard, OneNote, Krita) then works as on a pen
  display.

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
only (auto-open on text fields plus the taskbar button; agent 1.2 also sets
*Always*, so it opens even when the PC has a keyboard plugged in). Agent 1.2
adds the on-demand keyboard described under *No physical keyboard*. See
[AGENT.md](AGENT.md#input-profiles-agent-11). The admin console shows what
each agent supports under `hostCapabilities`.

Server side this goes through the host platform layer
(`server/src/platform/`):

| File | Role |
|------|------|
| `index.js` | the platform contract, `createPlatforms(config)`, `hostPlatformFor(platforms, pc)` |
| `windows.js` | sessions supported; forwards `inputProfile` only when `HOST_TOUCH_HELPERS=true` |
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
   from a `standard` device removes the values again.

   **Rollback:** set `HOST_TOUCH_HELPERS=false` (the agent is then never
   asked), or put agent 1.0 back the same way.
7. **No keyboard, on a tablet** (Android tablet such as a Galaxy Tab S8, or
   an iPad, no keyboard cover attached):
   - Open *Book*, tap a free slot, then tap the booking dialog's note
     field: the keyboard starts with a capital letter (an admin's e-mail
     field on *Users* shows the `@` keyboard). The dialog's buttons stay above the keyboard and the quick bar
     hides; close the keyboard and the bar returns.
   - Open a dialog with a text field by touch: the keyboard does **not**
     open until you tap the field. Tap *Keyboard* in the quick bar: the
     first field is focused and the keyboard opens.
   - In the session dialog, the PIN field opens the number pad with a *Go*
     key.
8. **Keyboard on the PC** (agent 1.2, `HOST_TOUCH_HELPERS=true`). Upgrade the
   agent as in step 6; *Check* the PC: `hostCapabilities` lists
   `host-keyboard`. Start a session from the tablet, connect in Moonlight,
   then in the portal's session dialog tap *Keyboard on the PC*: the touch
   keyboard appears in the stream (the first tap may only start it on some
   Windows builds; tap again). Tap again to hide it. *On-Screen Keyboard*
   opens the classic keyboard window; tap again to close it. No console
   window flashes. The agent log shows `Toggled the touch keyboard for ...`.
   Also check the Moonlight route: three-finger tap opens the tablet's own
   keyboard and typing reaches the PC.
9. **Pen** (Galaxy Tab S8 with S Pen, iPad with Apple Pencil, or a Surface):
   - Portal: tap buttons and menu items with the pen: each shows a pressed
     state and works on the first tap; nothing needs hover. On *Book*, tap
     the calendar once with the pen, then drag with the pen down a PC's
     column: a booking draft for that range appears. Swipe with a finger:
     the calendar scrolls.
   - Stream: run the agent's `SelfTest`; it should report `Sunshine native
     pen/touch` as enabled. In Moonlight, open Windows Whiteboard or Paint and
     draw: lines follow pen pressure, and the pen's hover moves the cursor.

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
