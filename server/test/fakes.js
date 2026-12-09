/**
 * In-memory stand-ins for OPNsense, the Windows agent, Sunshine and Google,
 * plus a buildTestApp() helper. Failure injection: set fake.fail.<method> = n
 * to make the next n calls throw.
 */
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/core/config.js';
import { openDatabase, migrateCore } from '../src/db/index.js';
import { UpstreamError } from '../src/lib/errors.js';
import { validEnv } from './helpers.js';

function failer(obj, service) {
  obj.fail = {};
  obj.calls = [];
  return (method, args) => {
    obj.calls.push({ method, args });
    if (obj.fail[method] > 0) {
      obj.fail[method] -= 1;
      throw new UpstreamError(service, `${method} injected failure`);
    }
  };
}

export class FakeOpnsense {
  constructor() {
    this.peers = new Map();
    this.aliases = new Map();
    this.wakes = [];
    this.killed = [];
    this.reconfigures = 0;
    this.seq = 0;
    this.check = failer(this, 'opnsense');
  }
  async ping() { this.check('ping'); return { ok: true }; }
  async addPeer(p) {
    this.check('addPeer', p);
    const uuid = `uuid-${++this.seq}`;
    this.peers.set(uuid, { uuid, name: p.name, tunnelAddress: `${p.address}/32`, publicKey: p.publicKey, psk: p.presharedKey });
    return uuid;
  }
  async deletePeer(uuid) {
    this.check('deletePeer', uuid);
    const had = this.peers.delete(uuid);
    return { deleted: had, missing: !had };
  }
  async listPeers(prefix = 'tcnical-') {
    this.check('listPeers');
    return [...this.peers.values()].filter((p) => p.name.startsWith(prefix));
  }
  async reconfigure() { this.check('reconfigure'); this.reconfigures += 1; return true; }
  async aliasExists(alias) { this.check('aliasExists'); return true; }
  async aliasList(alias) { this.check('aliasList', alias); return [...(this.aliases.get(alias) ?? [])]; }
  async aliasAdd(alias, ip) {
    this.check('aliasAdd', { alias, ip });
    if (!this.aliases.has(alias)) this.aliases.set(alias, new Set());
    this.aliases.get(alias).add(ip);
    return true;
  }
  async aliasDelete(alias, ip) {
    this.check('aliasDelete', { alias, ip });
    this.aliases.get(alias)?.delete(ip);
    return true;
  }
  async killStates(ip) { this.check('killStates', ip); this.killed.push(ip); return 2; }
  async wake(iface, mac) { this.check('wake', { iface, mac }); this.wakes.push({ iface, mac }); this.onWake?.(mac); return true; }
}

export class FakeAgent {
  constructor() {
    this.online = new Set();
    this.users = new Map();
    this.paired = new Map(); // ip -> Map(uuid -> name)
    this.shutdowns = [];
    this.teardowns = [];
    this.seq = 0;
    this.check = failer(this, 'agent');
  }
  #up(pc) {
    if (!this.online.has(pc.ip_address)) throw new UpstreamError('agent', `${pc.ip_address} unreachable`);
  }
  async health(pc) {
    this.check('health', pc.ip_address);
    this.#up(pc);
    return { ok: true, hostname: pc.slug, version: '1.0.0', sunshine: { running: true } };
  }
  async prepareSession(pc, a) { this.check('prepareSession', a); this.#up(pc); const created = !this.users.has(a.username); this.users.set(a.username, a.displayName); return { ok: true, username: a.username, created }; }
  async teardownSession(pc, a) { this.check('teardownSession', a); this.#up(pc); this.teardowns.push(a); return { ok: true, loggedOff: true }; }
  async toggleKeyboard(pc, a) {
    this.check('toggleKeyboard', a);
    this.#up(pc);
    // keyboardSignedIn = false: the player's Windows sign-in has not finished yet
    if (this.keyboardSignedIn === false) throw new UpstreamError('agent', 'not signed in', { status: 409, body: { ok: false, error: 'PLAYER_NOT_SIGNED_IN' } });
    return { ok: true, keyboard: a.keyboard, skipped: false };
  }
  async pairSunshine(pc, a) {
    this.check('pairSunshine', a);
    this.#up(pc);
    // PIN 0000: no Moonlight request from this session's peer is waiting (Sunshine 2026.x)
    // PIN 0002: Sunshine took the PIN but Moonlight never finished the handshake
    if (a.pin === '0002') throw new UpstreamError('agent', 'pairing timed out', { status: 409, body: { ok: false, error: 'PAIRING_TIMEOUT' } });
    if (a.pin === '0000') throw new UpstreamError('agent', 'nothing pending', { status: 409, body: { ok: false, error: 'NO_PENDING_PAIRING' } });
    if (a.pin !== '1234') throw new UpstreamError('agent', 'wrong PIN', { body: { ok: false, error: 'PIN_REJECTED' } });
    const uuid = `client-${++this.seq}`;
    if (!this.paired.has(pc.ip_address)) this.paired.set(pc.ip_address, new Map());
    this.paired.get(pc.ip_address).set(uuid, a.clientName);
    return { ok: true, clientUuid: uuid };
  }
  async unpairSunshine(pc, a) {
    this.check('unpairSunshine', a);
    this.#up(pc);
    const map = this.paired.get(pc.ip_address) ?? new Map();
    if (a.mode === 'all') { const n = map.size; map.clear(); return { ok: true, removed: n }; }
    return { ok: true, removed: map.delete(a.clientUuid) ? 1 : 0 };
  }
  async closeSunshineApp(pc) { this.#up(pc); return { ok: true }; }
  async shutdown(pc, a) { this.check('shutdown', a); this.#up(pc); this.shutdowns.push(pc.ip_address); this.online.delete(pc.ip_address); return { ok: true }; }
  async restart(pc, a) { this.check('restart', a); this.#up(pc); return { ok: true }; }
  async cancelShutdown(pc) { this.#up(pc); return { ok: true, cancelled: true }; }
}

export class FakeSunshine {
  constructor(agent) {
    this.agent = agent;
    this.check = failer(this, 'sunshine');
  }
  #up(pc) {
    if (!this.agent.online.has(pc.ip_address)) throw new UpstreamError('sunshine', 'unreachable');
  }
  async listClients(pc) { this.check('listClients'); this.#up(pc); return [...(this.agent.paired.get(pc.ip_address) ?? new Map())].map(([uuid, name]) => ({ uuid, name })); }
  async submitPin(pc, a) { this.check('submitPin', a); this.#up(pc); return true; }
  async revoke(pc, { mode, clientUuid }) {
    this.check('revoke');
    this.#up(pc);
    const map = this.agent.paired.get(pc.ip_address) ?? new Map();
    if (mode === 'all') { map.clear(); return { removed: -1 }; }
    return { removed: map.delete(clientUuid) ? 1 : 0 };
  }
}

export class FakeGoogle {
  constructor() { this.profile = null; }
  authorizationUrl({ state }) { return `https://accounts.google.com/o/oauth2/v2/auth?state=${state}`; }
  async exchangeCode() { return { id_token: 'fake' }; }
  async verifyIdToken() {
    if (!this.profile) throw new Error('no profile');
    return { emailVerified: true, ...this.profile };
  }
}

export class Clock {
  constructor(t = Date.UTC(2026, 11, 7, 15, 0, 0)) { this.t = t; }
  now = () => this.t;
  advance(ms) { this.t += ms; return this.t; }
}

/** Build an app with fakes and a test clock. */
export async function buildTestApp({ env = {}, pluginEnv = {}, plugins } = {}) {
  const config = loadConfig({
    env: validEnv({
      BOOTSTRAP_ADMIN_EMAILS: 'admin@example.com',
      ALLOWLIST_EMAILS: 'kid@example.com',
      COOKIE_SECURE: 'false',
      APP_URL: 'https://play.tcnical.com',
      DATABASE_PATH: ':memory:',
      DATABASE_BACKUP_DIR: '',
      WEB_DIST_DIR: './nonexistent-web',
      LOG_LEVEL: 'fatal',
      ...env,
    }),
  });
  const db = openDatabase(':memory:');
  migrateCore(db);
  const clock = new Clock();
  const opnsense = new FakeOpnsense();
  const agent = new FakeAgent();
  const sunshine = new FakeSunshine(agent);
  const google = new FakeGoogle();
  const built = await buildApp({
    config,
    db,
    logger: false,
    adapters: { opnsense, agent, sunshine, google },
    env: {
      PLUGIN_WOL_POWER_WOL_METHOD: 'opnsense',
      PLUGIN_WOL_POWER_OPNSENSE_WOL_INTERFACE: 'opt2',
      PLUGIN_WOL_POWER_WAKE_TIMEOUT_SECONDS: '1',
      PLUGIN_WOL_POWER_WAKE_RETRIES: '0',
      PLUGIN_WOL_POWER_WAKE_POLL_MS: '50',
      ...pluginEnv,
    },
    now: clock.now,
    ...(plugins ? { plugins } : {}),
  });
  await built.app.ready();
  return { ...built, config, db, clock, opnsense, agent, sunshine, google };
}

/** Sign in through the real OAuth routes; returns a request helper bound to the cookie + CSRF token. */
export async function signIn(t, email, { name = email.split('@')[0], sub } = {}) {
  const { app, google } = t;
  google.profile = { sub: sub ?? `sub-${email}`, email, name };
  const start = await app.inject({ method: 'GET', url: '/auth/google?returnTo=/fleet' });
  const state = new URL(start.headers.location).searchParams.get('state');
  const stateCookie = start.cookies.find((c) => c.name === 'tcnical_oauth');
  const cb = await app.inject({
    method: 'GET',
    url: `/auth/google/callback?code=abc&state=${state}`,
    cookies: { tcnical_oauth: stateCookie.value },
  });
  const sid = cb.cookies.find((c) => c.name === t.config.SESSION_COOKIE_NAME)?.value;
  const me = sid ? await app.inject({ method: 'GET', url: '/api/me', cookies: { [t.config.SESSION_COOKIE_NAME]: sid } }) : null;
  const csrf = me?.json().csrfToken;
  const req = (method, url, payload) =>
    app.inject({
      method,
      url,
      payload,
      cookies: { [t.config.SESSION_COOKIE_NAME]: sid },
      headers: method === 'GET' ? {} : { 'x-csrf-token': csrf, origin: 'https://play.tcnical.com' },
    });
  return { sid, csrf, callback: cb, me: me?.json(), req };
}
