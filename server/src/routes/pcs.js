/**
 * /api/pcs (fleet grid, read-only for members). Admin CRUD lives in admin.js.
 */
import { requireApproved } from '../auth/plugin.js';
import { parse, id, z } from '../lib/validate.js';

export default async function pcRoutes(app, { services }) {
  const { pcs } = services;
  const isAdmin = (r) => r.user.role === 'admin';

  app.get('/pcs', { preHandler: requireApproved }, async (request) => ({ pcs: pcs.list({ isAdmin: isAdmin(request) }) }));

  app.get('/pcs/:id', { preHandler: requireApproved }, async (request) => {
    const { id: pcId } = parse(z.object({ id }), request.params);
    const pc = pcs.dto(pcId, { isAdmin: isAdmin(request) });
    if (!pc.enabled && !isAdmin(request)) return { pc: { ...pc, status: 'disabled' } };
    return { pc };
  });
}
