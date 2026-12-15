/**
 * HDR/SDR colour profiles in the browser (docs/HDR_COLOR_PROFILES.md).
 *
 * resolveColor() and the constants mirror server/src/lib/colorProfile.js;
 * server/test/color-profiles.test.js fails when the two disagree.
 * detectDisplay() is Auto-Detect: what this browser can tell about its screen.
 */

export const COLOR_MODES = Object.freeze(['auto', 'hdr', 'sdr']);
export const GAMUTS = Object.freeze(['srgb', 'p3', 'rec2020']);
export const COLOR_LIMITS = Object.freeze({ minPeakNits: 100, maxPeakNits: 10000, minSdrWhiteNits: 80, maxSdrWhiteNits: 480 });

export function resolveColor(profile, hostHdr = null) {
  const mode = COLOR_MODES.includes(profile?.mode) ? profile.mode : 'auto';
  const clientHdr = typeof profile?.clientHdr === 'boolean' ? profile.clientHdr : null;
  const warnings = [];
  const out = (effective, reason) => ({ mode, effective, reason, warnings });

  if (mode === 'sdr') return out('sdr', 'chosen-sdr');
  if (hostHdr === false) {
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

export const MODE_OPTIONS = [
  { value: 'auto', label: 'Auto' },
  { value: 'hdr', label: 'HDR' },
  { value: 'sdr', label: 'SDR' },
];

export const GAMUT_LABEL = { srgb: 'sRGB (standard)', p3: 'Display P3 (wide)', rec2020: 'Rec. 2020 (very wide)' };

/** Ready-made values; "custom" keeps whatever is typed. Peak = brightest the screen gets. */
export const PRESETS = [
  { id: 'sdr', label: 'SDR only', mode: 'sdr', hdrPeakNits: null, sdrWhiteNits: null },
  { id: 'hdr-mobile', label: 'HDR phone or tablet (about 600 nits)', mode: 'hdr', hdrPeakNits: 600, sdrWhiteNits: 200 },
  { id: 'hdr-400', label: 'HDR400 monitor or laptop', mode: 'hdr', hdrPeakNits: 400, sdrWhiteNits: 160 },
  { id: 'hdr-tv', label: 'HDR TV or OLED (about 1000 nits)', mode: 'hdr', hdrPeakNits: 1000, sdrWhiteNits: 240 },
];

export function presetFor({ mode, hdrPeakNits, sdrWhiteNits }) {
  return PRESETS.find((p) => p.mode === mode && p.hdrPeakNits === (hdrPeakNits ?? null) && p.sdrWhiteNits === (sdrWhiteNits ?? null))?.id ?? 'custom';
}

/** What the stream will be, and what to do about it: one line each. */
const MOONLIGHT_HDR_ON = 'In Moonlight, turn HDR on (Settings > Advanced) and use HEVC or AV1.';
const MOONLIGHT_HDR_OFF = 'In Moonlight, leave HDR off.';
export const REASON_TEXT = {
  'chosen-sdr': ['SDR', 'You chose SDR for this device.', MOONLIGHT_HDR_OFF],
  'chosen-hdr': ['HDR', 'You chose HDR for this device.', MOONLIGHT_HDR_ON],
  'auto-hdr': ['HDR', 'This device and the gaming PC both support HDR.', MOONLIGHT_HDR_ON],
  'client-sdr': ['SDR', 'This device reported an SDR screen.', MOONLIGHT_HDR_OFF],
  'host-sdr-only': [
    'SDR',
    'The gaming PC\'s display (its EDID, HDMI dummy plug or monitor) has no HDR, and no HDR virtual display is in use, so the stream stays SDR.',
    MOONLIGHT_HDR_OFF + ' With HDR on you would only get washed-out colours.',
  ],
  'client-unknown': ['Follows Moonlight', 'HDR has not been detected on this device yet. Run Auto-Detect in Devices Profile on this device.', 'The stream uses whatever Moonlight asks for.'],
  'hdr-unconfirmed': [
    'HDR',
    'You chose HDR, but this browser reported an SDR screen. Browsers can under-report HDR; if colours look washed out, choose SDR.',
    MOONLIGHT_HDR_ON,
  ],
};
export const WARNING_TEXT = {
  'host-unknown': 'The gaming PC has not reported its HDR support yet (agent older than 1.6, or not seen since). Sunshine switches HDR when the stream starts.',
  'host-sdr-only': 'HDR is not possible on this gaming PC right now.',
  'hdr-unconfirmed': 'This browser did not report an HDR screen.',
};

// ---- Auto-Detect ---------------------------------------------------------------

const COMMON_HZ = [24, 30, 48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 180, 240];

/** Nearest common rate within 4 %, else the rounded measurement. */
export function snapRefresh(hz) {
  if (!Number.isFinite(hz) || hz <= 0) return null;
  const near = COMMON_HZ.reduce((a, b) => (Math.abs(b - hz) < Math.abs(a - hz) ? b : a));
  return Math.abs(near - hz) / near <= 0.04 ? near : Math.round(hz);
}

/** Median frame interval over `frames` animation frames -> Hz. Browsers in power saving mode may cap this at 60. */
export function measureRefresh({ frames = 90, raf = globalThis.requestAnimationFrame?.bind(globalThis), timeoutMs = 3000 } = {}) {
  if (typeof raf !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => {
    const stamps = [];
    const timer = setTimeout(() => resolve(null), timeoutMs);
    const tick = (t) => {
      stamps.push(t);
      if (stamps.length > frames) {
        clearTimeout(timer);
        const gaps = stamps.slice(1).map((v, i) => v - stamps[i]).sort((a, b) => a - b);
        const median = gaps[Math.floor(gaps.length / 2)];
        resolve(median > 0 ? snapRefresh(1000 / median) : null);
        return;
      }
      raf(tick);
    };
    raf(tick);
  });
}

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

/**
 * The screen in physical pixels, landscape (games stream landscape). CSS
 * pixels x devicePixelRatio is exact on phones and tablets; with Windows or
 * browser zoom it can be off by a few pixels, so the result is rounded to even.
 */
export function nativeResolution(win = globalThis) {
  const s = win?.screen;
  if (!s?.width || !s?.height) return null;
  const dpr = Number(win.devicePixelRatio) || 1;
  const a = even(s.width * dpr);
  const b = even(s.height * dpr);
  return { width: Math.max(a, b), height: Math.min(a, b) };
}

function query(win, q) {
  try {
    return typeof win?.matchMedia === 'function' ? win.matchMedia(q).matches : null;
  } catch {
    return null;
  }
}

/**
 * HDR and colour gamut from CSS media queries. `null` = this browser cannot
 * tell (older engines answer "no" to unknown queries, so "not all" checks
 * whether the feature is understood at all).
 */
export function detectColor(win = globalThis) {
  const understood = query(win, '(dynamic-range: standard)') || query(win, '(dynamic-range: high)');
  const hdrScreen = understood ? Boolean(query(win, '(dynamic-range: high)')) : null;
  const hdrVideo = query(win, '(video-dynamic-range: high)');
  const hdr = hdrScreen === true || hdrVideo === true ? true : hdrScreen;
  const gamut = query(win, '(color-gamut: rec2020)') ? 'rec2020' : query(win, '(color-gamut: p3)') ? 'p3' : query(win, '(color-gamut: srgb)') ? 'srgb' : null;
  return { hdr, gamut };
}

/** Can this browser decode 10-bit HEVC HDR? A hint only: Moonlight decodes on its own. */
export async function detectHdrDecode(nav = globalThis.navigator, size = { width: 1920, height: 1080 }) {
  if (!nav?.mediaCapabilities?.decodingInfo) return null;
  try {
    const r = await nav.mediaCapabilities.decodingInfo({
      type: 'media-source',
      video: {
        contentType: 'video/mp4; codecs="hvc1.2.4.L153.B0"',
        width: size.width,
        height: size.height,
        bitrate: 40_000_000,
        framerate: 60,
        transferFunction: 'pq',
        colorGamut: 'rec2020',
        hdrMetadataType: 'smpteSt2086',
      },
    });
    return Boolean(r?.supported);
  } catch {
    return null;
  }
}

/**
 * Auto-Detect: everything this browser can report about its screen.
 * @returns {Promise<{ width, height, refreshHz, hdr, gamut, hdrDecode, notes: string[] }>}
 */
export async function detectDisplay({ win = globalThis, measure = measureRefresh } = {}) {
  const size = nativeResolution(win);
  const { hdr, gamut } = detectColor(win);
  const [refreshHz, hdrDecode] = await Promise.all([measure(), detectHdrDecode(win?.navigator, size ?? undefined)]);
  const notes = [];
  if (!size) notes.push('This browser did not report the screen size. Type it in.');
  if (!refreshHz) notes.push('The refresh rate could not be measured. Pick it from the list.');
  else if (refreshHz <= 60) notes.push('Measured 60 Hz or less. Battery saving, or a browser that caps animations at 60 Hz (Safari, some Android browsers), can hide a faster screen: check your device settings.');
  if (hdr === null) notes.push('This browser cannot tell whether the screen supports HDR. Choose HDR or SDR yourself.');
  else if (hdr === false) notes.push('No HDR reported. HDR can be off in the device settings, or the browser may not report it; the profile stays on Auto (SDR).');
  if (hdr && hdrDecode === false) notes.push('This browser cannot play HDR video. Moonlight has its own decoder, so HDR may still work there.');
  return { width: size?.width ?? null, height: size?.height ?? null, refreshHz, hdr, gamut, hdrDecode, notes };
}
