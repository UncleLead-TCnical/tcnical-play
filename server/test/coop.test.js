/**
 * Co-op / shared sessions: permission gating, invite/request flows, scoped
 * network + Sunshine access for guests, owner revocation, session teardown.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp, signIn } from './fakes.js';
import { validEnv } from './helpers.js';
import { loadConfig } from '../src/core/config.js';

const ON = { WG_PERSISTENT_PROFILES: 'true', COOP_ENABLED: 'true' };
const READY = { ok: true, sunshine: { running: true, maxClients: 2 }, capabilities: ['input-profile', 'tablet-mode', 'coop'] };

async function setup({ env = ON, health = READY } = {}) {
  const t = await buildTestApp({ env });
  const admin = await signIn(t, 'admin@example.com', { name: 'Admin' });
  const res = await admin.req('POST', '/api/admin/pcs', { slug: 'pc10', name: 'Gaming PC 1', ipAddress: '10.10.50.10', macAddress: 'aa-bb-cc-dd-ee-10' });
  assert.equal(res.statusCode, 201, res.body);
  const pc = res.json().pc;
  t.agent.online.add('10.10.50.10');
  await t.services.pcs.recordHeartbeat(pc.id, health);
  const owner = await signIn(t, 'kid@example.com', { name: 'Alex Kid' });
  await owner.req('PUT', '/api/me/display-name', { displayName: 'Alex' });
  const friend = await member(t, admin, 'friend@example.com', 'Sam');
  const other = await member(t, admin, 'other@example.com', 'Robin');
  const start = await owner.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 });
  assert.equal(start.statusCode, 202, start.body);
  const sid = start.json().session.id;
  await t.services.sessions.whenProvisioned(sid);
  assert.equal((await owner.req('POST', `/api/sessions/${sid}/pair`, { pin: '1234' })).statusCode, 200);
  return { t, admin, pc, owner, friend, other, sid };
}

async function member(t, admin, email, displayName) {
  const c = await signIn(t, email, { name: displayName });
  const me = (await c.req('GET', '/api/me')).json().user;
  assert.equal((await admin.req('PATCH', `/api/admin/users/${me.id}`, { status: 'approved' })).statusCode, 200);
  await c.req('PUT', '/api/me/display-name', { displayName });
  c.id = me.id;
  return c;
}

const alias = (t) => [...(t.opnsense.aliases.get('tcn_pc_pc10') ?? [])].sort();
const ownerIp = '10.10.50.100';
const pairedNames = (t) => [...(t.agent.paired.get('10.10.50.10') ?? new Map()).values()].sort();

async function inviteAndAccept(ctx, who = ctx.friend) {
  const inv = await ctx.owner.req('POST', `/api/sessions/${ctx.sid}/coop/invites`, { userId: who.id, purpose: 'gaming' });
  assert.equal(inv.statusCode, 201, inv.body);
  const pid = inv.json().participant.id;
  const acc = await who.req('POST', `/api/coop/${pid}/accept`);
  return { pid, acc };
}

test('off by default: no co-op routes, fleet not ready; config demands persistent profiles', async () => {
  const t = await buildTestApp({ env: {} });
  const u = await signIn(t, 'kid@example.com', { name: 'Alex' });
  assert.deepEqual((await u.req('GET', '/api/me')).json().app.coop, { enabled: false, maxParticipants: 1 });
  assert.equal((await u.req('GET', '/api/coop')).json().enabled, false);
  await t.app.close();
  assert.throws(() => loadConfig({ env: validEnv({ COOP_ENABLED: 'true' }) }), /needs WG_PERSISTENT_PROFILES=true/);
});

test('invite: nothing is granted until the guest accepts; then scoped access and their own pairing', async () => {
  const ctx = await setup();
  const { t, owner, friend, other, sid, pc } = ctx;
  assert.equal((await owner.req('GET', '/api/pcs')).json().pcs[0].coopReady, true);
  const cands = (await owner.req('GET', `/api/sessions/${sid}/coop/candidates`)).json().users;
  assert.deepEqual(cands.map((u) => u.name).sort(), ['Admin', 'Robin', 'Sam']);
  assert.ok(cands.every((u) => !('email' in u)), 'display names only');

  const inv = await owner.req('POST', `/api/sessions/${sid}/coop/invites`, { userId: friend.id, purpose: 'work' });
  assert.equal(inv.statusCode, 201, inv.body);
  const pid = inv.json().participant.id;
  assert.equal(inv.json().participant.status, 'pending');
  assert.deepEqual(alias(t), [ownerIp], 'pending invite grants nothing');

  // Before accepting: no PC address, no pairing.
  const view = (await friend.req('GET', `/api/coop/${pid}`)).json().participant;
  assert.equal(view.pc.ipAddress, undefined);
  assert.equal((await friend.req('POST', `/api/coop/${pid}/pair`, { pin: '1234' })).statusCode, 403);
  // Nobody else can accept it, look at it, or manage the session's co-op.
  assert.equal((await other.req('POST', `/api/coop/${pid}/accept`)).statusCode, 403);
  assert.equal((await other.req('GET', `/api/coop/${pid}`)).statusCode, 403);
  assert.equal((await other.req('GET', `/api/sessions/${sid}/coop`)).statusCode, 403);
  assert.equal((await owner.req('POST', `/api/coop/${pid}/accept`)).statusCode, 403, 'owner cannot accept on the guest\'s behalf');

  const acc = await friend.req('POST', `/api/coop/${pid}/accept`);
  assert.equal(acc.statusCode, 200, acc.body);
  const p = acc.json().participant;
  assert.equal(p.status, 'approved');
  assert.equal(p.pc.ipAddress, '10.10.50.10');
  assert.notEqual(p.peerIp, ownerIp);
  assert.deepEqual(alias(t), [ownerIp, p.peerIp].sort(), 'guest address added to this PC only');

  const paired = await friend.req('POST', `/api/coop/${pid}/pair`, { pin: '1234' });
  assert.equal(paired.statusCode, 200, paired.body);
  assert.equal(paired.json().participant.paired, true);
  const pairCall = t.agent.calls.filter((c) => c.method === 'pairSunshine').at(-1).args;
  assert.equal(pairCall.peerAddress, p.peerIp, 'only a Moonlight request from the guest\'s own address');
  assert.equal(pairCall.clientName, `tcnical-s${sid}c${pid}`);
  assert.deepEqual(pairedNames(t), [`tcnical-s${sid}`, `tcnical-s${sid}c${pid}`].sort());

  const status = (await owner.req('GET', `/api/sessions/${sid}/coop`)).json();
  assert.equal(status.available, true);
  assert.equal(status.participants[0].guest.name, 'Sam');
  assert.equal(status.participants[0].peerIp, undefined, 'owner does not see the guest\'s address');
  await t.app.close();
  void pc;
});

test('owner revocation is immediate and leaves the owner\'s stream alone', async () => {
  const ctx = await setup();
  const { t, owner, friend, sid } = ctx;
  const { pid, acc } = await inviteAndAccept(ctx);
  const guestIp = acc.json().participant.peerIp;
  await friend.req('POST', `/api/coop/${pid}/pair`, { pin: '1234' });

  assert.equal((await friend.req('POST', `/api/coop/${pid}/decline`)).statusCode, 409, 'approved: decline is not revoke');
  const res = await owner.req('POST', `/api/coop/${pid}/revoke`);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().participant.status, 'ended');
  assert.equal(res.json().participant.endReason, 'revoked');
  assert.deepEqual(alias(t), [ownerIp]);
  assert.ok(t.opnsense.killed.includes(guestIp));
  assert.ok(!t.opnsense.killed.includes(ownerIp), 'owner states untouched');
  const unpair = t.agent.calls.filter((c) => c.method === 'unpairSunshine').at(-1).args;
  assert.equal(unpair.mode, 'client', 'single-client unpair, no stale sweep');
  assert.deepEqual(pairedNames(t), [`tcnical-s${sid}`], 'owner client still paired');
  assert.equal(t.db.prepare('SELECT status FROM sessions WHERE id = ?').get(sid).status, 'active');
  assert.ok(t.db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND title = 'Co-op access ended'").get(friend.id));
  assert.equal((await friend.req('POST', `/api/coop/${pid}/pair`, { pin: '1234' })).statusCode, 403, 'no pairing after revocation');
  await t.app.close();
});

test('request: only the owner approves; decline and cancel', async () => {
  const ctx = await setup();
  const { t, admin, owner, friend, other, sid } = ctx;
  const req = await friend.req('POST', `/api/sessions/${sid}/coop/requests`, { purpose: 'gaming', message: 'player 2?' });
  assert.equal(req.statusCode, 201, req.body);
  const pid = req.json().participant.id;
  assert.equal((await friend.req('POST', `/api/sessions/${sid}/coop/requests`, {})).json().error, 'COOP_ALREADY_OPEN');
  assert.equal((await friend.req('POST', `/api/coop/${pid}/accept`)).statusCode, 403, 'cannot approve own request');
  assert.equal((await admin.req('POST', `/api/coop/${pid}/accept`)).statusCode, 403, 'admin does not approve for the owner');
  assert.ok(t.db.prepare("SELECT 1 FROM notifications WHERE user_id = (SELECT user_id FROM sessions WHERE id = ?) AND title LIKE '%asks to join%'").get(sid));
  const ok = await owner.req('POST', `/api/coop/${pid}/accept`);
  assert.equal(ok.json().participant.status, 'approved');

  const r2 = (await other.req('POST', `/api/sessions/${sid}/coop/requests`, {})).json().participant.id;
  const dec = await owner.req('POST', `/api/coop/${r2}/decline`);
  assert.equal(dec.json().participant.endReason, 'declined');
  const r3 = (await other.req('POST', `/api/sessions/${sid}/coop/requests`, {})).json().participant.id;
  assert.equal((await other.req('POST', `/api/coop/${r3}/decline`)).json().participant.endReason, 'cancelled');
  assert.equal((await owner.req('POST', `/api/sessions/${sid}/coop/requests`, {})).json().error, 'SELF_REQUEST');
  await t.app.close();
});

test('session end removes every guest and closes open invitations', async () => {
  const ctx = await setup({ env: { ...ON, COOP_MAX_PARTICIPANTS: '2' }, health: { ...READY, sunshine: { running: true, maxClients: 3 } } });
  const { t, owner, other, sid } = ctx;
  const { pid } = await inviteAndAccept(ctx);
  const pending = (await owner.req('POST', `/api/sessions/${sid}/coop/invites`, { userId: other.id })).json().participant.id;
  assert.equal(alias(t).length, 2);
  assert.equal((await owner.req('POST', `/api/sessions/${sid}/disconnect`)).statusCode, 200);
  const rows = t.db.prepare('SELECT id, status, end_reason FROM session_participants ORDER BY id').all();
  assert.deepEqual(rows.map((r) => [r.id, r.status, r.end_reason]), [[pid, 'ended', 'session_ended'], [pending, 'ended', 'session_ended']]);
  assert.deepEqual(alias(t), []);
  await t.app.close();
});

test('host readiness: agent 1.3 and Sunshine channels >= 2, capacity, view-only', async () => {
  const old = await setup({ health: { ok: true, sunshine: { running: true }, capabilities: ['input-profile'] } });
  const c1 = (await old.owner.req('GET', `/api/sessions/${old.sid}/coop`)).json();
  assert.deepEqual([c1.available, c1.reason], [false, 'AGENT_TOO_OLD']);
  assert.equal((await old.friend.req('POST', `/api/sessions/${old.sid}/coop/requests`, {})).json().error, 'COOP_AGENT_TOO_OLD');
  assert.equal((await old.owner.req('GET', '/api/pcs')).json().pcs[0].coopReady, false);
  await old.t.app.close();

  const single = await setup({ health: { ...READY, sunshine: { running: true, maxClients: 1 } } });
  assert.equal((await single.owner.req('POST', `/api/sessions/${single.sid}/coop/invites`, { userId: single.friend.id })).json().error, 'COOP_HOST_SINGLE_CLIENT');
  await single.t.app.close();

  const ctx = await setup();
  assert.equal((await ctx.owner.req('POST', `/api/sessions/${ctx.sid}/coop/invites`, { userId: ctx.friend.id, scope: 'view_only' })).json().error, 'COOP_SCOPE_UNSUPPORTED');
  await inviteAndAccept(ctx);
  const second = (await ctx.owner.req('POST', `/api/sessions/${ctx.sid}/coop/invites`, { userId: ctx.other.id })).json().participant.id;
  assert.equal((await ctx.other.req('POST', `/api/coop/${second}/accept`)).json().error, 'COOP_FULL');
  await ctx.t.app.close();

  const perms = await setup({ health: { ...READY, capabilities: [...READY.capabilities, 'sunshine-client-permissions'] } });
  assert.equal((await perms.owner.req('POST', `/api/sessions/${perms.sid}/coop/invites`, { userId: perms.friend.id, scope: 'view_only' })).statusCode, 201);
  await perms.t.app.close();
});

test('disabling the guest account or revoking their VPN ends their co-op access', async () => {
  const ctx = await setup();
  const { t, admin, friend } = ctx;
  const { pid } = await inviteAndAccept(ctx);
  assert.equal((await admin.req('PATCH', `/api/admin/users/${friend.id}`, { status: 'disabled' })).statusCode, 200);
  const row = t.db.prepare('SELECT status, end_reason FROM session_participants WHERE id = ?').get(pid);
  assert.deepEqual([row.status, row.end_reason], ['ended', 'user_disabled']);
  assert.deepEqual(alias(t), [ownerIp]);
  await t.app.close();

  const c2 = await setup();
  const { pid: p2 } = await inviteAndAccept(c2);
  assert.equal((await c2.admin.req('POST', `/api/admin/users/${c2.friend.id}/vpn/revoke`)).statusCode, 200);
  assert.equal(c2.t.db.prepare('SELECT end_reason FROM session_participants WHERE id = ?').get(p2).end_reason, 'vpn_revoked');
  assert.equal(c2.t.db.prepare('SELECT status FROM sessions WHERE id = ?').get(c2.sid).status, 'active', 'owner session unaffected');
  await c2.t.app.close();
});

test('orphan scan keeps approved guests; failed revocation is retried', async () => {
  const ctx = await setup();
  const { t, owner } = ctx;
  const { pid, acc } = await inviteAndAccept(ctx);
  const removed = await t.services.sessions.orphanScan();
  assert.equal(removed.aliasEntries, 0);
  assert.ok(alias(t).includes(acc.json().participant.peerIp));

  t.opnsense.fail.aliasDelete = 1;
  const res = await owner.req('POST', `/api/coop/${pid}/revoke`);
  assert.equal(res.json().participant.status, 'revoking');
  t.db.prepare('UPDATE session_participants SET revoke_next_attempt_at = 0 WHERE id = ?').run(pid);
  assert.equal(await t.services.coop.retryDue(), 1);
  assert.equal(t.db.prepare('SELECT status FROM session_participants WHERE id = ?').get(pid).status, 'ended');
  assert.deepEqual(alias(t), [ownerIp]);
  await t.app.close();
});

test('the guest leaves on their own', async () => {
  const ctx = await setup();
  const { t, friend, owner, sid } = ctx;
  const { pid } = await inviteAndAccept(ctx);
  const res = await friend.req('POST', `/api/coop/${pid}/revoke`);
  assert.equal(res.json().participant.endReason, 'left');
  assert.deepEqual(alias(t), [ownerIp]);
  assert.ok(t.db.prepare("SELECT 1 FROM notifications WHERE user_id = (SELECT user_id FROM sessions WHERE id = ?) AND title LIKE '%left your session%'").get(sid));
  const mine = (await friend.req('GET', '/api/coop')).json();
  assert.equal(mine.items[0].status, 'ended');
  void owner;
  await t.app.close();
});
