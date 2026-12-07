/**
 * Booking engine.
 *
 * Rules enforced on create (in this order):
 *   - user approved, PC exists and is enabled
 *   - start/end aligned to BOOKING_SLOT_MINUTES (instant bookings start "now")
 *   - duration within BOOKING_MIN_MINUTES..BOOKING_MAX_MINUTES
 *   - start not in the past, not beyond BOOKING_MAX_ADVANCE_DAYS
 *   - user holds fewer than BOOKING_MAX_ACTIVE_PER_USER scheduled/active bookings
 *   - user has no other booking overlapping the same time (one PC at a time)
 *   - plugin guard beforeBookingCreate (e.g. Playtime & Quota)
 *   - no overlap on the PC: checked inside BEGIN IMMEDIATE, and the DB trigger
 *     bookings_no_overlap_* is the final guarantee
 * Intervals are half-open [startsAt, endsAt).
 */
import { badRequest, conflict, forbidden, fromSqliteError, notFound } from '../lib/errors.js';
import { immediate } from '../db/index.js';
import { isAlignedTo, minutes } from '../lib/time.js';
import { toUserSnapshot } from './users.js';
import { toPcSnapshot } from './pcs.js';

export function toBookingSnapshot(b) {
  return {
    id: b.id,
    userId: b.user_id,
    pcId: b.pc_id,
    startsAt: b.starts_at,
    endsAt: b.ends_at,
    status: b.status,
    source: b.source,
  };
}

export class BookingService {
  constructor({ db, config, audit, notifier, registry, pcs, users, now = () => Date.now() }) {
    this.db = db;
    this.config = config;
    this.audit = audit;
    this.notifier = notifier;
    this.registry = registry;
    this.pcs = pcs;
    this.users = users;
    this.now = now;
  }

  get(id) {
    return this.db.prepare('SELECT * FROM bookings WHERE id = ?').get(id) ?? null;
  }

  getOrThrow(id) {
    const b = this.get(Number(id));
    if (!b) throw notFound('Booking');
    return b;
  }

  /** DTO; other people's bookings show only the player's display name. */
  toDto(row, viewer) {
    const mine = viewer && row.user_id === viewer.id;
    return {
      id: row.id,
      pcId: row.pc_id,
      pcName: row.pc_name,
      userId: mine || viewer?.role === 'admin' ? row.user_id : null,
      playerName: row.player_name,
      startsAt: row.starts_at,
      endsAt: row.ends_at,
      status: row.status,
      source: row.source,
      note: mine || viewer?.role === 'admin' ? row.note : null,
      mine: Boolean(mine),
      sessionId: row.session_id ?? null,
      createdAt: row.created_at,
    };
  }

  /**
   * Calendar query: bookings overlapping [from, to).
   * @param {{from: number, to: number, pcId?: number, userId?: number, statuses?: string[]}} q
   */
  list({ from, to, pcId, userId, statuses = ['scheduled', 'active'] }, viewer) {
    const where = ['b.starts_at < @to', 'b.ends_at > @from'];
    const params = { from, to };
    if (pcId) {
      where.push('b.pc_id = @pcId');
      params.pcId = Number(pcId);
    }
    if (userId) {
      where.push('b.user_id = @userId');
      params.userId = Number(userId);
    }
    if (statuses?.length) {
      where.push(`b.status IN (${statuses.map((_, i) => `@s${i}`).join(', ')})`);
      statuses.forEach((s, i) => {
        params[`s${i}`] = s;
      });
    }
    return this.db
      .prepare(
        `SELECT b.*, p.name AS pc_name, COALESCE(u.windows_display_name, u.name) AS player_name, s.id AS session_id
         FROM bookings b
         JOIN pcs p ON p.id = b.pc_id
         JOIN users u ON u.id = b.user_id
         LEFT JOIN sessions s ON s.booking_id = b.id
         WHERE ${where.join(' AND ')}
         ORDER BY b.starts_at`,
      )
      .all(params)
      .map((r) => this.toDto(r, viewer));
  }

  dto(id, viewer) {
    const row = this.db
      .prepare(
        `SELECT b.*, p.name AS pc_name, COALESCE(u.windows_display_name, u.name) AS player_name, s.id AS session_id
         FROM bookings b JOIN pcs p ON p.id = b.pc_id JOIN users u ON u.id = b.user_id
         LEFT JOIN sessions s ON s.booking_id = b.id WHERE b.id = ?`,
      )
      .get(id);
    if (!row) throw notFound('Booking');
    return this.toDto(row, viewer);
  }

  #validate({ user, pc, startsAt, endsAt, source, now }) {
    if (user.status !== 'approved') throw forbidden('Your account is waiting for approval.');
    if (!pc.enabled) throw conflict('PC_DISABLED', `${pc.name} is currently disabled.`);
    if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || endsAt <= startsAt) {
      throw badRequest('INVALID_TIME', 'End time must be after start time.');
    }
    const slot = this.config.BOOKING_SLOT_MINUTES;
    if (source !== 'instant' && !isAlignedTo(startsAt, slot)) {
      throw badRequest('UNALIGNED', `Bookings start on ${slot}-minute boundaries.`);
    }
    if (!isAlignedTo(endsAt, slot) && source !== 'instant') {
      throw badRequest('UNALIGNED', `Bookings end on ${slot}-minute boundaries.`);
    }
    const duration = endsAt - startsAt;
    if (duration < minutes(this.config.BOOKING_MIN_MINUTES) - 1000 && source !== 'admin') {
      throw badRequest('TOO_SHORT', `The minimum booking is ${this.config.BOOKING_MIN_MINUTES} minutes.`);
    }
    if (duration > minutes(this.config.BOOKING_MAX_MINUTES) && source !== 'admin') {
      throw badRequest('TOO_LONG', `The maximum booking is ${this.config.BOOKING_MAX_MINUTES} minutes.`);
    }
    if (endsAt <= now) throw badRequest('IN_PAST', 'That time slot is already over.');
    if (source === 'scheduled' && startsAt < now - minutes(slot)) throw badRequest('IN_PAST', 'That time slot has already started.');
    if (startsAt > now + this.config.BOOKING_MAX_ADVANCE_DAYS * 86_400_000) {
      throw badRequest('TOO_FAR', `You can book up to ${this.config.BOOKING_MAX_ADVANCE_DAYS} days ahead.`);
    }
    if (source !== 'admin') {
      const active = this.db
        .prepare("SELECT COUNT(*) AS n FROM bookings WHERE user_id = ? AND status IN ('scheduled','active') AND ends_at > ?")
        .get(user.id, now).n;
      if (active >= this.config.BOOKING_MAX_ACTIVE_PER_USER) {
        throw conflict('TOO_MANY_BOOKINGS', `You already have ${active} upcoming bookings (limit ${this.config.BOOKING_MAX_ACTIVE_PER_USER}).`);
      }
    }
    const clash = this.db
      .prepare(
        `SELECT b.id, p.name FROM bookings b JOIN pcs p ON p.id = b.pc_id
         WHERE b.user_id = ? AND b.status IN ('scheduled','active') AND b.starts_at < ? AND ? < b.ends_at LIMIT 1`,
      )
      .get(user.id, endsAt, startsAt);
    if (clash) throw conflict('USER_BUSY', `You already have ${clash.name} booked at that time.`);
  }

  /**
   * @param {object} p
   * @param {object} p.user users row of the person the booking is for
   * @param {number} p.pcId
   * @param {number} p.startsAt
   * @param {number} p.endsAt
   * @param {'scheduled'|'instant'|'admin'} [p.source]
   * @param {string} [p.note]
   * @param {object} [p.actor] who is creating it (defaults to user)
   */
  async create({ user, pcId, startsAt, endsAt, source = 'scheduled', note = null, actor }) {
    const now = this.now();
    const pc = this.pcs.getOrThrow(pcId);
    const by = actor ?? user;
    startsAt = Math.trunc(Number(startsAt));
    endsAt = Math.trunc(Number(endsAt));
    this.#validate({ user, pc, startsAt, endsAt, source, now });

    await this.registry.guard('beforeBookingCreate', {
      user: toUserSnapshot(user),
      pc: toPcSnapshot(pc),
      startsAt,
      endsAt,
      source,
    });

    let id;
    try {
      id = immediate(this.db, () => {
        const overlap = this.db
          .prepare(
            `SELECT starts_at, ends_at FROM bookings
             WHERE pc_id = ? AND status IN ('scheduled','active') AND starts_at < ? AND ? < ends_at LIMIT 1`,
          )
          .get(pc.id, endsAt, startsAt);
        if (overlap) {
          throw conflict('BOOKING_OVERLAP', `${pc.name} is already booked during that time.`, {
            conflictStartsAt: overlap.starts_at,
            conflictEndsAt: overlap.ends_at,
          });
        }
        if (source === 'instant') {
          const live = this.db.prepare("SELECT 1 FROM sessions WHERE pc_id = ? AND status IN ('provisioning','active','ending')").get(pc.id);
          if (live) throw conflict('PC_BUSY', `${pc.name} is in use right now.`);
        }
        return Number(
          this.db
            .prepare(
              `INSERT INTO bookings (user_id, pc_id, starts_at, ends_at, status, source, note, created_by, created_at, updated_at)
               VALUES (?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?)`,
            )
            .run(user.id, pc.id, startsAt, endsAt, source, note ? String(note).slice(0, 200) : null, by.id, now, now).lastInsertRowid,
        );
      });
    } catch (err) {
      throw fromSqliteError(err) ?? err;
    }

    const booking = this.get(id);
    this.audit.write({
      action: 'booking.created',
      actorUserId: by.id,
      targetType: 'booking',
      targetId: id,
      details: { pcId: pc.id, userId: user.id, startsAt, endsAt, source },
    });
    await this.registry.emit('onBookingCreated', { booking: toBookingSnapshot(booking), user: toUserSnapshot(user), pc: toPcSnapshot(pc) });
    this.notifier.broadcast('bookings', { reason: 'created', bookingId: id, pcId: pc.id });
    await this.pcs.refreshStatus(pc.id, 'booking_created');
    return booking;
  }

  /** "Connect now": from now until now + minutes (end rounded up to the slot grid). */
  async createInstant({ user, pcId, durationMinutes, actor }) {
    const now = this.now();
    const slot = minutes(this.config.BOOKING_SLOT_MINUTES);
    const wanted = Math.max(Number(durationMinutes) || this.config.BOOKING_MIN_MINUTES, this.config.BOOKING_MIN_MINUTES);
    let endsAt = Math.ceil((now + minutes(wanted)) / slot) * slot;
    if (endsAt - now > minutes(this.config.BOOKING_MAX_MINUTES)) endsAt -= slot;
    // Never run into the next booking: clip to it if it starts sooner.
    const next = this.db
      .prepare("SELECT starts_at FROM bookings WHERE pc_id = ? AND status IN ('scheduled','active') AND starts_at >= ? ORDER BY starts_at LIMIT 1")
      .get(Number(pcId), now);
    if (next && next.starts_at < endsAt) endsAt = next.starts_at;
    if (endsAt - now < minutes(Math.min(15, this.config.BOOKING_MIN_MINUTES))) {
      throw conflict('PC_BOOKED_SOON', 'This PC is booked too soon to start a session now.');
    }
    return this.create({ user, pcId, startsAt: now, endsAt, source: 'instant', actor });
  }

  /** Cancel by owner (before it starts) or admin (anytime, ends a live session first). */
  async cancel(id, actor, { reason = 'cancelled_by_user', sessions } = {}) {
    const b = this.getOrThrow(id);
    if (actor && actor.role !== 'admin' && b.user_id !== actor.id) throw forbidden('You can only cancel your own bookings.');
    if (!['scheduled', 'active'].includes(b.status)) throw conflict('NOT_CANCELLABLE', `This booking is already ${b.status}.`);
    if (b.status === 'active') {
      if (!sessions) throw conflict('BOOKING_ACTIVE', 'Disconnect the running session instead.');
      const s = this.db.prepare("SELECT id FROM sessions WHERE booking_id = ? AND status IN ('provisioning','active')").get(b.id);
      if (s) await sessions.end(s.id, { reason: 'admin_revoke', actor });
      return this.get(id);
    }
    const now = this.now();
    this.db
      .prepare("UPDATE bookings SET status = 'cancelled', cancelled_by = ?, cancel_reason = ?, updated_at = ? WHERE id = ?")
      .run(actor?.id ?? null, reason, now, id);
    const updated = this.get(id);
    this.audit.write({ action: 'booking.cancelled', actorUserId: actor?.id ?? null, targetType: 'booking', targetId: id, details: { reason } });
    await this.registry.emit('onBookingCancelled', { booking: toBookingSnapshot(updated), cancelledBy: actor?.id ?? null, reason });
    if (actor && actor.id !== b.user_id) {
      this.notifier.notify(b.user_id, { kind: 'warning', title: 'Your booking was cancelled', body: `An admin cancelled your booking (${reason}).` });
    }
    this.notifier.broadcast('bookings', { reason: 'cancelled', bookingId: id, pcId: b.pc_id });
    await this.pcs.refreshStatus(b.pc_id, 'booking_cancelled');
    return updated;
  }

  /** Sweep: scheduled bookings nobody connected to. */
  async markNoShows() {
    const now = this.now();
    const grace = minutes(this.config.BOOKING_NO_SHOW_GRACE_MINUTES);
    const rows = this.db
      .prepare(
        `SELECT b.* FROM bookings b LEFT JOIN sessions s ON s.booking_id = b.id
         WHERE b.status = 'scheduled' AND s.id IS NULL AND (b.starts_at + ? < ? OR b.ends_at <= ?)`,
      )
      .all(grace, now, now);
    for (const b of rows) {
      this.db.prepare("UPDATE bookings SET status = 'no_show', cancel_reason = 'no_show', updated_at = ? WHERE id = ? AND status = 'scheduled'").run(now, b.id);
      const updated = this.get(b.id);
      this.audit.write({ action: 'booking.no_show', targetType: 'booking', targetId: b.id, details: { userId: b.user_id, pcId: b.pc_id } });
      this.notifier.notify(b.user_id, { kind: 'info', title: 'Booking released', body: 'You did not connect in time, so the PC was released for others.' });
      await this.registry.emit('onBookingCancelled', { booking: toBookingSnapshot(updated), cancelledBy: null, reason: 'no_show' });
      this.notifier.broadcast('bookings', { reason: 'no_show', bookingId: b.id, pcId: b.pc_id });
      await this.pcs.refreshStatus(b.pc_id, 'booking_no_show');
    }
    return rows.length;
  }

  /** Sweep: fire onBookingUpcoming once per booking, `lead` minutes before start. */
  async fireUpcoming() {
    const lead = this.registry.bookingLeadMinutes();
    if (!lead) return 0;
    const now = this.now();
    const rows = this.db
      .prepare(
        `SELECT * FROM bookings WHERE status = 'scheduled' AND upcoming_notified_at IS NULL
         AND starts_at - ? <= ? AND ends_at > ?`,
      )
      .all(minutes(lead), now, now);
    for (const b of rows) {
      this.db.prepare('UPDATE bookings SET upcoming_notified_at = ? WHERE id = ?').run(now, b.id);
      const pc = this.pcs.get(b.pc_id);
      if (!pc) continue;
      await this.registry.emit('onBookingUpcoming', {
        booking: toBookingSnapshot(b),
        pc: toPcSnapshot(pc, this.pcs.statusOf(pc.id)),
        minutesUntilStart: Math.max(0, Math.round((b.starts_at - now) / 60_000)),
      });
    }
    return rows.length;
  }
}
