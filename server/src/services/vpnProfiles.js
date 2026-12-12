/**
 * Persistent per-user WireGuard profiles (WG_PERSISTENT_PROFILES=true).
 *
 * One profile per user: a fixed /32 from the peer pool, a key pair + PSK and
 * one OPNsense peer named tcnical-u<userId>-p<profileId>. The user imports the
 * .conf once; sessions then only add/remove the /32 in the booked PC's alias
 * (and kill its states), so between sessions the tunnel can stay up but
 * reaches nothing. The profile is a split tunnel (config.derived.
 * wgProfileAllowedIps, never 0.0.0.0/0) and pushes no DNS, so a tunnel left on
 * (or revoked) never takes away the device's normal internet.
 *
 * Server-side revocation (user reset, account disabled, admin) ends the
 * user's live sessions on the profile, removes the /32 from every PC alias,
 * kills its states, deletes the peer and wipes the keys. Each step is
 * idempotent; failures leave the profile 'revoking' and the revocation-retry
 * job finishes it with back-off.
 */
import { conflict, notFound, unavailable } from '../lib/errors.js';
import { immediate } from '../db/index.js';
import { firstFreeIp } from '../core/net.js';
import { decryptSecret, encryptSecret, generatePresharedKey, generateWireGuardKeyPair } from '../core/crypto.js';
import { buildProfileConfig, configQrSvg, profileFileName } from '../adapters/wireguardConfig.js';
import { KeyedMutex } from '../lib/mutex.js';

const LIVE_SESSION = `('provisioning','active','ending')`;
const PEER_NAME_RE = /^tcnical-u(\d+)-p(\d+)$/;
const HANDSHAKE_CACHE_MS = 15_000;
const ENC_PRIVATE = 'vpn_profiles.private_key';
const ENC_PSK = 'vpn_profiles.psk';

export const VPN_REVOKE_REASONS = ['user_reset', 'user_disabled', 'admin'];

export class VpnProfileService {
  constructor({ db, config, audit, notifier, opnsense, pcs, logger, now = () => Date.now() }) {
    Object.assign(this, { db, config, audit, notifier, opnsense, pcs, logger, now });
    this.mutex = new KeyedMutex();
    this.sessions = null;
    this.coop = null;
    this.handshakeCache = { at: 0, data: null };
  }

  get enabled() {
    return Boolean(this.config.WG_PERSISTENT_PROFILES);
  }

  /** The session service ends live sessions on revocation (set after both exist). */
  attachSessions(sessions) {
    this.sessions = sessions;
  }

  get(id) {
    return this.db.prepare('SELECT * FROM vpn_profiles WHERE id = ?').get(id) ?? null;
  }

  /** The user's profile that is not revoked yet (provisioning, active or revoking). */
  liveFor(userId) {
    return this.db.prepare("SELECT * FROM vpn_profiles WHERE user_id = ? AND status <> 'revoked' ORDER BY id DESC LIMIT 1").get(userId) ?? null;
  }

  latestFor(userId) {
    return this.db.prepare('SELECT * FROM vpn_profiles WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId) ?? null;
  }

  /** Pool addresses held by live profiles. */
  usedIps() {
    return this.db.prepare("SELECT peer_ip FROM vpn_profiles WHERE status <> 'revoked'").all().map((r) => r.peer_ip);
  }

  #touch(id, fields) {
    const keys = Object.keys(fields);
    const sets = keys.map((k) => `${k} = @${k}`).join(', ');
    this.db.prepare(`UPDATE vpn_profiles SET ${sets}, updated_at = @__now WHERE id = @__id`).run({ ...fields, __now: this.now(), __id: id });
  }

  /**
   * Synchronous; call inside a write transaction (session start, setup).
   * Returns the user's live profile, or reserves a new one with a free address.
   */
  reserve(userId) {
    const live = this.liveFor(userId);
    if (live?.status === 'revoking') {
      throw conflict('VPN_REVOKING', 'Your previous VPN profile is still being revoked. Try again in a minute.');
    }
    if (live) return live;
    const used = [
      ...this.db.prepare(`SELECT wg_peer_ip FROM sessions WHERE wg_peer_ip IS NOT NULL AND status IN ${LIVE_SESSION}`).all().map((r) => r.wg_peer_ip),
      ...this.usedIps(),
    ];
    const ip = firstFreeIp(this.config.WG_PEER_POOL_START, this.config.WG_PEER_POOL_END, used);
    if (!ip) throw unavailable('POOL_EXHAUSTED', 'No VPN addresses are free right now.');
    const now = this.now();
    const id = Number(
      this.db.prepare("INSERT INTO vpn_profiles (user_id, status, peer_ip, created_at, updated_at) VALUES (?, 'provisioning', ?, ?, ?)").run(userId, ip, now, now)
        .lastInsertRowid,
    );
    this.db.prepare('UPDATE vpn_profiles SET peer_name = ? WHERE id = ?').run(`tcnical-u${userId}-p${id}`, id);
    return this.get(id);
  }

  /** Keys + OPNsense peer for a reserved profile. Idempotent and safe to retry. */
  async activate(profileId) {
    return this.mutex.run(`vpn:${profileId}`, async () => {
      let p = this.get(profileId);
      if (!p) throw notFound('VPN_PROFILE_NOT_FOUND', 'VPN profile not found.');
      if (p.status === 'active') return p;
      if (p.status !== 'provisioning') throw conflict('VPN_REVOKED', 'This VPN profile has been revoked.');
      if (!p.private_key_enc) {
        // Keys are stored before the peer exists, so a crash never leaves a peer whose key we lost.
        const { privateKey, publicKey } = generateWireGuardKeyPair();
        const psk = this.config.WG_USE_PRESHARED_KEY ? generatePresharedKey() : null;
        this.#touch(p.id, {
          public_key: publicKey,
          private_key_enc: encryptSecret(privateKey, this.config.APP_ENCRYPTION_KEY, ENC_PRIVATE),
          psk_enc: psk ? encryptSecret(psk, this.config.APP_ENCRYPTION_KEY, ENC_PSK) : null,
        });
        p = this.get(p.id);
      }
      if (!p.peer_uuid) {
        const psk = p.psk_enc ? decryptSecret(p.psk_enc, this.config.APP_ENCRYPTION_KEY, ENC_PSK) : null;
        const uuid = await this.opnsense.addPeer({ name: p.peer_name, publicKey: p.public_key, presharedKey: psk, address: p.peer_ip });
        this.#touch(p.id, { peer_uuid: uuid });
      }
      await this.opnsense.reconfigure();
      this.#touch(p.id, { status: 'active', activated_at: this.now() });
      p = this.get(p.id);
      this.audit.write({ action: 'vpn.profile_created', actorUserId: p.user_id, targetType: 'user', targetId: p.user_id, details: { profileId: p.id, peerIp: p.peer_ip } });
      return p;
    });
  }

  #assertEnabled() {
    if (!this.enabled) throw notFound('VPN_PROFILES_DISABLED', 'Persistent VPN profiles are not enabled on this server.');
  }

  /** One-time setup from the VPN page (also done implicitly by the first session). */
  async setup(user) {
    this.#assertEnabled();
    const p = immediate(this.db, () => this.reserve(user.id));
    return this.activate(p.id);
  }

  /** The .conf text + QR for the user's active profile. */
  async configFor(user) {
    this.#assertEnabled();
    const p = this.liveFor(user.id);
    if (!p || p.status !== 'active') throw conflict('VPN_NOT_SET_UP', 'Set up your VPN profile first.');
    const text = buildProfileConfig({
      privateKey: decryptSecret(p.private_key_enc, this.config.APP_ENCRYPTION_KEY, ENC_PRIVATE),
      presharedKey: p.psk_enc ? decryptSecret(p.psk_enc, this.config.APP_ENCRYPTION_KEY, ENC_PSK) : null,
      address: p.peer_ip,
      config: this.config,
      meta: { profileId: p.id, displayName: user.windows_display_name ?? user.name },
    });
    if (!p.last_downloaded_at) {
      this.audit.write({ action: 'vpn.config_issued', actorUserId: user.id, targetType: 'user', targetId: user.id, details: { profileId: p.id } });
    }
    this.#touch(p.id, { last_downloaded_at: this.now() });
    return {
      fileName: profileFileName(user.windows_username ?? user.email),
      text,
      qrSvg: await configQrSvg(text),
      peerIp: p.peer_ip,
      allowedIps: this.config.derived.wgProfileAllowedIps,
    };
  }

  /** Latest handshake (ms) of the profile's peer; null when unknown. Never throws. */
  async #lastHandshake(p) {
    if (!p?.public_key || p.status !== 'active') return null;
    try {
      if (!this.handshakeCache.data || this.now() - this.handshakeCache.at > HANDSHAKE_CACHE_MS) {
        this.handshakeCache = { at: this.now(), data: await this.opnsense.handshakes() };
      }
      const s = Number(this.handshakeCache.data?.[p.public_key] ?? 0);
      return s > 0 ? s * 1000 : null;
    } catch (err) {
      this.logger?.warn?.({ err: err.message }, 'wireguard handshake lookup failed');
      return null;
    }
  }

  toDto(p, { lastHandshakeAt = null } = {}) {
    if (!p) return null;
    return {
      id: p.id,
      status: p.status,
      peerIp: p.peer_ip,
      allowedIps: this.config.derived.wgProfileAllowedIps,
      createdAt: p.created_at,
      activatedAt: p.activated_at,
      lastDownloadedAt: p.last_downloaded_at,
      revokedAt: p.revoked_at,
      revokeReason: p.revoke_reason,
      lastHandshakeAt,
    };
  }

  /** GET /api/me/vpn: the live profile, else the latest (revoked) one so the UI can say so. */
  async statusFor(user) {
    const p = this.liveFor(user.id) ?? this.latestFor(user.id);
    return { enabled: this.enabled, profile: this.toDto(p, { lastHandshakeAt: await this.#lastHandshake(p) }) };
  }

  /** Short status for admin lists. */
  summaryFor(userId) {
    const p = this.liveFor(userId) ?? this.latestFor(userId);
    return p ? { status: p.status, peerIp: p.status === 'revoked' ? null : p.peer_ip, revokedAt: p.revoked_at } : null;
  }

  /**
   * Server-side revocation. Ends live sessions on the profile, removes its
   * /32 from every PC alias, kills states, deletes the peer, wipes keys.
   * Returns the profile row (status 'revoked', or 'revoking' when a step failed
   * and a retry is scheduled).
   */
  async revoke(profileId, { reason, actor = null } = {}) {
    const first = this.get(profileId);
    if (!first) throw notFound('VPN_PROFILE_NOT_FOUND', 'VPN profile not found.');
    if (first.status === 'revoked') return first;
    if (first.status !== 'revoking') {
      this.#touch(profileId, { status: 'revoking', revoke_reason: reason ?? 'admin', revoked_by: actor?.id ?? null, revoke_requested_at: this.now() });
      this.audit.write({ action: 'vpn.profile_revoke_requested', actorUserId: actor?.id ?? null, targetType: 'user', targetId: first.user_id, details: { profileId, reason } });
    }
    // Live sessions first (outside the profile mutex: ending a session takes the session mutex).
    if (this.sessions) {
      const live = this.db.prepare("SELECT id FROM sessions WHERE vpn_profile_id = ? AND status IN ('provisioning','active')").all(profileId);
      for (const s of live) {
        await this.sessions.end(s.id, { reason: 'admin_revoke', actor }).catch((err) => this.logger?.warn?.({ err: err.message, sessionId: s.id }, 'ending session for VPN revocation failed'));
      }
    }
    // Co-op participations ride on this profile too.
    if (this.coop) await this.coop.endForUser(first.user_id, 'vpn_revoked').catch(() => undefined);
    return this.mutex.run(`vpn:${profileId}`, () => this.#revokeNetwork(profileId));
  }

  async #revokeNetwork(profileId) {
    const p = this.get(profileId);
    if (!p || p.status === 'revoked') return p;
    const errors = [];
    try {
      for (const pc of this.pcs.all()) {
        await this.opnsense.aliasDelete(pc.firewall_alias, p.peer_ip);
      }
    } catch (err) {
      errors.push(`firewall: ${err.message}`);
    }
    if (!errors.length && this.config.OPNSENSE_KILL_STATES_ON_REVOKE) {
      await this.opnsense.killStates(p.peer_ip).catch((err) => this.logger?.warn?.({ err: err.message }, 'kill states failed (best effort)'));
    }
    if (!errors.length && p.peer_uuid) {
      try {
        await this.opnsense.deletePeer(p.peer_uuid);
        await this.opnsense.reconfigure();
      } catch (err) {
        errors.push(`wireguard: ${err.message}`);
      }
    }
    if (errors.length) {
      const attempts = p.revoke_attempts + 1;
      const delay = Math.min(30_000 * 2 ** (attempts - 1), 30 * 60_000);
      this.#touch(p.id, { revoke_attempts: attempts, revoke_last_error: errors.join(' | '), revoke_next_attempt_at: this.now() + delay });
      this.audit.write({ action: 'vpn.profile_revoke_failed', targetType: 'user', targetId: p.user_id, severity: 'error', details: { profileId: p.id, attempts, error: errors.join(' | ') } });
      if (attempts === this.config.REVOCATION_MAX_ATTEMPTS) {
        this.notifier.notifyAdmins?.({ kind: 'error', title: 'VPN revocation keeps failing', body: `Profile ${p.peer_name} (${p.peer_ip}): ${errors.join(' | ')}` });
      }
      return this.get(p.id);
    }
    this.#touch(p.id, {
      status: 'revoked',
      revoked_at: this.now(),
      private_key_enc: null,
      psk_enc: null,
      revoke_last_error: null,
      revoke_next_attempt_at: null,
    });
    this.handshakeCache = { at: 0, data: null };
    this.audit.write({ action: 'vpn.profile_revoked', actorUserId: p.revoked_by, targetType: 'user', targetId: p.user_id, details: { profileId: p.id, reason: p.revoke_reason, peerIp: p.peer_ip } });
    if (p.revoke_reason !== 'user_reset') {
      this.notifier.notify(p.user_id, {
        kind: 'warning',
        title: 'Your VPN profile was revoked',
        body: 'Switch the tcnical tunnel off in the WireGuard app (or delete it). Your normal internet is not affected.',
      });
    }
    return this.get(p.id);
  }

  async revokeForUser(userId, opts) {
    const p = this.liveFor(userId);
    return p ? this.revoke(p.id, opts) : null;
  }

  /** New keys (lost or shared device): revoke the current profile and set up a fresh one. */
  async reset(user) {
    this.#assertEnabled();
    const p = this.liveFor(user.id);
    if (p) {
      const busy = this.db.prepare(`SELECT 1 FROM sessions WHERE vpn_profile_id = ? AND status IN ${LIVE_SESSION}`).get(p.id);
      if (busy) throw conflict('VPN_IN_USE', 'Disconnect your session before resetting the VPN profile.');
      const res = await this.revoke(p.id, { reason: 'user_reset', actor: user });
      if (res.status !== 'revoked') throw unavailable('VPN_REVOKE_PENDING', 'The old profile could not be removed yet. Try again in a minute.');
    }
    return this.setup(user);
  }

  /** Revocations whose back-off elapsed (revocation-retry job). */
  async retryDue() {
    const rows = this.db
      .prepare("SELECT id FROM vpn_profiles WHERE status = 'revoking' AND (revoke_next_attempt_at IS NULL OR revoke_next_attempt_at <= ?) AND revoke_attempts < ? LIMIT 50")
      .all(this.now(), this.config.REVOCATION_MAX_ATTEMPTS);
    for (const r of rows) {
      await this.mutex.run(`vpn:${r.id}`, () => this.#revokeNetwork(r.id)).catch((err) => this.logger?.error?.({ err, profileId: r.id }, 'VPN revocation retry failed'));
    }
    return rows.length;
  }

  /** Orphan scan: is this OPNsense peer a profile peer we still need? */
  isProfilePeer(peer) {
    return PEER_NAME_RE.test(String(peer?.name ?? ''));
  }

  keepsPeer(peer) {
    const m = PEER_NAME_RE.exec(String(peer?.name ?? ''));
    if (!m) return false;
    const p = this.get(Number(m[2]));
    if (!p || p.user_id !== Number(m[1])) return false;
    if (p.status === 'provisioning') return true; // activation in progress or to be retried
    if (p.status === 'revoking') return true; // revocation retry deletes it
    return p.status === 'active' && p.peer_uuid === peer.uuid;
  }
}
