/**
 * Direct Sunshine REST client (backend -> https://<pc-ip>:47990).
 *
 * Used as the fallback revocation path when the agent cannot be reached
 * (SUNSHINE_REVOKE_VIA=agent-then-direct) or as the only path (=direct).
 * Sunshine uses a self-signed certificate: verification is off by default but
 * a per-PC SHA-256 pin (pcs.sunshine_cert_sha256) is enforced when set.
 * Requests carry no Origin/Referer, so Sunshine's CSRF check does not apply.
 *
 * Endpoints (docs.lizardbyte.dev/projects/sunshine/latest/md_docs_2api.html):
 *   GET  /api/clients/list
 *   POST /api/clients/unpair       { uuid }
 *   POST /api/clients/unpair-all
 *   POST /api/apps/close
 *   POST /api/pin                  { pin, name [, pairing_id] }
 */
import { basicAuth, createDispatcher, requestJson } from '../lib/http.js';
import { decryptSecret } from '../core/crypto.js';
import { UpstreamError } from '../lib/errors.js';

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

  async #call(pc, method, path, body) {
    const { username, password } = this.credentialsFor(pc);
    const { data } = await this.request('sunshine', {
      url: `https://${pc.ip_address}:${pc.sunshine_port ?? this.config.SUNSHINE_DEFAULT_PORT}${path}`,
      method,
      headers: { authorization: basicAuth(username, password) },
      body,
      timeoutMs: 8000,
      dispatcher: this.#dispatcher(pc),
    });
    return data ?? {};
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

  /** Submit a Moonlight PIN directly (normally done by the agent). */
  async submitPin(pc, { pin, name, pairingId }) {
    const body = { pin, name, ...(pairingId ? { pairing_id: pairingId } : {}) };
    const data = await this.#call(pc, 'POST', '/api/pin', body);
    if (data.status === false || data.status === 'false') throw new UpstreamError('sunshine', 'PIN was rejected or timed out', { body: data });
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
