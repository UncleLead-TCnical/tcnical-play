import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, insertPc, insertUser, PLUGIN_MIGRATIONS } from './helpers.js';
import { applyMigrations, checkPluginSql, migrationStatus } from '../src/db/migrate.js';
import { CORE_MIGRATIONS_DIR } from '../src/db/index.js';

const H = 3600_000;

function book(db, { userId, pcId, start, end, status = 'scheduled' }) {
  const now = Date.now();
  return db
    .prepare('INSERT INTO bookings (user_id, pc_id, starts_at, ends_at, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(userId, pcId, start, end, status, now, now).lastInsertRowid;
}

test('full schema applies and is idempotent', () => {
  const db = freshDb();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
  for (const t of ['users', 'allowlist', 'pcs', 'bookings', 'sessions', 'audit_log', 'plugin_state', 'plugin_kv',
    'wol_power_actions', 'playtime_quota_daily', 'playtime_quota_policies', 'device_profiles_items']) {
    assert.ok(tables.includes(t), `missing table ${t}`);
  }
  assert.deepEqual(applyMigrations(db, { scope: 'wol-power', dir: PLUGIN_MIGRATIONS['wol-power'], tablePrefix: 'wol_power_' }), []);
  assert.ok(migrationStatus(db, { scope: 'core', dir: CORE_MIGRATIONS_DIR }).every((m) => m.applied && !m.modified));
});

test('double-booking is blocked by the database itself', () => {
  const db = freshDb();
  const u = insertUser(db);
  const pc = insertPc(db);
  const t0 = Date.now() + H;
  book(db, { userId: u, pcId: pc, start: t0, end: t0 + H });
  assert.throws(() => book(db, { userId: u, pcId: pc, start: t0 + H / 2, end: t0 + 2 * H }), /BOOKING_OVERLAP/);
  // back-to-back is fine (half-open intervals)
  book(db, { userId: u, pcId: pc, start: t0 + H, end: t0 + 2 * H });
  // cancelled bookings free the slot
  const c = book(db, { userId: u, pcId: pc, start: t0 + 3 * H, end: t0 + 4 * H });
  db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(c);
  book(db, { userId: u, pcId: pc, start: t0 + 3 * H, end: t0 + 4 * H });
  // a different PC is independent
  const pc2 = insertPc(db, { slug: 'pc11', ip: '10.10.50.11', mac: 'AA:BB:CC:DD:EE:11' });
  book(db, { userId: u, pcId: pc2, start: t0, end: t0 + H });
  // moving a booking onto an occupied slot is blocked too
  const moving = book(db, { userId: u, pcId: pc2, start: t0 + 5 * H, end: t0 + 6 * H });
  assert.throws(() => db.prepare('UPDATE bookings SET pc_id = ?, starts_at = ?, ends_at = ? WHERE id = ?').run(pc, t0, t0 + H, moving), /BOOKING_OVERLAP/);
});

test('peer IPs and PCs cannot be shared by two live sessions', () => {
  const db = freshDb();
  const u = insertUser(db);
  const pc = insertPc(db);
  const pc2 = insertPc(db, { slug: 'pc11', ip: '10.10.50.11', mac: 'AA:BB:CC:DD:EE:11' });
  const t0 = Date.now();
  const b1 = book(db, { userId: u, pcId: pc, start: t0, end: t0 + H, status: 'active' });
  const b2 = book(db, { userId: u, pcId: pc2, start: t0, end: t0 + H, status: 'active' });
  const ins = db.prepare(
    `INSERT INTO sessions (booking_id, user_id, pc_id, status, ends_at, wg_peer_ip, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const s1 = ins.run(b1, u, pc, 'active', t0 + H, '10.10.50.100', t0, t0).lastInsertRowid;
  assert.throws(() => ins.run(b2, u, pc2, 'active', t0 + H, '10.10.50.100', t0, t0), /UNIQUE/);
  // still reserved while revocation is in progress
  db.prepare("UPDATE sessions SET status = 'ending' WHERE id = ?").run(s1);
  assert.throws(() => ins.run(b2, u, pc2, 'provisioning', t0 + H, '10.10.50.100', t0, t0), /UNIQUE/);
  // released once ended
  db.prepare("UPDATE sessions SET status = 'ended' WHERE id = ?").run(s1);
  ins.run(b2, u, pc2, 'provisioning', t0 + H, '10.10.50.100', t0, t0);
});

test('shape checks reject malformed PCs', () => {
  const db = freshDb();
  assert.throws(() => insertPc(db, { slug: 'Bad Slug' }));
  assert.throws(() => insertPc(db, { slug: 'pc12', ip: '10.10.50.12', mac: 'aa:bb:cc:dd:ee:12' }));
  assert.throws(() => insertPc(db, { slug: 'pc13', ip: 'not-an-ip', mac: 'AA:BB:CC:DD:EE:13' }));
});

test('plugin migrations may only touch their own prefix', () => {
  assert.deepEqual(checkPluginSql('CREATE TABLE wol_power_x (id INTEGER);', 'wol_power_'), []);
  assert.equal(checkPluginSql('CREATE TABLE users2 (id INTEGER);', 'wol_power_').length, 1);
  assert.equal(checkPluginSql('DROP TABLE sessions;', 'wol_power_').length, 1);
  assert.deepEqual(checkPluginSql('-- CREATE TABLE users\nCREATE INDEX wol_power_i ON pcs (id);', 'wol_power_'), []);
});
