/**
 * Co-op / shared sessions (docs/COOP.md).
 *
 *   GET  /coop                              the caller's invitations, requests, participations
 *   GET  /coop/:id                          one invitation/participation (guest, owner, admin)
 *   POST /coop/:id/accept                   guest accepts an invite / owner approves a request
 *   POST /coop/:id/decline                  decline or cancel a pending one
 *   POST /coop/:id/revoke                   owner/admin removes a guest; guest leaves
 *   POST /coop/:id/pair                     guest pairs Moonlight { pin }
 *   GET  /sessions/:id/coop                 owner/admin: availability + participants
 *   GET  /sessions/:id/coop/candidates      owner: approved users to invite (display names)
 *   POST /sessions/:id/coop/invites         owner: { userId, purpose?, scope? }
 *   POST /sessions/:id/coop/requests        user: { purpose?, scope?, message? }
 */
import { requireApproved } from '../auth/plugin.js';
import { parse, id, z } from '../lib/validate.js';
import { COOP_PURPOSES, COOP_SCOPES } from '../services/coop.js';

export default async function coopRoutes(app, { services }) {
  const { coop } = services;
  const strict = { rateLimit: { max: 20, timeWindow: '1 minute' } };
  const params = z.object({ id });
  const opts = {
    purpose: z.enum(COOP_PURPOSES).optional(),
    scope: z.enum(COOP_SCOPES).optional(),
  };

  app.get('/coop', { preHandler: requireApproved }, async (request) => coop.mine(request.user));

  app.get('/coop/:id', { preHandler: requireApproved }, async (request) => ({ participant: coop.view(parse(params, request.params).id, request.user) }));

  app.post('/coop/:id/accept', { preHandler: requireApproved, config: strict }, async (request) => ({
    participant: await coop.accept(parse(params, request.params).id, request.user),
  }));

  app.post('/coop/:id/decline', { preHandler: requireApproved, config: strict }, async (request) => ({
    participant: await coop.decline(parse(params, request.params).id, request.user),
  }));

  app.post('/coop/:id/revoke', { preHandler: requireApproved, config: strict }, async (request) => ({
    participant: await coop.revoke(parse(params, request.params).id, request.user),
  }));

  app.post('/coop/:id/pair', { preHandler: requireApproved, config: strict }, async (request) => {
    const { pin } = parse(z.object({ pin: z.string().regex(/^\d{4}$/) }), request.body);
    return { participant: await coop.pair(parse(params, request.params).id, request.user, pin) };
  });

  app.get('/sessions/:id/coop', { preHandler: requireApproved }, async (request) => coop.forSession(parse(params, request.params).id, request.user));

  app.get('/sessions/:id/coop/candidates', { preHandler: requireApproved }, async (request) => ({
    users: coop.candidates(parse(params, request.params).id, request.user),
  }));

  app.post('/sessions/:id/coop/invites', { preHandler: requireApproved, config: strict }, async (request, reply) => {
    const body = parse(z.object({ userId: id, ...opts }), request.body);
    reply.code(201);
    return { participant: await coop.invite(parse(params, request.params).id, request.user, body) };
  });

  app.post('/sessions/:id/coop/requests', { preHandler: requireApproved, config: strict }, async (request, reply) => {
    const body = parse(z.object({ ...opts, message: z.string().max(200).optional() }), request.body);
    reply.code(201);
    return { participant: await coop.request(parse(params, request.params).id, request.user, body) };
  });
}
