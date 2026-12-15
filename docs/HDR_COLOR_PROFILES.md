# HDR/SDR colour profiles

Every entry under *Devices Profile* has a colour profile next to its
resolution and refresh rate. A session uses the profile of the device chosen
in the browser that starts it, checks it against what the gaming PC can show,
and tells the player what to set in Moonlight.

Nothing here switches HDR on the PC. Sunshine already does that per stream:
with `dd_hdr_option = auto` (set by `install-virtual-display.ps1`) it turns
HDR on or off to match the Moonlight client's **HDR** toggle. The portal and
agent make sure the player knows whether that toggle should be on, and why.

## What is stored

| Field (API) | Column | Meaning |
|-------------|--------|---------|
| `colorMode` | `color_mode` | `auto` (default): HDR when the device and the PC both can; `hdr` / `sdr`: the player's choice |
| `hdrPeakNits` | `hdr_peak_nits` | brightest the device's screen gets, 100-10000; shown as the peak for a game's HDR calibration |
| `sdrWhiteNits` | `sdr_white_nits` | Windows "SDR content brightness" to use while HDR is on, 80-480 |
| `detected: { hdr, gamut }` | `client_hdr`, `client_gamut`, `detected_at` | what Auto-Detect found in the browser of that device |

Presets in the form (*SDR only*, *HDR phone or tablet*, *HDR400 monitor*,
*HDR TV or OLED*) only fill these fields; anything else shows as *Custom*.
`hdrPeakNits` and `sdrWhiteNits` are **advice**: the agent echoes them but does
not write them to Windows (see Limits).

## Auto-Detect (browser)

*Devices Profile > Add/Edit > Auto-Detect this screen*, on the device itself
(`web/src/plugins/device-profiles/colorProfile.js`):

| What | How | Caveats |
|------|-----|---------|
| Resolution | `screen.width/height x devicePixelRatio`, landscape, even | Windows/browser zoom can make it a few pixels off |
| Refresh rate | median `requestAnimationFrame` interval over 90 frames, snapped to common rates | battery saver, Safari and some Android browsers cap at 60 Hz |
| HDR | `(dynamic-range: high)`, `(video-dynamic-range: high)` | `null` when the browser does not understand the query; HDR switched off in the device settings reads as SDR |
| Gamut | `(color-gamut: srgb / p3 / rec2020)` | |
| HDR decoding | `navigator.mediaCapabilities.decodingInfo` (HEVC Main10, PQ) | a hint only: Moonlight decodes on its own |

Leaving the mode on **Auto** without ever running Auto-Detect means "follow
Moonlight": the portal cannot tell, so the stream is whatever Moonlight asks for.

## Detection on the gaming PC (agent 1.6)

`GET /health` reports the capability `color-profile` and

```json
"display": {
  "hdrCapable": false,
  "outputs": [{ "name": "UGREEN", "virtual": false, "edid": true, "hdr": false, "bt2020": true,
                "maxLuminance": null, "width": 1920, "height": 1080, "refreshHz": 60 }],
  "virtualDisplay": { "installed": true, "hdr": true },
  "error": null
}
```

- Read from each monitor's EDID in `HKLM\SYSTEM\CurrentControlSet\Enum\DISPLAY\...\Device Parameters`,
  which works for SYSTEM in session 0 (the DisplayConfig API sees no desktop there).
- **HDR = the CTA-861 HDR static metadata block lists SMPTE ST 2084 (PQ).**
  Wide gamut (BT.2020 colorimetry) alone is not HDR; this is why PC1's UGREEN
  dummy, which Windows' old "advanced colour supported" flag calls capable,
  correctly reads as SDR. HLG-only screens are not HDR10.
- `hdrCapable` counts physical displays only: `true` (one can), `false` (none,
  or no monitor), `null` (an EDID could not be read). The virtual display is
  listed with `virtual: true` and is HDR10 capable whenever it is used.
- DisplayID extension blocks (some DisplayPort monitors put HDR there) are not
  read: such a monitor reads as SDR.
- Cached for 60 s; `-Mode SelfTest` prints every display.

## How a session resolves it

The browser sends `deviceProfileId` (the device marked *this device*) with
`POST /api/sessions` and `/api/sessions/connect-now`. During provisioning the
portal (`server/src/lib/colorProfile.js`, `resolveColor`) combines:

- the device's `colorMode` and detected `clientHdr` (the most recently changed
  device when none was chosen, or it was deleted);
- the PC's HDR: `true` when the session uses the virtual display
  (`VIRTUAL_DISPLAY=true` and capability `virtual-display`), else
  `display.hdrCapable` from the last heartbeat, else unknown.

| Mode | Device | PC | Stream | Reason |
|------|--------|----|--------|--------|
| sdr | any | any | SDR | `chosen-sdr` |
| any | any | SDR only | SDR | `host-sdr-only` (warned when HDR was wanted) |
| hdr | HDR or unknown | HDR or unknown | HDR | `chosen-hdr` |
| hdr | SDR | HDR or unknown | HDR | `hdr-unconfirmed` (browsers can under-report) |
| auto | HDR | HDR or unknown | HDR | `auto-hdr` |
| auto | SDR | HDR or unknown | SDR | `client-sdr` |
| auto | unknown | HDR or unknown | follows Moonlight | `client-unknown` |

The result is stored in `sessions.color_profile` and shown in the session's
*Display & performance* panel with what to set in Moonlight. An agent that
reports `color-profile` also receives

```json
"colorProfile": { "mode": "auto", "effective": "hdr", "reason": "auto-hdr", "clientHdr": true, "hdrPeakNits": 600 }
```

in `/session/prepare`. It runs the same rules (`Resolve-TcnColor`) with a fresh
look at its displays and the virtual display's actual state (after turning it
on), and its answer `{ mode, effective, reason, warnings, hostHdr,
virtualDisplay, outputs, hdrPeakNits?, sdrWhiteNits? }` replaces the portal's
guess (`checkedByHost: true`). It never fails the prepare. Older agents get the
old payload.

Resolution and refresh rate are unchanged: with `VIRTUAL_DISPLAY=true` the
session's device now comes first in `virtualDisplay.modes`, so its size is the
virtual display's preferred mode.

## Caveats

- **The HDMI dummy / EDID decides.** Without an HDR EDID and without the
  virtual display, Windows cannot enter HDR and every session is SDR
  (`host-sdr-only`). Fix: an HDR-capable dummy plug (HDMI 2.0+ with an HDR
  static metadata block), or `install-virtual-display.ps1` plus
  `VIRTUAL_DISPLAY=true` (docs/VIRTUAL_DISPLAY.md). A plain DP-to-HDMI adapter
  does not clone a monitor's EDID.
- **Moonlight still has to ask for HDR.** Sunshine follows the client toggle.
  `sdr` cannot stop a client that has HDR on, and `hdr` cannot start HDR on a
  client that has it off: the panel says which way to set it.
- **HDR needs** HEVC Main10 or AV1 10-bit on both ends (RTX 3080: HEVC, not
  AV1 encode) and about 20 % more bandwidth; the performance notice is unchanged.
- **Brightness values are advice.** The virtual display reports a fixed peak
  (about 1670 nits); games read that, so set the device's peak in each game's
  HDR calibration (or the Windows HDR Calibration app). The SDR content level
  is a per-monitor Windows setting that is only reachable from the player's
  desktop session; setting it automatically is not implemented.
- A device profile changed during a session applies from the next session.

## Verify safely

1. Portal tests (no hardware): `npm test` on the build host (server
   `color-profiles.test.js`, web `color-profiles.test.jsx`).
2. Agent tests on any Windows PC, no admin, nothing changed:
   `powershell -NoProfile -ExecutionPolicy Bypass -File agent\tests\color-profile.tests.ps1`
   (synthetic EDIDs, stubbed monitors).
3. On a gaming PC after installing agent 1.6: `agent.ps1 -Mode SelfTest` lists
   every display with its HDR state; read-only.
4. In a browser on the device: Devices Profile > Edit > Auto-Detect, compare
   with the device's display settings; nothing is saved until *Save device*.
5. Start a session: the *Display & performance* panel shows the stream's
   colour mode; `agent_prepared.colorProfile` in the session steps shows the
   agent's answer.

## Roll back

The fields are additive (plugin migration 002, core migration 007). An older
portal ignores the columns; an older agent ignores `colorProfile` and never
receives it. To hide the feature, deploy the previous release; there is no
separate flag because nothing on the PC changes.
