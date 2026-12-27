/**
 * Tablet & handheld mode: preferences, session client profile, host platform
 * layer (Windows helpers opt-in, Linux stub) and the agent payload.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp, signIn } from './fakes.js';
import { validEnv } from './helpers.js';
import { loadConfig } from '../src/core/config.js';
import { AgentAdapter } from '../src/adapters/agent.js';
import { CAP_INPUT_PROFILE, CAP_TABLET_MODE, createPlatforms, hostPlatformFor, normalizeInputProfile } from '../src/platform/index.js';

async function setup(env = {}, pcExtra = {}) {
  const t = await buildTestApp({ env });
  const admin = await signIn(t, 'admin@example.com', { name: 'Admin' });
  const res = await admin.req('POST', '/api/admin/pcs', {
    slug: 'pc10', name: 'Gaming PC 1', ipAddress: '10.10.50.10', macAddress: 'aa-bb-cc-dd-ee-10', ...pcExtra,
  });
  assert.equal(res.statusCode, 201, res.body);
  const pc = res.json().pc;
  t.agent.online.add('10.10.50.10');
  await t.services.pcs.recordHeartbeat(pc.id, { ok: true, sunshine: { running: true }, capabilities: [CAP_INPUT_PROFILE] });
  const kid = await signIn(t, 'kid@example.com', { name: 'Alex Kid' });
  assert.equal((await kid.req('PUT', '/api/me/display-name', { displayName: 'Alex' })).statusCode, 200);
  return { t, admin, pc, kid };
}

const prepareCalls = (t) => t.agent.calls.filter((c) => c.method === 'prepareSession').map((c) => c.args);

async function connect(t, kid, pc, body = {}) {
  const res = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60, ...body });
  if (res.statusCode !== 202) return { res };
  const sid = res.json().session.id;
  await t.services.sessions.whenProvisioned(sid);
  return { res, sid, session: (await kid.req('GET', `/api/sessions/${sid}`)).json().session };
}

test('/api/me exposes the mode and the account preference; PUT /api/me/preferences saves it', async () => {
  const { t, kid } = await setup();
  const me = (await kid.req('GET', '/api/me')).json();
  assert.deepEqual(me.app.tabletHandheld, { mode: 'auto', hostTouchHelpers: false, hostTabletMode: false });
  assert.equal(me.user.uiProfile, 'auto');
  assert.equal(me.user.forceTabletMode, false);

  const put = await kid.req('PUT', '/api/me/preferences', { uiProfile: 'tablet' });
  assert.equal(put.statusCode, 200, put.body);
  assert.equal(put.json().user.uiProfile, 'tablet');
  assert.equal((await kid.req('GET', '/api/me')).json().user.uiProfile, 'tablet');
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'user.ui_profile_set'").get());

  assert.equal((await kid.req('PUT', '/api/me/preferences', { uiProfile: 'huge' })).statusCode, 400);
  await t.app.close();
});

test('default config records the client profile but sends the agent the old payload', async () => {
  const { t, pc, kid } = await setup();
  const { session } = await connect(t, kid, pc, { clientProfile: 'tablet' });
  assert.equal(session.status, 'active');
  assert.equal(session.inputProfile, 'tablet');
  const [prep] = prepareCalls(t);
  assert.deepEqual(Object.keys(prep).sort(), ['displayName', 'sessionId', 'username']);
  await t.app.close();
});

test('HOST_TOUCH_HELPERS=true forwards the tablet profile to the Windows agent', async () => {
  const { t, pc, kid } = await setup({ HOST_TOUCH_HELPERS: 'true' });
  const first = await connect(t, kid, pc, { clientProfile: 'tablet' });
  assert.equal(prepareCalls(t)[0].inputProfile, 'tablet');
  await kid.req('POST', `/api/sessions/${first.sid}/disconnect`);

  const second = await connect(t, kid, pc, {});
  assert.equal(second.session.inputProfile, null);
  assert.equal(prepareCalls(t)[1].inputProfile, undefined, 'no profile reported -> field not sent');

  const bad = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60, clientProfile: 'phone' });
  assert.equal(bad.statusCode, 400);
  await t.app.close();
});

test('TABLET_HANDHELD_MODE=off ignores client profiles and never sends helpers', async () => {
  const { t, pc, kid } = await setup({ TABLET_HANDHELD_MODE: 'off', HOST_TOUCH_HELPERS: 'true' });
  assert.equal((await kid.req('GET', '/api/me')).json().app.tabletHandheld.mode, 'off');
  const { session } = await connect(t, kid, pc, { clientProfile: 'tablet' });
  assert.equal(session.inputProfile, null);
  assert.equal(prepareCalls(t)[0].inputProfile, undefined);
  await t.app.close();
});

test('Linux hosts run sessions, without the Windows-only tablet fields', async () => {
  const { t, admin, pc, kid } = await setup({}, { hostOs: 'linux' });
  assert.equal(pc.hostOs, 'linux');
  const { res } = await connect(t, kid, pc, { clientProfile: 'tablet' });
  assert.equal(res.statusCode, 202, res.body);
  await t.services.sessions.whenProvisioned(res.json().session.id);
  assert.equal(t.services.sessions.get(res.json().session.id).status, 'active');
  assert.equal(prepareCalls(t).length, 1);
  assert.equal('inputProfile' in prepareCalls(t)[0], false);
  assert.equal('tabletMode' in prepareCalls(t)[0], false);

  const toWindows = await admin.req('PATCH', `/api/admin/pcs/${pc.id}`, { hostOs: 'windows' });
  assert.equal(toWindows.statusCode, 200, toWindows.body);
  assert.equal(toWindows.json().pc.hostOs, 'windows');
  assert.deepEqual(toWindows.json().pc.hostCapabilities, [CAP_INPUT_PROFILE]);
  assert.equal((await admin.req('PATCH', `/api/admin/pcs/${pc.id}`, { hostOs: 'macos' })).statusCode, 400);
  await t.app.close();
});

test('platform layer: selection, capabilities and prepare fields', () => {
  const make = (env) => createPlatforms(loadConfig({ env: validEnv(env) }));
  const off = make({});
  const on = make({ HOST_TOUCH_HELPERS: 'true' });
  assert.equal(hostPlatformFor(off, {}).id, 'windows');
  assert.equal(hostPlatformFor(off, { host_os: 'linux' }).id, 'linux');
  assert.equal(hostPlatformFor(off, { host_os: 'beos' }).id, 'windows');
  assert.deepEqual(off.windows.prepareFields({ inputProfile: 'tablet' }), {});
  assert.deepEqual(on.windows.prepareFields({ inputProfile: 'tablet' }), { inputProfile: 'tablet' });
  assert.deepEqual(on.windows.prepareFields({ inputProfile: null }), {});
  assert.deepEqual(on.linux.prepareFields({ inputProfile: 'tablet' }), {});
  assert.equal(on.windows.supportsInputProfile({ capabilities: [CAP_INPUT_PROFILE] }), true);
  assert.equal(on.windows.supportsInputProfile({ ok: true }), false, 'agent 1.0 reports no capabilities');
  assert.doesNotThrow(() => on.linux.assertSessionsSupported({ name: 'Den PC' }));
  assert.equal(normalizeInputProfile('tablet'), 'tablet');
  assert.equal(normalizeInputProfile('TABLET'), null);
  assert.throws(() => loadConfig({ env: validEnv({ TABLET_HANDHELD_MODE: 'always' }) }));
});

test('agent adapter sends inputProfile only when the platform asked for it', async () => {
  const config = loadConfig({ env: validEnv({ AGENT_SHARED_SECRET: 'shh' }) });
  const bodies = [];
  const request = async (service, req) => {
    bodies.push(JSON.parse(req.body));
    return { status: 200, data: { ok: true }, text: '{"ok":true}' };
  };
  const a = new AgentAdapter({ config, request });
  const pc = { slug: 'pc10', ip_address: '10.10.50.10', agent_port: 47800, agent_token_enc: null };
  await a.prepareSession(pc, { sessionId: 1, username: 'alex', displayName: 'Alex' });
  await a.prepareSession(pc, { sessionId: 2, username: 'alex', displayName: 'Alex', inputProfile: 'tablet' });
  assert.deepEqual(bodies[0], { sessionId: 1, username: 'alex', displayName: 'Alex' });
  assert.deepEqual(bodies[1], { sessionId: 2, username: 'alex', displayName: 'Alex', inputProfile: 'tablet' });
});

// ---- Forced Windows tablet mode (agent 1.2) -------------------------------------

test('forceTabletMode preference: saved per account, validated, audited, independent of uiProfile', async () => {
  const { t, kid } = await setup({ HOST_TOUCH_HELPERS: 'true' });
  assert.equal((await kid.req('GET', '/api/me')).json().app.tabletHandheld.hostTabletMode, true);
  const on = await kid.req('PUT', '/api/me/preferences', { forceTabletMode: true });
  assert.equal(on.statusCode, 200, on.body);
  assert.equal(on.json().user.forceTabletMode, true);
  assert.equal(on.json().user.uiProfile, 'auto', 'uiProfile untouched');
  assert.equal((await kid.req('GET', '/api/me')).json().user.forceTabletMode, true);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'user.force_tablet_mode_set'").get());

  const both = await kid.req('PUT', '/api/me/preferences', { uiProfile: 'tablet', forceTabletMode: false });
  assert.equal(both.statusCode, 200, both.body);
  assert.equal(both.json().user.uiProfile, 'tablet');
  assert.equal(both.json().user.forceTabletMode, false);

  assert.equal((await kid.req('PUT', '/api/me/preferences', {})).statusCode, 400, 'empty body');
  assert.equal((await kid.req('PUT', '/api/me/preferences', { forceTabletMode: 'yes' })).statusCode, 400);
  await t.app.close();
});

test('forced tablet mode is snapshotted on the session and sent to the Windows agent', async () => {
  const { t, pc, kid } = await setup({ HOST_TOUCH_HELPERS: 'true' });
  await kid.req('PUT', '/api/me/preferences', { forceTabletMode: true });
  const first = await connect(t, kid, pc, { clientProfile: 'tablet' });
  assert.equal(first.session.forceTabletMode, true);
  assert.equal(prepareCalls(t)[0].tabletMode, true);
  assert.equal(prepareCalls(t)[0].inputProfile, 'tablet');
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'session.provisioning' AND json_extract(details, '$.tabletMode') = 1").get());
  await kid.req('POST', `/api/sessions/${first.sid}/disconnect`);

  // A per-session override beats the account preference, and false is never sent.
  const second = await connect(t, kid, pc, { forceTabletMode: false });
  assert.equal(second.session.forceTabletMode, false);
  assert.equal('tabletMode' in prepareCalls(t)[1], false);
  await kid.req('POST', `/api/sessions/${second.sid}/disconnect`);

  // The preference changed later does not rewrite a running session's snapshot.
  await kid.req('PUT', '/api/me/preferences', { forceTabletMode: false });
  const third = await connect(t, kid, pc, { forceTabletMode: true });
  assert.equal(third.session.forceTabletMode, true);
  assert.equal(prepareCalls(t)[2].tabletMode, true);
  assert.equal((await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, forceTabletMode: 'on' })).statusCode, 400);
  await t.app.close();
});

test('forced tablet mode stays off when host helpers are disabled or the mode is off', async () => {
  for (const env of [{}, { TABLET_HANDHELD_MODE: 'off', HOST_TOUCH_HELPERS: 'true' }]) {
    const { t, pc, kid } = await setup(env);
    assert.equal((await kid.req('GET', '/api/me')).json().app.tabletHandheld.hostTabletMode, false);
    await kid.req('PUT', '/api/me/preferences', { forceTabletMode: true });
    const { session } = await connect(t, kid, pc, { forceTabletMode: true });
    assert.equal(session.forceTabletMode, false);
    assert.equal('tabletMode' in prepareCalls(t)[0], false);
    assert.equal(t.db.prepare('SELECT tablet_mode FROM sessions').get().tablet_mode, null);
    await t.app.close();
  }
});

test('platform layer: tablet mode capability and prepare fields', () => {
  const make = (env) => createPlatforms(loadConfig({ env: validEnv(env) }));
  const off = make({});
  const on = make({ HOST_TOUCH_HELPERS: 'true' });
  assert.deepEqual(off.windows.prepareFields({ tabletMode: true }), {});
  assert.deepEqual(on.windows.prepareFields({ tabletMode: true }), { tabletMode: true });
  assert.deepEqual(on.windows.prepareFields({ tabletMode: false, inputProfile: 'tablet' }), { inputProfile: 'tablet' });
  assert.deepEqual(on.windows.prepareFields({ tabletMode: true, inputProfile: 'standard' }), { inputProfile: 'standard', tabletMode: true });
  assert.deepEqual(on.linux.prepareFields({ tabletMode: true }), {});
  assert.equal(on.windows.supportsTabletMode({ capabilities: [CAP_INPUT_PROFILE, CAP_TABLET_MODE] }), true);
  assert.equal(on.windows.supportsTabletMode({ capabilities: [CAP_INPUT_PROFILE] }), false, 'agent 1.1 cannot force it');
  assert.equal(on.linux.supportsTabletMode({ capabilities: [CAP_TABLET_MODE] }), true);
  assert.equal(on.linux.supportsTabletMode({ capabilities: ['coop'] }), false);
});

test('agent adapter sends tabletMode only when true', async () => {
  const config = loadConfig({ env: validEnv({ AGENT_SHARED_SECRET: 'shh' }) });
  const bodies = [];
  const request = async (service, req) => {
    bodies.push(JSON.parse(req.body));
    return { status: 200, data: { ok: true }, text: '{"ok":true}' };
  };
  const a = new AgentAdapter({ config, request });
  const pc = { slug: 'pc10', ip_address: '10.10.50.10', agent_port: 47800, agent_token_enc: null };
  await a.prepareSession(pc, { sessionId: 1, username: 'alex', displayName: 'Alex', tabletMode: false });
  await a.prepareSession(pc, { sessionId: 2, username: 'alex', displayName: 'Alex', tabletMode: true });
  assert.deepEqual(bodies[0], { sessionId: 1, username: 'alex', displayName: 'Alex' });
  assert.deepEqual(bodies[1], { sessionId: 2, username: 'alex', displayName: 'Alex', tabletMode: true });
});
