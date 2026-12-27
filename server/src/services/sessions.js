/**
 * Session engine: provisioning, per-session WireGuard config, Sunshine
 * pairing, and automatic revocation.
 *
 * Provisioning (status 'provisioning' -> 'active') runs in the background so
 * the HTTP call returns at once; progress reaches the browser over SSE.
 *   0. finish any pending host clean-up of earlier sessions on this PC
 *   1. wake the PC if needed (via the Power module's "power" service)
 *   2. generate X25519 keys + PSK (private key stored encrypted until the end)
 *   3. OPNsense: add peer 10.10.50.1xx/32 on the instance, reconfigure
 *      (WG_PERSISTENT_PROFILES=true: steps 2-3 reuse the user's persistent
 *      profile instead, see services/vpnProfiles.js; created on first use)
 *   4. OPNsense: add the /32 to the PC's alias  -> traffic allowed
 *   5. agent: prepare the Windows account (display name from first launch)
 *   6. mark active, fire onSessionStart
 *
 * Revocation (any end reason). Checkpoint columns make each step idempotent.
 *   network steps (must succeed before the IP is released):
 *     a. remove /32 from the PC alias        firewall_revoked_at
 *     b. kill pf states for the peer IP      states_killed_at (best effort)
 *     c. delete the peer + reconfigure       wg_revoked_at (skipped for a
 *        persistent profile: its peer stays until revoked server-side)
 *   host steps (need the PC online; retried until done, and forced before
 *   the next session on the same PC may start):
 *     d. Sunshine close app + unpair         sunshine_revoked_at
 *     e. agent teardown (log off account)    agent_teardown_at
 * 'ending' -> 'ended' once the network steps are done. Failures schedule a
 * retry with exponential back-off (revocation-retry job).
 */
import { badRequest, conflict, forbidden, fromSqliteError, notFound, unavailable, UpstreamError } from '../lib/errors.js';
import { immediate } from '../db/index.js';
import { firstFreeIp } from '../core/net.js';
import { decryptSecret, encryptSecret, generatePresharedKey, generateWireGuardKeyPair } from '../core/crypto.js';
import { buildClientConfig, configFileName, configQrSvg } from '../adapters/wireguardConfig.js';
import { KeyedMutex } from '../lib/mutex.js';
import { minutes } from '../lib/time.js';
import { toUserSnapshot } from './users.js';
import { toPcSnapshot } from './pcs.js';
import { toBookingSnapshot } from './bookings.js';
import { CAP_VIRTUAL_DISPLAY, createPlatforms, hostPlatformFor, normalizeInputProfile, reportedCapabilities } from '../platform/index.js';
import { colorPrepareField, hostHdrFrom, resolveColor } from '../lib/colorProfile.js';

/** Short tunnel/file name for a session: "<windows username><session id>.conf". */
function sessionConfigFileName(s, u, pc) {
  return configFileName({ username: s.windows_username ?? u?.windows_username, sessionId: s.id, pcSlug: pc.slug });
}

const LIVE = ['provisioning', 'active', 'ending'];

/** Stored JSON column -> object; null when empty or unreadable. */
function parseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
const EARLY_START_MINUTES = 5;
const MAX_PIN_ATTEMPTS = 5;

export function toSessionSnapshot(s) {
  return {
    id: s.id,
    bookingId: s.booking_id,
    userId: s.user_id,
    pcId: s.pc_id,
    status: s.status,
    startedAt: s.started_at,
    endsAt: s.ends_at,
    endedAt: s.ended_at,
    endReason: s.end_reason,
    wgPeerIp: s.wg_peer_ip,
  };
}

export class SessionService {
  constructor({ db, config, logger, audit, notifier, registry, pcs, users, bookings, opnsense, agent, sunshine, vpnProfiles = null, platforms, now = () => Date.now() }) {
    Object.assign(this, { db, config, audit, notifier, registry, pcs, users, bookings, opnsense, agent, sunshine, vpnProfiles, now });
    /** Co-op guests (services/coop.js), set in app.js; ended before the owner's access goes. */
    this.coop = null;
    /** Host OS layer (server/src/platform): Windows today, Linux stub. */
    this.platforms = platforms ?? createPlatforms(config);
    this.logger = logger?.child ? logger.child({ component: 'sessions' }) : logger;
    this.mutex = new KeyedMutex();
    /** @type {Map<number, Promise<void>>} in-flight provisioning, by session id */
    this.inflight = new Map();
  }

  /** Screen modes from the player's Devices Profile ([] without that module); the session's device first. Never blocks a session. */
  #displayModes(userId, deviceProfileId) {
    if (!this.config.VIRTUAL_DISPLAY) return [];
    try {
      return this.registry.tryService('deviceDisplays')?.modesFor(userId, deviceProfileId) ?? [];
    } catch (err) {
      this.logger?.warn?.({ err: err?.message }, 'could not read the device profiles');
      return [];
    }
  }

  /**
   * HDR/SDR colour profile for a session (docs/HDR_COLOR_PROFILES.md): the
   * chosen device's profile resolved against the PC's last heartbeat. Never
   * throws and never blocks a session.
   * @returns {{ profile: object|null, resolved: object, field: object }}
   */
  #colorProfile(s, pc) {
    let profile = null;
    try {
      profile = this.registry.tryService('deviceDisplays')?.colorFor?.(s.user_id, s.device_profile_id ?? null) ?? null;
    } catch (err) {
      this.logger?.warn?.({ err: err?.message }, 'could not read the colour profile');
    }
    let health = null;
    try {
      health = pc.last_heartbeat ? JSON.parse(pc.last_heartbeat) : null;
    } catch {
      health = null;
    }
    const virtualDisplay = Boolean(this.config.VIRTUAL_DISPLAY) && reportedCapabilities(health).includes(CAP_VIRTUAL_DISPLAY);
    const hostHdr = hostHdrFrom(health, { virtualDisplay });
    const resolved = resolveColor(profile, hostHdr);
    return {
      profile,
      health,
      stored: { ...resolved, hostHdr, ...(profile ? { device: profile.name } : {}) },
      field: colorPrepareField(profile, resolved),
    };
  }

  // ---- Reads ------------------------------------------------------------------

  get(id) {
    return this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(Number(id)) ?? null;
  }

  getOrThrow(id) {
    const s = this.get(id);
    if (!s) throw notFound('Session');
    return s;
  }

  #assertOwner(s, user) {
    if (user.role !== 'admin' && s.user_id !== user.id) throw forbidden('This is not your session.');
  }

  toDto(s, viewer) {
    const pc = this.pcs.get(s.pc_id);
    const u = this.users.get(s.user_id);
    const now = this.now();
    const owner = viewer && (viewer.id === s.user_id || viewer.role === 'admin');
    return {
      id: s.id,
      bookingId: s.booking_id,
      userId: s.user_id,
      playerName: u ? u.windows_display_name ?? u.name : null,
      pc: pc ? { id: pc.id, slug: pc.slug, name: pc.name, ipAddress: pc.ip_address } : null,
      status: s.status,
      startedAt: s.started_at,
      endsAt: s.ends_at,
      endsAtSource: s.ends_at_source,
      maxEndsAt: s.status === 'active' ? Math.max(s.ends_at, this.#endLimit(s).at) : null,
      secondsLeft: s.status === 'active' ? Math.max(0, Math.floor((s.ends_at - now) / 1000)) : 0,
      endedAt: s.ended_at,
      endReason: s.end_reason,
      peerIp: owner ? s.wg_peer_ip : null,
      configFileName: pc ? sessionConfigFileName(s, u, pc) : null,
      configAvailable: Boolean(owner && s.status === 'active' && (s.wg_private_key_enc || s.vpn_profile_id)),
      vpnProfile: Boolean(s.vpn_profile_id),
      configDownloadedAt: owner ? s.config_downloaded_at : null,
      sunshinePaired: Boolean(s.sunshine_paired_at),
      windowsUsername: owner ? s.windows_username ?? u?.windows_username ?? null : null,
      inputProfile: s.input_profile ?? null,
      forceTabletMode: s.tablet_mode === 1,
      deviceProfileId: s.device_profile_id ?? null,
      colorProfile: parseJson(s.color_profile),
      revocation: viewer?.role === 'admin'
        ? {
            firewallRevokedAt: s.firewall_revoked_at,
            statesKilledAt: s.states_killed_at,
            wireguardRevokedAt: s.wg_revoked_at,
            sunshineRevokedAt: s.sunshine_revoked_at,
            agentTeardownAt: s.agent_teardown_at,
            attempts: s.revoke_attempts,
            lastError: s.revoke_last_error,
            nextAttemptAt: s.revoke_next_attempt_at,
          }
        : undefined,
      createdAt: s.created_at,
    };
  }

  /**
   * Latest end a live session may be extended to: BOOKING_MAX_MINUTES after the
   * booking's start, or the next booking of this PC or this player if sooner.
   * @returns {{ at: number, reason: 'max'|'booking' }}
   */
  #endLimit(s) {
    const booking = this.bookings.get(s.booking_id);
    const max = booking.starts_at + minutes(this.config.BOOKING_MAX_MINUTES);
    const next = this.db
      .prepare(
        `SELECT MIN(starts_at) AS at FROM bookings
         WHERE id <> ? AND (pc_id = ? OR user_id = ?) AND status IN ('scheduled','active') AND starts_at >= ? AND ends_at > ?`,
      )
      .get(booking.id, s.pc_id, s.user_id, booking.starts_at, this.now()).at;
    return next !== null && next < max ? { at: next, reason: 'booking' } : { at: max, reason: 'max' };
  }

  dto(id, viewer) {
    const s = this.getOrThrow(id);
    this.#assertOwner(s, viewer);
    return this.toDto(s, viewer);
  }

  /** The viewer's live sessions (normally 0 or 1). */
  current(user) {
    return this.db
      .prepare(`SELECT * FROM sessions WHERE user_id = ? AND status IN ('provisioning','active','ending') ORDER BY id DESC`)
      .all(user.id)
      .map((s) => this.toDto(s, user));
  }

  list({ status, limit = 100 } = {}, viewer) {
    const rows = status
      ? this.db.prepare('SELECT * FROM sessions WHERE status = ? ORDER BY id DESC LIMIT ?').all(status, limit)
      : this.db.prepare('SELECT * FROM sessions ORDER BY id DESC LIMIT ?').all(limit);
    return rows.map((s) => this.toDto(s, viewer));
  }

  #touch(id, fields) {
    const keys = Object.keys(fields);
    const sets = keys.map((k) => `${k} = @${k}`).join(', ');
    this.db.prepare(`UPDATE sessions SET ${sets}, updated_at = @__now WHERE id = @__id`).run({ ...fields, __now: this.now(), __id: id });
  }

  #push(s, event = 'session') {
    const fresh = this.get(s.id) ?? s;
    this.notifier.push(fresh.user_id, event, this.toDto(fresh, { id: fresh.user_id, role: 'member' }));
    this.notifier.broadcastAdmins('session_admin', { id: fresh.id, status: fresh.status, pcId: fresh.pc_id });
  }

  // ---- Start --------------------------------------------------------------------

  /**
   * Start the session for a booking. Returns immediately with status
   * 'provisioning'; the result arrives via SSE (or `whenProvisioned(id)`).
   */
  async start({ bookingId, user, clientProfile, forceTabletMode, deviceProfileId }) {
    const booking = this.bookings.getOrThrow(bookingId);
    if (booking.user_id !== user.id && user.role !== 'admin') throw forbidden('This is not your booking.');
    const owner = booking.user_id === user.id ? user : this.users.getOrThrow(booking.user_id);
    if (owner.status !== 'approved') throw forbidden('This account is not approved.');
    if (!owner.windows_display_name) {
      throw conflict('NEEDS_DISPLAY_NAME', 'Choose the name for your Windows account before your first session.');
    }
    const existing = this.db.prepare('SELECT * FROM sessions WHERE booking_id = ?').get(booking.id);
    if (existing && LIVE.includes(existing.status)) return this.toDto(existing, user);
    if (booking.status !== 'scheduled') throw conflict('BOOKING_NOT_STARTABLE', `This booking is ${booking.status}.`);
    const now = this.now();
    if (now < booking.starts_at - minutes(EARLY_START_MINUTES)) {
      throw conflict('TOO_EARLY', `You can connect from ${EARLY_START_MINUTES} minutes before your booking starts.`);
    }
    if (now >= booking.ends_at) throw conflict('BOOKING_OVER', 'This booking has already ended.');
    const pc = this.pcs.getOrThrow(booking.pc_id);
    if (!pc.enabled) throw conflict('PC_DISABLED', `${pc.name} is disabled.`);
    hostPlatformFor(this.platforms, pc).assertSessionsSupported(pc);
    const inputProfile = this.config.TABLET_HANDHELD_MODE === 'off' ? null : normalizeInputProfile(clientProfile);
    // Forced Windows tablet mode: the request overrides the owner's account preference;
    // NULL when host changes are off on this server (nothing will be sent).
    const hostChanges = this.config.HOST_TOUCH_HELPERS && this.config.TABLET_HANDHELD_MODE !== 'off';
    const tabletMode = hostChanges ? ((forceTabletMode ?? Boolean(owner.force_tablet_mode)) ? 1 : 0) : null;

    await this.registry.guard('beforeSessionStart', {
      user: toUserSnapshot(owner),
      pc: toPcSnapshot(pc, this.pcs.statusOf(pc.id)),
      booking: toBookingSnapshot(booking),
    });

    const sessionId = immediate(this.db, () => {
      const live = this.db.prepare(`SELECT id FROM sessions WHERE pc_id = ? AND status IN ('provisioning','active','ending')`).get(pc.id);
      if (live) throw conflict('PC_BUSY', `${pc.name} is still in use or being cleaned up. Try again in a minute.`);
      // Persistent profile: the user's fixed address (reserved on first use).
      const profile = this.vpnProfiles?.enabled ? this.vpnProfiles.reserve(owner.id) : null;
      let ip = profile?.peer_ip ?? null;
      // One live session per profile address (sessions_live_peer_ip): the previous one may still be closing.
      if (profile && this.db.prepare(`SELECT 1 FROM sessions WHERE wg_peer_ip = ? AND status IN ('provisioning','active','ending')`).get(ip)) {
        throw conflict('VPN_BUSY', 'Your previous session is still being closed. Try again in a minute.');
      }
      if (!ip) {
        const used = this.db
          .prepare(`SELECT wg_peer_ip FROM sessions WHERE wg_peer_ip IS NOT NULL AND status IN ('provisioning','active','ending')`)
          .all()
          .map((r) => r.wg_peer_ip)
          .concat(this.vpnProfiles?.usedIps() ?? []);
        ip = firstFreeIp(this.config.WG_PEER_POOL_START, this.config.WG_PEER_POOL_END, used);
      }
      if (!ip) throw unavailable('POOL_EXHAUSTED', 'No VPN addresses are free right now.');
      const id = Number(
        this.db
          .prepare(
            `INSERT INTO sessions (booking_id, user_id, pc_id, status, ends_at, wg_peer_ip, vpn_profile_id, windows_username, input_profile, tablet_mode, device_profile_id, created_at, updated_at)
             VALUES (?, ?, ?, 'provisioning', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(booking.id, owner.id, pc.id, booking.ends_at, ip, profile?.id ?? null, owner.windows_username, inputProfile, tabletMode, deviceProfileId ?? null, now, now)
          .lastInsertRowid,
      );
      const peerName = profile ? null : `tcnical-s${id}-${pc.slug}`.slice(0, 64);
      this.db
        .prepare('UPDATE sessions SET wg_peer_name = ?, sunshine_client_name = ? WHERE id = ?')
        .run(peerName, `${this.config.SUNSHINE_CLIENT_NAME_PREFIX}s${id}`, id);
      this.db.prepare("UPDATE bookings SET status = 'active', updated_at = ? WHERE id = ?").run(now, booking.id);
      return id;
    });

    this.audit.write({
      action: 'session.provisioning',
      actorUserId: user.id,
      targetType: 'session',
      targetId: sessionId,
      details: { bookingId: booking.id, pcId: pc.id, peerIp: this.get(sessionId).wg_peer_ip, inputProfile, tabletMode: tabletMode === 1 },
    });
    await this.pcs.refreshStatus(pc.id, 'session_provisioning');

    const job = this.mutex
      .run(`session:${sessionId}`, () => this.#provision(sessionId))
      .catch((err) => this.logger?.error?.({ err, sessionId }, 'provisioning crashed'))
      .finally(() => this.inflight.delete(sessionId));
    this.inflight.set(sessionId, job);
    return this.toDto(this.get(sessionId), user);
  }

  /** Await background provisioning (tests, CLI). */
  async whenProvisioned(id) {
    await this.inflight.get(Number(id));
    return this.get(id);
  }

  /** Create an instant booking and start it ("Connect Now"). */
  async connectNow({ user, pcId, durationMinutes, clientProfile, forceTabletMode, deviceProfileId }) {
    if (!user.windows_display_name) {
      throw conflict('NEEDS_DISPLAY_NAME', 'Choose the name for your Windows account before your first session.');
    }
    // The user already holds a booking on this PC that can start now: start it
    // instead of creating an instant booking that would overlap it.
    const now = this.now();
    const own = this.db
      .prepare(
        "SELECT id FROM bookings WHERE user_id = ? AND pc_id = ? AND status = 'scheduled' AND starts_at <= ? AND ends_at > ? ORDER BY starts_at LIMIT 1",
      )
      .get(user.id, Number(pcId), now + minutes(EARLY_START_MINUTES), now);
    if (own) {
      const session = await this.start({ bookingId: own.id, user, clientProfile, forceTabletMode, deviceProfileId });
      return { booking: this.bookings.dto(own.id, user), session };
    }
    const booking = await this.bookings.createInstant({ user, pcId, durationMinutes });
    try {
      return {
        booking: this.bookings.dto(booking.id, user),
        session: await this.start({ bookingId: booking.id, user, clientProfile, forceTabletMode, deviceProfileId }),
      };
    } catch (err) {
      await this.bookings.cancel(booking.id, user, { reason: 'session_start_refused' }).catch(() => undefined);
      throw err;
    }
  }

  async #provision(sessionId) {
    let s = this.get(sessionId);
    const pc = this.pcs.get(s.pc_id);
    const user = this.users.get(s.user_id);
    const step = (name, details) =>
      this.audit.write({ action: `session.provision.${name}`, targetType: 'session', targetId: sessionId, details });
    try {
      // 0. Host clean-up left over from earlier sessions on this PC.
      await this.#forceHostCleanup(pc);

      // 1. Power.
      const power = this.registry.tryService('power');
      if (pc.power_state !== 'online') {
        if (!power) throw unavailable('PC_OFFLINE', `${pc.name} is not online and the Power module is disabled.`);
        this.#push(s, 'session_progress');
        this.notifier.push(s.user_id, 'session_progress', { sessionId, step: 'waking', message: `Waking ${pc.name}…` });
        await power.wakeAndWait(pc, { trigger: 'session_start', sessionId, requestedBy: s.user_id });
        step('woke', { pcId: pc.id });
      }

      // 2-3. Persistent profile: make sure its peer exists (first use), no per-session keys.
      if (s.vpn_profile_id) {
        this.notifier.push(s.user_id, 'session_progress', { sessionId, step: 'vpn', message: 'Checking your VPN profile…' });
        const profile = await this.vpnProfiles.activate(s.vpn_profile_id);
        step('wireguard_profile', { profileId: profile.id, peerIp: profile.peer_ip });
      } else {
        // 2. Keys.
        const { privateKey, publicKey } = generateWireGuardKeyPair();
        const psk = this.config.WG_USE_PRESHARED_KEY ? generatePresharedKey() : null;
        this.#touch(sessionId, {
          wg_public_key: publicKey,
          wg_private_key_enc: encryptSecret(privateKey, this.config.APP_ENCRYPTION_KEY, 'sessions.wg_private_key'),
          wg_psk_enc: psk ? encryptSecret(psk, this.config.APP_ENCRYPTION_KEY, 'sessions.wg_psk') : null,
        });

        // 3. Peer.
        this.notifier.push(s.user_id, 'session_progress', { sessionId, step: 'vpn', message: 'Creating your private VPN tunnel…' });
        const uuid = await this.opnsense.addPeer({ name: s.wg_peer_name, publicKey, presharedKey: psk, address: s.wg_peer_ip });
        this.#touch(sessionId, { wg_peer_uuid: uuid });
        await this.opnsense.reconfigure();
        step('wireguard_peer', { uuid, peerIp: s.wg_peer_ip });
      }

      // 4. Firewall.
      await this.opnsense.aliasAdd(pc.firewall_alias, s.wg_peer_ip);
      this.#touch(sessionId, { firewall_allowed_at: this.now() });
      step('firewall_allowed', { alias: pc.firewall_alias, peerIp: s.wg_peer_ip });

      // 5. Windows account.
      this.notifier.push(s.user_id, 'session_progress', { sessionId, step: 'account', message: `Preparing ${user.windows_display_name}'s Windows account…` });
      const color = this.#colorProfile(s, pc);
      this.#touch(sessionId, { color_profile: JSON.stringify(color.stored) });
      const prep = await this.agent.prepareSession(pc, {
        sessionId,
        username: user.windows_username,
        displayName: user.windows_display_name,
        ...hostPlatformFor(this.platforms, pc).prepareFields({
          inputProfile: s.input_profile,
          tabletMode: s.tablet_mode === 1,
          displayModes: this.#displayModes(s.user_id, s.device_profile_id),
          colorProfile: color.field,
          health: color.health,
        }),
      });
      this.#touch(sessionId, { windows_username: prep.username ?? user.windows_username });
      // Agent 1.6 checks the request against its own, fresh detection: its answer wins.
      if (prep.colorProfile && typeof prep.colorProfile === 'object') {
        const a = prep.colorProfile;
        const merged = { ...color.stored };
        if (['hdr', 'sdr', 'follow-client'].includes(a.effective)) merged.effective = a.effective;
        if (typeof a.reason === 'string') merged.reason = a.reason.slice(0, 40);
        if (Array.isArray(a.warnings)) merged.warnings = a.warnings.filter((w) => typeof w === 'string').map((w) => w.slice(0, 40)).slice(0, 8);
        if (typeof a.hostHdr === 'boolean') merged.hostHdr = a.hostHdr;
        merged.checkedByHost = true;
        this.#touch(sessionId, { color_profile: JSON.stringify(merged) });
      }
      step('agent_prepared', {
        username: prep.username ?? user.windows_username,
        created: Boolean(prep.created),
        ...(prep.inputProfile ? { inputProfile: prep.inputProfile } : {}),
        ...(prep.tabletMode ? { tabletMode: prep.tabletMode } : {}),
        ...(prep.virtualDisplay ? { virtualDisplay: prep.virtualDisplay } : {}),
        colorProfile: parseJson(this.get(sessionId).color_profile),
      });

      // 6. Live. The booking may have been shortened/ended while we worked.
      s = this.get(sessionId);
      if (s.status !== 'provisioning') return;
      const now = this.now();
      this.#touch(sessionId, { status: 'active', started_at: now });
      s = this.get(sessionId);
      this.audit.write({ action: 'session.started', actorUserId: s.user_id, targetType: 'session', targetId: sessionId, details: { pcId: pc.id, peerIp: s.wg_peer_ip, endsAt: s.ends_at } });
      this.notifier.notify(s.user_id, { kind: 'success', title: `${pc.name} is ready`, body: 'Scan the QR code or download your config, then pair Moonlight.', sessionId });
      this.#push(s);
      await this.pcs.refreshStatus(pc.id, 'session_started');
      await this.registry.emit('onSessionStart', {
        session: toSessionSnapshot(s),
        user: toUserSnapshot(user),
        pc: toPcSnapshot(pc, 'in_session'),
        booking: toBookingSnapshot(this.bookings.get(s.booking_id)),
      });
    } catch (err) {
      const message = err?.message ?? String(err);
      this.logger?.warn?.({ err: message, sessionId }, 'provisioning failed');
      this.audit.write({ action: 'session.provision_failed', targetType: 'session', targetId: sessionId, severity: 'error', details: { error: message } });
      this.#touch(sessionId, { status: 'ending', end_reason: 'provision_failed', ended_at: this.now(), revoke_last_error: message });
      this.notifier.notify(s.user_id, {
        kind: 'error',
        title: 'Could not start your session',
        body: err?.code === 'PC_OFFLINE' || err?.code === 'WAKE_TIMEOUT' ? message : `Something went wrong while connecting to ${pc.name}. Please try again.`,
        // no sessionId: a failed session row is discarded and would cascade-delete this notification
      });
      await this.#revoke(sessionId);
    }
  }

  // ---- Config & pairing ---------------------------------------------------------

  /** WireGuard client config + QR for the owner of an active session. */
  async getConfig(id, viewer) {
    const s = this.getOrThrow(id);
    if (s.user_id !== viewer.id) throw forbidden('Only the person who booked this session can download its config.');
    if (s.status !== 'active' || !(s.wg_private_key_enc || s.vpn_profile_id)) throw conflict('CONFIG_UNAVAILABLE', 'The config is available only while the session is active.');
    const pc = this.pcs.getOrThrow(s.pc_id);
    if (s.vpn_profile_id) {
      // Persistent profile: the same file every session (see /api/me/vpn).
      const cfg = await this.vpnProfiles.configFor(this.users.get(s.user_id));
      return { ...cfg, pcIp: pc.ip_address };
    }
    const text = buildClientConfig({
      privateKey: decryptSecret(s.wg_private_key_enc, this.config.APP_ENCRYPTION_KEY, 'sessions.wg_private_key'),
      presharedKey: s.wg_psk_enc ? decryptSecret(s.wg_psk_enc, this.config.APP_ENCRYPTION_KEY, 'sessions.wg_psk') : null,
      address: s.wg_peer_ip,
      pcIp: pc.ip_address,
      config: this.config,
      meta: { sessionId: s.id, pcName: pc.name, endsAt: s.ends_at },
    });
    if (!s.config_downloaded_at) {
      this.#touch(s.id, { config_downloaded_at: this.now() });
      this.audit.write({ action: 'session.config_issued', actorUserId: viewer.id, targetType: 'session', targetId: s.id });
    }
    const u = this.users.get(s.user_id);
    return { fileName: sessionConfigFileName(s, u, pc), text, qrSvg: await configQrSvg(text), pcIp: pc.ip_address, peerIp: s.wg_peer_ip };
  }

  /** Forward the 4-digit Moonlight PIN to Sunshine (via the agent; direct fallback). */
  async pair(id, viewer, pin) {
    const s = this.getOrThrow(id);
    if (s.user_id !== viewer.id) throw forbidden('This is not your session.');
    if (s.status !== 'active') throw conflict('SESSION_NOT_ACTIVE', 'Pairing is possible only during an active session.');
    if (!/^\d{4}$/.test(String(pin ?? ''))) throw badRequest('INVALID_PIN', 'Enter the 4-digit PIN Moonlight shows.');
    if (s.pair_attempts >= MAX_PIN_ATTEMPTS) throw conflict('TOO_MANY_PIN_ATTEMPTS', 'Too many PIN attempts. Disconnect and start a new session.');
    this.#touch(s.id, { pair_attempts: s.pair_attempts + 1 });
    const pc = this.pcs.getOrThrow(s.pc_id);
    let clientUuid = null;
    try {
      const res = await this.agent.pairSunshine(pc, { sessionId: s.id, pin: String(pin), clientName: s.sunshine_client_name, peerAddress: s.wg_peer_ip });
      clientUuid = res.clientUuid ?? null;
    } catch (err) {
      // The agent answered and Sunshine refused (wrong/expired PIN) or no device
      // of this session is waiting to pair: tell the user, no fallback.
      // Other agent errors (Sunshine unreachable, bad credentials) fall through.
      throwPairingUserError(err);
      if (this.config.SUNSHINE_REVOKE_VIA === 'agent') throw err;
      this.logger?.warn?.({ err: err.message, sessionId: s.id }, 'agent pairing failed, trying Sunshine directly');
      try {
        await this.sunshine.submitPin(pc, { pin: String(pin), name: s.sunshine_client_name, peerAddress: s.wg_peer_ip });
      } catch (direct) {
        throwPairingUserError(direct);
        throw direct;
      }
    }
    if (!clientUuid) {
      const match = (await this.sunshine.listClients(pc).catch(() => [])).find((c) => c.name === s.sunshine_client_name);
      clientUuid = match?.uuid ?? null;
    }
    this.#touch(s.id, { sunshine_client_uuid: clientUuid, sunshine_paired_at: this.now() });
    this.audit.write({ action: 'session.sunshine_paired', actorUserId: viewer.id, targetType: 'session', targetId: s.id, details: { clientUuid, clientName: s.sunshine_client_name } });
    this.#push(this.get(s.id));
    return this.toDto(this.get(s.id), viewer);
  }

  /**
   * Add time to a live session (owner or admin). The connection is not touched:
   * only the end of the session and its booking move. Never runs past the
   * maximum length or into another booking; plugins can veto (playtime quota).
   */
  async extend(id, actor, addMinutes) {
    this.#assertOwner(this.getOrThrow(id), actor);
    const slot = this.config.BOOKING_SLOT_MINUTES;
    if (!Number.isInteger(addMinutes) || addMinutes <= 0 || addMinutes % slot !== 0) {
      throw badRequest('INVALID_MINUTES', `Add time in steps of ${slot} minutes.`);
    }
    return this.mutex.run(`session:${id}`, async () => {
      const check = () => {
        const s = this.get(id);
        if (!s || s.status !== 'active' || s.ends_at <= this.now()) {
          throw conflict('SESSION_NOT_ACTIVE', 'You can add time only while the session is running.');
        }
        if (s.ends_at_source === 'admin' && actor.role !== 'admin') {
          throw forbidden('An admin set the end of this session.');
        }
        const target = s.ends_at + minutes(addMinutes);
        const limit = this.#endLimit(s);
        if (target > limit.at) {
          const left = Math.max(0, Math.floor((limit.at - s.ends_at) / 60_000));
          throw limit.reason === 'booking'
            ? conflict('BOOKING_OVERLAP', `There is another booking after this session. You can add up to ${left} minutes.`)
            : conflict('TOO_LONG', `A session can last ${this.config.BOOKING_MAX_MINUTES / 60} hours in total. You can add up to ${left} minutes.`);
        }
        return { s, target };
      };

      const first = check();
      await this.registry.guard('beforeSessionExtend', {
        session: toSessionSnapshot(first.s),
        user: toUserSnapshot(this.users.get(first.s.user_id)),
        pc: toPcSnapshot(this.pcs.getOrThrow(first.s.pc_id), 'in_session'),
        endsAt: first.target,
      });

      let done;
      try {
        done = immediate(this.db, () => {
          const cur = check(); // again: the guard is async
          if (cur.target > first.target) throw conflict('SESSION_CHANGED', 'The session just changed. Please try again.');
          this.db
            .prepare('UPDATE bookings SET ends_at = MAX(ends_at, ?), updated_at = ? WHERE id = ?')
            .run(cur.target, this.now(), cur.s.booking_id);
          this.#touch(id, { ends_at: cur.target, ends_at_source: 'booking', last_warning_minutes: null });
          return cur;
        });
      } catch (err) {
        throw fromSqliteError(err) ?? err;
      }

      const fresh = this.get(id);
      this.audit.write({
        action: 'session.extended',
        actorUserId: actor.id,
        targetType: 'session',
        targetId: id,
        details: { from: done.s.ends_at, to: done.target, minutes: addMinutes },
      });
      await this.registry.emit('onSessionExtended', { session: toSessionSnapshot(fresh), previousEndsAt: done.s.ends_at });
      this.#push(fresh);
      this.notifier.broadcast('bookings', { reason: 'extended', bookingId: fresh.booking_id, pcId: fresh.pc_id });
      await this.pcs.refreshStatus(fresh.pc_id, 'session_extended');
      return this.toDto(this.get(id), actor);
    });
  }

  /** Move the scheduled end earlier (quota or admin). Never extends. */
  async shortenSession(id, newEndsAt, source = 'admin') {
    const s = this.get(id);
    if (!s || !['provisioning', 'active'].includes(s.status)) return null;
    const target = Math.max(this.now(), Math.trunc(newEndsAt));
    if (target >= s.ends_at) return this.toDto(s, { id: s.user_id, role: 'member' });
    this.#touch(s.id, { ends_at: target, ends_at_source: source });
    this.audit.write({ action: 'session.shortened', targetType: 'session', targetId: s.id, details: { from: s.ends_at, to: target, source } });
    const fresh = this.get(s.id);
    this.#push(fresh);
    return this.toDto(fresh, { id: s.user_id, role: 'member' });
  }

  // ---- End & revoke ----------------------------------------------------------------

  /**
   * End a session for any reason and revoke access.
   * @param {number} id
   * @param {{reason: 'user_disconnect'|'expired'|'admin_revoke'|'quota'|'pc_offline'|'error', actor?: object}} opts
   */
  async end(id, { reason, actor = null }) {
    const pre = this.getOrThrow(id);
    if (actor && actor.role !== 'admin' && pre.user_id !== actor.id) throw forbidden('This is not your session.');
    return this.mutex.run(`session:${id}`, async () => {
      const s = this.get(id);
      if (!s) return null; // provisioning failed and the session was discarded meanwhile
      if (s.status === 'ended') return this.toDto(s, actor ?? { id: s.user_id, role: 'member' });
      if (s.status === 'ending') {
        await this.#revoke(id);
        return this.toDto(this.get(id) ?? s, actor ?? { id: s.user_id, role: 'member' });
      }
      const now = this.now();
      const pc = this.pcs.get(s.pc_id);
      const user = this.users.get(s.user_id);
      if ((reason === 'expired' || reason === 'quota') && s.status === 'active') {
        await this.registry.emit('onSessionExpire', {
          session: toSessionSnapshot(s),
          user: toUserSnapshot(user),
          pc: toPcSnapshot(pc, 'in_session'),
          reason,
        });
      }
      this.#touch(id, { status: 'ending', end_reason: reason, ended_at: now, ended_by: actor?.id ?? null });
      const booking = this.bookings.get(s.booking_id);
      const bookingEnd = Math.max(booking.starts_at + 1000, Math.min(booking.ends_at, now));
      this.db
        .prepare('UPDATE bookings SET status = ?, ends_at = ?, updated_at = ? WHERE id = ?')
        .run(reason === 'expired' || reason === 'quota' ? 'expired' : 'completed', bookingEnd, now, booking.id);
      this.audit.write({ action: 'session.ending', actorUserId: actor?.id ?? null, targetType: 'session', targetId: id, details: { reason } });
      if (actor && actor.id !== s.user_id) {
        this.notifier.notify(s.user_id, { kind: 'warning', title: 'Your session was ended by an admin', sessionId: id });
      } else if (reason === 'expired') {
        this.notifier.notify(s.user_id, { kind: 'info', title: 'Session time is up', body: 'Access has been revoked. Thanks for playing!', sessionId: id });
      } else if (reason === 'quota') {
        this.notifier.notify(s.user_id, { kind: 'warning', title: 'Playtime limit reached', body: 'Your session ended because your playtime for today/this week is used up.', sessionId: id });
      }
      this.#push(this.get(id));
      this.notifier.broadcast('bookings', { reason: 'session_ending', bookingId: booking.id, pcId: s.pc_id });
      await this.#revoke(id);
      return this.toDto(this.get(id), actor ?? { id: s.user_id, role: 'member' });
    });
  }

  /** Admin/job entry point: retry revocation now. */
  async retryRevocation(id) {
    return this.mutex.run(`session:${id}`, () => this.#revoke(Number(id)));
  }

  #backoff(attempts) {
    const base = this.config.REVOCATION_RETRY_INTERVAL_SECONDS * 1000;
    return Math.min(base * 2 ** Math.max(0, attempts - 1), 3_600_000);
  }

  /**
   * Run every pending revocation step. Safe to call repeatedly.
   * @returns {Promise<{wireguard: boolean, firewall: boolean, sunshine: boolean, agent: boolean, states: boolean}>}
   */
  async #revoke(id) {
    let s = this.get(id);
    if (!s) return null;
    const pc = this.pcs.get(s.pc_id);
    const errors = [];
    const mark = (col) => this.#touch(id, { [col]: this.now() });
    const step = async (name, col, needed, fn, { critical = true } = {}) => {
      if (!needed) {
        if (!s[col]) mark(col);
        return true;
      }
      if (s[col]) return true;
      try {
        const details = await fn();
        mark(col);
        this.audit.write({ action: `session.revoke.${name}`, targetType: 'session', targetId: id, details: details ?? null });
        return true;
      } catch (err) {
        errors.push(`${name}: ${err.message}`);
        this.audit.write({ action: `session.revoke.${name}_failed`, targetType: 'session', targetId: id, severity: critical ? 'error' : 'warn', details: { error: err.message } });
        return false;
      }
    };

    // 0. co-op: end invites/requests and remove every guest first (alias, states, their Sunshine client).
    if (this.coop) await this.coop.endAllForSession(id);
    // a. firewall
    const firewall = await step('firewall', 'firewall_revoked_at', Boolean(s.wg_peer_ip && pc), async () => {
      await this.opnsense.aliasDelete(pc.firewall_alias, s.wg_peer_ip);
      return { alias: pc.firewall_alias, peerIp: s.wg_peer_ip };
    });
    // b. states (best effort, after the alias so no new states can form)
    const states = await step(
      'states',
      'states_killed_at',
      Boolean(this.config.OPNSENSE_KILL_STATES_ON_REVOKE && s.wg_peer_ip && s.firewall_allowed_at),
      async () => ({ dropped: await this.opnsense.killStates(s.wg_peer_ip) }),
      { critical: false },
    );
    // c. wireguard peer
    const wireguard = await step('wireguard', 'wg_revoked_at', Boolean(s.wg_peer_uuid), async () => {
      const res = await this.opnsense.deletePeer(s.wg_peer_uuid);
      await this.opnsense.reconfigure();
      return { uuid: s.wg_peer_uuid, ...res };
    });
    s = this.get(id);
    // d. sunshine
    const sunshineNeeded = Boolean(pc && (s.sunshine_paired_at || this.config.SUNSHINE_UNPAIR_MODE === 'all'));
    const sunshine = await step('sunshine', 'sunshine_revoked_at', sunshineNeeded, () => this.#revokeSunshine(pc, s), { critical: false });
    // e. agent teardown
    const agentNeeded = Boolean(pc && s.windows_username && s.firewall_allowed_at);
    const agent = await step(
      'agent',
      'agent_teardown_at',
      agentNeeded && s.end_reason !== 'provision_failed',
      async () => this.agent.teardownSession(pc, { sessionId: id, username: s.windows_username }),
      { critical: false },
    );
    if (s.end_reason === 'provision_failed' && agentNeeded && !s.agent_teardown_at) {
      await this.agent.teardownSession(pc, { sessionId: id, username: s.windows_username }).catch(() => undefined);
    }

    s = this.get(id);
    const networkDone = Boolean(s.firewall_revoked_at && s.wg_revoked_at);
    const hostDone = Boolean(s.sunshine_revoked_at && s.agent_teardown_at);
    const attempts = s.revoke_attempts + (errors.length ? 1 : 0);
    this.#touch(id, {
      revoke_attempts: attempts,
      revoke_last_error: errors.length ? errors.join(' | ') : null,
      revoke_next_attempt_at: errors.length ? this.now() + this.#backoff(attempts) : null,
    });
    if (errors.length && attempts === this.config.REVOCATION_MAX_ATTEMPTS) {
      this.notifier.notifyAdmins({
        kind: 'error',
        title: 'Revocation keeps failing',
        body: `Session ${id} on ${pc?.name ?? 'a removed PC'}: ${errors.join(' | ')}`,
        sessionId: id,
      });
    }

    const result = { firewall, states, wireguard, sunshine, agent };
    if (networkDone && s.status === 'ending') await this.#finalize(id, result, { hostDone });
    return result;
  }

  async #revokeSunshine(pc, s) {
    const mode = this.config.SUNSHINE_UNPAIR_MODE;
    const args = { sessionId: s.id, mode, clientUuid: s.sunshine_client_uuid, clientName: s.sunshine_client_name };
    const via = this.config.SUNSHINE_REVOKE_VIA;
    if (via !== 'direct') {
      try {
        const res = await this.agent.unpairSunshine(pc, args);
        return { via: 'agent', ...res };
      } catch (err) {
        if (via === 'agent') throw err;
        this.logger?.warn?.({ err: err.message, sessionId: s.id }, 'agent unpair failed, trying Sunshine directly');
      }
    }
    const res = await this.sunshine.revoke(pc, args);
    return { via: 'direct', ...res };
  }

  /** Network revocation done: release the IP, wipe keys, fire onSessionEnd. */
  async #finalize(id, result, { hostDone }) {
    const s = this.get(id);
    const now = this.now();
    this.#touch(id, { status: 'ended', wg_private_key_enc: null, wg_psk_enc: null, revoke_next_attempt_at: hostDone ? null : s.revoke_next_attempt_at ?? now + this.#backoff(1) });
    const pc = this.pcs.get(s.pc_id);
    const user = this.users.get(s.user_id);
    this.audit.write({ action: 'session.ended', targetType: 'session', targetId: id, details: { reason: s.end_reason, revocation: result, hostCleanupPending: !hostDone } });

    if (s.end_reason === 'provision_failed') {
      // Never started: give the booking back so the user can retry.
      const booking = this.bookings.get(s.booking_id);
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
      if (booking) {
        const status = booking.ends_at > now ? 'scheduled' : 'no_show';
        this.db.prepare('UPDATE bookings SET status = ?, updated_at = ? WHERE id = ?').run(status, now, booking.id);
      }
      this.notifier.push(s.user_id, 'session', { id, status: 'failed', bookingId: s.booking_id });
      this.notifier.broadcast('bookings', { reason: 'session_failed', bookingId: s.booking_id, pcId: s.pc_id });
      if (pc) await this.pcs.refreshStatus(pc.id, 'session_failed');
      return;
    }

    const fresh = this.get(id);
    this.#push(fresh);
    this.notifier.broadcast('bookings', { reason: 'session_ended', bookingId: s.booking_id, pcId: s.pc_id });
    if (pc) await this.pcs.refreshStatus(pc.id, 'session_ended');
    const durationSeconds = s.started_at ? Math.max(0, Math.round(((s.ended_at ?? now) - s.started_at) / 1000)) : 0;
    await this.registry.emit('onSessionEnd', {
      session: toSessionSnapshot(fresh),
      user: toUserSnapshot(user),
      pc: pc ? toPcSnapshot(pc, this.pcs.statusOf(pc.id)) : null,
      reason: s.end_reason,
      durationSeconds,
      revocation: { wireguard: Boolean(fresh.wg_revoked_at), firewall: Boolean(fresh.firewall_revoked_at), sunshine: Boolean(fresh.sunshine_revoked_at), agent: Boolean(fresh.agent_teardown_at) },
    });
  }

  /** Before a new session: earlier sessions on this PC must have no pending host steps. */
  async #forceHostCleanup(pc) {
    const pending = this.db
      .prepare(
        `SELECT id FROM sessions WHERE pc_id = ? AND status = 'ended'
         AND (sunshine_revoked_at IS NULL OR agent_teardown_at IS NULL) ORDER BY id`,
      )
      .all(pc.id);
    for (const { id } of pending) {
      await this.#revokeHostOnly(id);
      const s = this.get(id);
      if (!s.sunshine_revoked_at) {
        throw new UpstreamError('sunshine', `the previous session's Sunshine pairing on ${pc.name} could not be removed yet`);
      }
    }
  }

  /** Host steps for an already-ended session. */
  async #revokeHostOnly(id) {
    const s = this.get(id);
    if (!s || s.status !== 'ended') return;
    // Re-use #revoke: network checkpoints are already set, so only host steps run.
    await this.#revoke(id);
    const after = this.get(id);
    if (after && after.sunshine_revoked_at && after.agent_teardown_at) {
      this.#touch(id, { revoke_next_attempt_at: null });
      this.audit.write({ action: 'session.host_cleanup_done', targetType: 'session', targetId: id });
    }
  }

  // ---- Jobs ---------------------------------------------------------------------

  /** Warnings, expiry, stale provisioning. Called by the session-sweep job. */
  async sweep() {
    const now = this.now();
    const thresholds = this.config.SESSION_WARNING_MINUTES;
    const active = this.db.prepare("SELECT * FROM sessions WHERE status = 'active'").all();
    for (const s of active) {
      if (s.ends_at <= now) {
        await this.end(s.id, { reason: s.ends_at_source === 'quota' ? 'quota' : 'expired' }).catch((err) =>
          this.logger?.error?.({ err, sessionId: s.id }, 'expiry failed'),
        );
        continue;
      }
      const minutesLeft = Math.ceil((s.ends_at - now) / 60_000);
      const due = thresholds.filter((t) => minutesLeft <= t && (s.last_warning_minutes === null || t < s.last_warning_minutes));
      if (due.length) {
        const t = Math.min(...due);
        this.#touch(s.id, { last_warning_minutes: t });
        const pc = this.pcs.get(s.pc_id);
        const user = this.users.get(s.user_id);
        this.notifier.notify(s.user_id, {
          kind: 'warning',
          title: `${minutesLeft} minute${minutesLeft === 1 ? '' : 's'} left on ${pc.name}`,
          body: 'Save your game. Access is revoked automatically when time runs out.',
          sessionId: s.id,
        });
        await this.registry.emit('onSessionWarning', {
          session: toSessionSnapshot(this.get(s.id)),
          user: toUserSnapshot(user),
          pc: toPcSnapshot(pc, 'in_session'),
          minutesLeft,
        });
      }
    }
    const staleBefore = now - this.config.SESSION_PROVISION_TIMEOUT_SECONDS * 1000;
    const stale = this.db.prepare("SELECT id FROM sessions WHERE status = 'provisioning' AND created_at < ?").all(staleBefore);
    for (const { id } of stale) {
      if (this.inflight.has(id)) continue;
      this.#touch(id, { status: 'ending', end_reason: 'provision_failed', ended_at: now, revoke_last_error: 'provisioning timed out' });
      await this.retryRevocation(id);
    }
    return { active: active.length, staleProvisioning: stale.length };
  }

  /** Retry pending revocations (network or host) whose back-off elapsed. */
  async retryDue() {
    const now = this.now();
    const rows = this.db
      .prepare(
        `SELECT id, status FROM sessions
         WHERE revoke_next_attempt_at IS NOT NULL AND revoke_next_attempt_at <= ? AND revoke_attempts < ?
           AND (status = 'ending' OR (status = 'ended' AND (sunshine_revoked_at IS NULL OR agent_teardown_at IS NULL)))
         ORDER BY revoke_next_attempt_at LIMIT 50`,
      )
      .all(now, this.config.REVOCATION_MAX_ATTEMPTS);
    for (const r of rows) {
      await this.mutex
        .run(`session:${r.id}`, () => (r.status === 'ended' ? this.#revokeHostOnly(r.id) : this.#revoke(r.id)))
        .catch((err) => this.logger?.error?.({ err, sessionId: r.id }, 'revocation retry failed'));
    }
    return rows.length;
  }

  /**
   * Remove OPNsense peers named tcnical-s<id>-* and alias entries that no
   * live session owns (crash mid-provision, manual edits).
   */
  async orphanScan() {
    const removed = { peers: 0, aliasEntries: 0 };
    const liveIds = new Set(this.db.prepare(`SELECT id FROM sessions WHERE status IN ('provisioning','active','ending')`).all().map((r) => r.id));
    const peers = await this.opnsense.listPeers('tcnical-');
    let changed = false;
    for (const p of peers) {
      if (this.vpnProfiles?.isProfilePeer(p)) {
        if (this.vpnProfiles.keepsPeer(p)) continue;
        await this.opnsense.deletePeer(p.uuid);
        removed.peers += 1;
        changed = true;
        this.audit.write({ action: 'vpn.orphan_peer_removed', targetType: 'user', targetId: null, severity: 'warn', details: { uuid: p.uuid, name: p.name, address: p.tunnelAddress } });
        continue;
      }
      const m = /^tcnical-s(\d+)-/.exec(p.name);
      const sid = m ? Number(m[1]) : null;
      if (sid && liveIds.has(sid)) continue;
      if (sid && this.inflight.has(sid)) continue;
      await this.opnsense.deletePeer(p.uuid);
      removed.peers += 1;
      changed = true;
      this.audit.write({ action: 'session.orphan_peer_removed', targetType: 'session', targetId: sid, severity: 'warn', details: { uuid: p.uuid, name: p.name, address: p.tunnelAddress } });
    }
    if (changed) await this.opnsense.reconfigure();

    for (const pc of this.pcs.all()) {
      let entries;
      try {
        entries = await this.opnsense.aliasList(pc.firewall_alias);
      } catch (err) {
        this.logger?.warn?.({ err: err.message, alias: pc.firewall_alias }, 'alias list failed');
        continue;
      }
      const allowed = new Set(
        this.db
          .prepare(`SELECT wg_peer_ip FROM sessions WHERE pc_id = ? AND status IN ('provisioning','active') AND wg_peer_ip IS NOT NULL`)
          .all(pc.id)
          .map((r) => r.wg_peer_ip)
          .concat(this.coop?.allowedIpsForPc(pc.id) ?? []),
      );
      for (const ip of entries) {
        if (allowed.has(ip)) continue;
        await this.opnsense.aliasDelete(pc.firewall_alias, ip);
        removed.aliasEntries += 1;
        this.audit.write({ action: 'session.orphan_alias_entry_removed', targetType: 'pc', targetId: pc.id, severity: 'warn', details: { alias: pc.firewall_alias, ip } });
      }
    }
    return removed;
  }
}

/** Pairing failures the user can fix in Moonlight; anything else is rethrown by the caller. */
const PAIRING_USER_ERRORS = {
  PIN_REJECTED: [400, 'Sunshine did not accept that PIN. Start pairing again in Moonlight and enter the new PIN.'],
  NO_PENDING_PAIRING: [409, 'No device is waiting to pair. Connect the VPN, select this PC in Moonlight so it shows a PIN, then enter that PIN.'],
  PAIRING_NOT_FOUND: [409, 'That pairing request is no longer waiting. Start pairing again in Moonlight and enter the new PIN.'],
  PAIRING_TIMEOUT: [409, 'Moonlight did not finish pairing in time. In Moonlight, cancel, select this PC again and enter the new PIN.'],
  MULTIPLE_PENDING_PAIRINGS: [409, 'More than one device is waiting to pair with this PC. Cancel the others in Moonlight and try again.'],
};

function throwPairingUserError(err) {
  const code = err?.body && typeof err.body === 'object' ? err.body.error : null;
  const known = code ? PAIRING_USER_ERRORS[code] : null;
  if (!known) return;
  throw known[0] === 400 ? badRequest(code, known[1]) : conflict(code, known[1]);
}
