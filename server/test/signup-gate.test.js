/**
 * Sign-up gate: who is approved automatically on first Google sign-in.
 *
 * Only BOOTSTRAP_ADMIN_EMAILS, an admin-managed allowlist row, or an
 * ALLOWLIST_EMAILS entry (with AUTO_APPROVE_ALLOWLIST=true) approves an
 * account. Everything else - including an empty or unset allowlist - fails
 * closed: the account waits as 'pending' or, with ALLOW_PENDING_SIGNUPS=false,
 * is refused.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp, signIn } from './fakes.js';
import { loadConfig, ConfigError } from '../src/core/config.js';
import { validEnv } from './helpers.js';

function auditFor(t, action, email) {
  return t.db
    .prepare('SELECT details FROM audit_log WHERE action = ? ORDER BY id')
    .all(action)
    .map((r) => JSON.parse(r.details))
    .filter((d) => d.email === email);
}

test('email in ALLOWLIST_EMAILS is approved and the audit says why', async () => {
  const t = await buildTestApp();
  const kid = await signIn(t, 'kid@example.com');
  assert.equal(kid.me.user.status, 'approved');
  assert.equal(kid.me.user.role, 'member');
  assert.deepEqual(auditFor(t, 'user.created', 'kid@example.com').map((d) => d.approvedVia), ['env_allowlist']);
  await t.app.close();
});

test('email NOT on any allowlist waits as pending and gets no access', async () => {
  const t = await buildTestApp();
  const s = await signIn(t, 'stranger@example.com');
  assert.equal(s.callback.headers.location, '/pending');
  assert.equal(s.me.user.status, 'pending');
  assert.equal(s.me.pendingApproval, true);
  assert.equal((await s.req('GET', '/api/pcs')).statusCode, 403);
  const [created] = auditFor(t, 'user.created', 'stranger@example.com');
  assert.equal(created.status, 'pending');
  assert.equal(created.approvedVia, null);
  // signing in again does not approve it either
  const again = await signIn(t, 'stranger@example.com');
  assert.equal(again.me.user.status, 'pending');
  await t.app.close();
});

test('near misses of an allowlisted address are not approved', async () => {
  const t = await buildTestApp({ env: { ALLOWLIST_EMAILS: 'kid@example.com' } });
  for (const email of ['kid@example.co', 'kid@example.com.evil.test', 'xkid@example.com', 'kid+1@example.com']) {
    const u = await signIn(t, email);
    assert.equal(u.me.user.status, 'pending', email);
  }
  await t.app.close();
});

test('allowlist matching ignores case and surrounding whitespace only', async () => {
  const t = await buildTestApp({ env: { ALLOWLIST_EMAILS: '  Kid@Example.COM , ' } });
  assert.deepEqual(t.config.derived.allowlistEmails, ['kid@example.com']);
  const kid = await signIn(t, 'KID@example.com');
  assert.equal(kid.me.user.status, 'approved');
  await t.app.close();
});

for (const [label, value] of [['empty', ''], ['unset', undefined], ['only commas and spaces', ' , ,']]) {
  test(`${label} ALLOWLIST_EMAILS fails closed: strangers stay pending`, async () => {
    const t = await buildTestApp({ env: { ALLOWLIST_EMAILS: value } });
    assert.deepEqual(t.config.derived.allowlistEmails, []);
    const s = await signIn(t, 'stranger@example.com');
    assert.equal(s.me.user.status, 'pending');
    // the bootstrap admin is unaffected
    const admin = await signIn(t, 'admin@example.com');
    assert.equal(admin.me.user.status, 'approved');
    assert.equal((await admin.req('GET', '/api/admin/allowlist')).json().allowlist.length, 0);
    await t.app.close();
  });
}

test('ALLOW_PENDING_SIGNUPS=false refuses strangers outright', async () => {
  const t = await buildTestApp({ env: { ALLOW_PENDING_SIGNUPS: 'false' } });
  const s = await signIn(t, 'stranger@example.com');
  assert.match(s.callback.headers.location, /error=not_allowed/);
  assert.equal(s.sid, undefined);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM users WHERE email = ?').get('stranger@example.com').n, 0);
  assert.equal(auditFor(t, 'auth.login_refused', 'stranger@example.com')[0].reason, 'not_allowlisted');
  // allowlisted people still get in
  assert.equal((await signIn(t, 'kid@example.com')).me.user.status, 'approved');
  await t.app.close();
});

test('AUTO_APPROVE_ALLOWLIST=false makes allowlisted people wait too', async () => {
  const t = await buildTestApp({ env: { AUTO_APPROVE_ALLOWLIST: 'false' } });
  const kid = await signIn(t, 'kid@example.com');
  assert.equal(kid.me.user.status, 'pending');
  await t.app.close();
});

test('admin allowlist row approves with its role; pending user is promoted on next sign-in', async () => {
  const t = await buildTestApp({ env: { ALLOWLIST_EMAILS: '' } });
  const admin = await signIn(t, 'admin@example.com');
  const early = await signIn(t, 'grandma@example.com');
  assert.equal(early.me.user.status, 'pending');
  assert.equal((await admin.req('POST', '/api/admin/allowlist', { email: 'Grandma@Example.com', role: 'member' })).statusCode, 201);
  const later = await signIn(t, 'grandma@example.com');
  assert.equal(later.me.user.status, 'approved');
  assert.deepEqual(auditFor(t, 'user.auto_approved', 'grandma@example.com').map((d) => d.approvedVia), ['admin_allowlist']);
  await t.app.close();
});

test('admin allowlist lists ALLOWLIST_EMAILS entries as read-only server config', async () => {
  const t = await buildTestApp({ env: { ALLOWLIST_EMAILS: 'kid@example.com,aunt@example.com' } });
  const admin = await signIn(t, 'admin@example.com');
  await signIn(t, 'kid@example.com');
  await admin.req('POST', '/api/admin/allowlist', { email: 'aunt@example.com', role: 'admin', note: 'table wins' });
  const list = (await admin.req('GET', '/api/admin/allowlist')).json().allowlist;
  assert.deepEqual(
    list.map((e) => [e.email, e.source, e.role, e.userStatus]),
    [
      ['aunt@example.com', 'admin', 'admin', null],
      ['kid@example.com', 'env', 'member', 'approved'],
    ],
  );
  const del = await admin.req('DELETE', `/api/admin/allowlist/${encodeURIComponent('kid@example.com')}`);
  assert.equal(del.statusCode, 409);
  assert.equal(del.json().error, 'ENV_ALLOWLIST');
  assert.equal((await admin.req('DELETE', '/api/admin/allowlist/nobody%40example.com')).statusCode, 404);
  await t.app.close();
});

test('schema default for a new user row is pending, never approved', async () => {
  const t = await buildTestApp();
  const now = Date.now();
  t.db
    .prepare('INSERT INTO users (google_sub, email, email_verified, name, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)')
    .run('raw-sub', 'raw@example.com', 'Raw', now, now);
  assert.equal(t.db.prepare('SELECT status FROM users WHERE email = ?').get('raw@example.com').status, 'pending');
  await t.app.close();
});

test('config rejects allowlist entries that are not full addresses', () => {
  for (const bad of ['*', '@example.com', 'example.com', 'kid@example', 'kid@ex ample.com']) {
    assert.throws(() => loadConfig({ env: validEnv({ ALLOWLIST_EMAILS: `kid@example.com,${bad}` }) }), (err) => {
      assert.ok(err instanceof ConfigError, bad);
      assert.match(err.message, /ALLOWLIST_EMAILS has 1 invalid entry/);
      assert.doesNotMatch(err.message, /kid@example\.com/);
      return true;
    });
  }
  assert.throws(() => loadConfig({ env: validEnv({ BOOTSTRAP_ADMIN_EMAILS: '*' }) }), /BOOTSTRAP_ADMIN_EMAILS has 1 invalid entry/);
  assert.deepEqual(loadConfig({ env: validEnv({ ALLOWLIST_EMAILS: 'a@b.co,' }) }).derived.allowlistEmails, ['a@b.co']);
});
