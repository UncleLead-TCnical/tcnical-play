/**
 * Time-zone helpers without a date library.
 *
 * Quotas and calendars work in APP_TIMEZONE calendar days, while the DB
 * stores UTC epoch milliseconds. These helpers convert between the two using
 * Intl, including DST transitions.
 */

const MINUTE = 60_000;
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
