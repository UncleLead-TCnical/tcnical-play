# Virtual display: HDR and custom screen modes

Off by default (`VIRTUAL_DISPLAY=false`). When on, a portal session streams a
virtual monitor on the gaming PC instead of the HDMI dummy plug. It supports
HDR10 and offers the exact sizes and refresh rates saved under *Devices
Profile*, such as 2960x1848 at 120 Hz.

## How it works

| Part | Does |
|------|------|
| `agent/install-virtual-display.ps1` | installs the open-source [Virtual Display Driver](https://github.com/VirtualDrivers/Virtual-Display-Driver) 26.12.3 (pinned SHA-256 and signer), leaves its device **off**, points Sunshine at it |
| portal, `VIRTUAL_DISPLAY=true` | sends `virtualDisplay: { modes }` in `/session/prepare`: the player's saved devices, last changed first |
| agent 1.5 | writes the modes, turns the device on before the player signs in, turns it off at teardown and at agent start without a player |
| Sunshine | `output_name` = the virtual display, `ensure_only_display`: the HDMI display is off while somebody streams; size, rate and HDR follow the Moonlight client |

`GET /health` reports the capability `virtual-display` when the driver is
installed and `virtualDisplay.enabled` in `agent.config.json` is not `false`.
A failure never stops a session: the agent logs it, turns the device off, and
Sunshine streams the HDMI display.

## Roll out

1. On the PC, as administrator, while nobody streams (restarts Sunshine):

   ```powershell
   cd C:\ProgramData\TcnicalAgent
   powershell -NoProfile -ExecutionPolicy Bypass -File .\install-virtual-display.ps1 -Action Install
   powershell -NoProfile -ExecutionPolicy Bypass -File .\agent.ps1 -Mode SelfTest
   ```

2. On the portal server set `VIRTUAL_DISPLAY=true` and restart `tcnical-play`.
   Do both steps together: with step 1 alone Sunshine streams the HDMI display
   but no longer changes its resolution to match the client.
3. In Moonlight turn on **Optimize game settings** (otherwise Sunshine does not
   change the resolution) and **HDR**, choose the device's resolution and frame
   rate, and start a stream.

The session's `agent_prepared` step shows
`virtualDisplay: { enabled, modes, skipped, error }`.

## Roll back

- Portal only: `VIRTUAL_DISPLAY=false`, restart. The display stays off.
- One PC, quickly: `"virtualDisplay": { "enabled": false }` in
  `agent.config.json`, restart the agent task.
- Completely: `install-virtual-display.ps1 -Action Remove` puts Sunshine's old
  display settings back and removes device, driver, settings and registry key.

## Limits

- **100 modes.** Windows' `IddCx.dll` crashes the driver when it reports more
  (measured on build 26300: 100 works, 101 does not). The agent sends at most
  96: the player's own modes, then common sizes at 60, 120, 90, 30 and 144 Hz.
- Modes are left out when a side is odd, below 640x480 or above 7680, the rate
  is outside 24-240 Hz, or the product overflows the driver's 32-bit maths
  (8K above about 120 Hz). Rates are rounded to whole Hz.
- The driver reads modes only when the device starts. A device saved during a
  session is offered from the next session on.
- A size that is not offered cannot be used; Sunshine then keeps the current one.
- Whether a session should stream HDR, per device: [HDR_COLOR_PROFILES.md](HDR_COLOR_PROFILES.md).
- HDR needs a client with an HDR screen and HEVC Main10 decoding. The RTX 3080
  encodes H.264 and HEVC, not AV1. The driver reports a fixed 1670 nits peak;
  games can be calibrated per player with the *Windows HDR Calibration* app.
- People streaming without the portal (LAN clients) get the HDMI display.
- **Control pipe.** While the display is on, the driver's named pipe accepts
  commands from every local user. Players can make it reload (interrupting their
  own stream) but cannot change its settings: the folder is read-only for them
  and for the driver. The agent never uses the pipe.

## Checks

`agent\tests\virtual-display.tests.ps1` (device cmdlets stubbed, no display
changes) and `server/test/virtual-display.test.js`.

Verified on PC1 (Windows 11 build 26300, RTX 3080, Sunshine 2026.914) on
2026-12-14: install, repeat, remove (Sunshine config byte-identical) and
reinstall; switching to 2800x1752, 2960x1848, 2732x2048, 1968x2184 at 120 Hz,
2340x1080 at 144 Hz and 2420x1668 at 60 Hz; HDR on and off; turning the device
off while it is the only display; Sunshine capturing 2960x1848 at 120 Hz in
BT.2020 PQ and creating 10-bit HEVC encoders.

Not verified yet: a Moonlight client showing the picture, a complete portal
session, and a reboot with the driver installed.
