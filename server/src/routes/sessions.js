/**
 * /api/sessions: connect, config/QR, Moonlight pairing, disconnect & revoke.
 */
import { requireApproved } from '../auth/plugin.js';
import { parse, id, z } from '../lib/validate.js';

/** Optional: which UI profile the client used (tablet/handheld or standard). */
const clientProfileSchema = z.enum(['standard', 'tablet']).optional();
/** Optional per-session override of the account's "Force Windows tablet mode". */
const forceTabletModeSchema = z.boolean().optional();
/** Optional: the Devices Profile entry for the device the player is on (HDR/SDR colour profile, preferred mode). */
const deviceProfileIdSchema = id.optional();

export default async function sessionRoutes(app, { services }) {
  const { sessions } = services;
  const strict = { rateLimit: { max: 20, timeWindow: '1 minute' } };

  app.get('/sessions/current', { preHandler: requireApproved }, async (request) => ({ sessions: sessions.current(request.user) }));

  // Start the session for an existing booking.
  app.post('/sessions', { preHandler: requireApproved, config: strict }, async (request, reply) => {
    const { bookingId, clientProfile, forceTabletMode, deviceProfileId } = parse(
      z.object({ bookingId: id, clientProfile: clientProfileSchema, forceTabletMode: forceTabletModeSchema, deviceProfileId: deviceProfileIdSchema }),
      request.body,
    );
    return reply.code(202).send({ session: await sessions.start({ bookingId, user: request.user, clientProfile, forceTabletMode, deviceProfileId }) });
  });

  // "Connect Now": instant booking + session.
  app.post('/sessions/connect-now', { preHandler: requireApproved, config: strict }, async (request, reply) => {
    const { pcId, minutes, clientProfile, forceTabletMode, deviceProfileId } = parse(
      z.object({
        pcId: id,
        minutes: z.coerce.number().int().min(5).max(1440).default(60),
        clientProfile: clientProfileSchema,
        forceTabletMode: forceTabletModeSchema,
        deviceProfileId: deviceProfileIdSchema,
      }),
      request.body,
    );
    return reply.code(202).send(await sessions.connectNow({ user: request.user, pcId, durationMinutes: minutes, clientProfile, forceTabletMode, deviceProfileId }));
  });

  app.get('/sessions/:id', { preHandler: requireApproved }, async (request) => {
    const { id: sid } = parse(z.object({ id }), request.params);
    return { session: sessions.dto(sid, request.user) };
  });

  app.get('/sessions/:id/config', { preHandler: requireApproved }, async (request, reply) => {
    const { id: sid } = parse(z.object({ id }), request.params);
    const cfg = await sessions.getConfig(sid, request.user);
    reply.header('cache-control', 'no-store');
    return { fileName: cfg.fileName, config: cfg.text, qrSvg: cfg.qrSvg, pcIp: cfg.pcIp, peerIp: cfg.peerIp };
  });

  app.get('/sessions/:id/config/download', { preHandler: requireApproved }, async (request, reply) => {
    const { id: sid } = parse(z.object({ id }), request.params);
    const cfg = await sessions.getConfig(sid, request.user);
    return reply
      .header('cache-control', 'no-store')
      .header('content-type', 'application/octet-stream')
      .header('content-disposition', `attachment; filename="${cfg.fileName}"`)
      .send(cfg.text);
  });

  app.post('/sessions/:id/pair', { preHandler: requireApproved, config: strict }, async (request) => {
    const { id: sid } = parse(z.object({ id }), request.params);
    const { pin } = parse(z.object({ pin: z.string().regex(/^\d{4}$/, 'PIN must be 4 digits') }), request.body);
    return { session: await sessions.pair(sid, request.user, pin) };
  });

  // Add time to the running session.
  app.post('/sessions/:id/extend', { preHandler: requireApproved, config: strict }, async (request) => {
    const { id: sid } = parse(z.object({ id }), request.params);
    const { minutes } = parse(z.object({ minutes: z.number().int().min(5).max(1440) }), request.body);
    return { session: await sessions.extend(sid, request.user, minutes) };
  });

  app.post('/sessions/:id/disconnect', { preHandler: requireApproved }, async (request) => {
    const { id: sid } = parse(z.object({ id }), request.params);
    const s = sessions.getOrThrow(sid);
    const reason = s.user_id === request.user.id ? 'user_disconnect' : 'admin_revoke';
    return { session: await sessions.end(sid, { reason, actor: request.user }) };
  });
}
