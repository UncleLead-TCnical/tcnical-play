/**
 * Booking rules mirrored from server/src/services/bookings.js so the calendar
 * can explain problems before the request is sent. The server stays the
 * source of truth: it re-checks everything, plus overlaps and quotas.
 */
import { MINUTE, DAY } from './time.js';

/** Minutes before startsAt from which a booking can be started (server EARLY_START_MINUTES). */
export const EARLY_START_MINUTES = 5;

/**
 * Validate a scheduled booking draft.
 * @param {{ startsAt: number, endsAt: number }} draft
 * @param {{ slotMinutes: number, minMinutes: number, maxMinutes: number, maxAdvanceDays: number }} cfg
 * @param {number} now
 * @param {{ admin?: boolean }} [opts] admin bookings skip min/max length
 * @returns {string|null} user-facing problem, or null when it looks fine
 */
export function validateDraft({ startsAt, endsAt }, cfg, now, { admin = false } = {}) {
  if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || endsAt <= startsAt) return 'End time must be after start time.';
  const slot = cfg.slotMinutes * MINUTE;
  if (startsAt % slot !== 0 || endsAt % slot !== 0) return `Bookings start and end on ${cfg.slotMinutes}-minute boundaries.`;
  const duration = endsAt - startsAt;
  if (!admin && duration < cfg.minMinutes * MINUTE - 1000) return `The minimum booking is ${cfg.minMinutes} minutes.`;
  if (!admin && duration > cfg.maxMinutes * MINUTE) return `The maximum booking is ${cfg.maxMinutes} minutes.`;
  if (endsAt <= now) return 'That time slot is already over.';
  if (!admin && startsAt < now - slot) return 'That time slot has already started.';
  if (startsAt > now + cfg.maxAdvanceDays * DAY) return `You can book up to ${cfg.maxAdvanceDays} days ahead.`;
  return null;
}

/**
 * End time the server will give a "Connect now" booking (bookings.createInstant):
 * rounded up to the slot, kept within the max length, clipped to the next booking.
 * @returns {number|null} null when the PC is booked too soon
 */
export function instantEnd(now, wantedMinutes, cfg, nextStartsAt = null) {
  const slot = cfg.slotMinutes * MINUTE;
  const wanted = Math.max(Number(wantedMinutes) || cfg.minMinutes, cfg.minMinutes);
  let endsAt = Math.ceil((now + wanted * MINUTE) / slot) * slot;
  if (endsAt - now > cfg.maxMinutes * MINUTE) endsAt -= slot;
  if (nextStartsAt && nextStartsAt >= now && nextStartsAt < endsAt) endsAt = nextStartsAt;
  if (endsAt - now < Math.min(15, cfg.minMinutes) * MINUTE) return null;
  return endsAt;
}

/** Can the owner press "Start session" for this booking now? */
export function canStart(booking, now) {
  return booking.status === 'scheduled' && now >= booking.startsAt - EARLY_START_MINUTES * MINUTE && now < booking.endsAt;
}

/** Does [aStart, aEnd) overlap [bStart, bEnd)? (half-open, like the server). */
export function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

/**
 * Position bookings inside one calendar column covering [colStart, colEnd).
 * @returns {Array<{ booking: object, top: number, height: number }>} top/height in % of the column
 */
export function layoutColumn(bookings, colStart, colEnd) {
  const span = colEnd - colStart;
  return bookings
    .filter((b) => overlaps(b.startsAt, b.endsAt, colStart, colEnd))
    .map((b) => {
      const from = Math.max(b.startsAt, colStart);
      const to = Math.min(b.endsAt, colEnd);
      return {
        booking: b,
        top: ((from - colStart) / span) * 100,
        height: Math.max(((to - from) / span) * 100, 0.5),
        clippedStart: b.startsAt < colStart,
        clippedEnd: b.endsAt > colEnd,
      };
    })
    .sort((a, b) => a.top - b.top);
}

/**
 * Turn a pointer drag in a column into a slot-aligned [startsAt, endsAt).
 * @param {number} colStart epoch ms at the top of the column
 * @param {number} colMs    milliseconds the column covers
 * @param {number} y0 fraction 0..1 where the drag started
 * @param {number} y1 fraction 0..1 where it is now
 * @param {number} slotMinutes
 * @param {number} minMinutes minimum length for a single click
 */
export function dragToRange(colStart, colMs, y0, y1, slotMinutes, minMinutes) {
  const slot = slotMinutes * MINUTE;
  const clamp = (v) => Math.min(1, Math.max(0, v));
  const a = colStart + clamp(Math.min(y0, y1)) * colMs;
  const b = colStart + clamp(Math.max(y0, y1)) * colMs;
  const startsAt = Math.floor(a / slot) * slot;
  let endsAt = Math.ceil(b / slot) * slot;
  if (endsAt - startsAt < minMinutes * MINUTE) endsAt = startsAt + Math.ceil(minMinutes / slotMinutes) * slot;
  return { startsAt, endsAt: Math.min(endsAt, colStart + colMs) };
}
