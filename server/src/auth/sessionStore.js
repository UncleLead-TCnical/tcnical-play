/**
 * Server-side login sessions.
 *
 * The browser holds only a random 256-bit id in an HttpOnly cookie; the DB
 * stores its SHA-256 hash, the user id, a CSRF token and expiry. Deleting a
 * row signs that browser out immediately (used for "disable user" and
 * "sign out everywhere").
 */
import { randomToken, sha256Hex } from '../core/crypto.js';

const TOUCH_EVERY_MS = 5 * 60_000;

export class HttpSessionStore {
  constructor({ db, config, now = () => Date.now() }) {
    this.db = db;
    this.config = config;
    this.now = now;
    this.ttlMs = config.SESSION_TTL_HOURS * 3600_000;
  }

  create(userId, { ip, userAgent } = {}) {
    const sid = randomToken(32);
    const csrfToken = randomToken(24);
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO http_sessions (id_hash, user_id, csrf_token, ip, user_agent, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(sha256Hex(sid), userId, csrfToken, ip ?? null, userAgent ? String(userAgent).slice(0, 300) : null, now, now, now + this.ttlMs);
    return { sid, csrfToken, expiresAt: now + this.ttlMs };
  }

  /** @returns {{session: object, user: object} | null} */
  load(sid) {
    if (!sid || typeof sid !== 'string' || sid.length > 100) return null;
    const hash = sha256Hex(sid);
    const row = this.db
      .prepare(
        `SELECT s.id_hash, s.user_id, s.csrf_token, s.expires_at, s.last_seen_at, u.*
         FROM http_sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?`,
      )
      .get(hash);
    if (!row) return null;
    const now = this.now();
    if (row.expires_at <= now || row.status === 'disabled') {
      this.db.prepare('DELETE FROM http_sessions WHERE id_hash = ?').run(hash);
      return null;
    }
    if (now - row.last_seen_at > TOUCH_EVERY_MS) {
      this.db.prepare('UPDATE http_sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?').run(now, now + this.ttlMs, hash);
    }
    const { id_hash: idHash, csrf_token: csrfToken, expires_at: expiresAt, last_seen_at: _ls, user_id: _uid, ...user } = row;
    return { session: { idHash, csrfToken, expiresAt }, user };
  }

  destroy(sid) {
    if (!sid) return false;
    return this.db.prepare('DELETE FROM http_sessions WHERE id_hash = ?').run(sha256Hex(sid)).changes > 0;
  }

  pruneExpired() {
    return this.db.prepare('DELETE FROM http_sessions WHERE expires_at <= ?').run(this.now()).changes;
  }
}
