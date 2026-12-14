/**
 * How demanding a display is to stream to. Pure, so the thresholds are testable.
 *
 *   standard  up to 1920x1200-class pictures below 90 Hz
 *   elevated  1440p/1600p-class pictures, or 90 Hz and above
 *   high      4K-class pictures, 120 Hz and above, or a pixels-per-second
 *             total of about 4K at 60 Hz (e.g. 3440x1440 at 100 Hz)
 *
 * Resolution is rated by pixel count, so portrait, ultrawide and native
 * tablet sizes need no special cases. Either value may be missing while the
 * user is typing; the other one is still rated.
 */

export const THRESHOLDS = Object.freeze({
  elevatedPixels: 2_400_000, // just above 1920x1200 (2.30 M)
  highPixels: 7_000_000, // 5120x1440 (7.37 M), 3840x2160 (8.29 M)
  elevatedHz: 90,
  highHz: 120,
  highPixelRate: 480_000_000, // 3840x2160 at 60 Hz is 498 M
});

/** Same bounds as the server (server/src/plugins/device-profiles/index.js). */
export const LIMITS = Object.freeze({ minSide: 240, maxSide: 15360, minHz: 24, maxHz: 540 });

const BASE_PIXEL_RATE = 1920 * 1080 * 60;
const RANK = { standard: 1, elevated: 2, high: 3 };

const inRange = (n, min, max) => Number.isFinite(n) && n >= min && n <= max;
const tier = (n, elevated, high) => (n >= high ? 'high' : n >= elevated ? 'elevated' : 'standard');

/**
 * @param {{ width?: number|null, height?: number|null, refreshHz?: number|null }} display
 * @returns {{ level: 'unknown'|'standard'|'elevated'|'high', resolution: string|null, refresh: string|null, relative: number|null }}
 *   resolution/refresh: tier of each part (null = not known yet);
 *   relative: pixels per second compared with 1080p at 60 Hz
 */
export function assessDisplay({ width, height, refreshHz } = {}) {
  const hasSize = inRange(width, LIMITS.minSide, LIMITS.maxSide) && inRange(height, LIMITS.minSide, LIMITS.maxSide);
  const hasHz = inRange(refreshHz, LIMITS.minHz, LIMITS.maxHz);
  const resolution = hasSize ? tier(width * height, THRESHOLDS.elevatedPixels, THRESHOLDS.highPixels) : null;
  const refresh = hasHz ? tier(refreshHz, THRESHOLDS.elevatedHz, THRESHOLDS.highHz) : null;
  const rate = hasSize && hasHz ? width * height * refreshHz : null;

  const parts = [resolution, refresh].filter(Boolean);
  let level = parts.length ? parts.reduce((a, b) => (RANK[b] > RANK[a] ? b : a)) : 'unknown';
  if (rate !== null && rate >= THRESHOLDS.highPixelRate) level = 'high';
  return { level, resolution, refresh, relative: rate === null ? null : rate / BASE_PIXEL_RATE };
}

/** "2800x1752", "2800 × 1752", "2560*1440@120", "1920x1080 @ 59.94 Hz" -> numbers; null when it is not a usable size. */
export function parseResolution(text) {
  const m = /^\s*(\d{3,5})\s*[x×*]\s*(\d{3,5})\s*(?:@\s*(.+))?$/i.exec(String(text ?? ''));
  if (!m) return null;
  const width = Number(m[1]);
  const height = Number(m[2]);
  if (!inRange(width, LIMITS.minSide, LIMITS.maxSide) || !inRange(height, LIMITS.minSide, LIMITS.maxSide)) return null;
  return { width, height, refreshHz: m[3] ? parseRefresh(m[3]) : null };
}

/** "120", "59.94", "59,94 Hz" -> number; null when it is not a usable rate. */
export function parseRefresh(text) {
  const m = /^\s*(\d{2,3}(?:[.,]\d{1,3})?)\s*(?:hz)?\s*$/i.exec(String(text ?? ''));
  if (!m) return null;
  const hz = Number(m[1].replace(',', '.'));
  return inRange(hz, LIMITS.minHz, LIMITS.maxHz) ? hz : null;
}

export const formatDisplay = (d) => `${d.width} × ${d.height} at ${d.refreshHz} Hz`;

const size = (value, label) => ({ value, label });
export const RESOLUTIONS = [
  size('1280x720', 'HD 720p'),
  size('1280x800', 'Steam Deck'),
  size('1600x900', 'HD+'),
  size('1920x1080', 'Full HD 1080p'),
  size('1920x1200', 'WUXGA 16:10'),
  size('2000x1200', '10-11″ Android tablet'),
  size('2160x1620', 'iPad 10.2″'),
  size('2360x1640', 'iPad and iPad Air 11″'),
  size('2388x1668', 'iPad Pro 11″'),
  size('2732x2048', 'iPad Pro 12.9″'),
  size('2560x1080', 'Ultrawide 1080p'),
  size('2560x1440', 'QHD 1440p 2K'),
  size('2560x1600', 'WQXGA 1600p'),
  size('2800x1752', '12.4″ Android tablet'),
  size('2960x1848', '14.6″ Android tablet'),
  size('3440x1440', 'Ultrawide 1440p'),
  size('3840x1600', 'Ultrawide 1600p'),
  size('5120x1440', 'Super ultrawide'),
  size('3840x2160', '4K UHD 2160p'),
  size('5120x2880', '5K'),
  size('7680x4320', '8K UHD'),
];

export const REFRESH_RATES = [30, 60, 72, 75, 90, 100, 120, 144, 165, 180, 240, 360].map((hz) => ({ value: String(hz), label: 'Hz' }));

/** Options matching every typed word, in value or label ("ipad 11", "4k", "2560 1440"). */
export function searchOptions(options, query) {
  const words = String(query ?? '').toLowerCase().replace(/×/g, 'x').split(/\s+/).filter(Boolean);
  return options.filter((o) => {
    const hay = `${o.value} ${o.label}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
