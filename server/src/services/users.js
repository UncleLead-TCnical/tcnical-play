/**
 * Users, approval gate and allowlist.
 *
 * Sign-in rules (applied on every Google login):
 *   1. e-mail in BOOTSTRAP_ADMIN_EMAILS          -> approved admin
 *   2. e-mail in allowlist table or ALLOWLIST_EMAILS
 *        AUTO_APPROVE_ALLOWLIST=true             -> approved with the listed role
 *   3. otherwise ALLOW_PENDING_SIGNUPS=true      -> 'pending' until an admin approves
 *               ALLOW_PENDING_SIGNUPS=false     -> sign-in refused
 *   A 'disabled' user is always refused.
 */
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';

const DISPLAY_NAME_RE = /^[\p{L}\p{N} .'_-]{1,64}$/u;

export function toUserSnapshot(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    status: row.status,
    windowsDisplayName: row.windows_display_name,
  };
}

/** Public shape returned by the API (never includes google_sub). */
export function toUserDto(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    avatarUrl: row.avatar_url,
    role: row.role,
    status: row.status,
    windowsDisplayName: row.windows_display_name,
    windowsUsername: row.windows_username,
    uiProfile: row.ui_profile ?? 'auto',
    forceTabletMode: Boolean(row.force_tablet_mode),
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
    approvedAt: row.approved_at,
  };
}

/** "Alex Müller" -> "alex" ; guarantees [a-z][a-z0-9]* */
function usernameStem(source) {
  const ascii = String(source ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')[0];
  const stem = (ascii || 'player').replace(/^[^a-z]+/, '') || 'player';
  return stem.slice(0, 12);
}

/** Values of users.ui_profile (migration 003). */
export const UI_PROFILES = ['auto', 'standard', 'tablet'];

/** Usernames the Windows host agent accepts (agent.ps1 Assert-TcnUsername). */
export const WINDOWS_USERNAME_RE = /^[a-z][a-z0-9]{0,19}$/;
/** Built-in or agent-reserved Windows accounts (agent.ps1 $script:ReservedNames). */
export const RESERVED_WINDOWS_USERNAMES = new Set(['administrator', 'guest', 'defaultaccount', 'wdagutilityaccount', 'system', 'admin']);

/** "Alex Müller" -> "alex"; "Al" -> "alplayer": 3-16 chars, a-z first, a-z/0-9 after. */
export function windowsUsernameBase(displayName) {
  const stem = usernameStem(displayName);
  return stem.length >= 3 ? stem : `${stem}player`.slice(0, 16);
}

export class UserService {
  constructor({ db, config, audit, notifier, registry, now = () => Date.now() }) {
    this.db = db;
    this.config = config;
    this.audit = audit;
    this.notifier = notifier;
    this.registry = registry;
    this.now = now;
  }

  get(id) {
    return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null;
  }

  getOrThrow(id) {
    const u = this.get(id);
    if (!u) throw notFound('User');
    return u;
  }

  byEmail(email) {
    return this.db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).toLowerCase()) ?? null;
  }

  list({ status } = {}) {
    const rows = status
      ? this.db.prepare('SELECT * FROM users WHERE status = ? ORDER BY created_at').all(status)
      : this.db.prepare("SELECT * FROM users ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, name COLLATE NOCASE").all();
    return rows.map(toUserDto);
  }

  /**
   * Allowlist match for an e-mail: the admin-managed table first, then
   * ALLOWLIST_EMAILS from the server env file. Exact match after trim +
   * lower-case; anything else is not listed (fail closed).
   * @returns {{role: 'admin'|'member', source: 'admin'|'env'}|null}
   */
  allowlistEntry(email) {
    const e = String(email ?? '').trim().toLowerCase();
    if (!e) return null;
    const row = this.db.prepare('SELECT role FROM allowlist WHERE email = ?').get(e);
    if (row) return { role: row.role, source: 'admin' };
    if (this.config.derived.allowlistEmails.includes(e)) return { role: 'member', source: 'env' };
    return null;
  }

  /** Role granted by the allowlist (table first, then env), or null. */
  allowlistRole(email) {
    return this.allowlistEntry(email)?.role ?? null;
  }

  /**
   * Create or update the user for a verified Google identity.
   * @param {{sub: string, email: string, emailVerified: boolean, name?: string, picture?: string}} profile
   * @param {{ip?: string}} [ctx]
   * @returns {Promise<object>} user row
   */
  async upsertFromGoogle(profile, { ip } = {}) {
    const email = String(profile.email).toLowerCase();
    if (!profile.emailVerified) throw forbidden('Your Google e-mail address is not verified.');
    const now = this.now();
    const isBootstrapAdmin = this.config.derived.adminEmails.includes(email);
    const listed = this.allowlistEntry(email);
    const listedRole = listed?.role ?? null;
    // Why the account ends up approved (or not); written to the audit log so an
    // unexpected approval can be traced to BOOTSTRAP_ADMIN_EMAILS, ALLOWLIST_EMAILS
    // or an entry an admin added.
    const listedVia = listed ? (listed.source === 'env' ? 'env_allowlist' : 'admin_allowlist') : null;

    let user = this.db.prepare('SELECT * FROM users WHERE google_sub = ?').get(profile.sub) ?? this.byEmail(email);
    let newlyApproved = false;

    if (user?.status === 'disabled') {
      this.audit.write({ action: 'auth.login_refused', targetType: 'user', targetId: user.id, severity: 'warn', details: { email, reason: 'disabled' }, ip });
      throw forbidden('This account has been disabled. Ask an admin to re-enable it.');
    }

    if (!user) {
      let role = 'member';
      let status = 'pending';
      let approvedVia = null;
      if (isBootstrapAdmin) {
        role = 'admin';
        status = 'approved';
        approvedVia = 'bootstrap_admin';
      } else if (listedRole && this.config.AUTO_APPROVE_ALLOWLIST) {
        role = listedRole;
        status = 'approved';
        approvedVia = listedVia;
      } else if (!this.config.ALLOW_PENDING_SIGNUPS) {
        this.audit.write({ action: 'auth.login_refused', severity: 'warn', details: { email, reason: 'not_allowlisted' }, ip });
        throw forbidden('This Google account is not on the family allowlist.');
      }
      const id = this.db
        .prepare(
          `INSERT INTO users (google_sub, email, email_verified, name, avatar_url, role, status, approved_at, created_at, updated_at, last_login_at)
           VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(profile.sub, email, profile.name ?? email.split('@')[0], profile.picture ?? null, role, status, status === 'approved' ? now : null, now, now, now)
        .lastInsertRowid;
      user = this.get(Number(id));
      newlyApproved = status === 'approved';
      this.audit.write({ action: 'user.created', actorUserId: user.id, targetType: 'user', targetId: user.id, details: { email, role, status, approvedVia }, ip });
      if (status === 'pending') {
        this.notifier.notifyAdmins({ kind: 'info', title: 'New sign-up waiting for approval', body: `${user.name} (${email})` });
      }
    } else {
      // Promote on login when the env/allowlist says so (e.g. allowlist entry added later).
      let role = user.role;
      let status = user.status;
      let approvedVia = null;
      if (isBootstrapAdmin && (role !== 'admin' || status !== 'approved')) {
        role = 'admin';
        status = 'approved';
        approvedVia = 'bootstrap_admin';
      } else if (status === 'pending' && listedRole && this.config.AUTO_APPROVE_ALLOWLIST) {
        role = listedRole;
        status = 'approved';
        approvedVia = listedVia;
      }
      newlyApproved = user.status !== 'approved' && status === 'approved';
      this.db
        .prepare(
          `UPDATE users SET google_sub = ?, email = ?, email_verified = 1, name = ?, avatar_url = ?, role = ?, status = ?,
             approved_at = COALESCE(approved_at, CASE WHEN ? = 'approved' THEN ? END), updated_at = ?, last_login_at = ?
           WHERE id = ?`,
        )
        .run(profile.sub, email, profile.name ?? user.name, profile.picture ?? user.avatar_url, role, status, status, now, now, now, user.id);
      user = this.get(user.id);
      if (approvedVia) {
        this.audit.write({ action: 'user.auto_approved', actorUserId: user.id, targetType: 'user', targetId: user.id, details: { email, role, approvedVia }, ip });
      }
    }

    this.audit.write({ action: 'auth.login', actorUserId: user.id, targetType: 'user', targetId: user.id, details: { status: user.status }, ip });
    if (newlyApproved) await this.registry.emit('onUserApproved', { user: toUserSnapshot(user), approvedBy: null });
    return user;
  }

  /** Admin: approve / disable / change role. */
  async update(id, { status, role }, actor) {
    const user = this.getOrThrow(id);
    if (actor.id === user.id && (status === 'disabled' || role === 'member')) {
      throw badRequest('SELF_LOCKOUT', 'You cannot disable or demote your own account.');
    }
    if (role === 'member' && user.role === 'admin') {
      const admins = this.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'approved'").get().n;
      if (admins <= 1) throw conflict('LAST_ADMIN', 'At least one approved admin must remain.');
    }
    const now = this.now();
    const nextStatus = status ?? user.status;
    const nextRole = role ?? user.role;
    this.db
      .prepare(
        `UPDATE users SET status = ?, role = ?, updated_at = ?,
           approved_by = CASE WHEN ? = 'approved' AND status <> 'approved' THEN ? ELSE approved_by END,
           approved_at = CASE WHEN ? = 'approved' AND status <> 'approved' THEN ? ELSE approved_at END
         WHERE id = ?`,
      )
      .run(nextStatus, nextRole, now, nextStatus, actor.id, nextStatus, now, id);
    if (nextStatus === 'disabled') this.db.prepare('DELETE FROM http_sessions WHERE user_id = ?').run(id);
    // Disabled accounts leave every co-op session, then lose their VPN profile (both set in app.js).
    if (nextStatus === 'disabled' && user.status !== 'disabled' && this.coop) {
      await this.coop.endForUser(id, 'user_disabled').catch(() => undefined);
    }
    if (nextStatus === 'disabled' && user.status !== 'disabled' && this.vpnProfiles) {
      await this.vpnProfiles.revokeForUser(id, { reason: 'user_disabled', actor }).catch(() => undefined);
    }
    const updated = this.get(id);
    this.audit.write({
      action: 'user.updated',
      actorUserId: actor.id,
      targetType: 'user',
      targetId: id,
      details: { from: { status: user.status, role: user.role }, to: { status: nextStatus, role: nextRole } },
    });
    if (user.status !== 'approved' && nextStatus === 'approved') {
      this.notifier.notify(id, { kind: 'success', title: 'Your account was approved', body: 'You can now book a gaming PC.' });
      await this.registry.emit('onUserApproved', { user: toUserSnapshot(updated), approvedBy: actor.id });
    }
    return toUserDto(updated);
  }

  /** Account-wide UI profile: 'auto' (follow the device), 'standard' or 'tablet' (tablet & handheld mode). */
  setUiProfile(id, uiProfile) {
    if (!UI_PROFILES.includes(uiProfile)) throw badRequest('INVALID_UI_PROFILE', `uiProfile must be one of ${UI_PROFILES.join(', ')}.`);
    const user = this.getOrThrow(id);
    if (user.ui_profile !== uiProfile) {
      this.db.prepare('UPDATE users SET ui_profile = ?, updated_at = ? WHERE id = ?').run(uiProfile, this.now(), id);
      this.audit.write({ action: 'user.ui_profile_set', actorUserId: id, targetType: 'user', targetId: id, details: { uiProfile } });
    }
    return toUserDto(this.get(id));
  }

  /** Account preference: force Windows tablet mode on the gaming PC for my sessions (migration 004). */
  setForceTabletMode(id, enabled) {
    const value = enabled ? 1 : 0;
    const user = this.getOrThrow(id);
    if ((user.force_tablet_mode ?? 0) !== value) {
      this.db.prepare('UPDATE users SET force_tablet_mode = ?, updated_at = ? WHERE id = ?').run(value, this.now(), id);
      this.audit.write({ action: 'user.force_tablet_mode_set', actorUserId: id, targetType: 'user', targetId: id, details: { forceTabletMode: Boolean(value) } });
    }
    return toUserDto(this.get(id));
  }

  /** First-launch setup: the display name for the user's Windows account. */
  setDisplayName(id, displayName) {
    const name = String(displayName ?? '').trim().replace(/\s+/g, ' ');
    if (!DISPLAY_NAME_RE.test(name)) {
      throw badRequest('INVALID_DISPLAY_NAME', 'Use 1-64 letters, numbers, spaces, dots, apostrophes, dashes or underscores.');
    }
    const user = this.getOrThrow(id);
    const username = user.windows_username ?? this.#allocateUsername(name);
    this.db
      .prepare('UPDATE users SET windows_display_name = ?, windows_username = ?, updated_at = ? WHERE id = ?')
      .run(name, username, this.now(), id);
    this.audit.write({ action: 'user.display_name_set', actorUserId: id, targetType: 'user', targetId: id, details: { displayName: name, username } });
    return toUserDto(this.get(id));
  }

  /**
   * "alex", "alex2", ... Windows local account names the host agent accepts
   * (WINDOWS_USERNAME_RE: a-z first, then a-z/0-9, max 20; DB needs >= 3).
   */
  #allocateUsername(displayName) {
    const base = windowsUsernameBase(displayName);
    const exists = this.db.prepare('SELECT 1 FROM users WHERE windows_username = ?');
    const free = (name) => WINDOWS_USERNAME_RE.test(name) && !RESERVED_WINDOWS_USERNAMES.has(name) && !exists.get(name);
    if (free(base)) return base;
    for (let i = 2; i < 1000; i += 1) {
      const candidate = `${base}${i}`;
      if (free(candidate)) return candidate;
    }
    throw conflict('USERNAME_EXHAUSTED', 'Could not allocate a Windows username.');
  }

  signOutEverywhere(id, actor) {
    const n = this.db.prepare('DELETE FROM http_sessions WHERE user_id = ?').run(id).changes;
    this.audit.write({ action: 'user.signed_out_everywhere', actorUserId: actor?.id ?? null, targetType: 'user', targetId: id, details: { sessions: n } });
    return n;
  }

  // ---- Allowlist ----------------------------------------------------------

  /**
   * Everything that auto-approves on first sign-in: admin-managed rows
   * (source 'admin') plus ALLOWLIST_EMAILS from the env file (source 'env',
   * read-only here). A table row wins over an env entry for the same address.
   */
  listAllowlist() {
    const rows = this.db
      .prepare(
        `SELECT a.email, a.role, a.note, a.created_at AS createdAt, u.id AS userId, u.status AS userStatus
         FROM allowlist a LEFT JOIN users u ON u.email = a.email ORDER BY a.email`,
      )
      .all()
      .map((r) => ({ ...r, source: 'admin' }));
    const inTable = new Set(rows.map((r) => r.email));
    const userByEmail = this.db.prepare('SELECT id, status FROM users WHERE email = ?');
    for (const email of new Set(this.config.derived.allowlistEmails)) {
      if (inTable.has(email)) continue;
      const u = userByEmail.get(email);
      rows.push({ email, role: 'member', note: null, createdAt: null, userId: u?.id ?? null, userStatus: u?.status ?? null, source: 'env' });
    }
    return rows.sort((a, b) => a.email.localeCompare(b.email));
  }

  addAllowlist({ email, role = 'member', note = null }, actor) {
    const e = String(email ?? '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw badRequest('INVALID_EMAIL', 'Enter a valid e-mail address.');
    if (!['admin', 'member'].includes(role)) throw badRequest('INVALID_ROLE', 'Role must be admin or member.');
    this.db
      .prepare(
        `INSERT INTO allowlist (email, role, note, added_by, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(email) DO UPDATE SET role = excluded.role, note = excluded.note`,
      )
      .run(e, role, note, actor.id, this.now());
    this.audit.write({ action: 'allowlist.added', actorUserId: actor.id, targetType: 'allowlist', targetId: e, details: { role } });
    return this.listAllowlist().find((r) => r.email === e && r.source === 'admin');
  }

  removeAllowlist(email, actor) {
    const e = String(email).toLowerCase();
    const n = this.db.prepare('DELETE FROM allowlist WHERE email = ?').run(e).changes;
    if (!n && this.config.derived.allowlistEmails.includes(e)) {
      throw conflict('ENV_ALLOWLIST', 'This address comes from ALLOWLIST_EMAILS in the server env file. Remove it there and restart the portal.');
    }
    if (!n) throw notFound('Allowlist entry');
    this.audit.write({ action: 'allowlist.removed', actorUserId: actor.id, targetType: 'allowlist', targetId: e });
    return true;
  }
}
