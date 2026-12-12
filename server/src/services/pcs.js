/**
 * PC fleet: CRUD for admins, derived status for everyone, heartbeat updates.
 *
 * Derived status (first match wins):
 *   disabled    pcs.enabled = 0
 *   in_session  a provisioning/active/ending session exists
 *   sleeping    power_state = 'sleeping' (shut down by the Power module, WoL ready)
 *   offline     power_state = 'offline' or 'unknown' with no recent heartbeat
 *   booked      a scheduled booking starts within BOOKING_SLOT_MINUTES
 *   available   otherwise
 */
import { normalizeMac, ipInRange, isIPv4, isMac } from '../core/net.js';
import { encryptSecret, randomToken } from '../core/crypto.js';
import { badRequest, conflict, fromSqliteError, notFound } from '../lib/errors.js';
import { HOST_OS, reportedCapabilities } from '../platform/constants.js';
import { coopHostStatus, createPlatforms } from '../platform/index.js';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,15}$/;

export function toPcSnapshot(row, status) {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    ipAddress: row.ip_address,
    macAddress: row.mac_address,
    enabled: row.enabled === 1,
    powerState: row.power_state,
    status: status ?? null,
  };
}

export class PcService {
  constructor({ db, config, audit, notifier, registry, now = () => Date.now() }) {
    this.db = db;
    this.config = config;
    this.audit = audit;
    this.notifier = notifier;
    this.registry = registry;
    this.now = now;
    /** @type {Map<number, {status: string, powerState: string}>} last emitted state per PC */
    this.lastState = new Map();
  }

  get(id) {
    return this.db.prepare('SELECT * FROM pcs WHERE id = ?').get(id) ?? null;
  }

  getOrThrow(id) {
    const pc = this.get(Number(id));
    if (!pc) throw notFound('PC');
    return pc;
  }

  all() {
    return this.db.prepare('SELECT * FROM pcs ORDER BY sort_order, name COLLATE NOCASE').all();
  }

  /** Status for one PC row given its live session and next booking. */
  deriveStatus(pc, { liveSession, nextBooking, now = this.now() } = {}) {
    if (!pc.enabled) return 'disabled';
    if (liveSession) return 'in_session';
    if (pc.power_state === 'sleeping') return 'sleeping';
    const stale = !pc.last_seen_at || now - pc.last_seen_at > this.config.AGENT_OFFLINE_AFTER_SECONDS * 1000;
    if (pc.power_state === 'offline' || (pc.power_state === 'unknown' && stale)) return 'offline';
    if (nextBooking && nextBooking.starts_at - now <= this.config.BOOKING_SLOT_MINUTES * 60_000) return 'booked';
    return 'available';
  }

  #liveSessions() {
    return new Map(this.db.prepare('SELECT * FROM v_pc_live_session').all().map((r) => [r.pc_id, r]));
  }

  #nextBookings(now) {
    const rows = this.db
      .prepare(
        `SELECT b.pc_id, b.id, b.user_id, b.starts_at, b.ends_at, COALESCE(u.windows_display_name, u.name) AS player_name
         FROM bookings b JOIN users u ON u.id = b.user_id
         WHERE b.status = 'scheduled' AND b.ends_at > ?
         ORDER BY b.starts_at`,
      )
      .all(now);
    const map = new Map();
    for (const r of rows) if (!map.has(r.pc_id)) map.set(r.pc_id, r);
    return map;
  }

  /**
   * Earliest time the PC is free for at least BOOKING_MIN_MINUTES, walking
   * the chain of back-to-back bookings / the live session.
   */
  nextAvailableAt(pcId, now = this.now()) {
    const live = this.db.prepare("SELECT ends_at FROM sessions WHERE pc_id = ? AND status IN ('provisioning','active','ending')").get(pcId);
    let t = live ? Math.max(now, live.ends_at) : now;
    const bookings = this.db
      .prepare("SELECT starts_at, ends_at FROM bookings WHERE pc_id = ? AND status IN ('scheduled','active') AND ends_at > ? ORDER BY starts_at")
      .all(pcId, t);
    const need = this.config.BOOKING_MIN_MINUTES * 60_000;
    for (const b of bookings) {
      if (b.starts_at - t >= need) break;
      t = Math.max(t, b.ends_at);
    }
    return t;
  }

  #coopReady(pc) {
    if (!this.config.COOP_ENABLED || !this.config.WG_PERSISTENT_PROFILES) return false;
    this.platforms ??= createPlatforms(this.config);
    const host = coopHostStatus(this.platforms, pc);
    return host.supported && host.maxClients >= 2;
  }

  /** Public DTO for the fleet grid. Admins also see network/agent details. */
  toDto(pc, { liveSession, nextBooking, isAdmin, now = this.now() } = {}) {
    const status = this.deriveStatus(pc, { liveSession, nextBooking, now });
    const dto = {
      id: pc.id,
      slug: pc.slug,
      name: pc.name,
      enabled: pc.enabled === 1,
      sortOrder: pc.sort_order,
      specs: { cpu: pc.cpu, gpu: pc.gpu, ramGb: pc.ram_gb },
      notes: pc.notes,
      imageUrl: pc.image_url,
      ipAddress: pc.ip_address,
      hostOs: pc.host_os ?? 'windows',
      status,
      powerState: pc.power_state,
      lastSeenAt: pc.last_seen_at,
      currentSession: liveSession
        ? { sessionId: liveSession.session_id, userId: liveSession.user_id, playerName: liveSession.player_name, endsAt: liveSession.ends_at, status: liveSession.session_status }
        : null,
      nextBooking: nextBooking
        ? { bookingId: nextBooking.id, userId: nextBooking.user_id, playerName: nextBooking.player_name, startsAt: nextBooking.starts_at, endsAt: nextBooking.ends_at }
        : null,
      nextAvailableAt: status === 'disabled' ? null : this.nextAvailableAt(pc.id, now),
      // Co-op: a running session here can take guests (server switch + agent 1.3 + Sunshine channels >= 2).
      coopReady: this.#coopReady(pc),
    };
    if (isAdmin) {
      Object.assign(dto, {
        macAddress: pc.mac_address,
        firewallAlias: pc.firewall_alias,
        agentPort: pc.agent_port,
        agentStatus: pc.agent_status,
        agentVersion: pc.agent_version,
        hasCustomAgentToken: Boolean(pc.agent_token_enc),
        sunshinePort: pc.sunshine_port,
        sunshineUsername: pc.sunshine_username,
        hasCustomSunshinePassword: Boolean(pc.sunshine_password_enc),
        sunshineCertSha256: pc.sunshine_cert_sha256,
        sunshineStatus: pc.sunshine_status,
        lastHeartbeat: pc.last_heartbeat ? JSON.parse(pc.last_heartbeat) : null,
        hostCapabilities: reportedCapabilities(pc.last_heartbeat ? JSON.parse(pc.last_heartbeat) : null),
        createdAt: pc.created_at,
        updatedAt: pc.updated_at,
      });
    }
    return dto;
  }

  list({ isAdmin = false, includeDisabled = isAdmin } = {}) {
    const now = this.now();
    const live = this.#liveSessions();
    const next = this.#nextBookings(now);
    return this.all()
      .filter((pc) => includeDisabled || pc.enabled === 1)
      .map((pc) => this.toDto(pc, { liveSession: live.get(pc.id), nextBooking: next.get(pc.id), isAdmin, now }));
  }

  dto(id, { isAdmin = false } = {}) {
    const pc = this.getOrThrow(id);
    const now = this.now();
    return this.toDto(pc, { liveSession: this.#liveSessions().get(pc.id), nextBooking: this.#nextBookings(now).get(pc.id), isAdmin, now });
  }

  statusOf(id) {
    return this.dto(id).status;
  }

  snapshot(id) {
    const pc = this.getOrThrow(id);
    return toPcSnapshot(pc, this.statusOf(id));
  }

  // ---- Admin CRUD -----------------------------------------------------------

  #validate(input, existing) {
    const out = {};
    if (input.slug !== undefined || !existing) {
      const slug = String(input.slug ?? '').trim().toLowerCase();
      if (!SLUG_RE.test(slug)) throw badRequest('INVALID_SLUG', 'Short name: 2-16 lowercase letters, digits or dashes (e.g. pc10).');
      out.slug = slug;
    }
    if (input.name !== undefined || !existing) {
      const name = String(input.name ?? '').trim();
      if (!name || name.length > 64) throw badRequest('INVALID_NAME', 'Name is required (max 64 characters).');
      out.name = name;
    }
    if (input.ipAddress !== undefined || !existing) {
      const ip = String(input.ipAddress ?? '').trim();
      if (!isIPv4(ip) || !ipInRange(ip, this.config.PC_IP_RANGE_START, this.config.PC_IP_RANGE_END)) {
        throw badRequest('INVALID_IP', `IP must be a static address between ${this.config.PC_IP_RANGE_START} and ${this.config.PC_IP_RANGE_END}.`);
      }
      out.ip_address = ip;
    }
    if (input.macAddress !== undefined || !existing) {
      if (!isMac(String(input.macAddress ?? ''))) throw badRequest('INVALID_MAC', 'MAC address must look like AA:BB:CC:DD:EE:FF.');
      out.mac_address = normalizeMac(input.macAddress);
    }
    const optionalText = { cpu: 'cpu', gpu: 'gpu', notes: 'notes', imageUrl: 'image_url', sunshineUsername: 'sunshine_username' };
    for (const [key, col] of Object.entries(optionalText)) {
      if (input[key] !== undefined) out[col] = input[key] === null || input[key] === '' ? null : String(input[key]).slice(0, 500);
    }
    if (input.ramGb !== undefined) {
      const n = input.ramGb === null || input.ramGb === '' ? null : Number(input.ramGb);
      if (n !== null && (!Number.isInteger(n) || n <= 0 || n > 4096)) throw badRequest('INVALID_RAM', 'RAM must be a positive whole number of GB.');
      out.ram_gb = n;
    }
    for (const [key, col] of [['agentPort', 'agent_port'], ['sunshinePort', 'sunshine_port'], ['sortOrder', 'sort_order']]) {
      if (input[key] !== undefined) {
        const n = Number(input[key]);
        const max = key === 'sortOrder' ? 100000 : 65535;
        if (!Number.isInteger(n) || n < (key === 'sortOrder' ? 0 : 1) || n > max) throw badRequest('INVALID_NUMBER', `${key} is out of range.`);
        out[col] = n;
      }
    }
    if (input.enabled !== undefined) out.enabled = input.enabled ? 1 : 0;
    if (input.hostOs !== undefined || !existing) {
      const os = input.hostOs ?? 'windows';
      if (!HOST_OS.includes(os)) throw badRequest('INVALID_HOST_OS', `hostOs must be one of ${HOST_OS.join(', ')}.`);
      out.host_os = os;
    }
    if (input.sunshineCertSha256 !== undefined) {
      const fp = input.sunshineCertSha256 ? String(input.sunshineCertSha256).replace(/:/g, '').toLowerCase() : null;
      if (fp && !/^[0-9a-f]{64}$/.test(fp)) throw badRequest('INVALID_FINGERPRINT', 'Certificate pin must be a SHA-256 fingerprint (64 hex characters).');
      out.sunshine_cert_sha256 = fp;
    }
    if (input.sunshinePassword !== undefined) {
      out.sunshine_password_enc = input.sunshinePassword
        ? encryptSecret(String(input.sunshinePassword), this.config.APP_ENCRYPTION_KEY, 'pcs.sunshine_password')
        : null;
    }
    if (input.agentToken !== undefined) {
      out.agent_token_enc = input.agentToken ? encryptSecret(String(input.agentToken), this.config.APP_ENCRYPTION_KEY, 'pcs.agent_token') : null;
    }
    return out;
  }

  aliasFor(slug) {
    return `${this.config.OPNSENSE_PEER_ALIAS_PREFIX}${slug.replace(/-/g, '_')}`.slice(0, 32);
  }

  async create(input, actor) {
    const v = this.#validate(input, null);
    const now = this.now();
    const row = {
      enabled: 1,
      sort_order: 100,
      cpu: null,
      gpu: null,
      ram_gb: null,
      notes: null,
      image_url: null,
      agent_port: this.config.AGENT_DEFAULT_PORT,
      agent_token_enc: null,
      sunshine_port: this.config.SUNSHINE_DEFAULT_PORT,
      sunshine_username: null,
      sunshine_password_enc: null,
      sunshine_cert_sha256: null,
      ...v,
      firewall_alias: input.firewallAlias ? String(input.firewallAlias) : this.aliasFor(v.slug),
      created_by: actor.id,
      created_at: now,
      updated_at: now,
    };
    if (!/^[A-Za-z][A-Za-z0-9_]{1,31}$/.test(row.firewall_alias)) throw badRequest('INVALID_ALIAS', 'Firewall alias: letters, digits, underscore, max 32.');
    let id;
    try {
      id = Number(
        this.db
          .prepare(
            `INSERT INTO pcs (slug, name, enabled, sort_order, cpu, gpu, ram_gb, notes, image_url, ip_address, mac_address, firewall_alias,
               agent_port, agent_token_enc, sunshine_port, sunshine_username, sunshine_password_enc, sunshine_cert_sha256,
               host_os, created_by, created_at, updated_at)
             VALUES (@slug, @name, @enabled, @sort_order, @cpu, @gpu, @ram_gb, @notes, @image_url, @ip_address, @mac_address, @firewall_alias,
               @agent_port, @agent_token_enc, @sunshine_port, @sunshine_username, @sunshine_password_enc, @sunshine_cert_sha256,
               @host_os, @created_by, @created_at, @updated_at)`,
          )
          .run(row).lastInsertRowid,
      );
    } catch (err) {
      throw fromSqliteError(err) ?? err;
    }
    this.audit.write({ action: 'pc.created', actorUserId: actor.id, targetType: 'pc', targetId: id, details: { slug: row.slug, ip: row.ip_address, alias: row.firewall_alias } });
    const snapshot = this.snapshot(id);
    await this.registry.emit('onPcAdded', { pc: snapshot, addedBy: actor.id });
    this.notifier.broadcast('fleet', { reason: 'pc_added', pcId: id });
    return this.dto(id, { isAdmin: true });
  }

  async update(id, input, actor) {
    const existing = this.getOrThrow(id);
    const v = this.#validate(input, existing);
    if ((v.ip_address && v.ip_address !== existing.ip_address) || (v.slug && v.slug !== existing.slug)) {
      const live = this.db.prepare("SELECT 1 FROM sessions WHERE pc_id = ? AND status IN ('provisioning','active','ending')").get(id);
      if (live) throw conflict('PC_IN_SESSION', 'End the running session before changing the IP or short name.');
    }
    if (!Object.keys(v).length) return this.dto(id, { isAdmin: true });
    v.updated_at = this.now();
    const sets = Object.keys(v).map((k) => `${k} = @${k}`).join(', ');
    try {
      this.db.prepare(`UPDATE pcs SET ${sets} WHERE id = @id`).run({ ...v, id });
    } catch (err) {
      throw fromSqliteError(err) ?? err;
    }
    const changed = Object.keys(v).filter((k) => !k.endsWith('_enc') && k !== 'updated_at');
    const secretsChanged = Object.keys(v).filter((k) => k.endsWith('_enc'));
    this.audit.write({ action: 'pc.updated', actorUserId: actor.id, targetType: 'pc', targetId: id, details: { changed, secretsChanged } });
    await this.refreshStatus(id, 'admin_update');
    this.notifier.broadcast('fleet', { reason: 'pc_updated', pcId: id });
    return this.dto(id, { isAdmin: true });
  }

  async remove(id, actor) {
    const pc = this.getOrThrow(id);
    const live = this.db.prepare("SELECT 1 FROM sessions WHERE pc_id = ? AND status IN ('provisioning','active','ending')").get(id);
    if (live) throw conflict('PC_IN_SESSION', 'End the running session before removing this PC.');
    const snapshot = toPcSnapshot(pc, 'disabled');
    this.db.prepare('DELETE FROM pcs WHERE id = ?').run(id);
    this.lastState.delete(pc.id);
    this.audit.write({ action: 'pc.removed', actorUserId: actor.id, targetType: 'pc', targetId: id, details: { slug: pc.slug, ip: pc.ip_address } });
    await this.registry.emit('onPcRemoved', { pc: snapshot, removedBy: actor.id });
    this.notifier.broadcast('fleet', { reason: 'pc_removed', pcId: id });
    return true;
  }

  /** Generate and store a new per-PC agent token. Returned once, never readable again. */
  rotateAgentToken(id, actor) {
    this.getOrThrow(id);
    const token = randomToken(32);
    this.db
      .prepare('UPDATE pcs SET agent_token_enc = ?, updated_at = ? WHERE id = ?')
      .run(encryptSecret(token, this.config.APP_ENCRYPTION_KEY, 'pcs.agent_token'), this.now(), id);
    this.audit.write({ action: 'pc.agent_token_rotated', actorUserId: actor.id, targetType: 'pc', targetId: id, severity: 'warn' });
    return token;
  }

  // ---- Live state -----------------------------------------------------------

  /** Record a successful agent heartbeat. */
  async recordHeartbeat(id, health) {
    const now = this.now();
    this.db
      .prepare(
        `UPDATE pcs SET power_state = 'online', agent_status = @agentStatus, sunshine_status = @sunshineStatus,
           agent_version = COALESCE(@version, agent_version), last_seen_at = @now, last_heartbeat = @hb, updated_at = updated_at
         WHERE id = @id`,
      )
      .run({
        id,
        now,
        agentStatus: health?.ok === false ? 'degraded' : 'healthy',
        sunshineStatus: health?.sunshine ? (health.sunshine.running ? 'running' : 'stopped') : 'unknown',
        version: health?.version ?? null,
        hb: JSON.stringify(health ?? {}),
      });
    await this.refreshStatus(id, 'heartbeat');
  }

  /** Heartbeat failed. Stays 'sleeping' if the Power module shut it down; otherwise 'offline' after the grace period. */
  async recordUnreachable(id) {
    const pc = this.get(id);
    if (!pc) return;
    const now = this.now();
    const stale = !pc.last_seen_at || now - pc.last_seen_at > this.config.AGENT_OFFLINE_AFTER_SECONDS * 1000;
    let power = pc.power_state;
    if (stale && power !== 'sleeping') power = 'offline';
    this.db.prepare("UPDATE pcs SET agent_status = 'unreachable', sunshine_status = 'unreachable', power_state = ? WHERE id = ?").run(power, id);
    await this.refreshStatus(id, 'heartbeat_failed');
  }

  /** Set power state explicitly (Power module: 'sleeping' after shutdown, 'online' after wake confirmed). */
  async setPowerState(id, powerState, cause) {
    this.db.prepare('UPDATE pcs SET power_state = ? WHERE id = ?').run(powerState, id);
    await this.refreshStatus(id, cause);
  }

  /** Recompute derived status; emit onPcStatusChange + SSE when it changed. */
  async refreshStatus(id, cause = 'refresh') {
    const pc = this.get(id);
    if (!pc) return null;
    const status = this.statusOf(id);
    const prev = this.lastState.get(id);
    const current = { status, powerState: pc.power_state };
    this.lastState.set(id, current);
    if (prev && prev.status === current.status && prev.powerState === current.powerState) return current;
    if (prev) {
      await this.registry.emit('onPcStatusChange', { pc: toPcSnapshot(pc, status), previous: prev, cause });
    }
    this.notifier.broadcast('pc_status', { pcId: id, status, powerState: pc.power_state, cause });
    return current;
  }

  async refreshAll(cause = 'refresh') {
    for (const pc of this.all()) await this.refreshStatus(pc.id, cause);
  }
}
