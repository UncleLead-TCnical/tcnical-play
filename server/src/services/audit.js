/**
 * Audit log writer and reader. Every security-relevant action goes through
 * here: sign-ins, approvals, bookings, each provisioning and revocation step,
 * power actions, admin changes. The admin console's log viewer reads it.
 */

export class AuditService {
  constructor({ db, logger, notifier, now = () => Date.now() }) {
    this.db = db;
    this.logger = logger;
    this.notifier = notifier;
    this.now = now;
    this.insert = db.prepare(
      `INSERT INTO audit_log (ts, actor_type, actor_user_id, source, action, target_type, target_id, severity, details, ip)
       VALUES (@ts, @actorType, @actorUserId, @source, @action, @targetType, @targetId, @severity, @details, @ip)`,
    );
  }

  /**
   * @param {object} e
   * @param {string} e.action e.g. "session.revoke.wireguard"
   * @param {'user'|'system'|'plugin'|'agent'} [e.actorType]
   * @param {number|null} [e.actorUserId]
   * @param {string} [e.targetType]
   * @param {string|number} [e.targetId]
   * @param {'info'|'warn'|'error'} [e.severity]
   * @param {object} [e.details]
   * @param {string} [e.ip]
   */
  write({ action, actorType, actorUserId = null, source = 'core', targetType = null, targetId = null, severity = 'info', details = null, ip = null }) {
    const row = {
      ts: this.now(),
      actorType: actorType ?? (actorUserId ? 'user' : 'system'),
      actorUserId,
      source,
      action,
      targetType,
      targetId: targetId === null || targetId === undefined ? null : String(targetId),
      severity,
      details: details ? JSON.stringify(details) : null,
      ip,
    };
    try {
      const id = this.insert.run(row).lastInsertRowid;
      this.notifier?.broadcastAdmins?.('audit', { id: Number(id), ...row, details });
    } catch (err) {
      this.logger?.error?.({ err, action }, 'audit write failed');
    }
  }

  /**
   * Page through the log, newest first.
   * @param {object} q
   */
  list({ limit = 100, before, action, targetType, targetId, severity, actorUserId } = {}) {
    const where = [];
    const params = {};
    if (before) {
      where.push('a.id < @before');
      params.before = Number(before);
    }
    if (action) {
      where.push('a.action LIKE @action');
      params.action = `${action}%`;
    }
    if (targetType) {
      where.push('a.target_type = @targetType');
      params.targetType = targetType;
    }
    if (targetId) {
      where.push('a.target_id = @targetId');
      params.targetId = String(targetId);
    }
    if (severity) {
      where.push('a.severity = @severity');
      params.severity = severity;
    }
    if (actorUserId) {
      where.push('a.actor_user_id = @actorUserId');
      params.actorUserId = Number(actorUserId);
    }
    params.limit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const rows = this.db
      .prepare(
        `SELECT a.*, u.email AS actor_email, u.name AS actor_name
         FROM audit_log a LEFT JOIN users u ON u.id = a.actor_user_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY a.id DESC LIMIT @limit`,
      )
      .all(params);
    return rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      actorType: r.actor_type,
      actorUserId: r.actor_user_id,
      actorEmail: r.actor_email,
      actorName: r.actor_name,
      source: r.source,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      severity: r.severity,
      details: r.details ? JSON.parse(r.details) : null,
      ip: r.ip,
    }));
  }

  prune(retentionDays) {
    return this.db.prepare('DELETE FROM audit_log WHERE ts < ?').run(this.now() - retentionDays * 86_400_000).changes;
  }
}
