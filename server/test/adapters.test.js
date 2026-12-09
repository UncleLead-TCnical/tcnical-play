import test from 'node:test';
import assert from 'node:assert/strict';
import { OpnsenseAdapter } from '../src/adapters/opnsense.js';
import { SunshineAdapter, pickPendingPairing, PIN_TIMEOUT_MS } from '../src/adapters/sunshine.js';
import { AgentAdapter } from '../src/adapters/agent.js';
import { buildClientConfig, buildTunnelName, configFileName } from '../src/adapters/wireguardConfig.js';
import { loadConfig } from '../src/core/config.js';
import { verifyAgentSignature } from '../src/core/crypto.js';
import { dayKey, splitByDay, startOfDay, startOfWeek, zonedTimeToUtc } from '../src/lib/time.js';
import { validEnv } from './helpers.js';
import { UpstreamError } from '../src/lib/errors.js';

const config = loadConfig({ env: validEnv({ OPNSENSE_URL: 'https://10.10.10.1', OPNSENSE_WG_SERVER_UUID: 'srv-uuid', AGENT_SHARED_SECRET: 'shh' }) });

function recorder(responses) {
  const calls = [];
  const request = async (service, req) => {
    calls.push({ service, ...req, json: req.body });
    const r = responses.shift();
    if (r instanceof Error) throw r;
    if (r && r.__status) return { status: r.__status, data: null, text: '' };
    return { status: 200, data: r, text: JSON.stringify(r) };
  };
  return { calls, request };
}

test('OPNsense: peer add/delete, alias and state calls use the right endpoints and payloads', async () => {
  const { calls, request } = recorder([
    { result: 'saved', uuid: 'peer-1' },
    { status: 'ok' },
    { status: 'done' },
    { result: 'ok', dropped_states: 3 },
    { result: 'deleted' },
    { status: 'OK' },
  ]);
  const o = new OpnsenseAdapter({ config, request });
  assert.equal(await o.addPeer({ name: 'tcnical-s1-pc10', publicKey: 'PUB', presharedKey: 'PSK', address: '10.10.50.100' }), 'peer-1');
  await o.reconfigure();
  await o.aliasAdd('tcn_pc_pc10', '10.10.50.100');
  assert.equal(await o.killStates('10.10.50.100'), 3);
  assert.deepEqual(await o.deletePeer('peer-1'), { deleted: true, missing: false });
  await o.wake('opt2', 'AA:BB:CC:DD:EE:10');
  assert.deepEqual(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`), [
    'POST /api/wireguard/client/addClient',
    'POST /api/wireguard/service/reconfigure',
    'POST /api/firewall/alias_util/add/tcn_pc_pc10',
    'POST /api/diagnostics/firewall/kill_states',
    'POST /api/wireguard/client/delClient/peer-1',
    'POST /api/wol/wol/set',
  ]);
  assert.deepEqual(calls[0].json.client, {
    enabled: '1', name: 'tcnical-s1-pc10', pubkey: 'PUB', psk: 'PSK', tunneladdress: '10.10.50.100/32', keepalive: '', servers: 'srv-uuid',
  });
  assert.deepEqual(calls[2].json, { address: '10.10.50.100' });
  assert.deepEqual(calls[3].json, { filter: '10.10.50.100' });
  assert.deepEqual(calls[5].json, { wake: { interface: 'opt2', mac: 'AA:BB:CC:DD:EE:10' } });
  assert.match(calls[0].headers.authorization, /^Basic /);
});

test('OPNsense: validation failures surface, missing peers count as success', async () => {
  const { request } = recorder([{ result: 'failed', validations: { 'client.pubkey': 'Public keys should be unique.' } }, { result: 'not found' }]);
  const o = new OpnsenseAdapter({ config, request });
  await assert.rejects(o.addPeer({ name: 'tcnical-s2-pc10', publicKey: 'X', address: '10.10.50.101' }), /Public keys should be unique/);
  assert.deepEqual(await o.deletePeer('gone'), { deleted: false, missing: true });
  await assert.rejects(o.addPeer({ name: 'bad name!', publicKey: 'X', address: '10.10.50.101' }), /Invalid WireGuard peer name/);
});

test('Sunshine: revoke closes the app, then unpairs by uuid or by name', async () => {
  // Sunshine without /api/csrf-token (404): no CSRF header, same calls as before.
  const none = { __status: 404 };
  const { calls, request } = recorder([none, { status: true }, none, { status: true }, none, { status: true }, { named_certs: [{ name: 'tcnical-s5', uuid: 'u5' }] }, none, { status: true }, none, { status: true }, none, { status: true }]);
  const s = new SunshineAdapter({ config, request });
  const pc = { slug: 'pc10', ip_address: '10.10.50.10', sunshine_port: 47990 };
  assert.deepEqual(await s.revoke(pc, { mode: 'session-client', clientUuid: 'u1' }), { removed: 1 });
  assert.deepEqual(await s.revoke(pc, { mode: 'session-client', clientName: 'tcnical-s5' }), { removed: 1 });
  assert.deepEqual(await s.revoke(pc, { mode: 'all' }), { removed: -1 });
  const writes = calls.filter((c) => !c.url.endsWith('/api/csrf-token'));
  assert.deepEqual(writes.map((c) => `${c.method} ${c.url}`), [
    'POST https://10.10.50.10:47990/api/apps/close',
    'POST https://10.10.50.10:47990/api/clients/unpair',
    'POST https://10.10.50.10:47990/api/apps/close',
    'GET https://10.10.50.10:47990/api/clients/list',
    'POST https://10.10.50.10:47990/api/clients/unpair',
    'POST https://10.10.50.10:47990/api/apps/close',
    'POST https://10.10.50.10:47990/api/clients/unpair-all',
  ]);
  assert.deepEqual(writes[1].json, { uuid: 'u1' });
  assert.ok(writes.every((c) => !('x-csrf-token' in c.headers)));
});

test('Sunshine 2026: state-changing calls carry the CSRF token', async () => {
  const { calls, request } = recorder([{ csrf_token: 'tok-1' }, { status: true }, { csrf_token: 'tok-2' }, { status: true }]);
  const s = new SunshineAdapter({ config, request });
  const pc = { slug: 'pc10', ip_address: '10.10.50.10', sunshine_port: 47990 };
  assert.deepEqual(await s.revoke(pc, { mode: 'session-client', clientUuid: 'u1' }), { removed: 1 });
  assert.deepEqual(calls.map((c) => `${c.method} ${new URL(c.url).pathname} ${c.headers['x-csrf-token'] ?? '-'}`), [
    'GET /api/csrf-token -',
    'POST /api/apps/close tok-1',
    'GET /api/csrf-token -',
    'POST /api/clients/unpair tok-2',
  ]);
  const bad = recorder([{}]);
  await assert.rejects(new SunshineAdapter({ config, request: bad.request }).unpair(pc, 'u1'), /no token/);
});

test('Sunshine 2026: PIN goes to the pending request from the session peer', async () => {
  const pc = { slug: 'pc10', ip_address: '10.10.50.10', sunshine_port: 47990 };
  const pending = { pairings: [
    { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'other', address: '10.10.50.101' },
    { id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', name: 'tab', address: '10.10.50.100' },
  ] };
  const { calls, request } = recorder([pending, { csrf_token: 't' }, { status: true }]);
  const s = new SunshineAdapter({ config, request });
  assert.equal(await s.submitPin(pc, { pin: '8557', name: 'tcnical-s16', peerAddress: '10.10.50.100' }), true);
  assert.equal(calls[2].url, 'https://10.10.50.10:47990/api/pin');
  assert.deepEqual(calls[2].json, { pin: '8557', name: 'tcnical-s16', pairing_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
  assert.equal(calls[2].headers['x-csrf-token'], 't');

  // nothing from this peer is waiting: no PIN is sent anywhere
  const none = recorder([{ pairings: [pending.pairings[0]] }]);
  await assert.rejects(new SunshineAdapter({ config, request: none.request }).submitPin(pc, { pin: '8557', name: 'n', peerAddress: '10.10.50.100' }),
    (err) => err.body?.error === 'NO_PENDING_PAIRING');
  assert.equal(none.calls.length, 1);

  // older Sunshine (no GET /api/pin): legacy body without pairing_id
  const legacy = recorder([{ __status: 404 }, { __status: 404 }, { status: true }]);
  await new SunshineAdapter({ config, request: legacy.request }).submitPin(pc, { pin: '8557', name: 'n', peerAddress: '10.10.50.100' });
  assert.deepEqual(legacy.calls[2].json, { pin: '8557', name: 'n' });

  // refused PIN is reported as PIN_REJECTED
  const refused = recorder([{ pairings: [pending.pairings[1]] }, { csrf_token: 't' }, { status: false }]);
  await assert.rejects(new SunshineAdapter({ config, request: refused.request }).submitPin(pc, { pin: '0001', name: 'n', peerAddress: '10.10.50.100' }),
    (err) => err.body?.error === 'PIN_REJECTED');
});

test('Sunshine 2026: a PIN that Moonlight never completes is PAIRING_TIMEOUT', async () => {
  const pc = { slug: 'pc10', ip_address: '10.10.50.10', sunshine_port: 47990 };
  const timeout = new UpstreamError('sunshine', 'POST /api/pin failed: timed out after 30000 ms', { cause: Object.assign(new Error('t'), { name: 'TimeoutError' }) });
  const { calls, request } = recorder([{ pairings: [{ id: 'b', address: '10.10.50.100' }] }, { csrf_token: 't' }, timeout]);
  await assert.rejects(new SunshineAdapter({ config, request }).submitPin(pc, { pin: '8557', name: 'n', peerAddress: '10.10.50.100' }),
    (err) => err.body?.error === 'PAIRING_TIMEOUT');
  assert.equal(calls[2].timeoutMs, PIN_TIMEOUT_MS);
  assert.equal(calls[0].timeoutMs, 8000);
  // other failures (e.g. connection refused) are not turned into a pairing timeout
  const refused = recorder([{ pairings: [{ id: 'b', address: '10.10.50.100' }] }, { csrf_token: 't' }, new UpstreamError('sunshine', 'ECONNREFUSED')]);
  await assert.rejects(new SunshineAdapter({ config, request: refused.request }).submitPin(pc, { pin: '8557', name: 'n', peerAddress: '10.10.50.100' }),
    (err) => err.body?.error !== 'PAIRING_TIMEOUT' && /ECONNREFUSED/.test(err.message));
});

test('Agent: pairing request allows for the agent waiting on Moonlight', async () => {
  const { calls, request } = recorder([{ ok: true, clientUuid: 'u' }]);
  await new AgentAdapter({ config, request }).pairSunshine({ slug: 'pc10', ip_address: '10.10.50.10', agent_port: 47800, agent_token_enc: null }, { sessionId: 1, pin: '1234', clientName: 'n', peerAddress: '10.10.50.100' });
  assert.ok(calls[0].timeoutMs >= 50_000);
  assert.deepEqual(JSON.parse(calls[0].body), { sessionId: 1, pin: '1234', clientName: 'n', peerAddress: '10.10.50.100' });
});

test('pickPendingPairing: pairingId, then peer address, then the only one', () => {
  const p = [{ id: 'a', address: '10.10.50.101' }, { id: 'b', address: '10.10.50.100' }, { id: 'c', address: '10.10.50.100' }];
  assert.equal(pickPendingPairing(p, { pairingId: 'a', peerAddress: '10.10.50.100' }).pairing.id, 'a');
  assert.equal(pickPendingPairing(p, { pairingId: 'zz' }).error, 'PAIRING_NOT_FOUND');
  assert.equal(pickPendingPairing(p, { peerAddress: '10.10.50.100' }).pairing.id, 'c');
  assert.equal(pickPendingPairing(p, { peerAddress: '10.10.50.102' }).error, 'NO_PENDING_PAIRING');
  assert.equal(pickPendingPairing([p[0]], {}).pairing.id, 'a');
  assert.equal(pickPendingPairing(p, {}).error, 'MULTIPLE_PENDING_PAIRINGS');
  assert.equal(pickPendingPairing([], { peerAddress: '10.10.50.100' }).error, 'NO_PENDING_PAIRING');
});

test('Agent: requests are HMAC-signed over method, path and body', async () => {
  const { calls, request } = recorder([{ ok: true, username: 'alex', created: true }]);
  const a = new AgentAdapter({ config, request });
  const pc = { slug: 'pc10', ip_address: '10.10.50.10', agent_port: 47800, agent_token_enc: null };
  await a.prepareSession(pc, { sessionId: 1, username: 'alex', displayName: 'Alex' });
  const c = calls[0];
  assert.equal(c.url, 'http://10.10.50.10:47800/session/prepare');
  const headers = Object.fromEntries(Object.entries(c.headers).map(([k, v]) => [k.toLowerCase(), v]));
  assert.ok(verifyAgentSignature({ secret: 'shh', method: 'POST', path: '/session/prepare', body: c.body, headers }));
  const { request: r2 } = recorder([{ ok: false, error: 'X', message: 'boom' }]);
  await assert.rejects(new AgentAdapter({ config, request: r2 }).health(pc), /boom/);
});

const wgArgs = (cfg) => ({ privateKey: 'PRIV', presharedKey: 'PSK', address: '10.10.50.101', pcIp: '10.10.50.11', config: cfg, meta: { sessionId: 9, pcName: 'PC 2', endsAt: 0 } });
const wgConfig = (env) => loadConfig({ env: validEnv({ OPNSENSE_URL: 'https://10.10.10.1', OPNSENSE_WG_SERVER_UUID: 'srv-uuid', AGENT_SHARED_SECRET: 'shh', ...env }) });

test('WireGuard client config defaults to a full tunnel with gateway DNS, MTU and keepalive', () => {
  const text = buildClientConfig(wgArgs(config));
  assert.match(text, /\[Interface\]\nPrivateKey = PRIV\nAddress = 10\.10\.50\.101\/32\nDNS = 10\.10\.50\.1\nMTU = 1420\n/);
  assert.match(text, /PresharedKey = PSK\nAllowedIPs = 0\.0\.0\.0\/0, ::\/0\n/);
  assert.match(text, /PersistentKeepalive = 25\n$/);
});

test('WireGuard client DNS: gateway only by default in full mode; explicit, none and validation', () => {
  assert.deepEqual(config.derived.wgClientDns, ['10.10.50.1']);
  assert.deepEqual(wgConfig({ WG_TUNNEL_MODE: 'split' }).derived.wgClientDns, []);
  assert.deepEqual(wgConfig({ WG_CLIENT_ALLOWED_IPS: '10.10.50.0/24' }).derived.wgClientDns, []);
  assert.deepEqual(wgConfig({ WG_CLIENT_DNS: ' 10.10.50.254 , 10.10.50.1 ' }).derived.wgClientDns, ['10.10.50.254', '10.10.50.1']);
  assert.doesNotMatch(buildClientConfig(wgArgs(wgConfig({ WG_CLIENT_DNS: 'none' }))), /DNS =/);
  assert.doesNotMatch(buildClientConfig(wgArgs(wgConfig({ WG_TUNNEL_MODE: 'split' }))), /DNS =/);
  assert.match(buildClientConfig(wgArgs(wgConfig({ WG_CLIENT_DNS: '10.10.50.254,10.10.50.1' }))), /DNS = 10\.10\.50\.254, 10\.10\.50\.1\n/);
  assert.throws(() => wgConfig({ WG_CLIENT_DNS: 'dns.example.com' }), /WG_CLIENT_DNS/);
});

test('WireGuard split tunnel, explicit AllowedIPs, DNS and keepalive 0', () => {
  const split = buildClientConfig(wgArgs(wgConfig({ WG_TUNNEL_MODE: 'split' })));
  assert.match(split, /AllowedIPs = 10\.10\.50\.1\/32, 10\.10\.50\.11\/32\n/);
  assert.doesNotMatch(split, /0\.0\.0\.0\/0/);
  const custom = buildClientConfig(wgArgs(wgConfig({ WG_TUNNEL_MODE: 'split', WG_CLIENT_ALLOWED_IPS: '10.10.50.0/24, fd00::/8', WG_CLIENT_DNS: '10.10.50.1', WG_PERSISTENT_KEEPALIVE: '0', WG_CLIENT_MTU: '1380' })));
  assert.match(custom, /AllowedIPs = 10\.10\.50\.0\/24, fd00::\/8\n/);
  assert.match(custom, /DNS = 10\.10\.50\.1\nMTU = 1380\n/);
  assert.doesNotMatch(custom, /PersistentKeepalive/);
  assert.throws(() => wgConfig({ WG_TUNNEL_MODE: 'everything' }));
  assert.throws(() => wgConfig({ WG_CLIENT_ALLOWED_IPS: '10.10.50.10' }));
});

test('WireGuard tunnel/file names are short, space-free and keep the session id', () => {
  assert.equal(configFileName({ username: 'unclelead', sessionId: 9901, pcSlug: 'pc1' }), 'unclelead9901.conf');
  assert.equal(buildTunnelName({ username: 'averyveryverylongname', sessionId: 123456 }), 'averyvery123456');
  assert.equal(buildTunnelName({ username: 'averyveryverylongname', sessionId: 123456 }).length, 15);
  assert.equal(buildTunnelName({ username: 'Tcn-Alex O', sessionId: 7 }), 'tcnalexo7');
  assert.equal(buildTunnelName({ username: null, sessionId: 3, pcSlug: 'pc-10' }), 'pc103');
  assert.equal(buildTunnelName({ username: '42', sessionId: 3 }), 't423');
  for (const n of ['a', 'abcdefghijklmnopqrstu', '']) {
    assert.match(buildTunnelName({ username: n, sessionId: 99999 }), /^[a-z][a-z0-9]{1,14}$/);
  }
});

test('time zone helpers handle DST and midnight splits', () => {
  const tz = 'Europe/Berlin';
  // 2026-03-29 is the spring-forward day in Berlin (23 hours long)
  const midnight = zonedTimeToUtc({ year: 2026, month: 3, day: 29 }, tz);
  assert.equal(new Date(midnight).toISOString(), '2026-03-28T23:00:00.000Z');
  assert.equal(startOfDay(midnight + 12 * 3600_000, tz), midnight);
  const parts = splitByDay(midnight - 3600_000, midnight + 3600_000, tz);
  assert.deepEqual(parts.map((p) => p.day), ['2026-03-28', '2026-03-29']);
  assert.equal(dayKey(Date.UTC(2026, 11, 6, 23, 30), tz), '2026-12-07');
  const monday = startOfWeek(Date.UTC(2026, 11, 6, 12), tz, 'monday'); // Sunday Dec 6
  assert.equal(dayKey(monday, tz), '2026-11-30');
  assert.equal(dayKey(startOfWeek(Date.UTC(2026, 11, 6, 12), tz, 'sunday'), tz), '2026-12-06');
});
