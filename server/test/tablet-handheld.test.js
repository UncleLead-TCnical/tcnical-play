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
import { CAP_HOST_KEYBOARD, CAP_INPUT_PROFILE, createPlatforms, hostPlatformFor, normalizeInputProfile } from '../src/platform/index.js';

async function setup(env = {}, pcExtra = {}, capabilities = [CAP_INPUT_PROFILE]) {
  const t = await buildTestApp({ env });
  const admin = await signIn(t, 'admin@example.com', { name: 'Admin' });
  const res = await admin.req('POST', '/api/admin/pcs', {
    slug: 'pc10', name: 'Gaming PC 1', ipAddress: '10.10.50.10', macAddress: 'aa-bb-cc-dd-ee-10', ...pcExtra,
  });
  assert.equal(res.statusCode, 201, res.body);
  const pc = res.json().pc;
  t.agent.online.add('10.10.50.10');
  await t.services.pcs.recordHeartbeat(pc.id, { ok: true, sunshine: { running: true }, capabilities });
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
  assert.deepEqual(me.app.tabletHandheld, { mode: 'auto', hostTouchHelpers: false });
  assert.equal(me.user.uiProfile, 'auto');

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

test('Linux hosts are listed but refuse sessions before anything is provisioned', async () => {
  const { t, admin, pc, kid } = await setup({}, { hostOs: 'linux' });
  assert.equal(pc.hostOs, 'linux');
  const { res } = await connect(t, kid, pc, { clientProfile: 'tablet' });
  assert.equal(res.statusCode, 503, res.body);
  assert.equal(res.json().error, 'HOST_OS_UNSUPPORTED');
  assert.equal(t.opnsense.peers.size, 0);
  assert.equal(prepareCalls(t).length, 0);
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM bookings WHERE status = 'scheduled'").get().n, 0, 'instant booking released');

  const toWindows = await admin.req('PATCH', `/api/admin/pcs/${pc.id}`, { hostOs: 'windows' });
  assert.equal(toWindows.statusCode, 200, toWindows.body);
  assert.equal(toWindows.json().pc.hostOs, 'windows');
  assert.deepEqual(toWindows.json().pc.hostCapabilities, [CAP_INPUT_PROFILE]);
  assert.equal((await admin.req('PATCH', `/api/admin/pcs/${pc.id}`, { hostOs: 'macos' })).statusCode, 400);
  await t.app.close();
});

test('host keyboard: the player toggles a keyboard on the PC from the portal', async () => {
  const { t, admin, pc, kid } = await setup({ HOST_TOUCH_HELPERS: 'true' }, {}, [CAP_INPUT_PROFILE, CAP_HOST_KEYBOARD]);
  const { sid, session } = await connect(t, kid, pc, { clientProfile: 'tablet' });
  assert.equal(session.hostKeyboard, true);

  const touch = await kid.req('POST', `/api/sessions/${sid}/keyboard`, {});
  assert.equal(touch.statusCode, 200, touch.body);
  assert.deepEqual(touch.json(), { ok: true, keyboard: 'touch', skipped: false });
  const osk = await kid.req('POST', `/api/sessions/${sid}/keyboard`, { keyboard: 'osk' });
  assert.equal(osk.json().keyboard, 'osk');
  const calls = t.agent.calls.filter((c) => c.method === 'toggleKeyboard').map((c) => c.args);
  assert.deepEqual(calls, [
    { sessionId: sid, username: session.windowsUsername, keyboard: 'touch' },
    { sessionId: sid, username: session.windowsUsername, keyboard: 'osk' },
  ]);

  assert.equal((await kid.req('POST', `/api/sessions/${sid}/keyboard`, { keyboard: 'piano' })).statusCode, 400);
  // only the session's player, not even an admin, can type on that desktop
  assert.equal((await admin.req('POST', `/api/sessions/${sid}/keyboard`, {})).statusCode, 403);

  t.agent.keyboardSignedIn = false;
  const early = await kid.req('POST', `/api/sessions/${sid}/keyboard`, {});
  assert.equal(early.statusCode, 409);
  assert.equal(early.json().error, 'PLAYER_NOT_SIGNED_IN');
  t.agent.keyboardSignedIn = true;

  await kid.req('POST', `/api/sessions/${sid}/disconnect`);
  const ended = await kid.req('POST', `/api/sessions/${sid}/keyboard`, {});
  assert.equal(ended.statusCode, 409);
  assert.equal(ended.json().error, 'SESSION_NOT_ACTIVE');
  assert.equal((await kid.req('GET', `/api/sessions/${sid}`)).json().session.hostKeyboard, false);
  await t.app.close();
});

test('host keyboard is off without HOST_TOUCH_HELPERS or an agent that supports it', async () => {
  for (const [env, caps] of [[{}, [CAP_INPUT_PROFILE, CAP_HOST_KEYBOARD]], [{ HOST_TOUCH_HELPERS: 'true' }, [CAP_INPUT_PROFILE]]]) {
    const { t, pc, kid } = await setup(env, {}, caps);
    const { sid, session } = await connect(t, kid, pc, { clientProfile: 'tablet' });
    assert.equal(session.hostKeyboard, false);
    const res = await kid.req('POST', `/api/sessions/${sid}/keyboard`, {});
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, 'HOST_KEYBOARD_UNSUPPORTED');
    assert.match(res.json().message, /three fingers/);
    assert.equal(t.agent.calls.filter((c) => c.method === 'toggleKeyboard').length, 0);
    await t.app.close();
  }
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
  assert.equal(on.windows.supportsHostKeyboard({ capabilities: [CAP_INPUT_PROFILE, CAP_HOST_KEYBOARD] }), true);
  assert.equal(on.windows.supportsHostKeyboard({ capabilities: [CAP_INPUT_PROFILE] }), false, 'agent 1.1 cannot');
  assert.equal(off.windows.supportsHostKeyboard({ capabilities: [CAP_HOST_KEYBOARD] }), false, 'needs HOST_TOUCH_HELPERS');
  assert.equal(on.linux.supportsHostKeyboard({ capabilities: [CAP_HOST_KEYBOARD] }), false);
  assert.throws(() => on.linux.assertSessionsSupported({ name: 'Den PC' }), /Linux host/);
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
  await a.toggleKeyboard(pc, { sessionId: 3, username: 'alex', keyboard: 'osk' });
  assert.deepEqual(bodies[2], { sessionId: 3, username: 'alex', keyboard: 'osk' });
});
