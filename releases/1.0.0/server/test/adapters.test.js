import test from 'node:test';
import assert from 'node:assert/strict';
import { OpnsenseAdapter } from '../src/adapters/opnsense.js';
import { SunshineAdapter } from '../src/adapters/sunshine.js';
import { AgentAdapter } from '../src/adapters/agent.js';
import { buildClientConfig } from '../src/adapters/wireguardConfig.js';
import { loadConfig } from '../src/core/config.js';
import { verifyAgentSignature } from '../src/core/crypto.js';
import { dayKey, splitByDay, startOfDay, startOfWeek, zonedTimeToUtc } from '../src/lib/time.js';
import { validEnv } from './helpers.js';

const config = loadConfig({ env: validEnv({ OPNSENSE_URL: 'https://10.10.10.1', OPNSENSE_WG_SERVER_UUID: 'srv-uuid', AGENT_SHARED_SECRET: 'shh' }) });

function recorder(responses) {
  const calls = [];
  const request = async (service, req) => {
    calls.push({ service, ...req, json: req.body });
    const r = responses.shift();
    if (r instanceof Error) throw r;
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
  const { calls, request } = recorder([{ status: true }, { status: true }, { status: true }, { named_certs: [{ name: 'tcnical-s5', uuid: 'u5' }] }, { status: true }, { status: true }, { status: true }]);
  const s = new SunshineAdapter({ config, request });
  const pc = { slug: 'pc10', ip_address: '10.10.50.10', sunshine_port: 47990 };
  assert.deepEqual(await s.revoke(pc, { mode: 'session-client', clientUuid: 'u1' }), { removed: 1 });
  assert.deepEqual(await s.revoke(pc, { mode: 'session-client', clientName: 'tcnical-s5' }), { removed: 1 });
  assert.deepEqual(await s.revoke(pc, { mode: 'all' }), { removed: -1 });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    'POST https://10.10.50.10:47990/api/apps/close',
    'POST https://10.10.50.10:47990/api/clients/unpair',
    'POST https://10.10.50.10:47990/api/apps/close',
    'GET https://10.10.50.10:47990/api/clients/list',
    'POST https://10.10.50.10:47990/api/clients/unpair',
    'POST https://10.10.50.10:47990/api/apps/close',
    'POST https://10.10.50.10:47990/api/clients/unpair-all',
  ]);
  assert.deepEqual(calls[1].json, { uuid: 'u1' });
});

test('Agent: requests are HMAC-signed over method, path and body', async () => {
  const { calls, request } = recorder([{ ok: true, username: 'tcn-alex', created: true }]);
  const a = new AgentAdapter({ config, request });
  const pc = { slug: 'pc10', ip_address: '10.10.50.10', agent_port: 47800, agent_token_enc: null };
  await a.prepareSession(pc, { sessionId: 1, username: 'tcn-alex', displayName: 'Alex' });
  const c = calls[0];
  assert.equal(c.url, 'http://10.10.50.10:47800/session/prepare');
  const headers = Object.fromEntries(Object.entries(c.headers).map(([k, v]) => [k.toLowerCase(), v]));
  assert.ok(verifyAgentSignature({ secret: 'shh', method: 'POST', path: '/session/prepare', body: c.body, headers }));
  const { request: r2 } = recorder([{ ok: false, error: 'X', message: 'boom' }]);
  await assert.rejects(new AgentAdapter({ config, request: r2 }).health(pc), /boom/);
});

test('WireGuard client config is split-tunnel to the booked PC only', () => {
  const text = buildClientConfig({ privateKey: 'PRIV', presharedKey: 'PSK', address: '10.10.50.101', pcIp: '10.10.50.11', config, meta: { sessionId: 9, pcName: 'PC 2', endsAt: 0 } });
  assert.match(text, /\[Interface\]\nPrivateKey = PRIV\nAddress = 10\.10\.50\.101\/32/);
  assert.match(text, /AllowedIPs = 10\.10\.50\.11\/32\n/);
  assert.doesNotMatch(text, /0\.0\.0\.0\/0/);
  assert.doesNotMatch(text, /DNS =/);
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
