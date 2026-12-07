/**
 * OPNsense REST adapter: WireGuard peers, per-PC firewall aliases, pf state
 * kills and Wake-on-LAN (os-wol plugin).
 *
 * Authentication: API key + secret as HTTP basic auth (System > Access >
 * Users > API keys). The API user needs only the privileges listed in
 * .env.example. Every method is idempotent so the revocation job can retry
 * any step safely.
 *
 * Endpoints (verified against opnsense/core master, Dec 2026):
 *   POST /api/wireguard/client/addClient          {client:{enabled,name,pubkey,psk,tunneladdress,keepalive,servers}}
 *   POST /api/wireguard/client/delClient/<uuid>   (also unlinks the peer from every instance)
 *   POST /api/wireguard/client/searchClient       {searchPhrase, rowCount, current}
 *   POST /api/wireguard/service/reconfigure
 *   GET  /api/wireguard/service/show              (handshakes, for diagnostics)
 *   POST /api/firewall/alias_util/add/<alias>     {address}
 *   POST /api/firewall/alias_util/delete/<alias>  {address}
 *   GET  /api/firewall/alias_util/list/<alias>
 *   POST /api/firewall/alias/searchItem           (alias existence check)
 *   POST /api/diagnostics/firewall/kill_states    {filter}
 *   POST /api/wol/wol/set                         {wake:{interface,mac}}
 *   GET  /api/core/firmware/status                (connectivity check)
 */
import { createDispatcher, requestJson, basicAuth } from '../lib/http.js';
import { UpstreamError } from '../lib/errors.js';

const PEER_NAME_RE = /^[0-9A-Za-z._-]{1,64}$/;

export class OpnsenseAdapter {
  /**
   * @param {object} opts
   * @param {object} opts.config loadConfig() result
   * @param {object} [opts.logger]
   * @param {(service: string, req: object) => Promise<{status: number, data: any, text: string}>} [opts.request] injectable for tests
   */
  constructor({ config, logger, request } = {}) {
    this.config = config;
    this.logger = logger?.child ? logger.child({ adapter: 'opnsense' }) : logger;
    this.base = String(config.OPNSENSE_URL).replace(/\/+$/, '');
    this.auth = basicAuth(config.OPNSENSE_API_KEY, config.OPNSENSE_API_SECRET);
    this.request = request ?? requestJson;
    this.dispatcher = request
      ? undefined
      : createDispatcher({ verify: config.OPNSENSE_TLS_VERIFY, caFile: config.OPNSENSE_CA_FILE });
    /** serialize reconfigure calls: OPNsense applies the whole WireGuard config each time */
    this.reconfigureChain = Promise.resolve();
  }

  async #call(method, path, body) {
    const { data } = await this.request('opnsense', {
      url: `${this.base}${path}`,
      method,
      headers: { authorization: this.auth },
      body,
      timeoutMs: this.config.OPNSENSE_TIMEOUT_MS,
      dispatcher: this.dispatcher,
    });
    return data ?? {};
  }

  // ---- Health -------------------------------------------------------------

  async ping() {
    const data = await this.#call('GET', '/api/wireguard/service/status');
    return { ok: true, wireguard: data?.status ?? 'unknown' };
  }

  // ---- WireGuard peers ----------------------------------------------------

  /**
   * Create a peer linked to the configured WireGuard instance.
   * @returns {Promise<string>} peer uuid
   */
  async addPeer({ name, publicKey, presharedKey, address }) {
    if (!PEER_NAME_RE.test(name)) throw new Error(`Invalid WireGuard peer name "${name}"`);
    const client = {
      enabled: '1',
      name,
      pubkey: publicKey,
      psk: presharedKey ?? '',
      tunneladdress: `${address}/32`,
      keepalive: '',
      servers: this.config.OPNSENSE_WG_SERVER_UUID,
    };
    const data = await this.#call('POST', '/api/wireguard/client/addClient', { client });
    if (data.result !== 'saved' || !data.uuid) {
      throw new UpstreamError('opnsense', `addClient rejected: ${JSON.stringify(data.validations ?? data)}`, { body: data });
    }
    return data.uuid;
  }

  /** Delete a peer. Missing peers count as success. */
  async deletePeer(uuid) {
    if (!uuid) return { deleted: false, missing: true };
    const data = await this.#call('POST', `/api/wireguard/client/delClient/${encodeURIComponent(uuid)}`, {});
    if (data.result === 'deleted') return { deleted: true, missing: false };
    if (data.result === 'not found') return { deleted: false, missing: true };
    throw new UpstreamError('opnsense', `delClient failed: ${JSON.stringify(data)}`, { body: data });
  }

  /** All peers whose name starts with `prefix` (paged). */
  async listPeers(prefix = 'tcnical-') {
    const rows = [];
    for (let page = 1; page < 50; page += 1) {
      const data = await this.#call('POST', '/api/wireguard/client/searchClient', {
        current: page,
        rowCount: 200,
        searchPhrase: prefix,
      });
      const batch = Array.isArray(data.rows) ? data.rows : [];
      rows.push(...batch);
      if (batch.length < 200) break;
    }
    return rows
      .filter((r) => String(r.name ?? '').startsWith(prefix))
      .map((r) => ({ uuid: r.uuid, name: r.name, tunnelAddress: String(r.tunneladdress ?? '').split(',')[0], enabled: r.enabled === '1' }));
  }

  /** Apply WireGuard changes. Calls are serialized; concurrent callers share order. */
  async reconfigure() {
    const run = async () => {
      const data = await this.#call('POST', '/api/wireguard/service/reconfigure', {});
      if (data.status && String(data.status).toLowerCase() !== 'ok') {
        throw new UpstreamError('opnsense', `wireguard reconfigure returned ${JSON.stringify(data)}`, { body: data });
      }
      return true;
    };
    const next = this.reconfigureChain.then(run, run);
    this.reconfigureChain = next.catch(() => undefined);
    return next;
  }

  /** Latest handshake per peer public key (unix seconds), for the "connected?" indicator. */
  async handshakes() {
    const data = await this.#call('GET', '/api/wireguard/service/show');
    const out = {};
    for (const row of Array.isArray(data.rows) ? data.rows : []) {
      if (row.type === 'peer' && row['public-key']) out[row['public-key']] = Number(row['latest-handshake'] ?? 0);
    }
    return out;
  }

  // ---- Firewall aliases ---------------------------------------------------

  async aliasExists(alias) {
    const data = await this.#call('POST', '/api/firewall/alias/searchItem', { searchPhrase: alias, rowCount: 50, current: 1 });
    return (data.rows ?? []).some((r) => r.name === alias);
  }

  async aliasList(alias) {
    const data = await this.#call('GET', `/api/firewall/alias_util/list/${encodeURIComponent(alias)}`);
    return (data.rows ?? []).map((r) => String(r.ip ?? r.address ?? '').replace(/\/32$/, '')).filter(Boolean);
  }

  /** Allow `ip` to reach the PC behind `alias` (live pf table update, no filter reload). */
  async aliasAdd(alias, ip) {
    const data = await this.#call('POST', `/api/firewall/alias_util/add/${encodeURIComponent(alias)}`, { address: ip });
    if (data.status !== 'done') {
      throw new UpstreamError('opnsense', `alias_util/add ${alias} returned ${JSON.stringify(data)}`, { body: data });
    }
    return true;
  }

  /** Remove `ip` from `alias`. Already-absent addresses count as success. */
  async aliasDelete(alias, ip) {
    const data = await this.#call('POST', `/api/firewall/alias_util/delete/${encodeURIComponent(alias)}`, { address: ip });
    if (data.status === 'done' || data.status === 'not_found') return true;
    throw new UpstreamError('opnsense', `alias_util/delete ${alias} returned ${JSON.stringify(data)}`, { body: data });
  }

  // ---- States & WoL -------------------------------------------------------

  /** Drop every pf state involving `ip` so an open stream stops immediately. */
  async killStates(ip) {
    const data = await this.#call('POST', '/api/diagnostics/firewall/kill_states', { filter: ip });
    if (data.result !== 'ok') {
      throw new UpstreamError('opnsense', `kill_states returned ${JSON.stringify(data)}`, { body: data });
    }
    return Number(data.dropped_states ?? 0);
  }

  /** Send a magic packet from OPNsense on the given interface (os-wol plugin). */
  async wake(interfaceId, mac) {
    const data = await this.#call('POST', '/api/wol/wol/set', { wake: { interface: interfaceId, mac } });
    if (String(data.status ?? '').toUpperCase() !== 'OK') {
      throw new UpstreamError('opnsense', `wol/set returned ${JSON.stringify(data)}`, { body: data });
    }
    return true;
  }
}
