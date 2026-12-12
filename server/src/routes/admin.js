/**
 * /api/admin: KPIs, users & allowlist, PC fleet manager, sessions/revocation,
 * bookings on behalf of users, audit log, plugins, jobs, diagnostics.
 * Every route requires an approved admin.
 */
import { requireAdmin } from '../auth/plugin.js';
import { parse, id, epochMs, z } from '../lib/validate.js';
import { redactConfig } from '../core/config.js';

const pcInput = z.object({
  slug: z.string().optional(),
  name: z.string().optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.coerce.number().int().optional(),
  cpu: z.string().max(120).nullable().optional(),
  gpu: z.string().max(120).nullable().optional(),
  ramGb: z.coerce.number().int().nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  imageUrl: z.string().max(500).nullable().optional(),
  ipAddress: z.string().optional(),
  macAddress: z.string().optional(),
  firewallAlias: z.string().optional(),
  agentPort: z.coerce.number().int().optional(),
  agentToken: z.string().max(200).nullable().optional(),
  sunshinePort: z.coerce.number().int().optional(),
  sunshineUsername: z.string().max(100).nullable().optional(),
  sunshinePassword: z.string().max(200).nullable().optional(),
  sunshineCertSha256: z.string().max(100).nullable().optional(),
  hostOs: z.enum(['windows', 'linux']).optional(),
});

export default async function adminRoutes(app, { config, db, services, registry, scheduler }) {
  const { users, pcs, bookings, sessions, audit, agent, opnsense, notifier } = services;
  app.addHook('preHandler', requireAdmin);

  // ---- Overview / KPIs ------------------------------------------------------------
  app.get('/overview', async () => {
    const fleet = pcs.list({ isAdmin: true });
    const quota = registry.tryService('quota');
    let weeklySeconds;
    if (quota) {
      weeklySeconds = quota.weeklyFamilySeconds();
    } else {
      const since = Date.now() - 7 * 86_400_000;
      weeklySeconds = Math.floor(
        db
          .prepare('SELECT COALESCE(SUM(MIN(COALESCE(ended_at, @now), @now) - MAX(started_at, @since)), 0) AS ms FROM sessions WHERE started_at IS NOT NULL AND COALESCE(ended_at, @now) > @since')
          .get({ now: Date.now(), since }).ms / 1000,
      );
    }
    return {
      kpis: {
        activeSessions: db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE status IN ('provisioning','active')").get().n,
        onlinePcs: fleet.filter((p) => p.powerState === 'online').length,
        totalPcs: fleet.length,
        weeklyPlaytimeSeconds: weeklySeconds,
        pendingUsers: db.prepare("SELECT COUNT(*) AS n FROM users WHERE status = 'pending'").get().n,
        upcomingBookings: db.prepare("SELECT COUNT(*) AS n FROM bookings WHERE status = 'scheduled' AND starts_at > ?").get(Date.now()).n,
        revocationsPending: db
          .prepare("SELECT COUNT(*) AS n FROM sessions WHERE status = 'ending' OR (status = 'ended' AND (sunshine_revoked_at IS NULL OR agent_teardown_at IS NULL))")
          .get().n,
        sseConnections: notifier.connectionCount(),
      },
      fleet,
    };
  });

  // ---- Users & allowlist ------------------------------------------------------------
  app.get('/users', async (request) => ({
    users: users.list({ status: request.query?.status }).map((u) => ({ ...u, vpn: services.vpnProfiles?.summaryFor(u.id) ?? null })),
  }));

  // Server-side VPN revocation: ends live sessions, removes the peer, wipes the keys.
  app.post('/users/:id/vpn/revoke', async (request) => {
    const { id: uid } = parse(z.object({ id }), request.params);
    users.getOrThrow(uid);
    const p = await services.vpnProfiles.revokeForUser(uid, { reason: 'admin', actor: request.user });
    return { profile: p ? services.vpnProfiles.toDto(p) : null };
  });

  app.patch('/users/:id', async (request) => {
    const { id: userId } = parse(z.object({ id }), request.params);
    const body = parse(z.object({ status: z.enum(['pending', 'approved', 'disabled']).optional(), role: z.enum(['admin', 'member']).optional() }), request.body);
    return { user: await users.update(userId, body, request.user) };
  });

  app.post('/users/:id/sign-out', async (request) => {
    const { id: userId } = parse(z.object({ id }), request.params);
    return { sessionsRemoved: users.signOutEverywhere(userId, request.user) };
  });

  app.get('/allowlist', async () => ({ allowlist: users.listAllowlist() }));

  app.post('/allowlist', async (request, reply) => {
    const body = parse(z.object({ email: z.string(), role: z.enum(['admin', 'member']).default('member'), note: z.string().max(200).optional() }), request.body);
    return reply.code(201).send({ entry: users.addAllowlist(body, request.user) });
  });

  app.delete('/allowlist/:email', async (request) => {
    users.removeAllowlist(decodeURIComponent(request.params.email), request.user);
    return { ok: true };
  });

  // ---- PC fleet -------------------------------------------------------------------------
  app.get('/pcs', async () => ({ pcs: pcs.list({ isAdmin: true }) }));

  app.post('/pcs', async (request, reply) => {
    const body = parse(pcInput, request.body);
    return reply.code(201).send({ pc: await pcs.create(body, request.user) });
  });

  app.patch('/pcs/:id', async (request) => {
    const { id: pcId } = parse(z.object({ id }), request.params);
    return { pc: await pcs.update(pcId, parse(pcInput, request.body), request.user) };
  });

  app.delete('/pcs/:id', async (request) => {
    const { id: pcId } = parse(z.object({ id }), request.params);
    await pcs.remove(pcId, request.user);
    return { ok: true };
  });

  app.post('/pcs/:id/rotate-agent-token', async (request) => {
    const { id: pcId } = parse(z.object({ id }), request.params);
    return { agentToken: pcs.rotateAgentToken(pcId, request.user), note: 'Copy this into agent.config.json on the PC now; it is not shown again.' };
  });

  /** Live check: agent health + OPNsense alias presence. */
  app.post('/pcs/:id/check', async (request) => {
    const { id: pcId } = parse(z.object({ id }), request.params);
    const pc = pcs.getOrThrow(pcId);
    const result = { agent: null, alias: null };
    try {
      const health = await agent.health(pc);
      await pcs.recordHeartbeat(pc.id, health);
      result.agent = { ok: true, health };
    } catch (err) {
      await pcs.recordUnreachable(pc.id);
      result.agent = { ok: false, error: err.message };
    }
    try {
      result.alias = { ok: await opnsense.aliasExists(pc.firewall_alias), name: pc.firewall_alias };
    } catch (err) {
      result.alias = { ok: false, name: pc.firewall_alias, error: err.message };
    }
    return { pc: pcs.dto(pc.id, { isAdmin: true }), result };
  });

  // ---- Sessions & revocation ---------------------------------------------------------------
  app.get('/sessions', async (request) => {
    const q = parse(z.object({ status: z.enum(['provisioning', 'active', 'ending', 'ended', 'failed']).optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }), request.query);
    return { sessions: sessions.list(q, request.user) };
  });

  app.post('/sessions/:id/revoke', async (request) => {
    const { id: sid } = parse(z.object({ id }), request.params);
    return { session: await sessions.end(sid, { reason: 'admin_revoke', actor: request.user }) };
  });

  app.post('/sessions/:id/retry-revocation', async (request) => {
    const { id: sid } = parse(z.object({ id }), request.params);
    const result = await sessions.retryRevocation(sid);
    audit.write({ action: 'session.revoke.manual_retry', actorUserId: request.user.id, targetType: 'session', targetId: sid, details: result });
    return { result, session: sessions.get(sid) ? sessions.dto(sid, request.user) : null };
  });

  app.post('/sessions/:id/shorten', async (request) => {
    const { id: sid } = parse(z.object({ id }), request.params);
    const { endsAt } = parse(z.object({ endsAt: epochMs }), request.body);
    return { session: await sessions.shortenSession(sid, endsAt, 'admin') };
  });

  // ---- Bookings on behalf of users ----------------------------------------------------------
  app.post('/bookings', async (request, reply) => {
    const body = parse(z.object({ userId: id, pcId: id, startsAt: epochMs, endsAt: epochMs, note: z.string().max(200).optional() }), request.body);
    const user = users.getOrThrow(body.userId);
    const b = await bookings.create({ user, pcId: body.pcId, startsAt: body.startsAt, endsAt: body.endsAt, note: body.note, source: 'admin', actor: request.user });
    return reply.code(201).send({ booking: bookings.dto(b.id, request.user) });
  });

  // ---- Audit log --------------------------------------------------------------------------------
  app.get('/audit', async (request) => {
    const q = parse(
      z.object({
        limit: z.coerce.number().int().min(1).max(500).default(100),
        before: z.coerce.number().int().positive().optional(),
        action: z.string().max(80).optional(),
        targetType: z.string().max(40).optional(),
        targetId: z.string().max(80).optional(),
        severity: z.enum(['info', 'warn', 'error']).optional(),
      }),
      request.query,
    );
    return { entries: audit.list(q) };
  });

  // ---- Plugins & jobs -------------------------------------------------------------------------
  app.get('/plugins', async () => ({ plugins: registry.list() }));

  app.post('/plugins/:pluginId/:action', async (request) => {
    const { pluginId, action } = parse(z.object({ pluginId: z.string().max(32), action: z.enum(['enable', 'disable']) }), request.params);
    const result = registry.setEnabled(pluginId, action === 'enable', request.user.id);
    notifier.broadcast('plugins', { reason: 'toggled', pluginId, active: result.active });
    return result;
  });

  app.get('/jobs', async () => ({ jobs: scheduler.status() }));

  app.post('/jobs/:key/run', async (request) => {
    const key = String(request.params.key);
    const res = await scheduler.runNow(key);
    audit.write({ action: 'job.run_now', actorUserId: request.user.id, targetType: 'job', targetId: key, details: { ok: res.ok ?? null } });
    return { key, ok: res.ok ?? false, skipped: res.skipped, error: res.error?.message ?? null };
  });

  // ---- Diagnostics -------------------------------------------------------------------------------
  app.get('/diagnostics', async () => {
    let opn;
    try {
      opn = await opnsense.ping();
    } catch (err) {
      opn = { ok: false, error: err.message };
    }
    return {
      config: redactConfig(config),
      opnsense: opn,
      plugins: registry.list(),
      jobs: scheduler.status(),
      migrations: db.prepare('SELECT scope, name, applied_at AS appliedAt FROM schema_migrations ORDER BY scope, name').all(),
    };
  });
}
