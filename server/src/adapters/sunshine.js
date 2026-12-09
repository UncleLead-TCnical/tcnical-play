/**
 * Direct Sunshine REST client (backend -> https://<pc-ip>:47990).
 *
 * Used as the fallback revocation path when the agent cannot be reached
 * (SUNSHINE_REVOKE_VIA=agent-then-direct) or as the only path (=direct).
 * Sunshine uses a self-signed certificate: verification is off by default but
 * a per-PC SHA-256 pin (pcs.sunshine_cert_sha256) is enforced when set.
 *
 * Sunshine 2026.x additionally requires an X-CSRF-Token header (from
 * GET /api/csrf-token) on every state-changing call, and lists pending
 * Moonlight pairing requests at GET /api/pin; a PIN must then be submitted
 * with that request's pairing_id. Older builds answer 404 on both GETs and
 * take the PIN without pairing_id.
 *
 * Endpoints (docs.lizardbyte.dev/projects/sunshine/latest/md_docs_2api.html):
 *   GET  /api/clients/list
 *   GET  /api/csrf-token           { csrf_token }                (2026.x)
 *   GET  /api/pin                  { pairings: [{ id, name, address }] } (2026.x)
 *   POST /api/clients/unpair       { uuid }
 *   POST /api/clients/unpair-all
 *   POST /api/apps/close
 *   POST /api/pin                  { pin, name [, pairing_id] }
 */
import { basicAuth, createDispatcher, requestJson } from '../lib/http.js';
import { decryptSecret } from '../core/crypto.js';
import { UpstreamError } from '../lib/errors.js';

/** How long POST /api/pin may wait for Moonlight to finish the handshake. */
export const PIN_TIMEOUT_MS = 30_000;

export class SunshineAdapter {
  constructor({ config, logger, request } = {}) {
    this.config = config;
    this.logger = logger?.child ? logger.child({ adapter: 'sunshine' }) : logger;
    this.request = request ?? requestJson;
    /** @type {Map<string, import('undici').Agent>} one dispatcher per pin policy */
    this.dispatchers = new Map();
  }

  credentialsFor(pc) {
    const username = pc.sunshine_username || this.config.SUNSHINE_DEFAULT_USERNAME;
    const password = pc.sunshine_password_enc
      ? decryptSecret(pc.sunshine_password_enc, this.config.APP_ENCRYPTION_KEY, 'pcs.sunshine_password')
      : this.config.SUNSHINE_DEFAULT_PASSWORD;
    return { username, password };
  }

  #dispatcher(pc) {
    if (this.request !== requestJson) return undefined;
    const key = `${this.config.SUNSHINE_TLS_VERIFY}:${pc.sunshine_cert_sha256 ?? ''}`;
    if (!this.dispatchers.has(key)) {
      this.dispatchers.set(key, createDispatcher({ verify: this.config.SUNSHINE_TLS_VERIFY, pinSha256: pc.sunshine_cert_sha256 || undefined }));
    }
    return this.dispatchers.get(key);
  }

  async #raw(pc, method, path, body, { allowStatus = [], headers = {}, timeoutMs = 8000 } = {}) {
    const { username, password } = this.credentialsFor(pc);
    return this.request('sunshine', {
      url: `https://${pc.ip_address}:${pc.sunshine_port ?? this.config.SUNSHINE_DEFAULT_PORT}${path}`,
      method,
      headers: { authorization: basicAuth(username, password), ...headers },
      body,
      timeoutMs,
      dispatcher: this.#dispatcher(pc),
      allowStatus,
    });
  }

  async #call(pc, method, path, body, { timeoutMs } = {}) {
    const headers = {};
    if (method !== 'GET') {
      const token = await this.csrfToken(pc);
      if (token) headers['x-csrf-token'] = token;
    }
    const { data } = await this.#raw(pc, method, path, body, { headers, timeoutMs });
    return data ?? {};
  }

  /** CSRF token for state-changing calls, or null on Sunshine builds without one. */
  async csrfToken(pc) {
    const { status, data } = await this.#raw(pc, 'GET', '/api/csrf-token', undefined, { allowStatus: [404, 405] });
    if (status === 404 || status === 405) return null;
    const token = data?.csrf_token;
    if (!token) throw new UpstreamError('sunshine', 'GET /api/csrf-token returned no token', { status });
    return String(token);
  }

  /**
   * Moonlight devices waiting for a PIN, or null when this Sunshine build has
   * no pending list (then POST /api/pin takes the PIN without pairing_id).
   * @returns {Promise<Array<{id: string, name: string, address: string}>|null>}
   */
  async pendingPairings(pc) {
    const { status, data } = await this.#raw(pc, 'GET', '/api/pin', undefined, { allowStatus: [404, 405] });
    if (status === 404 || status === 405) return null;
    return (data?.pairings ?? [])
      .filter((p) => p && p.id)
      .map((p) => ({ id: String(p.id), name: String(p.name ?? ''), address: String(p.address ?? '') }));
  }

  /** @returns {Promise<Array<{uuid: string, name: string}>>} */
  async listClients(pc) {
    const data = await this.#call(pc, 'GET', '/api/clients/list');
    const list = data.named_certs ?? data.clients ?? [];
    return list.map((c) => ({ uuid: c.uuid, name: c.name ?? '' }));
  }

  async unpair(pc, uuid) {
    const data = await this.#call(pc, 'POST', '/api/clients/unpair', { uuid });
    if (data.status === false) throw new UpstreamError('sunshine', `unpair ${uuid} failed`, { body: data });
    return true;
  }

  async unpairAll(pc) {
    const data = await this.#call(pc, 'POST', '/api/clients/unpair-all', {});
    if (data.status === false) throw new UpstreamError('sunshine', 'unpair-all failed', { body: data });
    return true;
  }

  async closeApp(pc) {
    await this.#call(pc, 'POST', '/api/apps/close', {});
    return true;
  }

  /**
   * Submit a Moonlight PIN directly (normally done by the agent). On Sunshine
   * 2026.x the PIN goes to the pending request from peerAddress (the session's
   * WireGuard address), or to pairingId when given.
   */
  async submitPin(pc, { pin, name, pairingId, peerAddress }) {
    let id = pairingId ?? null;
    const pending = await this.pendingPairings(pc);
    if (pending) {
      const target = pickPendingPairing(pending, { pairingId, peerAddress });
      if (target.error) throw new UpstreamError('sunshine', target.message, { body: { ok: false, error: target.error, message: target.message } });
      id = target.pairing.id;
    }
    const body = { pin, name, ...(id ? { pairing_id: id } : {}) };
    let data;
    try {
      // Sunshine answers once Moonlight finishes the handshake (see agent.ps1).
      data = await this.#call(pc, 'POST', '/api/pin', body, { timeoutMs: PIN_TIMEOUT_MS });
    } catch (err) {
      if (err?.cause?.name === 'TimeoutError') {
        throw new UpstreamError('sunshine', 'pairing did not finish in time', { body: { ok: false, error: 'PAIRING_TIMEOUT' }, cause: err });
      }
      throw err;
    }
    if (data.status === false || data.status === 'false') {
      throw new UpstreamError('sunshine', 'PIN was rejected or timed out', { body: { ok: false, error: 'PIN_REJECTED', sunshine: data } });
    }
    return true;
  }

  /**
   * Revoke the session's client. mode "session-client": unpair by uuid, or by
   * name lookup when the uuid was never captured. mode "all": unpair-all.
   * @returns {Promise<{removed: number}>}
   */
  async revoke(pc, { mode, clientUuid, clientName }) {
    try {
      await this.closeApp(pc);
    } catch (err) {
      this.logger?.warn?.({ err: err.message, pc: pc.slug }, 'sunshine close-app failed (continuing with unpair)');
    }
    if (mode === 'all') {
      await this.unpairAll(pc);
      return { removed: -1 };
    }
    let uuids = clientUuid ? [clientUuid] : [];
    if (!uuids.length && clientName) {
      uuids = (await this.listClients(pc)).filter((c) => c.name === clientName).map((c) => c.uuid);
    }
    for (const uuid of uuids) await this.unpair(pc, uuid);
    return { removed: uuids.length };
  }
}

/**
 * Choose the pending Moonlight pairing request a PIN belongs to. Same rules
 * as the agent (agent.ps1 Select-TcnPendingPairing).
 * @param {Array<{id: string, address: string}>} pending
 * @param {{pairingId?: string, peerAddress?: string}} want
 * @returns {{pairing: {id: string}} | {error: string, message: string}}
 */
export function pickPendingPairing(pending, { pairingId, peerAddress } = {}) {
  if (!pending.length) {
    return { error: 'NO_PENDING_PAIRING', message: 'No device is waiting to pair. In Moonlight, select this PC so it shows a PIN, then enter that PIN.' };
  }
  if (pairingId) {
    const hit = pending.find((p) => p.id === pairingId);
    return hit ? { pairing: hit } : { error: 'PAIRING_NOT_FOUND', message: 'That pairing request is no longer waiting in Sunshine. Start pairing again in Moonlight.' };
  }
  if (peerAddress) {
    const mine = pending.filter((p) => p.address === peerAddress);
    if (mine.length) return { pairing: mine[mine.length - 1] };
    return { error: 'NO_PENDING_PAIRING', message: 'Your device is not waiting to pair. Connect the VPN, select this PC in Moonlight so it shows a PIN, then enter that PIN.' };
  }
  if (pending.length === 1) return { pairing: pending[0] };
  return { error: 'MULTIPLE_PENDING_PAIRINGS', message: `${pending.length} devices are waiting to pair; cannot tell which one is yours.` };
}
