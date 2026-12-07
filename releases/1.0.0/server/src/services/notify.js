/**
 * Notifications + Server-Sent Events hub.
 *
 * - notify(userId, ...) stores a row in `notifications` and pushes it live.
 * - broadcast(event, data) pushes to every connected browser (fleet status,
 *   calendar changes). broadcastAdmins() only to admins (audit stream).
 * Each browser tab holds one SSE connection (GET /api/events).
 */

export class Notifier {
  constructor({ db, logger, now = () => Date.now() }) {
    this.db = db;
    this.logger = logger;
    this.now = now;
    /** @type {Map<number, Set<{role: string, send: (event: string, data: unknown) => void}>>} */
    this.clients = new Map();
    this.insert = db.prepare(
      `INSERT INTO notifications (user_id, kind, title, body, session_id, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  /** Register an SSE client; returns an unsubscribe function. */
  subscribe(userId, role, send) {
    const client = { role, send };
    if (!this.clients.has(userId)) this.clients.set(userId, new Set());
    this.clients.get(userId).add(client);
    return () => {
      const set = this.clients.get(userId);
      if (!set) return;
      set.delete(client);
      if (!set.size) this.clients.delete(userId);
    };
  }

  connectionCount() {
    let n = 0;
    for (const set of this.clients.values()) n += set.size;
    return n;
  }

  #sendTo(set, event, data) {
    for (const c of set) {
      try {
        c.send(event, data);
      } catch (err) {
        this.logger?.debug?.({ err }, 'sse send failed');
      }
    }
  }

  push(userId, event, data) {
    const set = this.clients.get(userId);
    if (set) this.#sendTo(set, event, data);
  }

  broadcast(event, data) {
    for (const set of this.clients.values()) this.#sendTo(set, event, data);
  }

  broadcastAdmins(event, data) {
    for (const set of this.clients.values()) {
      this.#sendTo(
        [...set].filter((c) => c.role === 'admin'),
        event,
        data,
      );
    }
  }

  /**
   * Store and push a toast/notification.
   * @param {number} userId
   * @param {{kind?: 'info'|'success'|'warning'|'error', title: string, body?: string, sessionId?: number, source?: string}} n
   */
  notify(userId, { kind = 'info', title, body = null, sessionId = null, source = 'core' }) {
    const createdAt = this.now();
    const id = Number(this.insert.run(userId, kind, title, body, sessionId, source, createdAt).lastInsertRowid);
    const payload = { id, kind, title, body, sessionId, source, createdAt };
    this.push(userId, 'notification', payload);
    return payload;
  }

  /** Notify every approved admin. */
  notifyAdmins(n) {
    const admins = this.db.prepare("SELECT id FROM users WHERE role = 'admin' AND status = 'approved'").all();
    for (const a of admins) this.notify(a.id, n);
  }

  list(userId, { unreadOnly = false, limit = 50 } = {}) {
    return this.db
      .prepare(
        `SELECT id, kind, title, body, session_id AS sessionId, source, created_at AS createdAt, read_at AS readAt
         FROM notifications WHERE user_id = ? ${unreadOnly ? 'AND read_at IS NULL' : ''}
         ORDER BY id DESC LIMIT ?`,
      )
      .all(userId, Math.min(limit, 200));
  }

  markRead(userId, ids) {
    const now = this.now();
    if (!ids || !ids.length) {
      return this.db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(now, userId).changes;
    }
    const stmt = this.db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND id = ? AND read_at IS NULL');
    let n = 0;
    for (const id of ids) n += stmt.run(now, userId, Number(id)).changes;
    return n;
  }
}
