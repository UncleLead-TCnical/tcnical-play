/**
 * Request authentication, CSRF protection and role guards.
 *
 * installAuth() adds global hooks to the root Fastify instance:
 *   onRequest  -> resolves request.user / request.httpSession from the cookie
 *   preHandler -> for POST/PUT/PATCH/DELETE under /api and /auth/logout:
 *                 Origin (when sent) must equal APP_URL's origin, and the
 *                 X-CSRF-Token header must equal the session's token
 * Route guards: requireUser (signed in, any status), requireApproved,
 * requireAdmin.
 */
import { forbidden, unauthorized, AppError } from '../lib/errors.js';
import { timingSafeEqualString } from '../core/crypto.js';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function installAuth(app, { config, sessionStore }) {
  const appOrigin = new URL(config.APP_URL).origin;
  app.decorateRequest('user', null);
  app.decorateRequest('httpSession', null);

  app.addHook('onRequest', async (request) => {
    const sid = request.cookies?.[config.SESSION_COOKIE_NAME];
    if (!sid) return;
    const loaded = sessionStore.load(sid);
    if (loaded) {
      request.user = loaded.user;
      request.httpSession = loaded.session;
    }
  });

  app.addHook('preHandler', async (request) => {
    if (!MUTATING.has(request.method)) return;
    const path = request.url.split('?')[0];
    if (!path.startsWith('/api/') && path !== '/auth/logout') return;
    const origin = request.headers.origin;
    if (origin && origin !== appOrigin) throw new AppError(403, 'BAD_ORIGIN', 'Cross-site request blocked.');
    if (!request.httpSession) return; // route guards answer 401
    const token = request.headers['x-csrf-token'];
    if (!token || !timingSafeEqualString(token, request.httpSession.csrfToken)) {
      throw new AppError(403, 'CSRF', 'Your page is out of date. Reload and try again.');
    }
  });
}

export async function requireUser(request) {
  if (!request.user) throw unauthorized();
}

export async function requireApproved(request) {
  if (!request.user) throw unauthorized();
  if (request.user.status !== 'approved') throw forbidden('Your account is waiting for approval by an admin.');
}

export async function requireAdmin(request) {
  if (!request.user) throw unauthorized();
  if (request.user.status !== 'approved' || request.user.role !== 'admin') throw forbidden('Admins only.');
}

export function cookieOptions(config, maxAgeSeconds) {
  return {
    path: '/',
    httpOnly: true,
    secure: config.COOKIE_SECURE,
    sameSite: 'lax',
    maxAge: maxAgeSeconds,
  };
}
