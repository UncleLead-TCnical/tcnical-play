/**
 * /api/bookings: calendar, create, cancel.
 */
import { requireApproved } from '../auth/plugin.js';
import { parse, id, epochMs, z } from '../lib/validate.js';

const DAY = 86_400_000;

export default async function bookingRoutes(app, { services }) {
  const { bookings, sessions } = services;

  app.get('/bookings', { preHandler: requireApproved }, async (request) => {
    const now = Date.now();
    const q = parse(
      z.object({
        from: epochMs.optional(),
        to: epochMs.optional(),
        pcId: id.optional(),
        mine: z.enum(['0', '1']).optional(),
        include: z.enum(['live', 'all']).optional(),
      }),
      request.query,
    );
    const from = q.from ?? now - DAY;
    const to = q.to ?? from + 8 * DAY;
    if (to - from > 62 * DAY || to <= from) {
      return { bookings: [], error: 'Range must be positive and at most 62 days.' };
    }
    return {
      from,
      to,
      bookings: bookings.list(
        {
          from,
          to,
          pcId: q.pcId,
          userId: q.mine === '1' ? request.user.id : undefined,
          statuses: q.include === 'all' ? null : ['scheduled', 'active'],
        },
        request.user,
      ),
    };
  });

  app.post('/bookings', { preHandler: requireApproved, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const body = parse(
      z.object({ pcId: id, startsAt: epochMs, endsAt: epochMs, note: z.string().max(200).optional() }),
      request.body,
    );
    const b = await bookings.create({ user: request.user, ...body, source: 'scheduled' });
    return reply.code(201).send({ booking: bookings.dto(b.id, request.user) });
  });

  app.delete('/bookings/:id', { preHandler: requireApproved }, async (request) => {
    const { id: bookingId } = parse(z.object({ id }), request.params);
    const b = await bookings.cancel(bookingId, request.user, {
      reason: request.user.role === 'admin' ? 'cancelled_by_admin' : 'cancelled_by_user',
      sessions,
    });
    return { booking: bookings.dto(b.id, request.user) };
  });
}
