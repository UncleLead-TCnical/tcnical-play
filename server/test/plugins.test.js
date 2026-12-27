import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp, signIn } from './fakes.js';
import { buildMagicPacket } from '../src/plugins/wol-power/lib/magicPacket.js';
import { configSchema as wolSchema } from '../src/plugins/wol-power/index.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

async function setup(opts) {
  const t = await buildTestApp(opts);
  const admin = await signIn(t, 'admin@example.com', { name: 'Admin' });
  const pc = (await admin.req('POST', '/api/admin/pcs', { slug: 'pc10', name: 'Gaming PC 1', ipAddress: '10.10.50.10', macAddress: 'AA:BB:CC:DD:EE:10' })).json().pc;
  t.agent.online.add('10.10.50.10');
  await t.services.pcs.recordHeartbeat(pc.id, { ok: true });
  const kid = await signIn(t, 'kid@example.com', { name: 'Alex' });
  await kid.req('PUT', '/api/me/display-name', { displayName: 'Alex' });
  return { t, admin, kid, pc };
}

test('magic packet layout', () => {
  const p = buildMagicPacket('aa:bb:cc:dd:ee:ff');
  assert.equal(p.length, 102);
  assert.ok(p.subarray(0, 6).every((b) => b === 0xff));
  assert.equal(p.subarray(6, 12).toString('hex'), 'aabbccddeeff');
  assert.equal(p.subarray(96, 102).toString('hex'), 'aabbccddeeff');
});

test('wol config requires an OPNsense interface for method=opnsense', () => {
  assert.equal(wolSchema.safeParse({ WOL_METHOD: 'opnsense' }).success, false);
  assert.equal(wolSchema.safeParse({ WOL_METHOD: 'opnsense', OPNSENSE_WOL_INTERFACE: 'YOUR_OPNSENSE_VLAN50_INTERFACE' }).success, false);
  assert.equal(wolSchema.safeParse({ WOL_METHOD: 'udp' }).success, true);
  assert.equal(wolSchema.parse({ WOL_METHOD: 'opnsense', OPNSENSE_WOL_INTERFACE: 'opt2' }).WAKE_LEAD_MINUTES, 3);
});

test('power: graceful shutdown after the session, cancelled when a booking is near', async () => {
  const { t, kid, pc } = await setup();
  const { session } = (await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 30 })).json();
  await t.services.sessions.whenProvisioned(session.id);
  await kid.req('POST', `/api/sessions/${session.id}/disconnect`);
  const power = t.registry.getService('power');

  // not due yet
  await power.processQueue();
  assert.equal(t.agent.shutdowns.length, 0);
  // due: shuts down and marks the PC sleeping
  t.clock.advance(11 * MIN);
  await power.processQueue();
  assert.deepEqual(t.agent.shutdowns, ['10.10.50.10']);
  assert.equal((await kid.req('GET', '/api/pcs')).json().pcs[0].status, 'sleeping');

  // second round: a booking right after the delay keeps the PC on
  t.agent.online.add('10.10.50.10');
  await t.services.pcs.recordHeartbeat(pc.id, { ok: true });
  const s2 = (await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 30 })).json().session;
  await t.services.sessions.whenProvisioned(s2.id);
  await kid.req('POST', `/api/sessions/${s2.id}/disconnect`);
  const slot = 30 * MIN;
  const next = Math.ceil((t.clock.t + 10 * MIN) / slot) * slot;
  const b = await kid.req('POST', '/api/bookings', { pcId: pc.id, startsAt: next, endsAt: next + HOUR });
  assert.equal(b.statusCode, 201, b.body);
  t.clock.advance(11 * MIN);
  await power.processQueue();
  assert.equal(t.agent.shutdowns.length, 1);
  await t.app.close();
});

test('power: upcoming booking wakes a sleeping PC ahead of time', async () => {
  const { t, kid, pc } = await setup();
  t.agent.online.delete('10.10.50.10');
  await t.services.pcs.setPowerState(pc.id, 'sleeping', 'test');
  const start = Math.ceil((t.clock.t + HOUR) / (30 * MIN)) * 30 * MIN;
  await kid.req('POST', '/api/bookings', { pcId: pc.id, startsAt: start, endsAt: start + HOUR });
  await t.services.bookings.fireUpcoming();
  assert.equal(t.opnsense.wakes.length, 0);
  t.clock.t = start - 2 * MIN;
  await t.services.bookings.fireUpcoming();
  assert.equal(t.opnsense.wakes.length, 1);
  await t.services.bookings.fireUpcoming();
  assert.equal(t.opnsense.wakes.length, 1, 'fires once per booking');
  await t.app.close();
});

test('power routes: members may wake only free or own PCs; admin shutdown refuses a live session', async () => {
  const { t, admin, kid, pc } = await setup();
  const wake = await kid.req('POST', `/api/plugins/wol-power/pcs/${pc.id}/wake`);
  assert.equal(wake.statusCode, 200, wake.body);
  const { session } = (await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 30 })).json();
  await t.services.sessions.whenProvisioned(session.id);
  const sd = await admin.req('POST', `/api/plugins/wol-power/pcs/${pc.id}/shutdown`, {});
  assert.equal(sd.statusCode, 409);
  const actions = (await admin.req('GET', '/api/plugins/wol-power/actions')).json().actions;
  assert.equal(actions[0].action, 'wake');
  assert.equal((await kid.req('GET', '/api/plugins/wol-power/actions')).statusCode, 403);
  await t.app.close();
});

test('quota: booking veto, session start veto, cut-off with reason "quota"', async () => {
  const { t, admin, kid, pc } = await setup({ pluginEnv: { PLUGIN_PLAYTIME_QUOTA_DEFAULT_DAILY_MINUTES: '60', PLUGIN_PLAYTIME_QUOTA_DEFAULT_WEEKLY_MINUTES: '' } });
  const slot = 30 * MIN;
  const start = Math.ceil((t.clock.t + HOUR) / slot) * slot;
  const tooLong = await kid.req('POST', '/api/bookings', { pcId: pc.id, startsAt: start, endsAt: start + 90 * MIN });
  assert.equal(tooLong.statusCode, 409);
  assert.equal(tooLong.json().error, 'QUOTA_DAILY');
  assert.equal(tooLong.json().plugin, 'playtime-quota');

  // 60-minute session with 60 minutes quota; play 40, then a new 60-minute session is cut to 20.
  const s1 = (await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 })).json().session;
  await t.services.sessions.whenProvisioned(s1.id);
  t.clock.advance(40 * MIN);
  await kid.req('POST', `/api/sessions/${s1.id}/disconnect`);
  const me = (await kid.req('GET', '/api/plugins/playtime-quota/me')).json();
  assert.equal(me.usage.dailyUsedSeconds, 40 * 60);
  assert.equal(me.usage.remainingSeconds, 20 * 60);
  assert.ok(me.history.some((h) => h.seconds === 2400));

  const s2r = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 30 });
  assert.equal(s2r.statusCode, 202, s2r.body);
  const s2 = s2r.json().session;
  await t.services.sessions.whenProvisioned(s2.id);
  let row = t.db.prepare('SELECT * FROM sessions WHERE id = ?').get(s2.id);
  assert.equal(row.ends_at_source, 'quota');
  assert.equal(row.ends_at, t.clock.t + 20 * MIN);

  // quota warning job
  t.clock.advance(16 * MIN);
  await t.registry.scheduler.runNow('playtime-quota:enforce');
  const warn = t.db.prepare("SELECT title FROM notifications WHERE source = 'playtime-quota'").all();
  assert.ok(warn.some((w) => /Playtime limit in 4 minutes/.test(w.title)), JSON.stringify(warn));

  t.clock.advance(5 * MIN);
  await t.services.sessions.sweep();
  row = t.db.prepare('SELECT status, end_reason FROM sessions WHERE id = ?').get(s2.id);
  assert.deepEqual({ ...row }, { status: 'ended', end_reason: 'quota' });

  // nothing left today
  const s3 = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 30 });
  assert.equal(s3.statusCode, 409);
  assert.equal(s3.json().error, 'QUOTA_EXHAUSTED');
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM bookings WHERE status = 'scheduled'").get().n, 0, 'instant booking rolled back');

  // admin grants a bonus -> can play again
  const bonus = await admin.req('POST', '/api/plugins/playtime-quota/bonuses', { userId: kid.me.user.id, extraMinutes: 30, reason: 'Birthday' });
  assert.equal(bonus.statusCode, 200, bonus.body);
  const s4 = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 30 });
  assert.equal(s4.statusCode, 202, s4.body);
  await t.app.close();
});

test('quota: admin policies, exemption, stats and rollup', async () => {
  const { t, admin, kid, pc } = await setup();
  const put = await admin.req('PUT', `/api/plugins/playtime-quota/policies/${kid.me.user.id}`, { dailyMinutes: 30, weeklyMinutes: null });
  assert.equal(put.json().dailyMinutes, 30);
  assert.equal(put.json().custom, true);
  const s = (await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 })).json().session;
  await t.services.sessions.whenProvisioned(s.id);
  assert.equal(t.db.prepare('SELECT ends_at_source FROM sessions WHERE id = ?').get(s.id).ends_at_source, 'quota');
  t.clock.advance(10 * MIN);
  await t.registry.scheduler.runNow('playtime-quota:rollup');
  const daily = t.db.prepare('SELECT seconds, sessions FROM playtime_quota_daily').get();
  assert.deepEqual({ ...daily }, { seconds: 600, sessions: 1 });
  const stats = (await admin.req('GET', '/api/plugins/playtime-quota/stats?days=7')).json();
  assert.equal(stats.totalSeconds, 600);
  assert.equal(stats.pcs[0].seconds, 600);
  const ov = (await admin.req('GET', '/api/admin/overview')).json();
  assert.equal(ov.kpis.weeklyPlaytimeSeconds, 600);
  // admins are exempt by default
  const adminUsage = (await admin.req('GET', '/api/plugins/playtime-quota/me')).json().usage;
  assert.equal(adminUsage.exempt, true);
  assert.equal(adminUsage.remainingSeconds, null);
  const reset = await admin.req('DELETE', `/api/plugins/playtime-quota/policies/${kid.me.user.id}`);
  assert.equal(reset.json().custom, false);
  await t.app.close();
});

test('add time: moves session and booking, restarts warnings, respects limits, bookings and roles', async () => {
  const { t, admin, kid, pc } = await setup({
    env: { BOOKING_MAX_MINUTES: '240' },
    pluginEnv: { PLUGIN_PLAYTIME_QUOTA_DEFAULT_DAILY_MINUTES: '', PLUGIN_PLAYTIME_QUOTA_DEFAULT_WEEKLY_MINUTES: '' },
  });
  const slot = 30 * MIN;
  t.clock.advance(Math.ceil(t.clock.t / slot) * slot - t.clock.t); // start on the slot grid
  const { session } = (await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 })).json();
  await t.services.sessions.whenProvisioned(session.id);
  const url = `/api/sessions/${session.id}/extend`;
  const end = session.endsAt;
  const peers = t.opnsense.peers.size;

  t.clock.advance(end - t.clock.t - 4 * MIN);
  await t.services.sessions.sweep();
  assert.equal(t.db.prepare('SELECT last_warning_minutes AS m FROM sessions WHERE id = ?').get(session.id).m, 5);

  const ok = await kid.req('POST', url, { minutes: 60 });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().session.endsAt, end + HOUR);
  const row = t.db.prepare('SELECT s.ends_at, s.last_warning_minutes, b.ends_at AS b FROM sessions s JOIN bookings b ON b.id = s.booking_id WHERE s.id = ?').get(session.id);
  assert.deepEqual({ ...row }, { ends_at: end + HOUR, last_warning_minutes: null, b: end + HOUR });

  // survives the old end, same peer
  t.clock.advance(10 * MIN);
  await t.services.sessions.sweep();
  assert.equal(t.services.sessions.get(session.id).status, 'active');
  assert.equal(t.opnsense.peers.size, peers);

  // bad steps, strangers, too long
  assert.equal((await kid.req('POST', url, { minutes: 20 })).statusCode, 400);
  const other = await signIn(t, 'other@example.com', { name: 'Other' });
  assert.equal((await other.req('POST', url, { minutes: 30 })).statusCode, 403);
  const long = await kid.req('POST', url, { minutes: 240 });
  assert.equal(long.json().error, 'TOO_LONG');

  // the next booking is the wall
  const at = end + HOUR + slot;
  const b = await admin.req('POST', '/api/bookings', { pcId: pc.id, startsAt: at, endsAt: at + HOUR });
  assert.equal(b.statusCode, 201, b.body);
  assert.equal((await kid.req('GET', `/api/sessions/${session.id}`)).json().session.maxEndsAt, at);
  const wall = await kid.req('POST', url, { minutes: 60 });
  assert.equal(wall.statusCode, 409);
  assert.equal(wall.json().error, 'BOOKING_OVERLAP');
  assert.equal((await kid.req('POST', url, { minutes: 30 })).statusCode, 200);

  // a member cannot undo an admin's earlier end; an ended session cannot be extended
  await t.services.sessions.shortenSession(session.id, t.clock.t + 20 * MIN);
  assert.equal((await kid.req('POST', url, { minutes: 30 })).statusCode, 403);
  await kid.req('POST', `/api/sessions/${session.id}/disconnect`);
  assert.equal((await kid.req('POST', url, { minutes: 30 })).json().error, 'SESSION_NOT_ACTIVE');
  await t.app.close();
});

test('add time: playtime quota still applies, a bonus makes room', async () => {
  const { t, admin, kid, pc } = await setup({ pluginEnv: { PLUGIN_PLAYTIME_QUOTA_DEFAULT_DAILY_MINUTES: '60', PLUGIN_PLAYTIME_QUOTA_DEFAULT_WEEKLY_MINUTES: '' } });
  const { session } = (await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 })).json();
  await t.services.sessions.whenProvisioned(session.id);
  const url = `/api/sessions/${session.id}/extend`;
  const no = await kid.req('POST', url, { minutes: 30 });
  assert.equal(no.statusCode, 409);
  assert.equal(no.json().error, 'QUOTA_EXCEEDED');
  await admin.req('POST', '/api/plugins/playtime-quota/bonuses', { userId: kid.me.user.id, extraMinutes: 60 });
  const yes = await kid.req('POST', url, { minutes: 30 });
  assert.equal(yes.statusCode, 200, yes.body);
  await t.registry.scheduler.runNow('playtime-quota:enforce');
  assert.equal(t.services.sessions.get(session.id).ends_at, yes.json().session.endsAt);
  await t.app.close();
});

test('connect now during your own booking starts that booking', async () => {
  const { t, kid, pc } = await setup();
  const slot = 30 * MIN;
  const at = Math.ceil((t.clock.t + MIN) / slot) * slot;
  const b = await kid.req('POST', '/api/bookings', { pcId: pc.id, startsAt: at, endsAt: at + HOUR });
  assert.equal(b.statusCode, 201, b.body);
  t.clock.advance(at + MIN - t.clock.t);
  const r = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 30 });
  assert.equal(r.statusCode, 202, r.body);
  assert.equal(r.json().session.bookingId, b.json().booking.id);
  assert.equal(r.json().session.endsAt, at + HOUR);
  await t.app.close();
});
