/**
 * /auth routes: Google sign-in, callback, sign-out.
 *
 *   GET  /auth/google?returnTo=/path    start sign-in
 *   GET  /auth/google/callback          Google redirects here (registered URI)
 *   POST /auth/logout                   sign out this browser
 *
 * Login CSRF protection: the OAuth `state` is stored server-side AND in a
 * short-lived signed cookie; the callback requires both to match.
 */
import { randomToken } from '../core/crypto.js';
import { pkcePair } from './google.js';
import { cookieOptions } from './plugin.js';

const STATE_TTL_MS = 10 * 60_000;
const STATE_COOKIE = 'tcnical_oauth';

function safeReturnTo(value) {
  const v = String(value ?? '/');
  return v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/\\') ? v.slice(0, 300) : '/';
}

export default async function authRoutes(app, { config, db, google, users, sessionStore, audit, now = () => Date.now() }) {
  app.get('/auth/google', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    const state = randomToken(24);
    const nonce = randomToken(24);
    const { verifier, challenge } = pkcePair();
    const t = now();
    db.prepare('DELETE FROM oauth_states WHERE expires_at <= ?').run(t);
    db.prepare('INSERT INTO oauth_states (state, nonce, code_verifier, return_to, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      state,
      nonce,
      verifier,
      safeReturnTo(request.query?.returnTo),
      t,
      t + STATE_TTL_MS,
    );
    reply.setCookie(STATE_COOKIE, state, { ...cookieOptions(config, STATE_TTL_MS / 1000), path: '/auth', signed: true });
    return reply.redirect(google.authorizationUrl({ state, nonce, codeChallenge: challenge }), 302);
  });

  app.get('/auth/google/callback', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    const fail = (code) => {
      reply.clearCookie(STATE_COOKIE, { path: '/auth' });
      return reply.redirect(`/login?error=${encodeURIComponent(code)}`, 302);
    };
    const { code, state, error } = request.query ?? {};
    if (error) return fail(error === 'access_denied' ? 'cancelled' : 'google_error');
    if (!code || !state) return fail('invalid_request');

    const cookie = request.cookies?.[STATE_COOKIE];
    const unsigned = cookie ? request.unsignCookie(cookie) : { valid: false };
    if (!unsigned.valid || unsigned.value !== state) {
      audit.write({ action: 'auth.state_mismatch', severity: 'warn', ip: request.ip });
      return fail('state_mismatch');
    }
    const row = db.prepare('SELECT * FROM oauth_states WHERE state = ?').get(state);
    db.prepare('DELETE FROM oauth_states WHERE state = ?').run(state);
    if (!row || row.expires_at <= now()) return fail('expired');

    let user;
    try {
      const tokens = await google.exchangeCode({ code: String(code), codeVerifier: row.code_verifier });
      const profile = await google.verifyIdToken(tokens.id_token, row.nonce);
      user = await users.upsertFromGoogle(profile, { ip: request.ip });
    } catch (err) {
      request.log.warn({ err: err.message }, 'google sign-in failed');
      audit.write({ action: 'auth.login_failed', severity: 'warn', details: { error: err.message }, ip: request.ip });
      return fail(err.statusCode === 403 ? 'not_allowed' : 'login_failed');
    }

    const { sid } = sessionStore.create(user.id, { ip: request.ip, userAgent: request.headers['user-agent'] });
    reply.clearCookie(STATE_COOKIE, { path: '/auth' });
    reply.setCookie(config.SESSION_COOKIE_NAME, sid, cookieOptions(config, config.SESSION_TTL_HOURS * 3600));
    const target = user.status === 'approved' ? row.return_to || '/' : '/pending';
    return reply.redirect(target, 302);
  });

  app.post('/auth/logout', async (request, reply) => {
    const sid = request.cookies?.[config.SESSION_COOKIE_NAME];
    if (sid) sessionStore.destroy(sid);
    if (request.user) audit.write({ action: 'auth.logout', actorUserId: request.user.id, targetType: 'user', targetId: request.user.id, ip: request.ip });
    reply.clearCookie(config.SESSION_COOKIE_NAME, { path: '/' });
    return reply.code(204).send();
  });
}
