/**
 * Client for the Tcnical Windows host agent (Phase 4: agent.ps1).
 *
 * Transport: HTTP to http://<pc-ip>:<agent_port> on VLAN 50. The agent port is
 * reachable only from BACKEND_SERVER_IP (OPNsense rule + Windows Firewall).
 * Every request is signed with HMAC-SHA256 (see core/crypto.js
 * agentCanonicalString): the agent rejects bad signatures, clock skew beyond
 * AGENT_CLOCK_SKEW_SECONDS and replayed nonces. Payloads never carry
 * passwords; the agent generates local account passwords itself.
 *
 * Agent API contract (implemented by agent.ps1 in Phase 4):
 *   GET  /health                 -> { ok, hostname, version, uptimeSeconds, sunshine: { running, version },
 *                                     activeUser, idleSeconds, pendingShutdown }
 *   POST /session/prepare        { sessionId, username, displayName }        -> { ok, username, created }
 *   POST /session/teardown       { sessionId, username }                     -> { ok, loggedOff }
 *   POST /sunshine/pair          { sessionId, pin, clientName, peerAddress } -> { ok, clientUuid }
 *   POST /sunshine/unpair        { sessionId, mode, clientUuid, clientName } -> { ok, removed }
 *   POST /sunshine/close-app     { sessionId }                               -> { ok }
 *   POST /power/shutdown         { delaySeconds, message }                   -> { ok, scheduledAt }
 *   POST /power/restart          { delaySeconds, message }                   -> { ok, scheduledAt }
 *   POST /power/cancel           { }                                         -> { ok, cancelled }
 * Error responses: HTTP 4xx/5xx with { ok: false, error, message }.
 */
import { requestJson } from '../lib/http.js';
import { decryptSecret, signAgentRequest } from '../core/crypto.js';
import { UpstreamError } from '../lib/errors.js';

export class AgentAdapter {
  /**
   * @param {object} opts
   * @param {object} opts.config
   * @param {object} [opts.logger]
   * @param {Function} [opts.request] injectable for tests
   */
  constructor({ config, logger, request } = {}) {
    this.config = config;
    this.logger = logger?.child ? logger.child({ adapter: 'agent' }) : logger;
    this.request = request ?? requestJson;
  }

  /** Per-PC token if set, otherwise AGENT_SHARED_SECRET. */
  secretFor(pc) {
    if (pc.agent_token_enc) return decryptSecret(pc.agent_token_enc, this.config.APP_ENCRYPTION_KEY, 'pcs.agent_token');
    return this.config.AGENT_SHARED_SECRET;
  }

  baseUrl(pc) {
    return `http://${pc.ip_address}:${pc.agent_port ?? this.config.AGENT_DEFAULT_PORT}`;
  }

  async call(pc, method, path, body, { timeoutMs } = {}) {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const headers = signAgentRequest({ secret: this.secretFor(pc), method, path, body: payload });
    const { data } = await this.request('agent', {
      url: `${this.baseUrl(pc)}${path}`,
      method,
      headers,
      body: method === 'GET' ? undefined : payload,
      timeoutMs: timeoutMs ?? this.config.AGENT_TIMEOUT_MS,
    });
    if (data && data.ok === false) {
      throw new UpstreamError('agent', `${path} on ${pc.slug}: ${data.message ?? data.error ?? 'failed'}`, { body: data });
    }
    return data ?? {};
  }

  health(pc) {
    return this.call(pc, 'GET', '/health', undefined, { timeoutMs: Math.min(this.config.AGENT_TIMEOUT_MS, 5000) });
  }

  /**
   * inputProfile ('standard' | 'tablet', agent 1.1+) and tabletMode (true, agent
   * 1.2+), virtualDisplay ({ modes }, agent 1.5+) and colorProfile (agent 1.6+)
   * are sent only when the platform asks for them.
   */
  prepareSession(pc, { sessionId, username, displayName, inputProfile, tabletMode, virtualDisplay, colorProfile }) {
    const body = {
      sessionId,
      username,
      displayName,
      ...(inputProfile ? { inputProfile } : {}),
      ...(tabletMode ? { tabletMode: true } : {}),
      ...(virtualDisplay ? { virtualDisplay } : {}),
      ...(colorProfile ? { colorProfile } : {}),
    };
    return this.call(pc, 'POST', '/session/prepare', body, { timeoutMs: 30_000 });
  }

  teardownSession(pc, { sessionId, username }) {
    return this.call(pc, 'POST', '/session/teardown', { sessionId, username }, { timeoutMs: 30_000 });
  }

  pairSunshine(pc, { sessionId, pin, clientName, peerAddress }) {
    // agent: up to 10 s waiting for the request + 30 s for the PIN + 10 s client lookup
    return this.call(pc, 'POST', '/sunshine/pair', { sessionId, pin, clientName, peerAddress: peerAddress ?? null }, { timeoutMs: 60_000 });
  }

  unpairSunshine(pc, { sessionId, mode, clientUuid, clientName }) {
    return this.call(pc, 'POST', '/sunshine/unpair', { sessionId, mode, clientUuid: clientUuid ?? null, clientName: clientName ?? null });
  }

  closeSunshineApp(pc, { sessionId }) {
    return this.call(pc, 'POST', '/sunshine/close-app', { sessionId });
  }

  shutdown(pc, { delaySeconds = 60, message } = {}) {
    return this.call(pc, 'POST', '/power/shutdown', { delaySeconds, message: message ?? 'tcnical Play: this PC will shut down.' });
  }

  restart(pc, { delaySeconds = 60, message } = {}) {
    return this.call(pc, 'POST', '/power/restart', { delaySeconds, message: message ?? 'tcnical Play: this PC will restart.' });
  }

  cancelShutdown(pc) {
    return this.call(pc, 'POST', '/power/cancel', {});
  }
}
