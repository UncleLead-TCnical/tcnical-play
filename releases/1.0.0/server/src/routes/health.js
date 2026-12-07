/**
 * GET /api/health: unauthenticated liveness/readiness for curl, systemd and
 * the reverse proxy. Reveals no configuration.
 */
const started = Date.now();

export default async function healthRoutes(app, { db, version }) {
  app.get('/health', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (request, reply) => {
    let dbOk = false;
    try {
      dbOk = db.prepare('SELECT 1 AS ok').get().ok === 1;
    } catch {
      dbOk = false;
    }
    reply.header('cache-control', 'no-store');
    return reply.code(dbOk ? 200 : 503).send({
      ok: dbOk,
      service: 'tcnical-play',
      version,
      uptimeSeconds: Math.floor((Date.now() - started) / 1000),
      db: dbOk ? 'ok' : 'error',
    });
  });
}
