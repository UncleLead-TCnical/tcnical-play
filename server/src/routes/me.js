/**
 * /api/me, /api/notifications, /api/plugins/manifest, /api/events (SSE)
 */
import { requireApproved, requireUser } from '../auth/plugin.js';
import { toUserDto, UI_PROFILES } from '../services/users.js';
import { parse, z } from '../lib/validate.js';

export default async function meRoutes(app, { config, services, registry }) {
  const { users, notifier } = services;

  app.get('/me', { preHandler: requireUser }, async (request) => {
    const u = request.user;
    return {
      user: toUserDto(u),
      csrfToken: request.httpSession.csrfToken,
      needsDisplayName: !u.windows_display_name,
      pendingApproval: u.status !== 'approved',
      app: {
        name: config.APP_NAME,
        url: config.APP_URL,
        timezone: config.APP_TIMEZONE,
        booking: {
          slotMinutes: config.BOOKING_SLOT_MINUTES,
          minMinutes: config.BOOKING_MIN_MINUTES,
          maxMinutes: config.BOOKING_MAX_MINUTES,
          maxAdvanceDays: config.BOOKING_MAX_ADVANCE_DAYS,
          noShowGraceMinutes: config.BOOKING_NO_SHOW_GRACE_MINUTES,
        },
        sessionWarningMinutes: config.SESSION_WARNING_MINUTES,
        // VPN (docs/VPN_PROFILES.md). persistentProfiles: one .conf per user, set up once.
        // fullTunnel: the file the user imports routes all traffic, so a tunnel left on
        // after a session (peer deleted) blocks their internet until switched off.
        // Co-op / shared sessions (docs/COOP.md).
        coop: { enabled: config.COOP_ENABLED, maxParticipants: config.COOP_MAX_PARTICIPANTS },
        vpn: {
          persistentProfiles: config.WG_PERSISTENT_PROFILES,
          fullTunnel: config.WG_PERSISTENT_PROFILES ? false : config.derived.wgSessionFullTunnel,
        },
        // Tablet & handheld mode (docs/TABLET_HANDHELD.md).
        // hostTabletMode: the "Force Windows tablet mode" toggle can take effect.
        tabletHandheld: {
          mode: config.TABLET_HANDHELD_MODE,
          hostTouchHelpers: config.HOST_TOUCH_HELPERS,
          hostTabletMode: Boolean(config.HOST_TOUCH_HELPERS && config.TABLET_HANDHELD_MODE !== 'off'),
        },
      },
    };
  });

  app.put('/me/display-name', { preHandler: requireApproved }, async (request) => {
    const { displayName } = parse(z.object({ displayName: z.string().min(1).max(64) }), request.body);
    return { user: users.setDisplayName(request.user.id, displayName) };
  });

  // Account-wide UI preferences (the browser may still override per device).
  app.put('/me/preferences', { preHandler: requireApproved }, async (request) => {
    const { uiProfile, forceTabletMode } = parse(
      z
        .object({ uiProfile: z.enum(UI_PROFILES).optional(), forceTabletMode: z.boolean().optional() })
        .refine((b) => b.uiProfile !== undefined || b.forceTabletMode !== undefined, { message: 'Send uiProfile and/or forceTabletMode.' }),
      request.body,
    );
    let user = null;
    if (uiProfile !== undefined) user = users.setUiProfile(request.user.id, uiProfile);
    if (forceTabletMode !== undefined) user = users.setForceTabletMode(request.user.id, forceTabletMode);
    return { user };
  });

  app.get('/notifications', { preHandler: requireUser }, async (request) => {
    const unreadOnly = String(request.query?.unread ?? '') === '1';
    return { notifications: notifier.list(request.user.id, { unreadOnly }) };
  });

  app.post('/notifications/read', { preHandler: requireUser }, async (request) => {
    const { ids } = parse(z.object({ ids: z.array(z.coerce.number().int().positive()).max(200).optional() }), request.body);
    return { updated: notifier.markRead(request.user.id, ids) };
  });

  app.get('/plugins/manifest', { preHandler: requireUser }, async (request) => ({
    plugins: registry.manifest(request.user.role === 'admin' && request.user.status === 'approved' ? 'admin' : 'member'),
  }));

  // Server-Sent Events: fleet status, bookings, session progress, notifications.
  app.get('/events', { preHandler: requireUser }, async (request, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (event, data) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    res.write('retry: 5000\n\n');
    send('hello', { userId: request.user.id, at: Date.now() });
    const unsubscribe = notifier.subscribe(request.user.id, request.user.role, send);
    const ping = setInterval(() => res.write(`: ping ${Date.now()}\n\n`), 25_000);
    ping.unref?.();
    request.raw.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  });
}
