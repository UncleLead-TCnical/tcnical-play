/**
 * Google OAuth 2.0 / OpenID Connect (authorization code flow + PKCE).
 *
 *   https://accounts.google.com/o/oauth2/v2/auth   authorization
 *   https://oauth2.googleapis.com/token            code exchange
 *   https://www.googleapis.com/oauth2/v3/certs     JWKS for ID token signatures
 *
 * The ID token is verified locally (signature, issuer, audience, expiry,
 * nonce); e-mail must be verified. GOOGLE_ALLOWED_HD optionally pins a
 * Workspace domain.
 */
import crypto from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { fetch } from 'undici';
import { UpstreamError } from '../lib/errors.js';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

export function pkcePair() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export class GoogleOAuth {
  /**
   * @param {object} opts
   * @param {object} opts.config
   * @param {Function} [opts.fetchImpl] for tests
   * @param {Function} [opts.jwks] jose key resolver, for tests
   */
  constructor({ config, fetchImpl, jwks }) {
    this.config = config;
    this.fetch = fetchImpl ?? fetch;
    this.jwks = jwks ?? createRemoteJWKSet(new URL(GOOGLE_JWKS_URL), { cooldownDuration: 30_000, cacheMaxAge: 6 * 3600_000 });
  }

  authorizationUrl({ state, nonce, codeChallenge, loginHint }) {
    const params = new URLSearchParams({
      client_id: this.config.GOOGLE_CLIENT_ID,
      redirect_uri: this.config.GOOGLE_CALLBACK_URL,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
      access_type: 'online',
    });
    if (this.config.GOOGLE_ALLOWED_HD) params.set('hd', this.config.GOOGLE_ALLOWED_HD);
    if (loginHint) params.set('login_hint', loginHint);
    return `${GOOGLE_AUTH_URL}?${params}`;
  }

  async exchangeCode({ code, codeVerifier }) {
    const body = new URLSearchParams({
      code,
      client_id: this.config.GOOGLE_CLIENT_ID,
      client_secret: this.config.GOOGLE_CLIENT_SECRET,
      redirect_uri: this.config.GOOGLE_CALLBACK_URL,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    });
    let res;
    try {
      res = await this.fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: body.toString(),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      throw new UpstreamError('google', `token exchange failed: ${err.message}`, { cause: err });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.id_token) {
      throw new UpstreamError('google', `token exchange returned HTTP ${res.status} (${data.error ?? 'no id_token'})`, { status: res.status });
    }
    return data;
  }

  /** @returns {Promise<{sub: string, email: string, emailVerified: boolean, name?: string, picture?: string, hd?: string}>} */
  async verifyIdToken(idToken, expectedNonce) {
    const { payload } = await jwtVerify(idToken, this.jwks, {
      issuer: ISSUERS,
      audience: this.config.GOOGLE_CLIENT_ID,
      clockTolerance: 60,
    });
    if (!expectedNonce || payload.nonce !== expectedNonce) throw new Error('ID token nonce mismatch');
    if (this.config.GOOGLE_ALLOWED_HD && payload.hd !== this.config.GOOGLE_ALLOWED_HD) {
      throw new Error('Google account is outside the allowed domain');
    }
    if (!payload.sub || !payload.email) throw new Error('ID token lacks sub/email');
    return {
      sub: String(payload.sub),
      email: String(payload.email).toLowerCase(),
      emailVerified: payload.email_verified === true || payload.email_verified === 'true',
      name: payload.name ? String(payload.name) : undefined,
      picture: payload.picture ? String(payload.picture) : undefined,
      hd: payload.hd ? String(payload.hd) : undefined,
    };
  }
}
