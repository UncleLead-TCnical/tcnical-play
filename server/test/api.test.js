import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp, signIn } from './fakes.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

async function setup(opts) {
  const t = await buildTestApp(opts);
  const admin = await signIn(t, 'admin@example.com', { name: 'Admin' });
  const res = await admin.req('POST', '/api/admin/pcs', {
    slug: 'pc10', name: 'Gaming PC 1', ipAddress: '10.10.50.10', macAddress: 'aa-bb-cc-dd-ee-10', gpu: 'RTX 4070', cpu: 'Ryzen 7', ramGb: 32,
  });
  assert.equal(res.statusCode, 201, res.body);
  const pc = res.json().pc;
  t.agent.online.add('10.10.50.10');
  await t.services.pcs.recordHeartbeat(pc.id, { ok: true, sunshine: { running: true } });
  return { t, admin, pc };
}

async function kidWithName(t) {
  const kid = await signIn(t, 'kid@example.com', { name: 'Alex Kid' });
  const r = await kid.req('PUT', '/api/me/display-name', { displayName: 'Alex' });
  assert.equal(r.statusCode, 200, r.body);
  return kid;
}

test('health is public and minimal', async () => {
  const { t } = await setup();
  const r = await t.app.inject({ method: 'GET', url: '/api/health' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().ok, true);
  assert.equal(r.json().db, 'ok');
  await t.app.close();
});

test('Google sign-in: bootstrap admin, allowlisted member, pending stranger, disabled user', async () => {
  const { t, admin } = await setup();
  assert.equal(admin.me.user.role, 'admin');
  assert.equal(admin.me.user.status, 'approved');
  assert.match(admin.callback.headers.location, /^\/fleet$/);

  const kid = await signIn(t, 'kid@example.com');
  assert.equal(kid.me.user.status, 'approved');
  assert.equal(kid.me.needsDisplayName, true);

  const stranger = await signIn(t, 'stranger@example.com');
  assert.equal(stranger.callback.headers.location, '/pending');
  assert.equal(stranger.me.user.status, 'pending');
  assert.equal((await stranger.req('GET', '/api/pcs')).statusCode, 403);

  // admin approves, then disables (which signs the user out)
  const r1 = await admin.req('PATCH', `/api/admin/users/${stranger.me.user.id}`, { status: 'approved' });
  assert.equal(r1.json().user.status, 'approved');
  assert.equal((await stranger.req('GET', '/api/pcs')).statusCode, 200);
  await admin.req('PATCH', `/api/admin/users/${stranger.me.user.id}`, { status: 'disabled' });
  assert.equal((await stranger.req('GET', '/api/me')).statusCode, 401);
  const again = await signIn(t, 'stranger@example.com');
  assert.match(again.callback.headers.location, /error=not_allowed/);

  // admin cannot demote themselves
  const self = await admin.req('PATCH', `/api/admin/users/${admin.me.user.id}`, { role: 'member' });
  assert.equal(self.statusCode, 400);
  await t.app.close();
});

test('OAuth callback rejects a state that does not match the browser cookie', async () => {
  const { t } = await setup();
  t.google.profile = { sub: 'x', email: 'kid@example.com' };
  const start = await t.app.inject({ method: 'GET', url: '/auth/google' });
  const state = new URL(start.headers.location).searchParams.get('state');
  const cb = await t.app.inject({ method: 'GET', url: `/auth/google/callback?code=abc&state=${state}` });
  assert.match(cb.headers.location, /error=state_mismatch/);
  await t.app.close();
});

test('CSRF token and origin are enforced on mutations', async () => {
  const { t, admin } = await setup();
  const noToken = await t.app.inject({
    method: 'POST', url: '/api/admin/allowlist', payload: { email: 'a@b.co' }, cookies: { [t.config.SESSION_COOKIE_NAME]: admin.sid },
  });
  assert.equal(noToken.statusCode, 403);
  assert.equal(noToken.json().error, 'CSRF');
  const badOrigin = await t.app.inject({
    method: 'POST', url: '/api/admin/allowlist', payload: { email: 'a@b.co' },
    cookies: { [t.config.SESSION_COOKIE_NAME]: admin.sid }, headers: { 'x-csrf-token': admin.csrf, origin: 'https://evil.example' },
  });
  assert.equal(badOrigin.json().error, 'BAD_ORIGIN');
  const ok = await admin.req('POST', '/api/admin/allowlist', { email: 'Grandma@Example.com' });
  assert.equal(ok.statusCode, 201);
  assert.equal(ok.json().entry.email, 'grandma@example.com');
  await t.app.close();
});

test('PC fleet: validation, member view hides secrets, status derivation', async () => {
  const { t, admin, pc } = await setup();
  const bad = await admin.req('POST', '/api/admin/pcs', { slug: 'pc99', name: 'X', ipAddress: '10.10.50.150', macAddress: 'AA:BB:CC:DD:EE:99' });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().error, 'INVALID_IP');
  const dup = await admin.req('POST', '/api/admin/pcs', { slug: 'pc11', name: 'X', ipAddress: '10.10.50.10', macAddress: 'AA:BB:CC:DD:EE:11' });
  assert.equal(dup.statusCode, 409);
  assert.equal(pc.firewallAlias, 'tcn_pc_pc10');
  assert.equal(pc.macAddress, 'AA:BB:CC:DD:EE:10');

  const kid = await kidWithName(t);
  const list = (await kid.req('GET', '/api/pcs')).json().pcs;
  assert.equal(list[0].status, 'available');
  assert.equal(list[0].macAddress, undefined);
  assert.equal(list[0].specs.gpu, 'RTX 4070');

  const token = await admin.req('POST', `/api/admin/pcs/${pc.id}/rotate-agent-token`);
  assert.equal(token.json().agentToken.length, 43);
  const after = (await admin.req('GET', '/api/admin/pcs')).json().pcs[0];
  assert.equal(after.hasCustomAgentToken, true);
  await t.app.close();
});

test('bookings: create, overlap refused, user one-PC-at-a-time, cancel', async () => {
  const { t, admin, pc } = await setup();
  const kid = await kidWithName(t);
  const start = t.clock.t + HOUR;
  const ok = await kid.req('POST', '/api/bookings', { pcId: pc.id, startsAt: start, endsAt: start + HOUR });
  assert.equal(ok.statusCode, 201, ok.body);
  const clash = await admin.req('POST', '/api/bookings', { pcId: pc.id, startsAt: start + 30 * MIN, endsAt: start + 90 * MIN });
  assert.equal(clash.statusCode, 409);
  assert.equal(clash.json().error, 'BOOKING_OVERLAP');
  const unaligned = await kid.req('POST', '/api/bookings', { pcId: pc.id, startsAt: start + 7 * MIN, endsAt: start + 67 * MIN });
  assert.equal(unaligned.json().error, 'UNALIGNED');

  const pc2 = (await admin.req('POST', '/api/admin/pcs', { slug: 'pc11', name: 'PC 2', ipAddress: '10.10.50.11', macAddress: 'AA:BB:CC:DD:EE:11' })).json().pc;
  const busy = await kid.req('POST', '/api/bookings', { pcId: pc2.id, startsAt: start, endsAt: start + HOUR });
  assert.equal(busy.json().error, 'USER_BUSY');

  const cal = (await admin.req('GET', `/api/bookings?from=${t.clock.t}&to=${t.clock.t + 24 * HOUR}`)).json();
  assert.equal(cal.bookings.length, 1);
  assert.equal(cal.bookings[0].playerName, 'Alex');

  const fleet = (await kid.req('GET', '/api/pcs')).json().pcs.find((p) => p.id === pc.id);
  assert.equal(fleet.nextBooking.playerName, 'Alex');
  assert.equal(fleet.nextAvailableAt, t.clock.t); // free now, booking is an hour away

  const del = await kid.req('DELETE', `/api/bookings/${ok.json().booking.id}`);
  assert.equal(del.json().booking.status, 'cancelled');
  await t.app.close();
});

test('session lifecycle: connect now -> config/QR -> pair -> disconnect revokes everything', async () => {
  const { t, pc } = await setup();
  const kid = await kidWithName(t);

  const res = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 });
  assert.equal(res.statusCode, 202, res.body);
  const sid = res.json().session.id;
  assert.equal(res.json().session.status, 'provisioning');
  await t.services.sessions.whenProvisioned(sid);

  const s = (await kid.req('GET', `/api/sessions/${sid}`)).json().session;
  assert.equal(s.status, 'active');
  assert.equal(s.peerIp, '10.10.50.100');
  assert.equal(s.windowsUsername, 'alex');
  assert.deepEqual([...t.opnsense.aliases.get('tcn_pc_pc10')], ['10.10.50.100']);
  assert.equal(t.opnsense.peers.size, 1);
  const peer = [...t.opnsense.peers.values()][0];
  assert.equal(peer.name, `tcnical-s${sid}-pc10`);
  assert.equal(peer.tunnelAddress, '10.10.50.100/32');
  assert.equal(t.agent.users.get('alex'), 'Alex');

  const cfg = (await kid.req('GET', `/api/sessions/${sid}/config`)).json();
  assert.equal(cfg.fileName, `alex${s.id}.conf`);
  assert.match(cfg.config, /Address = 10\.10\.50\.100\/32/);
  assert.match(cfg.config, /AllowedIPs = 0\.0\.0\.0\/0, ::\/0\n/);
  assert.match(cfg.config, /Endpoint = YOUR_WG_PUBLIC_ENDPOINT:51821/);
  assert.match(cfg.config, /PresharedKey = /);
  assert.match(cfg.qrSvg, /^<svg/);
  const dl = await kid.req('GET', `/api/sessions/${sid}/config/download`);
  assert.match(dl.headers['content-disposition'], new RegExp(`alex${s.id}\\.conf`));

  const fleet = (await kid.req('GET', '/api/pcs')).json().pcs[0];
  assert.equal(fleet.status, 'in_session');
  assert.equal(fleet.currentSession.playerName, 'Alex');

  // Someone else may not read the config.
  const admin2 = await signIn(t, 'admin@example.com');
  assert.equal((await admin2.req('GET', `/api/sessions/${sid}/config`)).statusCode, 403);

  const wrong = await kid.req('POST', `/api/sessions/${sid}/pair`, { pin: '9999' });
  assert.equal(wrong.statusCode, 400);
  assert.equal(wrong.json().error, 'PIN_REJECTED');
  // nothing from this session's device is waiting in Sunshine: clear 409, no direct fallback
  const early = await kid.req('POST', `/api/sessions/${sid}/pair`, { pin: '0000' });
  assert.equal(early.statusCode, 409);
  assert.equal(early.json().error, 'NO_PENDING_PAIRING');
  // Moonlight gave up mid-handshake: clear 409, and no direct fallback (it cannot succeed)
  const stalled = await kid.req('POST', `/api/sessions/${sid}/pair`, { pin: '0002' });
  assert.equal(stalled.statusCode, 409);
  assert.equal(stalled.json().error, 'PAIRING_TIMEOUT');
  assert.match(stalled.json().message, /select this PC again/);
  assert.equal(t.sunshine.calls.filter((c) => c.method === 'submitPin').length, 0);
  const paired = await kid.req('POST', `/api/sessions/${sid}/pair`, { pin: '1234' });
  // the agent is told which peer's pairing request belongs to this session
  const pairCalls = t.agent.calls.filter((c) => c.method === 'pairSunshine');
  assert.deepEqual(pairCalls.map((c) => c.args.peerAddress), ['10.10.50.100', '10.10.50.100', '10.10.50.100', '10.10.50.100']);
  assert.ok(pairCalls.every((c) => c.args.clientName === `tcnical-s${sid}`));
  assert.equal(paired.json().session.sunshinePaired, true);
  assert.equal(t.agent.paired.get('10.10.50.10').size, 1);

  const end = await kid.req('POST', `/api/sessions/${sid}/disconnect`);
  assert.equal(end.statusCode, 200, end.body);
  assert.equal(end.json().session.status, 'ended');
  assert.equal(end.json().session.endReason, 'user_disconnect');
  assert.equal(t.opnsense.aliases.get('tcn_pc_pc10').size, 0);
  assert.equal(t.opnsense.peers.size, 0);
  assert.deepEqual(t.opnsense.killed, ['10.10.50.100']);
  assert.equal(t.agent.paired.get('10.10.50.10').size, 0);
  assert.equal(t.agent.teardowns.length, 1);
  const row = t.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sid);
  assert.equal(row.wg_private_key_enc, null);
  assert.equal(row.wg_psk_enc, null);
  assert.equal(t.db.prepare('SELECT status FROM bookings WHERE id = ?').get(row.booking_id).status, 'completed');
  assert.equal((await kid.req('GET', `/api/sessions/${sid}/config`)).statusCode, 409);

  // Power module scheduled a graceful shutdown.
  const pending = t.db.prepare("SELECT * FROM wol_power_actions WHERE action = 'shutdown' AND status = 'pending'").all();
  assert.equal(pending.length, 1);
  // Audit trail contains each revocation step.
  const actions = t.db.prepare("SELECT action FROM audit_log WHERE target_type = 'session' AND target_id = ?").all(String(sid)).map((r) => r.action);
  for (const a of ['session.revoke.firewall', 'session.revoke.states', 'session.revoke.wireguard', 'session.revoke.sunshine', 'session.revoke.agent', 'session.ended']) {
    assert.ok(actions.includes(a), `missing audit ${a}`);
  }
  await t.app.close();
});

test('first launch: a session needs the Windows display name', async () => {
  const { t, pc } = await setup();
  const kid = await signIn(t, 'kid@example.com');
  const r = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 });
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'NEEDS_DISPLAY_NAME');
  const bad = await kid.req('PUT', '/api/me/display-name', { displayName: '<script>' });
  assert.equal(bad.statusCode, 400);
  await t.app.close();
});

test('Windows usernames match the host agent rule and never collide', async () => {
  const { t } = await setup();
  const ids = ['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com', 'e@example.com'].map((email) =>
    Number(t.db.prepare("INSERT INTO users (email, name, role, status, created_at, updated_at) VALUES (?, 'x', 'member', 'approved', 0, 0)").run(email).lastInsertRowid));
  const names = ['Alex Müller', 'alex', 'Al', 'Admin', '42 Bob'].map((n, i) => t.services.users.setDisplayName(ids[i], n).windowsUsername);
  assert.deepEqual(names, ['alex', 'alex2', 'alplayer', 'admin2', 'player']);
  for (const n of names) assert.match(n, /^[a-z][a-z0-9]{2,19}$/);
  await t.app.close();
});

test('expiry: warnings then automatic revocation by the sweep', async () => {
  const { t, pc } = await setup();
  const kid = await kidWithName(t);
  const { session } = (await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 30 })).json();
  await t.services.sessions.whenProvisioned(session.id);
  const row = t.db.prepare('SELECT ends_at FROM sessions WHERE id = ?').get(session.id);
  t.clock.t = row.ends_at - 4 * MIN;
  await t.services.sessions.sweep();
  const warn = t.db.prepare("SELECT title FROM notifications WHERE user_id = ? AND kind = 'warning'").all(kid.me.user.id);
  assert.ok(warn.some((w) => /left on Gaming PC 1/.test(w.title)));
  t.clock.t = row.ends_at + 1000;
  await t.services.sessions.sweep();
  const s = t.db.prepare('SELECT status, end_reason FROM sessions WHERE id = ?').get(session.id);
  assert.deepEqual({ ...s }, { status: 'ended', end_reason: 'expired' });
  assert.equal(t.opnsense.peers.size, 0);
  await t.app.close();
});

test('revocation retries until OPNsense recovers; IP stays reserved meanwhile', async () => {
  const { t, pc } = await setup();
  const kid = await kidWithName(t);
  const { session } = (await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 })).json();
  await t.services.sessions.whenProvisioned(session.id);
  t.opnsense.fail.aliasDelete = 1;
  t.opnsense.fail.deletePeer = 1;
  const end = await kid.req('POST', `/api/sessions/${session.id}/disconnect`);
  assert.equal(end.json().session.status, 'ending');
  const row = t.db.prepare('SELECT * FROM sessions WHERE id = ?').get(session.id);
  assert.ok(row.revoke_last_error.includes('firewall'));
  assert.ok(row.revoke_next_attempt_at > t.clock.t);
  // The PC cannot be reused while access may still exist.
  const again = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 });
  assert.equal(again.statusCode, 409);
  t.clock.advance(10 * MIN);
  await t.services.sessions.retryDue();
  const after = t.db.prepare('SELECT status FROM sessions WHERE id = ?').get(session.id);
  assert.equal(after.status, 'ended');
  assert.equal(t.opnsense.peers.size, 0);
  await t.app.close();
});

test('PC unreachable at the end: network revoked now, host clean-up forced before the next session', async () => {
  const { t, pc } = await setup();
  const kid = await kidWithName(t);
  const { session } = (await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 })).json();
  await t.services.sessions.whenProvisioned(session.id);
  await kid.req('POST', `/api/sessions/${session.id}/pair`, { pin: '1234' });
  t.agent.online.delete('10.10.50.10');
  const end = (await kid.req('POST', `/api/sessions/${session.id}/disconnect`)).json().session;
  assert.equal(end.status, 'ended');
  let row = t.db.prepare('SELECT * FROM sessions WHERE id = ?').get(session.id);
  assert.ok(row.wg_revoked_at && row.firewall_revoked_at);
  assert.equal(row.sunshine_revoked_at, null);

  // PC back online; the next session first removes the old pairing.
  t.agent.online.add('10.10.50.10');
  await t.services.pcs.recordHeartbeat(pc.id, { ok: true });
  t.clock.advance(5 * MIN);
  const next = (await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 })).json();
  await t.services.sessions.whenProvisioned(next.session.id);
  row = t.db.prepare('SELECT * FROM sessions WHERE id = ?').get(session.id);
  assert.ok(row.sunshine_revoked_at);
  assert.equal(t.agent.paired.get('10.10.50.10').size, 0);
  assert.equal(t.db.prepare('SELECT status FROM sessions WHERE id = ?').get(next.session.id).status, 'active');
  await t.app.close();
});

test('provisioning failure rolls back and gives the booking back', async () => {
  const { t, pc } = await setup();
  const kid = await kidWithName(t);
  const start = t.clock.t;
  const b = (await kid.req('POST', '/api/bookings', { pcId: pc.id, startsAt: start, endsAt: start + HOUR })).json().booking;
  t.opnsense.fail.aliasAdd = 1;
  const r = await kid.req('POST', '/api/sessions', { bookingId: b.id });
  assert.equal(r.statusCode, 202);
  await t.services.sessions.whenProvisioned(r.json().session.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
  assert.equal(t.db.prepare('SELECT status FROM bookings WHERE id = ?').get(b.id).status, 'scheduled');
  assert.equal(t.opnsense.peers.size, 0);
  const retry = await kid.req('POST', '/api/sessions', { bookingId: b.id });
  await t.services.sessions.whenProvisioned(retry.json().session.id);
  assert.equal(t.db.prepare('SELECT status FROM sessions WHERE id = ?').get(retry.json().session.id).status, 'active');
  await t.app.close();
});

test('sleeping PC is woken via OPNsense before the session is provisioned', async () => {
  const { t, pc } = await setup();
  const kid = await kidWithName(t);
  t.agent.online.delete('10.10.50.10');
  await t.services.pcs.setPowerState(pc.id, 'sleeping', 'test');
  assert.equal((await kid.req('GET', '/api/pcs')).json().pcs[0].status, 'sleeping');
  t.opnsense.onWake = () => setTimeout(() => t.agent.online.add('10.10.50.10'), 20);
  const { session } = (await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 })).json();
  await t.services.sessions.whenProvisioned(session.id);
  assert.deepEqual(t.opnsense.wakes, [{ iface: 'opt2', mac: 'AA:BB:CC:DD:EE:10' }]);
  assert.equal(t.db.prepare('SELECT status FROM sessions WHERE id = ?').get(session.id).status, 'active');
  await t.app.close();
});

test('wake that never answers fails the session cleanly', async () => {
  const { t, pc } = await setup();
  const kid = await kidWithName(t);
  t.agent.online.delete('10.10.50.10');
  await t.services.pcs.setPowerState(pc.id, 'sleeping', 'test');
  const { session } = (await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 })).json();
  await t.services.sessions.whenProvisioned(session.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
  const note = t.db.prepare("SELECT body FROM notifications WHERE kind = 'error' ORDER BY id DESC").get();
  assert.match(note.body, /did not wake up/);
  await t.app.close();
});

test('orphan scan removes peers and alias entries without a live session', async () => {
  const { t } = await setup();
  await t.opnsense.addPeer({ name: 'tcnical-s999-pc10', publicKey: 'k', address: '10.10.50.180' });
  await t.opnsense.addPeer({ name: 'someone-else', publicKey: 'k2', address: '10.0.0.2' });
  await t.opnsense.aliasAdd('tcn_pc_pc10', '10.10.50.180');
  const removed = await t.services.sessions.orphanScan();
  assert.deepEqual(removed, { peers: 1, aliasEntries: 1 });
  assert.equal(t.opnsense.peers.size, 1);
  await t.app.close();
});

test('admin console: overview KPIs, audit, plugins toggle, jobs', async () => {
  const { t, admin } = await setup();
  const o = (await admin.req('GET', '/api/admin/overview')).json();
  assert.equal(o.kpis.totalPcs, 1);
  assert.equal(o.kpis.onlinePcs, 1);
  const audit = (await admin.req('GET', '/api/admin/audit?action=pc.')).json().entries;
  assert.ok(audit.some((e) => e.action === 'pc.created'));
  const plugins = (await admin.req('GET', '/api/admin/plugins')).json().plugins;
  assert.deepEqual(plugins.map((p) => [p.id, p.state]), [['wol-power', 'active'], ['playtime-quota', 'active'], ['device-profiles', 'active']]);
  const manifest = (await admin.req('GET', '/api/plugins/manifest')).json().plugins;
  assert.ok(manifest.find((p) => p.id === 'wol-power').adminTabs.length);
  await admin.req('POST', '/api/admin/plugins/wol-power/disable');
  const off = await admin.req('POST', '/api/plugins/wol-power/pcs/1/wake');
  assert.equal(off.statusCode, 404);
  await admin.req('POST', '/api/admin/plugins/wol-power/enable');
  const on = await admin.req('POST', '/api/plugins/wol-power/pcs/1/wake');
  assert.equal(on.statusCode, 200, on.body);
  const jobs = (await admin.req('GET', '/api/admin/jobs')).json().jobs.map((j) => j.key);
  assert.ok(jobs.includes('core:session-sweep'));
  const kid = await kidWithName(t);
  assert.equal((await kid.req('GET', '/api/admin/overview')).statusCode, 403);
  await t.app.close();
});

test('connect now during the users own scheduled booking starts that booking', async () => {
  const { t, pc } = await setup();
  const kid = await kidWithName(t);
  const start = t.clock.t + HOUR;
  const b = (await kid.req('POST', '/api/bookings', { pcId: pc.id, startsAt: start, endsAt: start + 2 * HOUR })).json().booking;

  t.clock.t = start - 10 * MIN; // too early: falls back to an instant booking, which is clipped and refused
  const early = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 });
  assert.equal(early.statusCode, 409, early.body);

  t.clock.t = start + 5 * MIN; // booking time has started
  const res = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 });
  assert.equal(res.statusCode, 202, res.body);
  assert.equal(res.json().booking.id, b.id);
  const sid = res.json().session.id;
  await t.services.sessions.whenProvisioned(sid);
  assert.equal((await kid.req('GET', `/api/sessions/${sid}`)).json().session.status, 'active');
  const after = (await kid.req('GET', `/api/bookings?mine=1&include=all&from=${start - HOUR}&to=${start + 3 * HOUR}`)).json().bookings;
  assert.equal(after.length, 1); // no extra instant booking
  assert.equal(after[0].status, 'active');
  await t.app.close();
});
