/**
 * HDR/SDR colour profiles (docs/HDR_COLOR_PROFILES.md): stored per device,
 * resolved against the PC, passed to agent 1.6 only, shown on the session.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp, signIn } from './fakes.js';
import { COLOR_LIMITS, COLOR_MODES, GAMUTS, colorPrepareField, hostHdrFrom, resolveColor } from '../src/lib/colorProfile.js';
import * as web from '../../web/src/plugins/device-profiles/colorProfile.js';
import { createPlatforms } from '../src/platform/index.js';

const URL = '/api/plugins/device-profiles/profiles';
const tablet = { name: 'Tablet', width: 2800, height: 1752, refreshHz: 120 };

// ---- Pure rules --------------------------------------------------------------

test('colour: resolveColor covers every mode against the client and the PC', () => {
  const r = (mode, clientHdr, hostHdr) => {
    const x = resolveColor({ mode, clientHdr }, hostHdr);
    return `${x.effective}/${x.reason}${x.warnings.length ? '!' + x.warnings.join('+') : ''}`;
  };
  // SDR always wins.
  assert.equal(r('sdr', true, true), 'sdr/chosen-sdr');
  assert.equal(r('sdr', null, false), 'sdr/chosen-sdr');
  // Auto.
  assert.equal(r('auto', true, true), 'hdr/auto-hdr');
  assert.equal(r('auto', true, null), 'hdr/auto-hdr!host-unknown');
  assert.equal(r('auto', true, false), 'sdr/host-sdr-only!host-sdr-only');
  assert.equal(r('auto', false, true), 'sdr/client-sdr');
  assert.equal(r('auto', null, true), 'follow-client/client-unknown');
  assert.equal(r('auto', null, false), 'sdr/host-sdr-only');
  // Forced HDR: honoured unless the PC cannot, flagged when the browser saw SDR.
  assert.equal(r('hdr', true, true), 'hdr/chosen-hdr');
  assert.equal(r('hdr', false, true), 'hdr/hdr-unconfirmed!hdr-unconfirmed');
  assert.equal(r('hdr', null, null), 'hdr/chosen-hdr!host-unknown');
  assert.equal(r('hdr', true, false), 'sdr/host-sdr-only!host-sdr-only');
  // No device saved, unknown mode.
  assert.equal(resolveColor(null, null).effective, 'follow-client');
  assert.equal(resolveColor({ mode: 'bogus' }, true).mode, 'auto');
});

test('colour: the web copy of the rules agrees with the server', () => {
  assert.deepEqual(web.COLOR_LIMITS, COLOR_LIMITS);
  assert.deepEqual(web.COLOR_MODES, COLOR_MODES);
  assert.deepEqual(web.GAMUTS, GAMUTS);
  for (const mode of [...COLOR_MODES, undefined])
    for (const clientHdr of [true, false, null])
      for (const hostHdr of [true, false, null])
        assert.deepEqual(web.resolveColor({ mode, clientHdr }, hostHdr), resolveColor({ mode, clientHdr }, hostHdr), `${mode} ${clientHdr} ${hostHdr}`);
});

test('colour: host HDR comes from agent 1.6 health or the virtual display', () => {
  assert.equal(hostHdrFrom(null), null);
  assert.equal(hostHdrFrom({ capabilities: ['coop'] }), null, 'agent older than 1.6');
  assert.equal(hostHdrFrom({ capabilities: ['color-profile'], display: { hdrCapable: false } }), false, 'SDR-only dummy plug');
  assert.equal(hostHdrFrom({ capabilities: ['color-profile', 'virtual-display'], display: { hdrCapable: false } }, { virtualDisplay: true }), true);
  assert.equal(hostHdrFrom({ capabilities: ['color-profile'], display: { hdrCapable: false } }, { virtualDisplay: true }), false, 'driver not installed');
  assert.deepEqual(colorPrepareField({ hdrPeakNits: 600, sdrWhiteNits: null }, resolveColor({ mode: 'hdr' }, true)), {
    mode: 'hdr',
    effective: 'hdr',
    reason: 'chosen-hdr',
    clientHdr: null,
    hdrPeakNits: 600,
  });
});

// ---- API -------------------------------------------------------------------

test('colour: a device saves, updates and clears its colour profile; an old page keeps it', async () => {
  const t = await buildTestApp();
  const kid = await signIn(t, 'kid@example.com', { name: 'Alex' });
  const res = await kid.req('POST', URL, { ...tablet, colorMode: 'hdr', hdrPeakNits: 600, sdrWhiteNits: 240, detected: { hdr: true, gamut: 'p3' } });
  assert.equal(res.statusCode, 201, res.body);
  const { profile } = res.json();
  assert.deepEqual({ ...profile.color, detectedAt: Boolean(profile.color.detectedAt) }, {
    mode: 'hdr',
    hdrPeakNits: 600,
    sdrWhiteNits: 240,
    clientHdr: true,
    clientGamut: 'p3',
    detectedAt: true,
  });

  // A web page from before 1.1.16 sends no colour fields: nothing is lost.
  const old = await kid.req('PUT', `${URL}/${profile.id}`, { ...tablet, refreshHz: 90 });
  assert.equal(old.statusCode, 200, old.body);
  assert.equal(old.json().profile.color.mode, 'hdr');
  assert.equal(old.json().profile.color.clientGamut, 'p3');

  const cleared = await kid.req('PUT', `${URL}/${profile.id}`, { ...tablet, colorMode: 'auto', hdrPeakNits: null, detected: null });
  assert.deepEqual(cleared.json().profile.color, { mode: 'auto', hdrPeakNits: null, sdrWhiteNits: 240, clientHdr: null, clientGamut: null, detectedAt: null });

  for (const bad of [{ colorMode: 'dolby' }, { hdrPeakNits: 50 }, { hdrPeakNits: 20000 }, { sdrWhiteNits: 79 }, { sdrWhiteNits: 500 }, { hdrPeakNits: 600.5 }, { detected: { hdr: 'yes', gamut: 'p3' } }, { detected: { hdr: true, gamut: 'adobe' } }]) {
    const r = await kid.req('POST', URL, { ...tablet, name: 'Bad', ...bad });
    assert.equal(r.statusCode, 400, `${JSON.stringify(bad)}: ${r.body}`);
  }
  // The table refuses what the API would (a row written some other way).
  assert.throws(() => t.db.prepare("UPDATE device_profiles_items SET color_mode = 'dv' WHERE id = ?").run(profile.id), /CHECK/);
  await t.app.close();
});

// ---- Session ------------------------------------------------------------------

async function startSession({ env = {}, health = {}, devices = [], choose = null } = {}) {
  const t = await buildTestApp({ env });
  const admin = await signIn(t, 'admin@example.com', { name: 'Admin' });
  const pc = (await admin.req('POST', '/api/admin/pcs', { slug: 'pc10', name: 'Gaming PC 1', ipAddress: '10.10.50.10', macAddress: 'aa-bb-cc-dd-ee-10' })).json().pc;
  t.agent.online.add('10.10.50.10');
  await t.services.pcs.recordHeartbeat(pc.id, { ok: true, sunshine: { running: true }, ...health });
  const kid = await signIn(t, 'kid@example.com', { name: 'Alex' });
  await kid.req('PUT', '/api/me/display-name', { displayName: 'Alex' });
  const ids = {};
  for (const d of devices) {
    const r = await kid.req('POST', URL, d);
    assert.equal(r.statusCode, 201, r.body);
    ids[d.name] = r.json().profile.id;
  }
  const res = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60, ...(choose ? { deviceProfileId: ids[choose] } : {}) });
  assert.equal(res.statusCode, 202, res.body);
  const sessionId = res.json().session.id;
  await t.services.sessions.whenProvisioned(sessionId);
  const body = t.agent.calls.find((c) => c.method === 'prepareSession').args;
  const session = (await kid.req('GET', '/api/sessions/current')).json().sessions.find((s) => s.id === sessionId);
  await t.app.close();
  return { body, session };
}

const AGENT_16 = { capabilities: ['input-profile', 'tablet-mode', 'coop', 'color-profile'], display: { hdrCapable: false, outputs: [] } };

test('colour: an agent without color-profile gets the old payload, the session still shows the advice', async () => {
  const { body, session } = await startSession({ devices: [{ ...tablet, detected: { hdr: true, gamut: 'p3' } }] });
  assert.deepEqual(Object.keys(body).sort(), ['displayName', 'sessionId', 'username']);
  assert.equal(session.colorProfile.effective, 'hdr', 'host unknown: trust the device');
  assert.deepEqual(session.colorProfile.warnings, ['host-unknown']);
  assert.equal(session.colorProfile.device, 'Tablet');
});

test('colour: agent 1.6 with an SDR-only dummy plug gets SDR and the reason', async () => {
  const { body, session } = await startSession({ health: AGENT_16, devices: [{ ...tablet, colorMode: 'hdr', hdrPeakNits: 600 }] });
  assert.deepEqual(body.colorProfile, { mode: 'hdr', effective: 'sdr', reason: 'host-sdr-only', clientHdr: null, hdrPeakNits: 600 });
  assert.equal(session.colorProfile.hostHdr, false);
  assert.deepEqual(session.colorProfile.warnings, ['host-sdr-only']);
});

test('colour: with the virtual display the PC can do HDR; the chosen device and its mode come first', async () => {
  const { body, session } = await startSession({
    env: { VIRTUAL_DISPLAY: 'true' },
    health: { ...AGENT_16, capabilities: [...AGENT_16.capabilities, 'virtual-display'] },
    devices: [
      { name: 'Phone', width: 2340, height: 1080, refreshHz: 60, colorMode: 'sdr' },
      { ...tablet, detected: { hdr: true, gamut: 'rec2020' } },
      { name: 'TV', width: 3840, height: 2160, refreshHz: 60 },
    ],
    choose: 'Tablet',
  });
  assert.deepEqual(body.virtualDisplay.modes[0], { width: 2800, height: 1752, refreshHz: 120 }, 'the session device is the preferred mode');
  assert.equal(body.virtualDisplay.modes.length, 3);
  assert.deepEqual(body.colorProfile, { mode: 'auto', effective: 'hdr', reason: 'auto-hdr', clientHdr: true });
  assert.equal(session.deviceProfileId > 0, true);
  assert.equal(session.colorProfile.device, 'Tablet');
});

test('colour: the agent\'s own answer replaces the portal\'s guess; a bad device id is refused', async () => {
  const t = await buildTestApp();
  const admin = await signIn(t, 'admin@example.com', { name: 'Admin' });
  const pc = (await admin.req('POST', '/api/admin/pcs', { slug: 'pc10', name: 'Gaming PC 1', ipAddress: '10.10.50.10', macAddress: 'aa-bb-cc-dd-ee-10' })).json().pc;
  t.agent.online.add('10.10.50.10');
  await t.services.pcs.recordHeartbeat(pc.id, { ok: true, sunshine: { running: true }, ...AGENT_16, display: { hdrCapable: true } });
  const kid = await signIn(t, 'kid@example.com', { name: 'Alex' });
  await kid.req('PUT', '/api/me/display-name', { displayName: 'Alex' });
  await kid.req('POST', URL, { ...tablet, colorMode: 'hdr' });
  // The PC's display was swapped since the last heartbeat: the agent sees SDR only.
  const real = t.agent.prepareSession.bind(t.agent);
  t.agent.prepareSession = async (p, a) => ({ ...(await real(p, a)), colorProfile: { effective: 'sdr', reason: 'host-sdr-only', warnings: ['host-sdr-only', 7], hostHdr: false } });
  assert.equal((await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60, deviceProfileId: 'x' })).statusCode, 400);
  const res = await kid.req('POST', '/api/sessions/connect-now', { pcId: pc.id, minutes: 60 });
  await t.services.sessions.whenProvisioned(res.json().session.id);
  const s = (await kid.req('GET', '/api/sessions/current')).json().sessions[0];
  assert.deepEqual(
    { effective: s.colorProfile.effective, reason: s.colorProfile.reason, warnings: s.colorProfile.warnings, hostHdr: s.colorProfile.hostHdr, checked: s.colorProfile.checkedByHost },
    { effective: 'sdr', reason: 'host-sdr-only', warnings: ['host-sdr-only'], hostHdr: false, checked: true },
  );
  await t.app.close();
});

test('colour: Linux hosts get the field only when their agent reports it', () => {
  const p = createPlatforms({ VIRTUAL_DISPLAY: true });
  assert.deepEqual(p.linux.prepareFields({ colorProfile: { mode: 'hdr' }, health: { capabilities: ['coop'] } }), {});
  assert.deepEqual(p.linux.prepareFields({ colorProfile: { mode: 'hdr' }, health: AGENT_16 }), { colorProfile: { mode: 'hdr' } });
  assert.deepEqual(p.windows.prepareFields({ colorProfile: { mode: 'hdr' }, health: { capabilities: [] } }), { virtualDisplay: { modes: [] } });
});
