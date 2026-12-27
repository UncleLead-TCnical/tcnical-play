/**
 * Playtime & Quota module (id: playtime-quota).
 *
 * - Tracks playtime per user, PC and day (APP_TIMEZONE), shown to members
 *   ("Time left today") and admins (stats, per-user policies, bonuses).
 * - Enforces daily/weekly limits:
 *     beforeBookingCreate  veto bookings that would not fit (ENFORCE_ON_BOOKING)
 *     beforeSessionStart   veto when nothing is left
 *     onSessionStart + job cut the session's end to the remaining quota, so
 *                          the core expires it with reason "quota" and runs
 *                          the normal revocation
 * - Warns at WARN_MINUTES thresholds before the quota cut-off.
 * - Provides the "quota" service: usage(userId), stats(days), weeklyFamilySeconds().
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { definePlugin } from '../../core/plugins/definePlugin.js';
import { envBool, envInt, envMinutesList, envOptionalInt } from '../../lib/zodEnv.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { dayKey } from '../../lib/time.js';
import { createQuotaService } from './lib/quota.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export const configSchema = z.object({
  DEFAULT_DAILY_MINUTES: envOptionalInt(180, 0, 1440),
  DEFAULT_WEEKLY_MINUTES: envOptionalInt(840, 0, 10080),
  WEEK_STARTS_ON: z.enum(['monday', 'sunday']).default('monday'),
  WARN_MINUTES: envMinutesList([15, 5, 1]),
  ENFORCE_ON_BOOKING: envBool(true),
  ENFORCE_FOR_ADMINS: envBool(false),
  ROLLUP_INTERVAL_SECONDS: envInt(60, 10, 3600),
});

/** Cut a live session to the user's remaining quota and send threshold warnings. */
async function enforceSession(ctx, session) {
  const quota = ctx.services.get('quota');
  const u = quota.usage(session.user_id);
  if (u.remainingSeconds === null) return;
  const now = ctx.now();
  const cutoff = now + u.remainingSeconds * 1000;
  if (cutoff < session.ends_at - 1000) {
    await ctx.services.get('sessions').shortenSession(session.id, cutoff, 'quota');
  }
  const minutesLeft = Math.ceil(u.remainingSeconds / 60);
  const due = ctx.config.WARN_MINUTES.filter((t) => minutesLeft <= t);
  if (!due.length || cutoff >= session.ends_at + 1000) return;
  const t = Math.min(...due);
  const already = ctx.db.prepare('SELECT 1 FROM playtime_quota_warnings WHERE session_id = ? AND minutes_left <= ?').get(session.id, t);
  if (already) return;
  ctx.db.prepare('INSERT OR IGNORE INTO playtime_quota_warnings (session_id, minutes_left, sent_at) VALUES (?, ?, ?)').run(session.id, t, now);
  ctx.services.get('notify').notify(session.user_id, {
    kind: 'warning',
    title: `Playtime limit in ${minutesLeft} minute${minutesLeft === 1 ? '' : 's'}`,
    body: 'Your daily or weekly playtime is almost used up. The session will disconnect automatically.',
    sessionId: session.id,
    source: 'playtime-quota',
  });
}

export default definePlugin({
  id: 'playtime-quota',
  name: 'Playtime & Quota',
  version: '1.0.0',
  description: 'Tracks playtime and enforces daily/weekly limits with warnings before auto-disconnect.',
  priority: 20,
  configSchema,
  migrationsDir: path.join(here, 'migrations'),

  hooks: {
    async onRegister(ctx) {
      ctx.services.provide('quota', createQuotaService(ctx));
    },

    async beforeBookingCreate(ctx, { user, startsAt, endsAt, source }) {
      // "Connect now" is not blocked here: beforeSessionStart refuses when nothing is
      // left, and onSessionStart cuts the session to the remaining quota.
      if (!ctx.config.ENFORCE_ON_BOOKING || source === 'admin' || source === 'instant') return;
      const fit = ctx.services.get('quota').bookingFits(user.id, startsAt, endsAt);
      if (!fit.ok) ctx.veto(fit.message, { code: fit.code });
    },

    async beforeSessionStart(ctx, { user }) {
      const u = ctx.services.get('quota').usage(user.id);
      if (u.remainingSeconds !== null && u.remainingSeconds < 60) {
        ctx.veto('Your playtime for today or this week is used up.', {
          code: 'QUOTA_EXHAUSTED',
          details: { resetsAt: u.resetsAt },
        });
      }
    },

    async onSessionStart(ctx, { session }) {
      const row = ctx.db.prepare('SELECT * FROM sessions WHERE id = ?').get(session.id);
      if (row) await enforceSession(ctx, row);
    },

    async beforeSessionExtend(ctx, { user, session, endsAt }) {
      const u = ctx.services.get('quota').usage(user.id);
      if (u.remainingSeconds === null) return;
      const cutoff = ctx.now() + u.remainingSeconds * 1000;
      if (endsAt <= cutoff + 1000) return;
      const left = Math.max(0, Math.floor((cutoff - session.endsAt) / 60_000));
      ctx.veto(`That is more than your playtime limit. You can add up to ${left} minutes.`, { code: 'QUOTA_EXCEEDED' });
    },

    async onSessionExtended(ctx, { session }) {
      // The warnings already sent were for the old end.
      ctx.db.prepare('DELETE FROM playtime_quota_warnings WHERE session_id = ?').run(session.id);
    },

    async onSessionEnd(ctx, { session }) {
      const row = ctx.db.prepare('SELECT * FROM sessions WHERE id = ?').get(session.id);
      if (row) ctx.services.get('quota').creditSession(row);
    },
  },

  jobs: [
    {
      name: 'rollup',
      intervalMs: 60_000,
      timeoutMs: 60_000,
      run: async (ctx) => ctx.services.get('quota').rollup(),
    },
    {
      name: 'enforce',
      intervalMs: 30_000,
      timeoutMs: 60_000,
      run: async (ctx) => {
        const live = ctx.db.prepare("SELECT * FROM sessions WHERE status = 'active'").all();
        for (const s of live) await enforceSession(ctx, s);
      },
    },
  ],

  routes(app, ctx) {
    const admin = ctx.http.requireRole('admin');
    const signedIn = ctx.http.requireRole('member');
    const quota = () => ctx.services.get('quota');
    const userOr404 = (id) => {
      const u = ctx.db.prepare('SELECT id, name, email, role FROM users WHERE id = ?').get(Number(id));
      if (!u) throw notFound('User');
      return u;
    };
    const parseLimit = (v, max, label) => {
      if (v === null || v === '' || v === undefined) return null;
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > max) throw badRequest('INVALID_LIMIT', `${label} must be empty (unlimited) or 0-${max} minutes.`);
      return n;
    };

    app.get('/me', { preHandler: signedIn }, async (request) => {
      const stats = ctx.db
        .prepare('SELECT day, SUM(seconds) AS seconds FROM playtime_quota_daily WHERE user_id = ? GROUP BY day ORDER BY day DESC LIMIT 14')
        .all(request.user.id);
      return { usage: quota().usage(request.user.id), history: stats };
    });

    app.get('/users/:userId/usage', { preHandler: admin }, async (request) => {
      const u = userOr404(request.params.userId);
      return { user: u, usage: quota().usage(u.id) };
    });

    app.get('/stats', { preHandler: admin }, async (request) => {
      const days = Math.min(Math.max(Number(request.query?.days) || 7, 1), 90);
      return quota().stats(days);
    });

    app.get('/policies', { preHandler: admin }, async () => {
      const users = ctx.db.prepare("SELECT id, name, email, role, windows_display_name FROM users WHERE status <> 'disabled' ORDER BY name").all();
      return {
        defaults: { dailyMinutes: ctx.config.DEFAULT_DAILY_MINUTES, weeklyMinutes: ctx.config.DEFAULT_WEEKLY_MINUTES, weekStartsOn: ctx.config.WEEK_STARTS_ON },
        policies: users.map((u) => ({
          userId: u.id,
          name: u.windows_display_name ?? u.name,
          email: u.email,
          role: u.role,
          ...quota().policyFor(u.id),
          usage: quota().usage(u.id),
        })),
      };
    });

    app.put('/policies/:userId', { preHandler: admin }, async (request) => {
      const u = userOr404(request.params.userId);
      const b = request.body ?? {};
      const daily = parseLimit(b.dailyMinutes, 1440, 'Daily limit');
      const weekly = parseLimit(b.weeklyMinutes, 10080, 'Weekly limit');
      ctx.db
        .prepare(
          `INSERT INTO playtime_quota_policies (user_id, enabled, daily_minutes, weekly_minutes, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET enabled = excluded.enabled, daily_minutes = excluded.daily_minutes,
             weekly_minutes = excluded.weekly_minutes, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        )
        .run(u.id, b.enabled === false ? 0 : 1, daily, weekly, request.user.id, ctx.now());
      ctx.audit('policy_updated', { targetType: 'user', targetId: u.id, actorUserId: request.user.id, details: { enabled: b.enabled !== false, daily, weekly } });
      return { userId: u.id, ...quota().policyFor(u.id), usage: quota().usage(u.id) };
    });

    app.delete('/policies/:userId', { preHandler: admin }, async (request) => {
      const u = userOr404(request.params.userId);
      ctx.db.prepare('DELETE FROM playtime_quota_policies WHERE user_id = ?').run(u.id);
      ctx.audit('policy_reset', { targetType: 'user', targetId: u.id, actorUserId: request.user.id });
      return { userId: u.id, ...quota().policyFor(u.id) };
    });

    app.get('/bonuses', { preHandler: admin }, async (request) => {
      const { userId } = request.query ?? {};
      const rows = ctx.db
        .prepare(
          `SELECT b.*, u.name AS user_name FROM playtime_quota_bonuses b JOIN users u ON u.id = b.user_id
           ${userId ? 'WHERE b.user_id = @userId' : ''} ORDER BY b.day DESC, b.id DESC LIMIT 200`,
        )
        .all({ userId: userId ? Number(userId) : undefined });
      return {
        bonuses: rows.map((r) => ({ id: r.id, userId: r.user_id, userName: r.user_name, day: r.day, extraMinutes: r.extra_minutes, reason: r.reason, createdAt: r.created_at })),
      };
    });

    app.post('/bonuses', { preHandler: admin }, async (request) => {
      const b = request.body ?? {};
      const u = userOr404(b.userId);
      const day = b.day ?? dayKey(ctx.now(), ctx.app.APP_TIMEZONE || 'UTC');
      if (!DAY_RE.test(day)) throw badRequest('INVALID_DAY', 'Day must be YYYY-MM-DD.');
      const extra = Number(b.extraMinutes);
      if (!Number.isInteger(extra) || extra < 1 || extra > 1440) throw badRequest('INVALID_MINUTES', 'Extra minutes must be 1-1440.');
      const id = Number(
        ctx.db
          .prepare('INSERT INTO playtime_quota_bonuses (user_id, day, extra_minutes, reason, granted_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(u.id, day, extra, b.reason ? String(b.reason).slice(0, 200) : null, request.user.id, ctx.now()).lastInsertRowid,
      );
      ctx.audit('bonus_granted', { targetType: 'user', targetId: u.id, actorUserId: request.user.id, details: { day, extra } });
      ctx.services.get('notify').notify(u.id, { kind: 'success', title: `+${extra} minutes of playtime`, body: b.reason ? String(b.reason) : `Bonus for ${day}.`, source: 'playtime-quota' });
      return { id, userId: u.id, day, extraMinutes: extra, usage: quota().usage(u.id) };
    });

    app.delete('/bonuses/:id', { preHandler: admin }, async (request) => {
      const n = ctx.db.prepare('DELETE FROM playtime_quota_bonuses WHERE id = ?').run(Number(request.params.id)).changes;
      if (!n) throw notFound('Bonus');
      ctx.audit('bonus_removed', { targetType: 'bonus', targetId: request.params.id, actorUserId: request.user.id });
      return { ok: true };
    });
  },

  ui: {
    adminTabs: [{ id: 'quotas', label: 'Playtime & Quotas', icon: 'hourglass', order: 30 }],
    sessionPanels: [{ id: 'remaining', label: 'Time left today', icon: 'hourglass', order: 20, roles: ['admin', 'member'] }],
    userMenuItems: [{ id: 'my-playtime', label: 'My playtime', icon: 'chart', order: 20, roles: ['admin', 'member'] }],
  },
});
