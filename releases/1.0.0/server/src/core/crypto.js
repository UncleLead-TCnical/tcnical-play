/**
 * Small crypto toolkit used by the core and by plugins.
 *
 * - encryptSecret / decryptSecret: AES-256-GCM for values the server must be
 *   able to read back (per-PC agent tokens, Sunshine passwords, a session's
 *   WireGuard private key while the session is live). Stored as
 *   "v1:<iv>:<tag>:<ciphertext>" in base64url, bound to a purpose string so a
 *   value copied from one column cannot be decrypted as another.
 * - generateWireGuardKeyPair / generatePresharedKey: X25519 keys in the exact
 *   base64 format `wg genkey` / `wg pubkey` / `wg genpsk` produce.
 * - signAgentRequest / verifyAgentSignature: HMAC-SHA256 request signing shared
 *   with the PowerShell agent (Phase 4 implements the same canonical string).
 */
import crypto from 'node:crypto';

const ALGO = 'aes-256-gcm';
const VERSION = 'v1';

function keyFrom(base64Key) {
  const key = Buffer.from(base64Key, 'base64');
  if (key.length !== 32) throw new Error('APP_ENCRYPTION_KEY must decode to exactly 32 bytes');
  return key;
}

/**
 * @param {string} plaintext
 * @param {string} base64Key APP_ENCRYPTION_KEY
 * @param {string} purpose e.g. "pcs.agent_token" (used as AAD)
 */
export function encryptSecret(plaintext, base64Key, purpose) {
  if (plaintext === null || plaintext === undefined) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, keyFrom(base64Key), iv);
  cipher.setAAD(Buffer.from(String(purpose)));
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join(':');
}

/**
 * @param {string | null} payload value produced by encryptSecret
 * @param {string} base64Key
 * @param {string} purpose must match the purpose used to encrypt
 */
export function decryptSecret(payload, base64Key, purpose) {
  if (payload === null || payload === undefined) return null;
  const [version, ivB64, tagB64, ctB64] = String(payload).split(':');
  if (version !== VERSION || !ivB64 || !tagB64 || ctB64 === undefined) {
    throw new Error('Unrecognised encrypted value format');
  }
  const decipher = crypto.createDecipheriv(ALGO, keyFrom(base64Key), Buffer.from(ivB64, 'base64url'));
  decipher.setAAD(Buffer.from(String(purpose)));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64url')), decipher.final()]).toString('utf8');
}

/** WireGuard-compatible X25519 key pair (base64, 32 raw bytes each). */
export function generateWireGuardKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const priv = privateKey.export({ format: 'jwk' }).d;
  const pub = publicKey.export({ format: 'jwk' }).x;
  return {
    privateKey: Buffer.from(priv, 'base64url').toString('base64'),
    publicKey: Buffer.from(pub, 'base64url').toString('base64'),
  };
}

/** Derive the public key from a base64 WireGuard private key (like `wg pubkey`). */
export function wireGuardPublicKey(privateKeyB64) {
  const d = Buffer.from(privateKeyB64, 'base64');
  if (d.length !== 32) throw new Error('WireGuard private key must be 32 bytes');
  // PKCS#8 DER wrapper for a raw X25519 private key (RFC 8410).
  const der = Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), d]);
  const key = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const x = crypto.createPublicKey(key).export({ format: 'jwk' }).x;
  return Buffer.from(x, 'base64url').toString('base64');
}

/** 32 random bytes in base64, like `wg genpsk`. */
export function generatePresharedKey() {
  return crypto.randomBytes(32).toString('base64');
}

/** URL-safe random token, e.g. per-PC agent secrets or OAuth state. */
export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function timingSafeEqualString(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/**
 * Canonical string signed for every backend -> agent request:
 *   METHOD \n PATH \n UNIX_SECONDS \n NONCE \n SHA256_HEX(BODY)
 * Headers sent: X-Tcnical-Timestamp, X-Tcnical-Nonce, X-Tcnical-Signature.
 */
export function agentCanonicalString({ method, path, timestamp, nonce, body }) {
  return [String(method).toUpperCase(), path, String(timestamp), nonce, sha256Hex(body ?? '')].join('\n');
}

export function signAgentRequest({ secret, method, path, body = '', timestamp, nonce }) {
  const ts = timestamp ?? Math.floor(Date.now() / 1000);
  const n = nonce ?? randomToken(16);
  const signature = crypto
    .createHmac('sha256', secret)
    .update(agentCanonicalString({ method, path, timestamp: ts, nonce: n, body }))
    .digest('hex');
  return {
    'X-Tcnical-Timestamp': String(ts),
    'X-Tcnical-Nonce': n,
    'X-Tcnical-Signature': signature,
  };
}

export function verifyAgentSignature({ secret, method, path, body = '', headers, maxSkewSeconds = 60, now }) {
  const ts = Number(headers['x-tcnical-timestamp'] ?? headers['X-Tcnical-Timestamp']);
  const nonce = headers['x-tcnical-nonce'] ?? headers['X-Tcnical-Nonce'];
  const sig = headers['x-tcnical-signature'] ?? headers['X-Tcnical-Signature'];
  if (!Number.isFinite(ts) || !nonce || !sig) return false;
  const nowSec = Math.floor((now ?? Date.now()) / 1000);
  if (Math.abs(nowSec - ts) > maxSkewSeconds) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(agentCanonicalString({ method, path, timestamp: ts, nonce, body }))
    .digest('hex');
  return timingSafeEqualString(expected, sig);
}
