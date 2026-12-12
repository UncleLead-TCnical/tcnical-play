/**
 * Persistent per-user WireGuard profiles (WG_PERSISTENT_PROFILES=true):
 * one-time setup, reuse across sessions, server-side revocation (reset,
 * admin, disabled account), retry, orphan scan, and the split-tunnel file.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp, signIn } from './fakes.js';
import { validEnv } from './helpers.js';
import { loadConfig } from '../src/core/config.js';

const ON = { WG_PERSISTENT_PROFILES: 'true' };

async function setup(env = ON) {
  const t = await buildTestApp({ env });
  const admin = await signIn(t, 'admin@example.com', { name: 'Admin' });
  const res = await admin.req('POST', '/api/admin/pcs', { slug: 'pc10', name: 'Gaming PC 1', ipAddress: '10.10.50.10', macAddress: 'aa-bb-cc-dd-ee-10' });
  assert.equal(res.statusCode, 201, res.body);
  const pc = res.json().pc;
  t.agent.online.add('10.10.50.10');
  await t.services.pcs.recordHeartbeat(pc.id, { ok: true, sunshine: { running: true } });
  const kid = await signIn(t, 'kid@example.com', { name: 'Alex Kid' });
  assert.equal((await kid.req('PUT', '/api/me/display-name', { displayName: 'Alex' })).statusCode, 200);
  const kidId = (await kid.req('GET', '/api/me')).json().user.id;
  return { t, admin, pc, kid, kidId };
}

async function connect(t, kid, pc) {
  const res = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 });
  assert.equal(res.statusCode, 202, res.body);
  const sid = res.json().session.id;
  await t.services.sessions.whenProvisioned(sid);
  return { sid, session: (await kid.req('GET', `/api/sessions/${sid}`)).json().session };
}

const peers = (t) => [...t.opnsense.peers.values()];
const alias = (t) => [...(t.opnsense.aliases.get('tcn_pc_pc10') ?? [])];
const row = (t, id) => t.db.prepare('SELECT * FROM vpn_profiles WHERE id = ?').get(id);

test('flag off (default): no profiles, per-session peers, full-tunnel flag for the web app', async () => {
  const { t, pc, kid } = await setup({});
  const me = (await kid.req('GET', '/api/me')).json();
  assert.deepEqual(me.app.vpn, { persistentProfiles: false, fullTunnel: true });
  assert.equal((await kid.req('GET', '/api/me/vpn')).json().enabled, false);
  assert.equal((await kid.req('POST', '/api/me/vpn')).statusCode, 404);
  const { session } = await connect(t, kid, pc);
  assert.equal(session.vpnProfile, false);
  assert.match(peers(t)[0].name, /^tcnical-s\d+-pc10$/);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM vpn_profiles').get().n, 0);
  await t.app.close();
});

test('one-time setup: idempotent, one peer, split-tunnel file without DNS', async () => {
  const { t, kid, kidId } = await setup();
  assert.deepEqual((await kid.req('GET', '/api/me')).json().app.vpn, { persistentProfiles: true, fullTunnel: false });
  assert.deepEqual((await kid.req('GET', '/api/me/vpn')).json(), { enabled: true, profile: null });

  const a = await kid.req('POST', '/api/me/vpn');
  assert.equal(a.statusCode, 200, a.body);
  const b = await kid.req('POST', '/api/me/vpn');
  assert.equal(b.json().profile.id, a.json().profile.id, 'second setup returns the same profile');
  assert.equal(a.json().profile.status, 'active');
  assert.equal(peers(t).length, 1);
  assert.equal(peers(t)[0].name, `tcnical-u${kidId}-p${a.json().profile.id}`);

  const cfg = (await kid.req('GET', '/api/me/vpn/config')).json();
  assert.match(cfg.fileName, /^[a-z][a-z0-9]{0,14}\.conf$/);
  assert.ok(cfg.fileName.endsWith('vpn.conf'));
  assert.match(cfg.config, /^AllowedIPs = 10\.10\.50\.0\/24$/m);
  assert.doesNotMatch(cfg.config, /0\.0\.0\.0\/0|::\/0/);
  assert.doesNotMatch(cfg.config, /^DNS =/m, 'no DNS: a stale tunnel cannot break name resolution');
  assert.match(cfg.config, /^Address = 10\.10\.50\.\d+\/32$/m);
  assert.match(cfg.qrSvg, /^<svg/);
  const dl = await kid.req('GET', '/api/me/vpn/config/download');
  assert.equal(dl.body, cfg.config);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'vpn.config_issued'").get().n, 1, 'issued audited once');
  assert.ok(row(t, a.json().profile.id).last_downloaded_at);
  await t.app.close();
});

test('sessions reuse the profile: same address and file, peer kept, alias opened and closed', async () => {
  const { t, pc, kid } = await setup();
  const first = await connect(t, kid, pc); // no explicit setup: created on first use
  assert.equal(first.session.status, 'active');
  assert.equal(first.session.vpnProfile, true);
  assert.equal(first.session.configAvailable, true);
  const profile = (await kid.req('GET', '/api/me/vpn')).json().profile;
  assert.equal(first.session.peerIp, profile.peerIp);
  assert.deepEqual(alias(t), [profile.peerIp]);
  const sessionCfg = (await kid.req('GET', `/api/sessions/${first.sid}/config`)).json();
  const profileCfg = (await kid.req('GET', '/api/me/vpn/config')).json();
  assert.equal(sessionCfg.config, profileCfg.config);
  assert.equal(sessionCfg.pcIp, '10.10.50.10');

  assert.equal((await kid.req('POST', `/api/sessions/${first.sid}/disconnect`)).statusCode, 200);
  assert.deepEqual(alias(t), [], 'access closed server-side');
  assert.equal(peers(t).length, 1, 'peer stays: nothing to re-import');
  assert.ok(t.opnsense.killed.includes(profile.peerIp));
  const ended = t.db.prepare('SELECT * FROM sessions WHERE id = ?').get(first.sid);
  assert.equal(ended.status, 'ended');
  assert.ok(ended.wg_revoked_at, 'peer step counts as done');

  const second = await connect(t, kid, pc);
  assert.equal(second.session.peerIp, profile.peerIp);
  assert.equal((await kid.req('GET', `/api/sessions/${second.sid}/config`)).json().config, profileCfg.config);
  assert.equal(peers(t).length, 1);
  assert.equal(peers(t).filter((p) => p.name.startsWith('tcnical-s')).length, 0);
  await t.app.close();
});

test('reset: refused during a session, then new keys and the old peer is deleted', async () => {
  const { t, pc, kid } = await setup();
  const old = (await kid.req('POST', '/api/me/vpn')).json().profile;
  const oldKey = row(t, old.id).public_key;
  const { sid } = await connect(t, kid, pc);
  const busy = await kid.req('POST', '/api/me/vpn/reset');
  assert.equal(busy.statusCode, 409);
  assert.equal(busy.json().error, 'VPN_IN_USE');
  await kid.req('POST', `/api/sessions/${sid}/disconnect`);

  const res = await kid.req('POST', '/api/me/vpn/reset');
  assert.equal(res.statusCode, 200, res.body);
  const fresh = res.json().profile;
  assert.notEqual(fresh.id, old.id);
  assert.notEqual(row(t, fresh.id).public_key, oldKey);
  assert.equal(row(t, old.id).status, 'revoked');
  assert.equal(row(t, old.id).revoke_reason, 'user_reset');
  assert.equal(row(t, old.id).private_key_enc, null, 'keys wiped');
  assert.deepEqual(peers(t).map((p) => p.name), [`tcnical-u${row(t, fresh.id).user_id}-p${fresh.id}`]);
  await t.app.close();
});

test('admin revocation ends the live session, deletes the peer and tells the user', async () => {
  const { t, admin, pc, kid, kidId } = await setup();
  const { sid } = await connect(t, kid, pc);
  const res = await admin.req('POST', `/api/admin/users/${kidId}/vpn/revoke`);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().profile.status, 'revoked');
  assert.equal(t.db.prepare('SELECT status, end_reason FROM sessions WHERE id = ?').get(sid).end_reason, 'admin_revoke');
  assert.deepEqual(alias(t), []);
  assert.equal(peers(t).length, 0);

  const status = (await kid.req('GET', '/api/me/vpn')).json();
  assert.equal(status.profile.status, 'revoked');
  assert.equal(status.profile.revokeReason, 'admin');
  assert.equal((await kid.req('GET', '/api/me/vpn/config')).statusCode, 409);
  assert.ok(t.db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND title LIKE '%VPN profile was revoked%'").get(kidId));
  const listed = (await admin.req('GET', '/api/admin/users')).json().users.find((u) => u.id === kidId);
  assert.equal(listed.vpn.status, 'revoked');

  // A new setup after revocation works (fresh keys, new peer).
  assert.equal((await kid.req('POST', '/api/me/vpn')).json().profile.status, 'active');
  assert.equal(peers(t).length, 1);
  await t.app.close();
});

test('disabling the account revokes its profile', async () => {
  const { t, admin, kid, kidId } = await setup();
  await kid.req('POST', '/api/me/vpn');
  assert.equal((await admin.req('PATCH', `/api/admin/users/${kidId}`, { status: 'disabled' })).statusCode, 200);
  const p = t.db.prepare('SELECT * FROM vpn_profiles WHERE user_id = ?').get(kidId);
  assert.equal(p.status, 'revoked');
  assert.equal(p.revoke_reason, 'user_disabled');
  assert.equal(peers(t).length, 0);
  await t.app.close();
});

test('a failed revocation stays "revoking" and the retry job finishes it', async () => {
  const { t, admin, kid, kidId } = await setup();
  const p = (await kid.req('POST', '/api/me/vpn')).json().profile;
  t.opnsense.fail.deletePeer = 1;
  const res = await admin.req('POST', `/api/admin/users/${kidId}/vpn/revoke`);
  assert.equal(res.json().profile.status, 'revoking');
  assert.equal(row(t, p.id).revoke_attempts, 1);
  assert.equal((await kid.req('POST', '/api/me/vpn')).json().error, 'VPN_REVOKING', 'no new profile while the old one is half-revoked');

  t.db.prepare('UPDATE vpn_profiles SET revoke_next_attempt_at = 0 WHERE id = ?').run(p.id);
  assert.equal(await t.services.vpnProfiles.retryDue(), 1);
  assert.equal(row(t, p.id).status, 'revoked');
  assert.equal(peers(t).length, 0);
  await t.app.close();
});

test('orphan scan keeps live profile peers and removes stale ones', async () => {
  const { t, kid } = await setup();
  await kid.req('POST', '/api/me/vpn');
  await t.opnsense.addPeer({ name: 'tcnical-u99-p99', publicKey: 'x', address: '10.10.50.240' });
  await t.opnsense.aliasAdd('tcn_pc_pc10', '10.10.50.240');
  const removed = await t.services.sessions.orphanScan();
  assert.equal(removed.peers, 1);
  assert.equal(removed.aliasEntries, 1);
  assert.equal(peers(t).length, 1);
  assert.match(peers(t)[0].name, /^tcnical-u\d+-p\d+$/);
  await t.app.close();
});

test('status reports the latest handshake when OPNsense knows it', async () => {
  const { t, kid } = await setup();
  const p = (await kid.req('POST', '/api/me/vpn')).json().profile;
  const key = row(t, p.id).public_key;
  t.opnsense.handshakeTimes = { [key]: 1_797_000_000 };
  assert.equal((await kid.req('GET', '/api/me/vpn')).json().profile.lastHandshakeAt, 1_797_000_000_000);
  await t.app.close();
});

test('profile addresses are never handed to per-session peers', async () => {
  const { t, pc, kid, kidId } = await setup();
  const p = (await kid.req('POST', '/api/me/vpn')).json().profile;
  assert.equal(p.peerIp, '10.10.50.100');
  // Switch the flag off at runtime: the next session must skip the reserved address.
  t.services.vpnProfiles.config = { ...t.services.vpnProfiles.config, WG_PERSISTENT_PROFILES: false };
  const { session } = await connect(t, kid, pc);
  assert.equal(session.vpnProfile, false);
  assert.notEqual(session.peerIp, p.peerIp);
  assert.ok(kidId);
  await t.app.close();
});

test('config refuses a persistent profile that would capture all traffic', () => {
  assert.throws(() => loadConfig({ env: validEnv({ WG_PERSISTENT_PROFILES: 'true', WG_PROFILE_ALLOWED_IPS: '10.10.50.0/24, 0.0.0.0/0' }) }), /must not contain 0\.0\.0\.0\/0/);
  const c = loadConfig({ env: validEnv({ WG_PROFILE_ALLOWED_IPS: '10.10.50.1/32, 10.10.50.10/32' }) });
  assert.deepEqual(c.derived.wgProfileAllowedIps, ['10.10.50.1/32', '10.10.50.10/32']);
  assert.deepEqual(loadConfig({ env: validEnv({}) }).derived.wgProfileAllowedIps, ['10.10.50.0/24']);
  assert.equal(loadConfig({ env: validEnv({ WG_TUNNEL_MODE: 'split' }) }).derived.wgSessionFullTunnel, false);
});

test("a new session waits while the profile previous session is still closing", async () => {
  const { t, admin, pc, kid } = await setup();
  const pc2 = (await admin.req('POST', '/api/admin/pcs', { slug: 'pc11', name: 'Gaming PC 2', ipAddress: '10.10.50.11', macAddress: 'aa-bb-cc-dd-ee-11' })).json().pc;
  t.agent.online.add('10.10.50.11');
  await t.services.pcs.recordHeartbeat(pc2.id, { ok: true, sunshine: { running: true } });
  const { sid } = await connect(t, kid, pc);
  t.opnsense.fail.aliasDelete = 1; // revocation must retry: the session stays 'ending'
  await kid.req('POST', `/api/sessions/${sid}/disconnect`);
  assert.equal(t.db.prepare('SELECT status FROM sessions WHERE id = ?').get(sid).status, 'ending');
  const busy = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc2.id, minutes: 60 });
  assert.equal(busy.statusCode, 409, busy.body);
  assert.equal(busy.json().error, 'VPN_BUSY');

  t.db.prepare('UPDATE sessions SET revoke_next_attempt_at = 0 WHERE id = ?').run(sid);
  await t.services.sessions.retryDue();
  const ok = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc2.id, minutes: 60 });
  assert.equal(ok.statusCode, 202, ok.body);
  await t.app.close();
});
