/**
 * Co-op / shared sessions (COOP_ENABLED=true, docs/COOP.md).
 *
 * Sunshine streams one desktop: every paired Moonlight client sees it and
 * can send input. So a second user gets in only with the owner's explicit
 * yes, and only for that session:
 *
 *   invite  (owner -> user)  pending --accept--> approved
 *   request (user -> owner)  pending --approve-> approved
 *   pending --decline / cancel / session end--> ended (no access was granted)
 *
 * Approval grants, on top of the owner's session:
 *   - the participant's own persistent VPN profile address (WG_PERSISTENT_PROFILES)
 *     in the PC's firewall alias  -> they can reach the PC's streaming ports;
 *   - a Moonlight pairing through the portal (PIN from their own peer address),
 *     Sunshine client name tcnical-s<session>c<participant>.
 * Nothing else: no Windows account, no session control, no config of the owner.
 *
 * Revocation (owner, admin, participant leaves, session end, account disabled,
 * VPN profile revoked): remove the alias entry, kill the address's states
 * (the stream drops at once), unpair exactly that Sunshine client (agent 1.3
 * mode "client", which never touches the owner's client). Network steps must
 * succeed before the row is 'ended'; failures retry with back-off. All
 * changes run under the session's mutex, so they serialize with session end.
 */
import { badRequest, conflict, forbidden, notFound, unavailable } from '../lib/errors.js';
import { immediate } from '../db/index.js';
import { coopHostStatus } from '../platform/index.js';

export const COOP_PURPOSES = ['gaming', 'work'];
export const COOP_SCOPES = ['view_and_input', 'view_only'];
const OPEN = `('pending','approved','revoking')`;
const MAX_PIN_ATTEMPTS = 5;

const PAIRING_USER_ERRORS = {
  PIN_REJECTED: [400, 'Sunshine did not accept that PIN. Start pairing again in Moonlight and enter the new PIN.'],
  NO_PENDING_PAIRING: [409, 'No device is waiting to pair. Switch on your VPN, select this PC in Moonlight so it shows a PIN, then enter that PIN.'],
  PAIRING_NOT_FOUND: [409, 'That pairing request is no longer waiting. Start pairing again in Moonlight and enter the new PIN.'],
  PAIRING_TIMEOUT: [409, 'Moonlight did not finish pairing in time. In Moonlight, cancel, select this PC again and enter the new PIN.'],
  MULTIPLE_PENDING_PAIRINGS: [409, 'More than one device is waiting to pair with this PC. Cancel the others in Moonlight and try again.'],
};

export class CoopService {
  constructor({ db, config, audit, notifier, users, pcs, sessions, vpnProfiles, opnsense, agent, sunshine, logger, now = () => Date.now() }) {
    Object.assign(this, { db, config, audit, notifier, users, pcs, sessions, vpnProfiles, opnsense, agent, sunshine, logger, now });
  }

  get enabled() {
    return Boolean(this.config.COOP_ENABLED);
  }

  get(id) {
    return this.db.prepare('SELECT * FROM session_participants WHERE id = ?').get(id) ?? null;
  }

  getOrThrow(id) {
    const p = this.get(id);
    if (!p) throw notFound('COOP_NOT_FOUND', 'Co-op invitation not found.');
    return p;
  }

  #touch(id, fields) {
    const keys = Object.keys(fields);
    const sets = keys.map((k) => `${k} = @${k}`).join(', ');
    this.db.prepare(`UPDATE session_participants SET ${sets}, updated_at = @__now WHERE id = @__id`).run({ ...fields, __now: this.now(), __id: id });
  }

  #lock(sessionId, fn) {
    return this.sessions.mutex.run(`session:${sessionId}`, fn);
  }

  #assertEnabled() {
    if (!this.enabled) throw notFound('COOP_DISABLED', 'Co-op sessions are not enabled on this server.');
  }

  #session(sessionId) {
    const s = this.sessions.getOrThrow(sessionId);
    return s;
  }

  /** Whether co-op can run on this session right now, and how many may join. */
  availability(s) {
    if (!this.enabled) return { available: false, reason: 'COOP_DISABLED', capacity: 0, viewOnly: false };
    if (!this.vpnProfiles?.enabled) return { available: false, reason: 'VPN_PROFILES_REQUIRED', capacity: 0, viewOnly: false };
    const pc = this.pcs.get(s.pc_id);
    const host = coopHostStatus(this.sessions.platforms, pc);
    const capacity = Math.max(0, Math.min(this.config.COOP_MAX_PARTICIPANTS, host.maxClients - 1));
    if (!host.supported) return { available: false, reason: host.reason, capacity: 0, viewOnly: false };
    if (s.status !== 'active') return { available: false, reason: 'SESSION_NOT_ACTIVE', capacity, viewOnly: host.viewOnly };
    return { available: capacity > 0, reason: capacity > 0 ? null : 'HOST_SINGLE_CLIENT', capacity, viewOnly: host.viewOnly };
  }

  #assertAvailable(s, scope) {
    const a = this.availability(s);
    if (!a.available) {
      const text = {
        COOP_DISABLED: 'Co-op sessions are not enabled on this server.',
        VPN_PROFILES_REQUIRED: 'Co-op needs persistent VPN profiles (WG_PERSISTENT_PROFILES=true).',
        AGENT_TOO_OLD: 'This PC needs agent 1.3 or newer for co-op.',
        HOST_SINGLE_CLIENT: 'This PC streams to one device at a time. An admin can raise Sunshine "Maximum Connected Clients".',
        SESSION_NOT_ACTIVE: 'Co-op is possible only while the session is running.',
        HOST_UNSUPPORTED: 'This PC does not support co-op.',
      }[a.reason] ?? 'Co-op is not available for this session.';
      const code = a.reason === 'SESSION_NOT_ACTIVE' || a.reason.startsWith('COOP_') ? a.reason : `COOP_${a.reason}`;
      throw conflict(code, text);
    }
    if (scope === 'view_only' && !a.viewOnly) {
      throw conflict('COOP_SCOPE_UNSUPPORTED', 'View-only needs per-client input permissions, which this PC\'s Sunshine does not offer. Every co-op guest can also use mouse, keyboard and controllers.');
    }
    return a;
  }

  #openCount(sessionId, statuses = ['approved', 'revoking']) {
    return this.db.prepare(`SELECT COUNT(*) AS n FROM session_participants WHERE session_id = ? AND status IN (${statuses.map(() => '?').join(',')})`).get(sessionId, ...statuses).n;
  }

  #openFor(sessionId, userId) {
    return this.db.prepare(`SELECT * FROM session_participants WHERE session_id = ? AND user_id = ? AND status IN ${OPEN}`).get(sessionId, userId) ?? null;
  }

  #name(u) {
    return u ? u.windows_display_name ?? u.name : null;
  }

  // ---- DTOs -------------------------------------------------------------------

  /** viewer: the participant, the session owner, or an admin. */
  toDto(p, viewer) {
    const s = this.sessions.get(p.session_id);
    const pc = s ? this.pcs.get(s.pc_id) : null;
    const owner = s ? this.users.get(s.user_id) : null;
    const guest = this.users.get(p.user_id);
    const isGuest = viewer?.id === p.user_id;
    const granted = p.status === 'approved';
    return {
      id: p.id,
      sessionId: p.session_id,
      origin: p.origin,
      purpose: p.purpose,
      scope: p.scope,
      message: p.message,
      status: p.status,
      endReason: p.end_reason,
      createdAt: p.created_at,
      respondedAt: p.responded_at,
      approvedAt: p.approved_at,
      endedAt: p.ended_at,
      owner: owner ? { id: owner.id, name: this.#name(owner) } : null,
      guest: guest ? { id: guest.id, name: this.#name(guest) } : null,
      pc: pc ? { id: pc.id, name: pc.name, ipAddress: granted && isGuest ? pc.ip_address : undefined } : null,
      sessionStatus: s?.status ?? null,
      sessionEndsAt: s?.ends_at ?? null,
      peerIp: isGuest ? p.peer_ip : undefined,
      paired: Boolean(p.sunshine_paired_at),
    };
  }

  #push(p) {
    const s = this.sessions.get(p.session_id);
    const fresh = this.get(p.id) ?? p;
    this.notifier.push(fresh.user_id, 'coop', this.toDto(fresh, { id: fresh.user_id }));
    if (s) this.notifier.push(s.user_id, 'coop', this.toDto(fresh, { id: s.user_id }));
  }

  #audit(action, p, actor, details = {}) {
    this.audit.write({ action: `coop.${action}`, actorUserId: actor?.id ?? null, targetType: 'session', targetId: p.session_id, details: { participantId: p.id, userId: p.user_id, ...details } });
  }

  // ---- Owner view -----------------------------------------------------------------

  forSession(sessionId, viewer) {
    const s = this.#session(sessionId);
    if (s.user_id !== viewer.id && viewer.role !== 'admin') throw forbidden('Only the session owner can manage co-op.');
    const rows = this.db.prepare('SELECT * FROM session_participants WHERE session_id = ? ORDER BY id').all(s.id);
    return { ...this.availability(s), maxParticipants: this.config.COOP_MAX_PARTICIPANTS, participants: rows.map((p) => this.toDto(p, viewer)) };
  }

  /** Approved users the owner may invite (display names only). */
  candidates(sessionId, viewer) {
    const s = this.#session(sessionId);
    if (s.user_id !== viewer.id) throw forbidden('Only the session owner can invite.');
    return this.db
      .prepare(
        `SELECT id, COALESCE(windows_display_name, name) AS name FROM users
         WHERE status = 'approved' AND id <> ? AND id NOT IN (SELECT user_id FROM session_participants WHERE session_id = ? AND status IN ${OPEN})
         ORDER BY name COLLATE NOCASE`,
      )
      .all(s.user_id, s.id);
  }

  /** The caller's invitations, requests and participations. */
  mine(user) {
    const rows = this.db
      .prepare(`SELECT * FROM session_participants WHERE user_id = ? AND (status IN ${OPEN} OR (status = 'ended' AND ended_at > ?)) ORDER BY id DESC LIMIT 20`)
      .all(user.id, this.now() - 10 * 60_000);
    return { enabled: this.enabled, items: rows.map((p) => this.toDto(p, user)) };
  }

  view(id, viewer) {
    const p = this.getOrThrow(id);
    const s = this.sessions.get(p.session_id);
    if (p.user_id !== viewer.id && s?.user_id !== viewer.id && viewer.role !== 'admin') throw forbidden('This is not your co-op session.');
    return this.toDto(p, viewer);
  }

  // ---- Invite / request ---------------------------------------------------------

  #validate({ purpose = 'gaming', scope = 'view_and_input', message = null }) {
    if (!COOP_PURPOSES.includes(purpose)) throw badRequest('INVALID_PURPOSE', 'purpose must be gaming or work.');
    if (!COOP_SCOPES.includes(scope)) throw badRequest('INVALID_SCOPE', 'scope must be view_and_input or view_only.');
    const msg = message == null ? null : String(message).trim().slice(0, 200) || null;
    return { purpose, scope, message: msg };
  }

  async invite(sessionId, owner, { userId, ...opts }) {
    this.#assertEnabled();
    const v = this.#validate(opts);
    return this.#lock(sessionId, async () => {
      const s = this.#session(sessionId);
      if (s.user_id !== owner.id) throw forbidden('Only the session owner can invite.');
      this.#assertAvailable(s, v.scope);
      const guest = this.users.get(Number(userId));
      if (!guest || guest.status !== 'approved') throw notFound('USER_NOT_FOUND', 'That user cannot be invited.');
      if (guest.id === owner.id) throw badRequest('SELF_INVITE', 'You are already in this session.');
      if (this.#openFor(s.id, guest.id)) throw conflict('COOP_ALREADY_OPEN', `${this.#name(guest)} already has an open invitation or request for this session.`);
      const p = this.#insert(s, guest.id, 'invite', owner.id, v);
      this.#audit('invited', p, owner, { purpose: v.purpose, scope: v.scope });
      const pc = this.pcs.get(s.pc_id);
      this.notifier.notify(guest.id, { kind: 'info', title: `${this.#name(owner)} invited you to ${v.purpose === 'work' ? 'work together' : 'play co-op'} on ${pc.name}`, body: 'Open tcnical Play to accept or decline.' });
      this.#push(p);
      return this.toDto(p, owner);
    });
  }

  async request(sessionId, user, opts) {
    this.#assertEnabled();
    const v = this.#validate(opts);
    return this.#lock(sessionId, async () => {
      const s = this.#session(sessionId);
      if (s.user_id === user.id) throw badRequest('SELF_REQUEST', 'This is your own session.');
      if (user.status !== 'approved') throw forbidden('This account is not approved.');
      this.#assertAvailable(s, v.scope);
      if (this.#openFor(s.id, user.id)) throw conflict('COOP_ALREADY_OPEN', 'You already asked to join this session.');
      const p = this.#insert(s, user.id, 'request', user.id, v);
      this.#audit('requested', p, user, { purpose: v.purpose, scope: v.scope });
      this.notifier.notify(s.user_id, { kind: 'info', title: `${this.#name(user)} asks to join your session`, body: `${v.purpose === 'work' ? 'Work' : 'Co-op gaming'}${v.message ? `: "${v.message}"` : ''}. Approve or decline in your session window.`, sessionId: s.id });
      this.#push(p);
      return this.toDto(p, user);
    });
  }

  #insert(s, userId, origin, createdBy, v) {
    const now = this.now();
    const id = Number(
      this.db
        .prepare(
          `INSERT INTO session_participants (session_id, user_id, origin, created_by, purpose, scope, message, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(s.id, userId, origin, createdBy, v.purpose, v.scope, v.message, now, now).lastInsertRowid,
    );
    return this.get(id);
  }

  // ---- Responses ----------------------------------------------------------------

  /** Invitee accepts an invite, or the owner approves a request: access is granted. */
  async accept(id, actor) {
    this.#assertEnabled();
    const first = this.getOrThrow(id);
    return this.#lock(first.session_id, async () => {
      const p = this.getOrThrow(id);
      const s = this.#session(p.session_id);
      const allowed = p.origin === 'invite' ? actor.id === p.user_id : actor.id === s.user_id;
      if (!allowed) throw forbidden(p.origin === 'invite' ? 'Only the invited user can accept.' : 'Only the session owner can approve.');
      if (p.status !== 'pending') throw conflict('COOP_NOT_PENDING', 'This invitation is no longer open.');
      this.#assertAvailable(s, p.scope);
      if (this.#openCount(s.id) >= this.availability(s).capacity) {
        throw conflict('COOP_FULL', 'This session already has as many co-op guests as the PC can stream to.');
      }
      const guest = this.users.getOrThrow(p.user_id);
      if (guest.status !== 'approved') throw forbidden('That account is not approved.');

      // The guest's own persistent VPN profile; reserved and created on first use.
      const reserved = immediate(this.db, () => this.vpnProfiles.reserve(guest.id));
      const profile = await this.vpnProfiles.activate(reserved.id);
      const pc = this.pcs.getOrThrow(s.pc_id);
      await this.opnsense.aliasAdd(pc.firewall_alias, profile.peer_ip);
      const now = this.now();
      this.#touch(p.id, {
        status: 'approved',
        responded_at: now,
        approved_at: now,
        vpn_profile_id: profile.id,
        peer_ip: profile.peer_ip,
        firewall_allowed_at: now,
        sunshine_client_name: `${this.config.SUNSHINE_CLIENT_NAME_PREFIX}s${s.id}c${p.id}`,
      });
      const fresh = this.get(p.id);
      this.#audit('approved', fresh, actor, { peerIp: profile.peer_ip, alias: pc.firewall_alias, scope: fresh.scope });
      const owner = this.users.get(s.user_id);
      if (actor.id === s.user_id) {
        this.notifier.notify(guest.id, { kind: 'success', title: `${this.#name(owner)} let you join on ${pc.name}`, body: 'Switch on your VPN, then pair Moonlight from the co-op window.' });
      } else {
        this.notifier.notify(s.user_id, { kind: 'info', title: `${this.#name(guest)} joined your session`, body: 'You can remove them any time in your session window.', sessionId: s.id });
      }
      this.#push(fresh);
      return this.toDto(fresh, actor);
    });
  }

  /** Decline (other side) or cancel (own side) a pending invite/request. */
  async decline(id, actor) {
    const first = this.getOrThrow(id);
    return this.#lock(first.session_id, async () => {
      const p = this.getOrThrow(id);
      const s = this.sessions.get(p.session_id);
      const isGuest = actor.id === p.user_id;
      const isOwner = actor.id === s?.user_id;
      if (!isGuest && !isOwner && actor.role !== 'admin') throw forbidden('This is not your invitation.');
      if (p.status !== 'pending') throw conflict('COOP_NOT_PENDING', 'This invitation is no longer open.');
      const ownSide = (p.origin === 'invite' && isOwner) || (p.origin === 'request' && isGuest);
      const reason = ownSide ? 'cancelled' : 'declined';
      this.#touch(p.id, { status: 'ended', end_reason: reason, ended_at: this.now(), responded_at: this.now(), ended_by: actor.id });
      const fresh = this.get(p.id);
      this.#audit(reason, fresh, actor);
      this.#push(fresh);
      return this.toDto(fresh, actor);
    });
  }

  /** Owner/admin removes a guest, or the guest leaves. Immediate. */
  async revoke(id, actor) {
    const first = this.getOrThrow(id);
    return this.#lock(first.session_id, async () => {
      const p = this.getOrThrow(id);
      const s = this.sessions.get(p.session_id);
      const isGuest = actor.id === p.user_id;
      if (!isGuest && actor.id !== s?.user_id && actor.role !== 'admin') throw forbidden('Only the session owner can remove a co-op guest.');
      if (p.status === 'pending') throw conflict('COOP_NOT_APPROVED', 'Decline or cancel a pending invitation instead.');
      if (p.status === 'ended') return this.toDto(p, actor);
      const reason = isGuest ? 'left' : actor.id === s?.user_id ? 'revoked' : 'admin';
      const res = await this.#revokeAccess(p, reason, actor);
      return this.toDto(res, actor);
    });
  }

  // ---- Pairing ------------------------------------------------------------------

  async pair(id, viewer, pin) {
    const first = this.getOrThrow(id);
    return this.#lock(first.session_id, async () => {
      const p = this.getOrThrow(id);
      if (p.user_id !== viewer.id) throw forbidden('Only the co-op guest can pair their own Moonlight.');
      if (p.status !== 'approved') throw forbidden('You have not been let into this session.');
      const s = this.#session(p.session_id);
      if (s.status !== 'active') throw conflict('SESSION_NOT_ACTIVE', 'The session is not running.');
      if (!/^\d{4}$/.test(String(pin ?? ''))) throw badRequest('INVALID_PIN', 'Enter the 4-digit PIN Moonlight shows.');
      if (p.pair_attempts >= MAX_PIN_ATTEMPTS) throw conflict('TOO_MANY_PIN_ATTEMPTS', 'Too many PIN attempts. Leave and ask to join again.');
      this.#touch(p.id, { pair_attempts: p.pair_attempts + 1 });
      const pc = this.pcs.getOrThrow(s.pc_id);
      let res;
      try {
        // peerAddress = the guest's own VPN address: the agent pairs only a request from it.
        res = await this.agent.pairSunshine(pc, { sessionId: s.id, pin: String(pin), clientName: p.sunshine_client_name, peerAddress: p.peer_ip });
      } catch (err) {
        const code = err?.body && typeof err.body === 'object' ? err.body.error : null;
        const known = code ? PAIRING_USER_ERRORS[code] : null;
        if (known) throw known[0] === 400 ? badRequest(code, known[1]) : conflict(code, known[1]);
        throw err;
      }
      this.#touch(p.id, { sunshine_client_uuid: res?.clientUuid ?? null, sunshine_paired_at: this.now() });
      const fresh = this.get(p.id);
      this.#audit('sunshine_paired', fresh, viewer, { clientName: fresh.sunshine_client_name, clientUuid: fresh.sunshine_client_uuid });
      this.#push(fresh);
      return this.toDto(fresh, viewer);
    });
  }

  // ---- Revocation ----------------------------------------------------------------

  /** Caller holds the session lock (or is the session's own revocation). */
  async #revokeAccess(p, reason, actor = null) {
    if (p.status === 'pending') {
      this.#touch(p.id, { status: 'ended', end_reason: reason === 'revoked' ? 'cancelled' : reason, ended_at: this.now(), ended_by: actor?.id ?? null });
      const fresh = this.get(p.id);
      this.#audit('expired', fresh, actor, { reason });
      this.#push(fresh);
      return fresh;
    }
    if (p.status === 'approved') {
      this.#touch(p.id, { status: 'revoking', end_reason: reason, ended_by: actor?.id ?? null, ended_at: this.now() });
      this.#audit('revoke_started', p, actor, { reason });
    }
    return this.#runRevocation(p.id);
  }

  /** Is this address still allowed somewhere else (own session, another co-op)? */
  #ipBusyElsewhere(p) {
    if (!p.peer_ip) return false;
    const own = this.db.prepare("SELECT 1 FROM sessions WHERE wg_peer_ip = ? AND status IN ('provisioning','active')").get(p.peer_ip);
    const other = this.db.prepare("SELECT 1 FROM session_participants WHERE id <> ? AND peer_ip = ? AND status = 'approved'").get(p.id, p.peer_ip);
    return Boolean(own || other);
  }

  async #runRevocation(id) {
    let p = this.get(id);
    if (!p || p.status === 'ended') return p;
    const s = this.sessions.get(p.session_id);
    const pc = s ? this.pcs.get(s.pc_id) : null;
    const errors = [];
    // a. firewall: the guest can no longer reach the PC.
    if (pc && p.peer_ip && p.firewall_allowed_at && !p.firewall_revoked_at) {
      try {
        await this.opnsense.aliasDelete(pc.firewall_alias, p.peer_ip);
        this.#touch(p.id, { firewall_revoked_at: this.now() });
      } catch (err) {
        errors.push(`firewall: ${err.message}`);
      }
    } else if (!p.firewall_revoked_at) {
      this.#touch(p.id, { firewall_revoked_at: this.now() });
    }
    p = this.get(id);
    // b. states: drop the running stream now (skip if the address streams elsewhere).
    if (p.firewall_revoked_at && !p.states_killed_at) {
      if (this.config.OPNSENSE_KILL_STATES_ON_REVOKE && p.peer_ip && !this.#ipBusyElsewhere(p)) {
        await this.opnsense.killStates(p.peer_ip).catch((err) => this.logger?.warn?.({ err: err.message }, 'co-op kill states failed (best effort)'));
      }
      this.#touch(p.id, { states_killed_at: this.now() });
    }
    // c. Sunshine: unpair exactly this client (never the owner's).
    p = this.get(id);
    if (!p.sunshine_revoked_at) {
      if (pc && p.sunshine_paired_at) {
        try {
          await this.agent.unpairSunshine(pc, { sessionId: p.session_id, mode: 'client', clientUuid: p.sunshine_client_uuid, clientName: p.sunshine_client_name });
          this.#touch(p.id, { sunshine_revoked_at: this.now() });
        } catch (err) {
          errors.push(`sunshine: ${err.message}`);
        }
      } else {
        this.#touch(p.id, { sunshine_revoked_at: this.now() });
      }
    }
    p = this.get(id);
    const networkDone = Boolean(p.firewall_revoked_at);
    if (errors.length) {
      const attempts = p.revoke_attempts + 1;
      this.#touch(p.id, { revoke_attempts: attempts, revoke_last_error: errors.join(' | '), revoke_next_attempt_at: this.now() + Math.min(30_000 * 2 ** (attempts - 1), 30 * 60_000) });
      this.#audit('revoke_failed', p, null, { error: errors.join(' | '), attempts });
    } else {
      this.#touch(p.id, { revoke_last_error: null, revoke_next_attempt_at: null });
    }
    if (networkDone && p.status !== 'ended') {
      this.#touch(p.id, { status: 'ended' });
      const fresh = this.get(id);
      this.#audit('revoked', fresh, null, { reason: fresh.end_reason, sunshine: Boolean(fresh.sunshine_revoked_at) });
      const owner = s ? this.users.get(s.user_id) : null;
      const text = {
        revoked: `${this.#name(owner)} removed you from the co-op session.`,
        admin: 'An admin removed you from the co-op session.',
        session_ended: 'The co-op session has ended.',
        user_disabled: 'Your account was disabled.',
        vpn_revoked: 'Your VPN profile was revoked.',
      }[fresh.end_reason];
      if (text) this.notifier.notify(fresh.user_id, { kind: 'info', title: 'Co-op access ended', body: `${text} You can switch your VPN off.` });
      if (fresh.end_reason === 'left' && s) this.notifier.notify(s.user_id, { kind: 'info', title: `${this.#name(this.users.get(fresh.user_id))} left your session`, sessionId: s.id });
      this.#push(fresh);
    }
    return this.get(id);
  }

  /** Session revocation (inside the session lock): end every invite, request and guest. */
  async endAllForSession(sessionId) {
    const rows = this.db.prepare(`SELECT * FROM session_participants WHERE session_id = ? AND status IN ${OPEN}`).all(sessionId);
    for (const p of rows) {
      try {
        await this.#revokeAccess(p, 'session_ended');
      } catch (err) {
        this.logger?.warn?.({ err: err.message, participantId: p.id }, 'co-op clean-up failed (retried)');
      }
    }
    return rows.length;
  }

  /** Account disabled or VPN profile revoked: end everything this user takes part in. */
  async endForUser(userId, reason) {
    const rows = this.db.prepare(`SELECT * FROM session_participants WHERE user_id = ? AND status IN ${OPEN}`).all(userId);
    for (const p of rows) {
      await this.#lock(p.session_id, () => this.#revokeAccess(this.get(p.id), reason)).catch((err) =>
        this.logger?.warn?.({ err: err.message, participantId: p.id }, 'co-op revocation failed (retried)'),
      );
    }
    return rows.length;
  }

  /** revocation-retry job. */
  async retryDue() {
    const rows = this.db
      .prepare(
        `SELECT id, session_id FROM session_participants
         WHERE revoke_next_attempt_at IS NOT NULL AND revoke_next_attempt_at <= ? AND revoke_attempts < ? LIMIT 50`,
      )
      .all(this.now(), this.config.REVOCATION_MAX_ATTEMPTS);
    for (const r of rows) {
      await this.#lock(r.session_id, () => this.#runRevocation(r.id)).catch((err) => this.logger?.error?.({ err, participantId: r.id }, 'co-op revocation retry failed'));
    }
    return rows.length;
  }

  /** Orphan scan: addresses co-op guests may hold in this PC's alias. */
  allowedIpsForPc(pcId) {
    return this.db
      .prepare(
        `SELECT p.peer_ip FROM session_participants p JOIN sessions s ON s.id = p.session_id
         WHERE s.pc_id = ? AND p.status = 'approved' AND p.peer_ip IS NOT NULL`,
      )
      .all(pcId)
      .map((r) => r.peer_ip);
  }
}
