/**
 * Virtual display (VIRTUAL_DISPLAY=true): the player's Devices Profile modes
 * reach the Windows agent in /session/prepare; off by default.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp, signIn } from './fakes.js';
import { AgentAdapter } from '../src/adapters/agent.js';
import { createPlatforms } from '../src/platform/index.js';

const PROFILES = '/api/plugins/device-profiles/profiles';

async function prepareBody(env, devices = []) {
  const t = await buildTestApp({ env });
  const admin = await signIn(t, 'admin@example.com', { name: 'Admin' });
  const pc = (await admin.req('POST', '/api/admin/pcs', { slug: 'pc10', name: 'Gaming PC 1', ipAddress: '10.10.50.10', macAddress: 'aa-bb-cc-dd-ee-10' })).json().pc;
  t.agent.online.add('10.10.50.10');
  await t.services.pcs.recordHeartbeat(pc.id, { ok: true, sunshine: { running: true } });
  const other = await signIn(t, 'other@example.com', { name: 'Other' });
  await other.req('POST', PROFILES, { name: 'TV', width: 3840, height: 2160, refreshHz: 60 });
  const kid = await signIn(t, 'kid@example.com', { name: 'Alex' });
  await kid.req('PUT', '/api/me/display-name', { displayName: 'Alex' });
  for (const d of devices) assert.equal((await kid.req('POST', PROFILES, d)).statusCode, 201);
  const res = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 });
  assert.equal(res.statusCode, 202, res.body);
  await t.services.sessions.whenProvisioned(res.json().session.id);
  const { args } = t.agent.calls.find((c) => c.method === 'prepareSession');
  await t.app.close();
  return args;
}

test('virtual display: off by default, the agent gets the old payload', async () => {
  const body = await prepareBody({}, [{ name: 'Tablet', width: 2800, height: 1752, refreshHz: 120 }]);
  assert.deepEqual(Object.keys(body).sort(), ['displayName', 'sessionId', 'username']);
});

test('virtual display: only the player\'s own modes are sent, newest first', async () => {
  const body = await prepareBody({ VIRTUAL_DISPLAY: 'true' }, [
    { name: 'Phone', width: 2340, height: 1080, refreshHz: 60 },
    { name: 'Tablet', width: 2960, height: 1848, refreshHz: 120 },
  ]);
  assert.deepEqual(body.virtualDisplay, {
    modes: [
      { width: 2960, height: 1848, refreshHz: 120 },
      { width: 2340, height: 1080, refreshHz: 60 },
    ],
  });
});

test('virtual display: works without saved devices and without the Devices Profile module', async () => {
  assert.deepEqual((await prepareBody({ VIRTUAL_DISPLAY: 'true' })).virtualDisplay, { modes: [] });
  const platforms = createPlatforms({ VIRTUAL_DISPLAY: true });
  assert.deepEqual(platforms.windows.prepareFields({}), { virtualDisplay: { modes: [] } });
  assert.deepEqual(platforms.linux.prepareFields({ displayModes: [] }), {});
});

test('virtual display: the adapter puts it in the signed body', async () => {
  const sent = [];
  const a = new AgentAdapter({ config: { AGENT_SHARED_SECRET: 'x'.repeat(32), AGENT_TIMEOUT_MS: 1000 }, request: async (_, r) => (sent.push(JSON.parse(r.body)), { data: { ok: true } }) });
  const pc = { slug: 'pc10', ip_address: '10.10.50.10', agent_port: 47800 };
  await a.prepareSession(pc, { sessionId: 1, username: 'alex', displayName: 'Alex', virtualDisplay: { modes: [] } });
  await a.prepareSession(pc, { sessionId: 1, username: 'alex', displayName: 'Alex' });
  assert.deepEqual(sent[0].virtualDisplay, { modes: [] });
  assert.equal('virtualDisplay' in sent[1], false);
});
