/**
 * HDR/SDR colour profiles (docs/HDR_COLOR_PROFILES.md). Pure, so every rule is
 * testable; web/src/plugins/device-profiles/colorProfile.js holds the same
 * rules for the browser and server/test/color-profiles.test.js checks both agree.
 *
 * A Devices Profile entry stores what the player wants (`mode`) plus what the
 * browser on that device detected (`clientHdr`, `clientGamut`). The gaming PC
 * reports what it can show (agent 1.6 `display.hdrCapable`, or the virtual
 * display, which is HDR10 capable). resolveColor() combines them:
 *
 *   effective 'hdr'            stream in HDR (Moonlight: HDR on)
 *   effective 'sdr'            stream in SDR (Moonlight: HDR off)
 *   effective 'follow-client'  nothing known about the device: whatever Moonlight asks for
 *
 * Sunshine (dd_hdr_option = auto) switches the PC display's HDR to match the
 * Moonlight client when the stream starts, so `effective` is advice for the
 * player and a pre-check for the host, never a forced switch.
 */

export const COLOR_MODES = Object.freeze(['auto', 'hdr', 'sdr']);
export const GAMUTS = Object.freeze(['srgb', 'p3', 'rec2020']);

/** Same numbers as migrations/002_color_profiles.sql and the web copy. */
export const COLOR_LIMITS = Object.freeze({ minPeakNits: 100, maxPeakNits: 10000, minSdrWhiteNits: 80, maxSdrWhiteNits: 480 });

/** Why `effective` came out as it did. Text for each lives in the web copy. */
export const COLOR_REASONS = Object.freeze([
  'chosen-sdr', // the player chose SDR
  'chosen-hdr', // the player chose HDR and nothing says it cannot work
  'auto-hdr', // auto: the device and the PC both support HDR
  'client-sdr', // auto: the device reported an SDR screen
  'host-sdr-only', // the PC's display (EDID, dummy plug) has no HDR and no virtual display is used
  'client-unknown', // auto: nothing was detected on the device yet
  'hdr-unconfirmed', // HDR chosen but the device's browser did not report HDR
]);

/**
 * What the gaming PC can show, from its last heartbeat. true/false when known,
 * null when the agent is older than 1.6 and no virtual display is used.
 *
 * @param {object|null} health        last GET /health of the agent
 * @param {{ virtualDisplay?: boolean }} [opts]  the session streams the virtual display
 */
export function hostHdrFrom(health, { virtualDisplay = false } = {}) {
  const caps = Array.isArray(health?.capabilities) ? health.capabilities : [];
  // The virtual display driver always offers HDR10, whatever the HDMI dummy can do.
  if (virtualDisplay && caps.includes('virtual-display')) return true;
  const v = health?.display?.hdrCapable;
  return typeof v === 'boolean' ? v : null;
}

/**
 * @param {{ mode?: string, clientHdr?: boolean|null }} profile  null/undefined = no saved device
 * @param {boolean|null} hostHdr
 * @returns {{ mode: string, effective: 'hdr'|'sdr'|'follow-client', reason: string, warnings: string[] }}
 */
export function resolveColor(profile, hostHdr = null) {
  const mode = COLOR_MODES.includes(profile?.mode) ? profile.mode : 'auto';
  const clientHdr = typeof profile?.clientHdr === 'boolean' ? profile.clientHdr : null;
  const warnings = [];
  const out = (effective, reason) => ({ mode, effective, reason, warnings });

  if (mode === 'sdr') return out('sdr', 'chosen-sdr');
  if (hostHdr === false) {
    // Nothing on the PC side can carry HDR: say so instead of streaming washed-out colours.
    if (mode === 'hdr' || clientHdr === true) warnings.push('host-sdr-only');
    return out('sdr', 'host-sdr-only');
  }
  if (mode === 'hdr') {
    if (clientHdr === false) warnings.push('hdr-unconfirmed');
    if (hostHdr === null) warnings.push('host-unknown');
    return out('hdr', clientHdr === false ? 'hdr-unconfirmed' : 'chosen-hdr');
  }
  if (clientHdr === true) {
    if (hostHdr === null) warnings.push('host-unknown');
    return out('hdr', 'auto-hdr');
  }
  if (clientHdr === false) return out('sdr', 'client-sdr');
  return out('follow-client', 'client-unknown');
}

/**
 * Body of `colorProfile` in /session/prepare (agent 1.6+). The agent checks
 * `requested` against its own fresh detection; the portal's `effective` is
 * only its best guess from the last heartbeat.
 */
export function colorPrepareField(profile, resolved) {
  return {
    mode: resolved.mode,
    effective: resolved.effective,
    reason: resolved.reason,
    // The agent runs the same rules with its own view of the PC.
    clientHdr: typeof profile?.clientHdr === 'boolean' ? profile.clientHdr : null,
    ...(Number.isInteger(profile?.hdrPeakNits) ? { hdrPeakNits: profile.hdrPeakNits } : {}),
    ...(Number.isInteger(profile?.sdrWhiteNits) ? { sdrWhiteNits: profile.sdrWhiteNits } : {}),
  };
}
