/**
 * Playtime accounting and quota maths.
 *
 * Usage is computed exactly from the sessions table (started_at .. ended_at,
 * or now for live sessions), clipped to the day/week window in
 * APP_TIMEZONE. The playtime_quota_daily table is a rollup for statistics
 * only; enforcement never depends on the rollup job having run.
 */
import { dayKey, splitByDay, startOfDay, startOfNextDay, startOfWeek } from '../../../lib/time.js';

export function createQuotaService(ctx) {
  const db = ctx.db;
  const cfg = ctx.config;
  const tz = () => ctx.app.APP_TIMEZONE || 'UTC';

  function policyFor(userId) {
    const row = db.prepare('SELECT * FROM playtime_quota_policies WHERE user_id = ?').get(userId);
    if (!row) {
      return { custom: false, enabled: true, dailyMinutes: cfg.DEFAULT_DAILY_MINUTES, weeklyMinutes: cfg.DEFAULT_WEEKLY_MINUTES };
    }
    return { custom: true, enabled: row.enabled === 1, dailyMinutes: row.daily_minutes, weeklyMinutes: row.weekly_minutes };
  }

  function bonusMinutes(userId, from, to) {
    const fromDay = dayKey(from, tz());
    const toDay = dayKey(to - 1, tz());
    return db
      .prepare('SELECT COALESCE(SUM(extra_minutes), 0) AS m FROM playtime_quota_bonuses WHERE user_id = ? AND day >= ? AND day <= ?')
      .get(userId, fromDay, toDay).m;
  }

  /** Seconds played by `userId` inside [from, to). */
  function usedSeconds(userId, from, to, now = ctx.now()) {
    const rows = db
      .prepare(
        `SELECT started_at, COALESCE(ended_at, ?) AS stop FROM sessions
         WHERE user_id = ? AND started_at IS NOT NULL AND started_at < ? AND COALESCE(ended_at, ?) > ?`,
      )
      .all(now, userId, to, now, from);
    let ms = 0;
    for (const r of rows) ms += Math.max(0, Math.min(r.stop, to, now) - Math.max(r.started_at, from));
    return Math.floor(ms / 1000);
  }

  function isExempt(user, policy) {
    if (!policy.enabled) return true;
    if (user?.role === 'admin' && !cfg.ENFORCE_FOR_ADMINS) return true;
    return false;
  }

  /**
   * Full picture for one user at instant `at`.
   * remainingSeconds: null = unlimited.
   */
  function usage(userId, at = ctx.now()) {
    const user = db.prepare('SELECT id, role FROM users WHERE id = ?').get(userId);
    const policy = policyFor(userId);
    const dayFrom = startOfDay(at, tz());
    const dayTo = startOfNextDay(at, tz());
    const weekFrom = startOfWeek(at, tz(), cfg.WEEK_STARTS_ON);
    const dailyUsed = usedSeconds(userId, dayFrom, dayTo, at);
    const weeklyUsed = usedSeconds(userId, weekFrom, dayTo, at);
    const dailyBonus = bonusMinutes(userId, dayFrom, dayTo);
    const weeklyBonus = bonusMinutes(userId, weekFrom, dayTo);
    const dailyLimit = policy.dailyMinutes === null ? null : (policy.dailyMinutes + dailyBonus) * 60;
    const weeklyLimit = policy.weeklyMinutes === null ? null : (policy.weeklyMinutes + weeklyBonus) * 60;
    const exempt = isExempt(user, policy);
    let remaining = null;
    if (!exempt) {
      const candidates = [];
      if (dailyLimit !== null) candidates.push(dailyLimit - dailyUsed);
      if (weeklyLimit !== null) candidates.push(weeklyLimit - weeklyUsed);
      remaining = candidates.length ? Math.max(0, Math.min(...candidates)) : null;
    }
    return {
      userId,
      day: dayKey(at, tz()),
      policy,
      exempt,
      dailyUsedSeconds: dailyUsed,
      weeklyUsedSeconds: weeklyUsed,
      dailyBonusMinutes: dailyBonus,
      dailyLimitSeconds: dailyLimit,
      weeklyLimitSeconds: weeklyLimit,
      remainingSeconds: remaining,
      resetsAt: dayTo,
      weekStartsAt: weekFrom,
    };
  }

  /**
   * Would a booking [startsAt, endsAt) fit the user's quota for that day/week,
   * counting time already played and other scheduled bookings?
   * @returns {{ok: true} | {ok: false, code: string, message: string}}
   */
  function bookingFits(userId, startsAt, endsAt) {
    const user = db.prepare('SELECT id, role FROM users WHERE id = ?').get(userId);
    const policy = policyFor(userId);
    if (isExempt(user, policy)) return { ok: true };
    const now = ctx.now();
    const dayFrom = startOfDay(startsAt, tz());
    const dayTo = startOfNextDay(startsAt, tz());
    const weekFrom = startOfWeek(startsAt, tz(), cfg.WEEK_STARTS_ON);
    const scheduled = (from, to) =>
      Math.floor(
        db
          .prepare(
            `SELECT COALESCE(SUM(MIN(ends_at, @to) - MAX(starts_at, @from, @now)), 0) AS ms FROM bookings
             WHERE user_id = @userId AND status = 'scheduled' AND starts_at < @to AND ends_at > @from AND ends_at > @now`,
          )
          .get({ userId, from, to, now }).ms / 1000,
      );
    const requested = Math.floor((Math.min(endsAt, dayTo) - startsAt) / 1000);
    if (policy.dailyMinutes !== null) {
      const limit = (policy.dailyMinutes + bonusMinutes(userId, dayFrom, dayTo)) * 60;
      const committed = usedSeconds(userId, dayFrom, dayTo, now) + scheduled(dayFrom, dayTo);
      if (committed + requested > limit) {
        const left = Math.max(0, Math.floor((limit - committed) / 60));
        return { ok: false, code: 'QUOTA_DAILY', message: `This booking exceeds your daily playtime. You have ${left} minutes left that day.` };
      }
    }
    if (policy.weeklyMinutes !== null) {
      const weekTo = weekFrom + 7 * 86_400_000 + 2 * 3600_000; // DST-safe upper bound
      const limit = (policy.weeklyMinutes + bonusMinutes(userId, weekFrom, dayTo)) * 60;
      const committed = usedSeconds(userId, weekFrom, weekTo, now) + scheduled(weekFrom, weekTo);
      if (committed + Math.floor((endsAt - startsAt) / 1000) > limit) {
        const left = Math.max(0, Math.floor((limit - committed) / 60));
        return { ok: false, code: 'QUOTA_WEEKLY', message: `This booking exceeds your weekly playtime. You have ${left} minutes left this week.` };
      }
    }
    return { ok: true };
  }

  // ---- Rollup -------------------------------------------------------------------

  const upsertDaily = db.prepare(
    `INSERT INTO playtime_quota_daily (user_id, pc_id, day, seconds, sessions, updated_at) VALUES (@userId, @pcId, @day, @seconds, @sessions, @now)
     ON CONFLICT(user_id, pc_id, day) DO UPDATE SET seconds = seconds + excluded.seconds, sessions = sessions + excluded.sessions, updated_at = excluded.updated_at`,
  );

  /** Credit [counted_until, min(now, ended_at)) of one session into the daily table. */
  function creditSession(s, now = ctx.now()) {
    if (!s.started_at) return 0;
    const progress = db.prepare('SELECT * FROM playtime_quota_session_progress WHERE session_id = ?').get(s.id);
    if (progress?.finalized) return 0;
    const from = progress ? progress.counted_until : s.started_at;
    const stop = s.ended_at ? Math.min(s.ended_at, now) : now;
    const final = Boolean(s.ended_at);
    let credited = 0;
    db.transaction(() => {
      let first = !progress;
      if (stop > from) {
        for (const part of splitByDay(from, stop, tz())) {
          const secs = Math.floor((part.to - part.from) / 1000);
          upsertDaily.run({ userId: s.user_id, pcId: s.pc_id, day: part.day, seconds: secs, sessions: first ? 1 : 0, now });
          first = false;
          credited += secs;
        }
      } else if (first) {
        upsertDaily.run({ userId: s.user_id, pcId: s.pc_id, day: dayKey(s.started_at, tz()), seconds: 0, sessions: 1, now });
      }
      db.prepare(
        `INSERT INTO playtime_quota_session_progress (session_id, counted_until, finalized, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET counted_until = excluded.counted_until, finalized = excluded.finalized, updated_at = excluded.updated_at`,
      ).run(s.id, Math.max(from, stop), final ? 1 : 0, now);
    })();
    return credited;
  }

  function rollup() {
    const rows = db
      .prepare(
        `SELECT s.* FROM sessions s LEFT JOIN playtime_quota_session_progress p ON p.session_id = s.id
         WHERE s.started_at IS NOT NULL AND (p.session_id IS NULL OR p.finalized = 0)`,
      )
      .all();
    let total = 0;
    for (const s of rows) total += creditSession(s);
    return { sessions: rows.length, seconds: total };
  }

  // ---- Stats --------------------------------------------------------------------

  /** Per-user and per-PC totals for the last `days` days (live sessions included). */
  function stats(days = 7) {
    const now = ctx.now();
    const from = startOfDay(now - (days - 1) * 86_400_000, tz());
    const users = db.prepare("SELECT id, name, email, windows_display_name, role FROM users WHERE status <> 'disabled' ORDER BY name").all();
    const pcs = db.prepare('SELECT id, name FROM pcs ORDER BY sort_order, name').all();
    const sessions = db
      .prepare(`SELECT user_id, pc_id, started_at, COALESCE(ended_at, ?) AS stop FROM sessions WHERE started_at IS NOT NULL AND COALESCE(ended_at, ?) > ?`)
      .all(now, now, from);
    const perUser = new Map(users.map((u) => [u.id, 0]));
    const perPc = new Map(pcs.map((p) => [p.id, 0]));
    const perDay = new Map();
    for (const s of sessions) {
      for (const part of splitByDay(Math.max(s.started_at, from), Math.min(s.stop, now), tz())) {
        const secs = Math.floor((part.to - part.from) / 1000);
        perUser.set(s.user_id, (perUser.get(s.user_id) ?? 0) + secs);
        perPc.set(s.pc_id, (perPc.get(s.pc_id) ?? 0) + secs);
        perDay.set(part.day, (perDay.get(part.day) ?? 0) + secs);
      }
    }
    const daysList = [];
    for (let i = 0; i < days; i += 1) {
      const day = dayKey(from + i * 86_400_000 + 3600_000 * 12, tz());
      daysList.push({ day, seconds: perDay.get(day) ?? 0 });
    }
    return {
      from,
      to: now,
      days: daysList,
      totalSeconds: [...perUser.values()].reduce((a, b) => a + b, 0),
      users: users.map((u) => ({ userId: u.id, name: u.windows_display_name ?? u.name, email: u.email, seconds: perUser.get(u.id) ?? 0, usage: usage(u.id, now) })),
      pcs: pcs.map((p) => ({ pcId: p.id, name: p.name, seconds: perPc.get(p.id) ?? 0 })),
    };
  }

  /** Family playtime in the current week (admin KPI). */
  function weeklyFamilySeconds() {
    const now = ctx.now();
    const weekFrom = startOfWeek(now, tz(), cfg.WEEK_STARTS_ON);
    const rows = db
      .prepare(`SELECT started_at, COALESCE(ended_at, ?) AS stop FROM sessions WHERE started_at IS NOT NULL AND COALESCE(ended_at, ?) > ?`)
      .all(now, now, weekFrom);
    return Math.floor(rows.reduce((ms, r) => ms + Math.max(0, Math.min(r.stop, now) - Math.max(r.started_at, weekFrom)), 0) / 1000);
  }

  return { policyFor, usage, usedSeconds, bookingFits, creditSession, rollup, stats, weeklyFamilySeconds, isExempt };
}
