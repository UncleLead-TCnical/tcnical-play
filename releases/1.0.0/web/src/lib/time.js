/**
 * Time helpers for the web app.
 *
 * The API speaks UTC epoch milliseconds; the calendar and every label are
 * shown in the portal's APP_TIMEZONE (from GET /api/me), not the browser's,
 * so the whole family sees the same day and the same slot boundaries the
 * server enforces. The zone math mirrors server/src/lib/time.js.
 */

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

const formatterCache = new Map();
function partsFormatter(timeZone) {
  if (!formatterCache.has(timeZone)) {
    formatterCache.set(
      timeZone,
      new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        weekday: 'short',
      }),
    );
  }
  return formatterCache.get(timeZone);
}

/** Wall-clock parts of `ts` in `timeZone`. */
export function zonedParts(ts, timeZone) {
  const out = {};
  for (const p of partsFormatter(timeZone).formatToParts(new Date(ts))) {
    if (p.type !== 'literal') out[p.type] = p.value;
  }
  const weekdayIndex = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[out.weekday];
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour),
    minute: Number(out.minute),
    second: Number(out.second),
    weekday: weekdayIndex,
  };
}

/** Offset of `timeZone` from UTC at instant `ts`, in ms (positive east of UTC). */
export function tzOffsetMs(ts, timeZone) {
  const p = zonedParts(ts, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ts / 1000) * 1000;
}

/** Epoch ms of a wall-clock time in `timeZone`. */
export function zonedTimeToUtc({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  let ts = guess - tzOffsetMs(guess, timeZone);
  // Second pass corrects guesses that landed on the other side of a DST change.
  ts = guess - tzOffsetMs(ts, timeZone);
  return ts;
}

/** 'YYYY-MM-DD' of `ts` in `timeZone`. */
export function dayKey(ts, timeZone) {
  const p = zonedParts(ts, timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** Epoch ms of local midnight that starts the day containing `ts`. */
export function startOfDay(ts, timeZone) {
  const p = zonedParts(ts, timeZone);
  return zonedTimeToUtc({ year: p.year, month: p.month, day: p.day }, timeZone);
}

/** Epoch ms of local midnight that starts the next day. */
export function startOfNextDay(ts, timeZone) {
  const p = zonedParts(ts, timeZone);
  const next = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
  return zonedTimeToUtc({ year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() }, timeZone);
}

/**
 * Start of the week containing `ts`.
 * @param {'monday'|'sunday'} weekStartsOn
 */
export function startOfWeek(ts, timeZone, weekStartsOn = 'monday') {
  const p = zonedParts(ts, timeZone);
  const startIdx = weekStartsOn === 'sunday' ? 0 : 1;
  const back = (p.weekday - startIdx + 7) % 7;
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day - back));
  return zonedTimeToUtc({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }, timeZone);
}

/** Split [from, to) at local midnights: [{ day, from, to }]. */
export function splitByDay(from, to, timeZone) {
  const out = [];
  let cur = from;
  while (cur < to) {
    const next = Math.min(startOfNextDay(cur, timeZone), to);
    out.push({ day: dayKey(cur, timeZone), from: cur, to: next });
    cur = next;
  }
  return out;
}

/** Round `ts` up to the next multiple of `minutes` (UTC-aligned; all supported slot sizes divide an hour or a day). */
export function ceilToMinutes(ts, minutes) {
  const step = minutes * MINUTE;
  return Math.ceil(ts / step) * step;
}

export function isAlignedTo(ts, minutes) {
  return ts % (minutes * MINUTE) === 0;
}

export const minutes = (n) => n * MINUTE;

/** Add `n` calendar days to the local day starting at `dayStart` (DST-safe). */
export function addDays(dayStart, n, timeZone) {
  const p = zonedParts(dayStart, timeZone);
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + n));
  return zonedTimeToUtc({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }, timeZone);
}

/** Epoch ms of `hour:minute` on the local day starting at `dayStart`. */
export function atLocalTime(dayStart, hour, minute, timeZone) {
  const p = zonedParts(dayStart, timeZone);
  return zonedTimeToUtc({ year: p.year, month: p.month, day: p.day, hour, minute }, timeZone);
}

/** Round `ts` down to a multiple of `minutes`. */
export function floorToMinutes(ts, mins) {
  const step = mins * MINUTE;
  return Math.floor(ts / step) * step;
}

// ---- Formatting -----------------------------------------------------------------

const fmtCache = new Map();
function fmt(timeZone, opts) {
  const key = `${timeZone}|${JSON.stringify(opts)}`;
  if (!fmtCache.has(key)) fmtCache.set(key, new Intl.DateTimeFormat(undefined, { timeZone, ...opts }));
  return fmtCache.get(key);
}

/** "18:30" (locale 12/24 h). */
export function formatTime(ts, timeZone) {
  if (ts === null || ts === undefined) return '';
  return fmt(timeZone, { hour: '2-digit', minute: '2-digit' }).format(new Date(ts));
}

/** "Sat 6 Dec". */
export function formatDay(ts, timeZone) {
  if (ts === null || ts === undefined) return '';
  return fmt(timeZone, { weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(ts));
}

/** "Sat 6 Dec, 18:30". */
export function formatDateTime(ts, timeZone) {
  if (ts === null || ts === undefined) return '';
  return fmt(timeZone, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(ts));
}

/** "18:30–20:00", or with the day when it is not today. */
export function formatRange(from, to, timeZone, now = Date.now()) {
  const sameDay = dayKey(from, timeZone) === dayKey(to - 1, timeZone);
  const today = dayKey(now, timeZone) === dayKey(from, timeZone);
  const start = today ? formatTime(from, timeZone) : formatDateTime(from, timeZone);
  const end = sameDay ? formatTime(to, timeZone) : formatDateTime(to, timeZone);
  return `${start}–${end}`;
}

/** 5400 -> "1 h 30 min", 90 -> "1 min", null -> "Unlimited". */
export function formatDuration(seconds, { unlimited = 'Unlimited' } = {}) {
  if (seconds === null || seconds === undefined) return unlimited;
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h && m) return `${h} h ${m} min`;
  if (h) return `${h} h`;
  if (m) return `${m} min`;
  return s > 0 ? '<1 min' : '0 min';
}

/** 3725 -> "1:02:05", 125 -> "02:05". */
export function formatClock(seconds) {
  const s = Math.max(0, Math.floor(seconds ?? 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** "in 5 min", "3 h ago", "just now". */
export function formatRelative(ts, now = Date.now()) {
  if (ts === null || ts === undefined) return '';
  const diff = ts - now;
  const abs = Math.abs(diff);
  if (abs < 45_000) return 'just now';
  let text;
  if (abs < HOUR) text = `${Math.round(abs / MINUTE)} min`;
  else if (abs < DAY) text = `${Math.round(abs / HOUR)} h`;
  else text = `${Math.round(abs / DAY)} d`;
  return diff > 0 ? `in ${text}` : `${text} ago`;
}

/** Value for <input type="datetime-local"> showing `ts` in `timeZone`. */
export function toLocalInput(ts, timeZone) {
  const p = zonedParts(ts, timeZone);
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

/** Parse a datetime-local value as wall-clock time in `timeZone`. */
export function fromLocalInput(value, timeZone) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(value ?? ''));
  if (!m) return null;
  return zonedTimeToUtc({ year: +m[1], month: +m[2], day: +m[3], hour: +m[4], minute: +m[5] }, timeZone);
}
