/**
 * Wake-on-LAN & Power Control module (id: wol-power).
 *
 * - Wakes a PC with a magic packet (UDP 9 from this server, or via the
 *   OPNsense os-wol API on the VLAN 50 interface) before a booking starts,
 *   when a session starts on a sleeping PC, or when someone presses Wake.
 * - Gracefully shuts a PC down through the host agent (Stop-Computer after a
 *   visible notice) after the last session, unless another booking is close.
 * - Provides the "power" service used by the session engine:
 *     wake(pc, opts), wakeAndWait(pc, opts), shutdown(pc, opts),
 *     scheduleShutdown(pc, opts), cancelPendingShutdowns(pcId, reason)
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { definePlugin } from '../../core/plugins/definePlugin.js';
import { envBool, envInt } from '../../lib/zodEnv.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { isIPv4 } from '../../core/net.js';
import { sendMagicPacket } from './lib/magicPacket.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const configSchema = z.object({
  WOL_METHOD: z.enum(['udp', 'opnsense']).default('opnsense'),
  WOL_BROADCAST_ADDRESS: z.string().refine(isIPv4, 'Must be an IPv4 address').default('10.10.50.255'),
  WOL_UDP_PORT: envInt(9, 1, 65535),
  OPNSENSE_WOL_INTERFACE: z.string().default(''),
  WAKE_LEAD_MINUTES: envInt(3, 0, 120),
  WAKE_ON_SESSION_START: envBool(true),
  WAKE_TIMEOUT_SECONDS: envInt(120, 1, 900),
  WAKE_RETRIES: envInt(2, 0, 10),
  SHUTDOWN_AFTER_SESSION: envBool(true),
  SHUTDOWN_DELAY_MINUTES: envInt(10, 0, 1440),
  SHUTDOWN_GRACE_SECONDS: envInt(60, 0, 600),
  MEMBERS_CAN_WAKE: envBool(true),
  /** test hook: agent poll interval while waiting for a woken PC */
  WAKE_POLL_MS: envInt(5000, 50, 60000),
}).refine((c) => c.WOL_METHOD !== 'opnsense' || (c.OPNSENSE_WOL_INTERFACE && !/^YOUR_/.test(c.OPNSENSE_WOL_INTERFACE)), {
  message: 'OPNSENSE_WOL_INTERFACE (e.g. opt2) is required when WOL_METHOD=opnsense',
  path: ['OPNSENSE_WOL_INTERFACE'],
});

function actionDto(r) {
  return {
    id: r.id,
    pcId: r.pc_id,
    pcName: r.pc_name ?? null,
    action: r.action,
    trigger: r.trigger_source,
    method: r.method,
    sessionId: r.session_id,
    requestedBy: r.requested_by,
    requestedByName: r.requested_by_name ?? null,
    status: r.status,
    scheduledFor: r.scheduled_for,
    attempts: r.attempts,
    error: r.error,
    createdAt: r.created_at,
    completedAt: r.completed_at,
  };
}

/** Build the power service bound to a plugin context. */
export function createPowerService(ctx) {
  const db = ctx.db;
  const cfg = ctx.config;
  const svc = (name) => ctx.services.get(name);

  const insert = db.prepare(
    `INSERT INTO wol_power_actions (pc_id, action, trigger_source, method, session_id, requested_by, status, scheduled_for, created_at)
     VALUES (@pcId, @action, @trigger, @method, @sessionId, @requestedBy, @status, @scheduledFor, @now)`,
  );
  const finish = db.prepare('UPDATE wol_power_actions SET status = ?, error = ?, attempts = attempts + 1, completed_at = ? WHERE id = ?');
  const markSent = db.prepare("UPDATE wol_power_actions SET status = 'sent', attempts = attempts + 1 WHERE id = ?");

  function settingsFor(pcId) {
    const row = db.prepare('SELECT * FROM wol_power_pc_settings WHERE pc_id = ?').get(pcId);
    return {
      autoWake: row?.auto_wake === null || row?.auto_wake === undefined ? true : row.auto_wake === 1,
      autoShutdown: row?.auto_shutdown === null || row?.auto_shutdown === undefined ? cfg.SHUTDOWN_AFTER_SESSION : row.auto_shutdown === 1,
      shutdownDelayMinutes: row?.shutdown_delay_minutes ?? cfg.SHUTDOWN_DELAY_MINUTES,
      overrides: Boolean(row),
    };
  }

  function cancelPendingShutdowns(pcId, reason) {
    const n = db
      .prepare("UPDATE wol_power_actions SET status = 'cancelled', error = ?, completed_at = ? WHERE pc_id = ? AND action = 'shutdown' AND status = 'pending'")
      .run(reason, ctx.now(), pcId).changes;
    if (n) ctx.audit('shutdown_cancelled', { targetType: 'pc', targetId: pcId, details: { reason, count: n } });
    return n;
  }

  async function sendWake(pc) {
    if (cfg.WOL_METHOD === 'opnsense') {
      await svc('opnsense').wake(cfg.OPNSENSE_WOL_INTERFACE, pc.mac_address);
      return 'opnsense';
    }
    await sendMagicPacket({ mac: pc.mac_address, address: cfg.WOL_BROADCAST_ADDRESS, port: cfg.WOL_UDP_PORT });
    return 'udp';
  }

  /** Send one wake request. Does not wait for the PC. */
  async function wake(pc, { trigger = 'manual', requestedBy = null, sessionId = null } = {}) {
    cancelPendingShutdowns(pc.id, 'wake requested');
    const id = Number(
      insert.run({ pcId: pc.id, action: 'wake', trigger, method: cfg.WOL_METHOD, sessionId, requestedBy, status: 'pending', scheduledFor: null, now: ctx.now() })
        .lastInsertRowid,
    );
    try {
      const method = await sendWake(pc);
      markSent.run(id);
      ctx.audit('wake_sent', { targetType: 'pc', targetId: pc.id, actorUserId: requestedBy, details: { method, trigger, mac: pc.mac_address } });
      svc('notify').broadcast('pc_status', { pcId: pc.id, status: 'waking', powerState: pc.power_state, cause: 'wake_sent' });
      return { actionId: id, method };
    } catch (err) {
      finish.run('failed', err.message, ctx.now(), id);
      ctx.audit('wake_failed', { targetType: 'pc', targetId: pc.id, severity: 'error', details: { error: err.message } });
      throw new AppError(502, 'WAKE_FAILED', `Could not send the wake signal to ${pc.name}: ${err.message}`);
    }
  }

  /** Wake and wait until the agent answers /health (retries per config). */
  async function wakeAndWait(pc, opts = {}) {
    const agent = svc('agent');
    const pcs = svc('pcs');
    try {
      const health = await agent.health(pc);
      await pcs.recordHeartbeat(pc.id, health);
      return { alreadyOnline: true };
    } catch {
      /* asleep or off: wake it */
    }
    const deadlinePerAttempt = cfg.WAKE_TIMEOUT_SECONDS * 1000;
    let lastActionId = null;
    for (let attempt = 0; attempt <= cfg.WAKE_RETRIES; attempt += 1) {
      const { actionId } = await wake(pc, opts);
      lastActionId = actionId;
      const until = Date.now() + deadlinePerAttempt;
      while (Date.now() < until) {
        await sleep(cfg.WAKE_POLL_MS);
        try {
          const health = await agent.health(pc);
          await pcs.recordHeartbeat(pc.id, health);
          finish.run('succeeded', null, ctx.now(), actionId);
          ctx.audit('wake_confirmed', { targetType: 'pc', targetId: pc.id, details: { attempt: attempt + 1 } });
          return { alreadyOnline: false, attempts: attempt + 1 };
        } catch {
          /* keep waiting */
        }
      }
    }
    if (lastActionId) finish.run('failed', 'PC did not come online', ctx.now(), lastActionId);
    ctx.audit('wake_timeout', { targetType: 'pc', targetId: pc.id, severity: 'error', details: { retries: cfg.WAKE_RETRIES } });
    throw new AppError(503, 'WAKE_TIMEOUT', `${pc.name} did not wake up. Check that it is plugged in and Wake-on-LAN is enabled.`);
  }

  /** Graceful shutdown/restart now (via the agent). */
  async function shutdown(pc, { trigger = 'manual', requestedBy = null, sessionId = null, delaySeconds = cfg.SHUTDOWN_GRACE_SECONDS, restart = false, force = false, actionId = null } = {}) {
    const live = db.prepare("SELECT id FROM sessions WHERE pc_id = ? AND status IN ('provisioning','active','ending')").get(pc.id);
    if (live && !force) throw conflict('PC_IN_SESSION', `${pc.name} has a running session. End it first or use force.`);
    const id =
      actionId ??
      Number(
        insert.run({
          pcId: pc.id,
          action: restart ? 'restart' : 'shutdown',
          trigger,
          method: 'agent',
          sessionId,
          requestedBy,
          status: 'pending',
          scheduledFor: null,
          now: ctx.now(),
        }).lastInsertRowid,
      );
    try {
      const agent = svc('agent');
      if (restart) await agent.restart(pc, { delaySeconds });
      else await agent.shutdown(pc, { delaySeconds });
      finish.run('succeeded', null, ctx.now(), id);
      ctx.audit(restart ? 'restart_sent' : 'shutdown_sent', { targetType: 'pc', targetId: pc.id, actorUserId: requestedBy, details: { trigger, delaySeconds } });
      if (!restart) await svc('pcs').setPowerState(pc.id, 'sleeping', 'graceful_shutdown');
      return { actionId: id };
    } catch (err) {
      finish.run('failed', err.message, ctx.now(), id);
      ctx.audit('shutdown_failed', { targetType: 'pc', targetId: pc.id, severity: 'error', details: { error: err.message } });
      throw new AppError(502, 'SHUTDOWN_FAILED', `Could not shut down ${pc.name}: ${err.message}`);
    }
  }

  async function cancelShutdown(pc, { requestedBy = null } = {}) {
    const pending = cancelPendingShutdowns(pc.id, 'cancelled by admin');
    let agentCancelled = false;
    try {
      const res = await svc('agent').cancelShutdown(pc);
      agentCancelled = Boolean(res.cancelled);
    } catch {
      /* PC may already be off */
    }
    db.prepare(
      `INSERT INTO wol_power_actions (pc_id, action, trigger_source, method, requested_by, status, created_at, completed_at, attempts)
       VALUES (?, 'cancel_shutdown', 'manual', 'agent', ?, 'succeeded', ?, ?, 1)`,
    ).run(pc.id, requestedBy, ctx.now(), ctx.now());
    return { pendingCancelled: pending, agentCancelled };
  }

  function scheduleShutdown(pc, { trigger = 'session_end', sessionId = null, delayMinutes }) {
    cancelPendingShutdowns(pc.id, 'rescheduled');
    const when = ctx.now() + delayMinutes * 60_000;
    const id = Number(
      insert.run({ pcId: pc.id, action: 'shutdown', trigger, method: 'agent', sessionId, requestedBy: null, status: 'pending', scheduledFor: when, now: ctx.now() })
        .lastInsertRowid,
    );
    ctx.audit('shutdown_scheduled', { targetType: 'pc', targetId: pc.id, details: { at: when, trigger, sessionId } });
    return { actionId: id, scheduledFor: when };
  }

  /** Job: execute due shutdowns unless the PC is needed again soon. */
  async function processQueue() {
    const now = ctx.now();
    const due = db
      .prepare("SELECT * FROM wol_power_actions WHERE action = 'shutdown' AND status = 'pending' AND scheduled_for IS NOT NULL AND scheduled_for <= ?")
      .all(now);
    for (const a of due) {
      const pc = svc('pcs').get(a.pc_id);
      if (!pc) continue;
      const live = db.prepare("SELECT 1 FROM sessions WHERE pc_id = ? AND status IN ('provisioning','active','ending')").get(pc.id);
      const settings = settingsFor(pc.id);
      const soon = db
        .prepare("SELECT 1 FROM bookings WHERE pc_id = ? AND status IN ('scheduled','active') AND starts_at <= ? AND ends_at > ?")
        .get(pc.id, now + (settings.shutdownDelayMinutes + cfg.WAKE_LEAD_MINUTES) * 60_000, now);
      if (live || soon) {
        finish.run('cancelled', live ? 'PC in use' : 'another booking starts soon', now, a.id);
        continue;
      }
      try {
        await shutdown(pc, { trigger: a.trigger_source, sessionId: a.session_id, actionId: a.id });
      } catch (err) {
        ctx.logger.warn({ err: err.message, pcId: pc.id }, 'scheduled shutdown failed');
      }
    }
    return due.length;
  }

  return { wake, wakeAndWait, shutdown, cancelShutdown, scheduleShutdown, cancelPendingShutdowns, processQueue, settingsFor };
}

export default definePlugin({
  id: 'wol-power',
  name: 'Wake-on-LAN & Power Control',
  version: '1.0.0',
  description: 'Wakes PCs before bookings and sessions, and shuts them down gracefully after use.',
  priority: 10,
  configSchema,
  migrationsDir: path.join(here, 'migrations'),
  bookingLeadMinutes: (config) => config.WAKE_LEAD_MINUTES,

  hooks: {
    async onRegister(ctx) {
      ctx.services.provide('power', createPowerService(ctx));
    },

    async onBookingUpcoming(ctx, { pc }) {
      const power = ctx.services.get('power');
      if (!power.settingsFor(pc.id).autoWake || pc.powerState === 'online') return;
      const row = ctx.services.get('pcs').get(pc.id);
      if (row) await power.wake(row, { trigger: 'booking_upcoming' });
    },

    async onSessionStart(ctx, { pc }) {
      ctx.services.get('power').cancelPendingShutdowns(pc.id, 'session started');
    },

    async onBookingCreated(ctx, { booking, pc }) {
      const power = ctx.services.get('power');
      const s = power.settingsFor(pc.id);
      if (booking.startsAt - ctx.now() <= (s.shutdownDelayMinutes + ctx.config.WAKE_LEAD_MINUTES) * 60_000) {
        power.cancelPendingShutdowns(pc.id, 'new booking starts soon');
      }
    },

    async onSessionEnd(ctx, { pc, session }) {
      if (!pc) return;
      const power = ctx.services.get('power');
      const s = power.settingsFor(pc.id);
      if (!s.autoShutdown) return;
      const row = ctx.services.get('pcs').get(pc.id);
      if (row) power.scheduleShutdown(row, { trigger: 'session_end', sessionId: session.id, delayMinutes: s.shutdownDelayMinutes });
    },
  },

  jobs: [
    {
      name: 'shutdown-queue',
      intervalMs: 30_000,
      timeoutMs: 120_000,
      run: (ctx) => ctx.services.get('power').processQueue(),
    },
  ],

  routes(app, ctx) {
    const admin = ctx.http.requireRole('admin');
    const signedIn = ctx.http.requireRole('member');
    const pcOr404 = (id) => {
      const pc = ctx.services.get('pcs').get(Number(id));
      if (!pc) throw notFound('PC');
      return pc;
    };

    app.post('/pcs/:pcId/wake', { preHandler: signedIn }, async (request) => {
      const pc = pcOr404(request.params.pcId);
      const user = request.user;
      if (user.status !== 'approved') throw forbidden();
      if (user.role !== 'admin') {
        if (!ctx.config.MEMBERS_CAN_WAKE) throw forbidden('Only admins can wake PCs.');
        const now = ctx.now();
        const mine = ctx.db
          .prepare("SELECT 1 FROM bookings WHERE pc_id = ? AND user_id = ? AND status IN ('scheduled','active') AND starts_at <= ? AND ends_at > ?")
          .get(pc.id, user.id, now + 60 * 60_000, now);
        const free = ctx.services.get('pcs').statusOf(pc.id) !== 'booked' && !ctx.db
          .prepare("SELECT 1 FROM bookings WHERE pc_id = ? AND status IN ('scheduled','active') AND starts_at <= ? AND ends_at > ?")
          .get(pc.id, now + 30 * 60_000, now);
        if (!mine && !free) throw forbidden('You can wake a PC that is free or that you have booked within the next hour.');
      }
      const res = await ctx.services.get('power').wake(pc, { trigger: 'manual', requestedBy: user.id });
      return { ok: true, ...res };
    });

    app.post('/pcs/:pcId/shutdown', { preHandler: admin }, async (request) => {
      const pc = pcOr404(request.params.pcId);
      const body = request.body ?? {};
      const delaySeconds = body.delaySeconds === undefined ? ctx.config.SHUTDOWN_GRACE_SECONDS : Number(body.delaySeconds);
      if (!Number.isInteger(delaySeconds) || delaySeconds < 0 || delaySeconds > 3600) throw badRequest('INVALID_DELAY', 'delaySeconds must be 0-3600.');
      return { ok: true, ...(await ctx.services.get('power').shutdown(pc, { requestedBy: request.user.id, delaySeconds, force: Boolean(body.force) })) };
    });

    app.post('/pcs/:pcId/restart', { preHandler: admin }, async (request) => {
      const pc = pcOr404(request.params.pcId);
      const body = request.body ?? {};
      return { ok: true, ...(await ctx.services.get('power').shutdown(pc, { requestedBy: request.user.id, restart: true, force: Boolean(body.force), delaySeconds: Number(body.delaySeconds ?? 30) })) };
    });

    app.post('/pcs/:pcId/cancel-shutdown', { preHandler: admin }, async (request) => {
      const pc = pcOr404(request.params.pcId);
      return { ok: true, ...(await ctx.services.get('power').cancelShutdown(pc, { requestedBy: request.user.id })) };
    });

    app.get('/actions', { preHandler: admin }, async (request) => {
      const { pcId, limit } = request.query ?? {};
      const rows = ctx.db
        .prepare(
          `SELECT a.*, p.name AS pc_name, u.name AS requested_by_name FROM wol_power_actions a
           JOIN pcs p ON p.id = a.pc_id LEFT JOIN users u ON u.id = a.requested_by
           ${pcId ? 'WHERE a.pc_id = @pcId' : ''} ORDER BY a.id DESC LIMIT @limit`,
        )
        .all({ pcId: pcId ? Number(pcId) : undefined, limit: Math.min(Number(limit) || 100, 500) });
      return { actions: rows.map(actionDto) };
    });

    app.get('/pcs/:pcId/settings', { preHandler: admin }, async (request) => {
      const pc = pcOr404(request.params.pcId);
      return { pcId: pc.id, ...ctx.services.get('power').settingsFor(pc.id), defaults: { autoShutdown: ctx.config.SHUTDOWN_AFTER_SESSION, shutdownDelayMinutes: ctx.config.SHUTDOWN_DELAY_MINUTES } };
    });

    app.put('/pcs/:pcId/settings', { preHandler: admin }, async (request) => {
      const pc = pcOr404(request.params.pcId);
      const b = request.body ?? {};
      const tri = (v) => (v === null || v === undefined ? null : v ? 1 : 0);
      const delay = b.shutdownDelayMinutes === null || b.shutdownDelayMinutes === undefined ? null : Number(b.shutdownDelayMinutes);
      if (delay !== null && (!Number.isInteger(delay) || delay < 0 || delay > 1440)) throw badRequest('INVALID_DELAY', 'Delay must be 0-1440 minutes.');
      ctx.db
        .prepare(
          `INSERT INTO wol_power_pc_settings (pc_id, auto_wake, auto_shutdown, shutdown_delay_minutes, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(pc_id) DO UPDATE SET auto_wake = excluded.auto_wake, auto_shutdown = excluded.auto_shutdown,
             shutdown_delay_minutes = excluded.shutdown_delay_minutes, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        )
        .run(pc.id, tri(b.autoWake), tri(b.autoShutdown), delay, request.user.id, ctx.now());
      ctx.audit('settings_updated', { targetType: 'pc', targetId: pc.id, actorUserId: request.user.id, details: b });
      return { pcId: pc.id, ...ctx.services.get('power').settingsFor(pc.id) };
    });
  },

  ui: {
    adminTabs: [{ id: 'power', label: 'Power Controls', icon: 'power', order: 40 }],
    fleetCardActions: [
      { id: 'wake', label: 'Wake PC', icon: 'zap', order: 10, roles: ['admin', 'member'], endpoint: '/pcs/:pcId/wake' },
      { id: 'shutdown', label: 'Graceful Shutdown', icon: 'power', order: 90, roles: ['admin'], endpoint: '/pcs/:pcId/shutdown' },
    ],
  },
});
