import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp, signIn } from './fakes.js';
import { LIMITS } from '../src/plugins/device-profiles/index.js';
import { LIMITS as WEB_LIMITS } from '../../web/src/plugins/device-profiles/displayLoad.js';

const URL = '/api/plugins/device-profiles/profiles';
const tablet = { name: 'Tablet', width: 2800, height: 1752, refreshHz: 90 };

async function setup() {
  const t = await buildTestApp();
  const admin = await signIn(t, 'admin@example.com', { name: 'Admin' });
  const kid = await signIn(t, 'kid@example.com', { name: 'Alex' });
  return { t, admin, kid };
}

test('device profiles: create, list, update, delete; native sizes and fractional rates are kept', async () => {
  const { t, kid } = await setup();
  const created = await kid.req('POST', URL, tablet);
  assert.equal(created.statusCode, 201, created.body);
  const { profile } = created.json();
  const noColor = { mode: 'auto', hdrPeakNits: null, sdrWhiteNits: null, clientHdr: null, clientGamut: null, detectedAt: null };
  assert.deepEqual({ ...profile, id: 0, updatedAt: 0 }, { id: 0, ...tablet, color: noColor, updatedAt: 0 });

  const put = await kid.req('PUT', `${URL}/${profile.id}`, { name: ' TV ', width: 3840, height: 2160, refreshHz: 59.94 });
  assert.equal(put.statusCode, 200, put.body);
  const list = (await kid.req('GET', URL)).json().profiles;
  assert.deepEqual(list.map(({ name, width, height, refreshHz }) => [name, width, height, refreshHz]), [['TV', 3840, 2160, 59.94]]);

  assert.equal((await kid.req('DELETE', `${URL}/${profile.id}`)).statusCode, 200);
  assert.deepEqual((await kid.req('GET', URL)).json().profiles, []);
  assert.equal((await kid.req('DELETE', `${URL}/${profile.id}`)).statusCode, 404);
  await t.app.close();
});

test('device profiles: one user cannot see, change or delete another user\'s devices, admins included', async () => {
  const { t, admin, kid } = await setup();
  const { id } = (await kid.req('POST', URL, tablet)).json().profile;
  assert.deepEqual((await admin.req('GET', URL)).json().profiles, []);
  assert.equal((await admin.req('PUT', `${URL}/${id}`, { ...tablet, name: 'Mine now' })).statusCode, 404);
  assert.equal((await admin.req('DELETE', `${URL}/${id}`)).statusCode, 404);
  assert.equal((await kid.req('GET', URL)).json().profiles[0].name, 'Tablet');
  assert.equal((await t.app.inject({ method: 'GET', url: URL })).statusCode, 401);

  t.db.prepare("UPDATE users SET status = 'pending' WHERE id = ?").run(kid.me.user.id);
  assert.equal((await kid.req('GET', URL)).statusCode, 403, 'a user waiting for approval is refused');
  await t.app.close();
});

test('device profiles: bad values, duplicate names and the per-user limit are refused', async () => {
  const { t, kid, admin } = await setup();
  for (const bad of [{ width: 100 }, { height: 20000 }, { width: 1920.5 }, { refreshHz: 10 }, { refreshHz: 1000 }, { refreshHz: '60' }, { name: '  ' }, { name: 'x'.repeat(41) }]) {
    const res = await kid.req('POST', URL, { ...tablet, ...bad });
    assert.equal(res.statusCode, 400, `${JSON.stringify(bad)}: ${res.body}`);
  }
  assert.equal((await kid.req('GET', `${URL}`)).json().profiles.length, 0);
  assert.equal((await kid.req('PUT', `${URL}/abc`, tablet)).statusCode, 400);

  assert.equal((await kid.req('POST', URL, tablet)).statusCode, 201);
  const dup = await kid.req('POST', URL, { ...tablet, name: 'tablet' });
  assert.equal(dup.statusCode, 409, dup.body);
  assert.match(dup.json().message, /already uses this name/);
  assert.equal((await admin.req('POST', URL, tablet)).statusCode, 201, 'names are per user');

  for (let i = 1; i < LIMITS.maxProfiles; i += 1) assert.equal((await kid.req('POST', URL, { ...tablet, name: `D${i}` })).statusCode, 201);
  const full = await kid.req('POST', URL, { ...tablet, name: 'One more' });
  assert.equal(full.json().error, 'TOO_MANY_PROFILES');
  await t.app.close();
});

test('device profiles: UI slots for members, gone when an admin disables the module; limits match the web form', async () => {
  const { t, admin, kid } = await setup();
  const mine = async () => (await kid.req('GET', '/api/plugins/manifest')).json().plugins.find((p) => p.id === 'device-profiles');
  const m = await mine();
  assert.deepEqual([m.userMenuItems[0].label, m.sessionPanels[0].label], ['Devices Profile', 'Display & performance']);
  await admin.req('POST', '/api/admin/plugins/device-profiles/disable');
  assert.equal(await mine(), undefined);
  assert.equal((await kid.req('GET', URL)).statusCode, 404);
  const { maxProfiles, ...shared } = LIMITS;
  assert.deepEqual(shared, { ...WEB_LIMITS });
  await t.app.close();
});
