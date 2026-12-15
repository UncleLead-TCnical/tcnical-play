/**
 * HDR/SDR colour profiles (docs/HDR_COLOR_PROFILES.md): Auto-Detect in the
 * browser, the colour part of the Devices Profile form, the session notice,
 * and the device id sent with a session start.
 */
import { beforeEach, describe, expect, test } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { fakeApi, makeUser, renderWithApp } from './helpers.jsx';
import { DevicesProfile, DisplayPanel } from '../src/plugins/device-profiles/index.jsx';
import { detectColor, detectDisplay, measureRefresh, nativeResolution, presetFor, snapRefresh } from '../src/plugins/device-profiles/colorProfile.js';
import { deviceProfileBody, writeThisDevice } from '../src/lib/thisDevice.js';

const plugin = { id: 'device-profiles', name: 'Devices Profile', apiBase: '/api/plugins/device-profiles' };
const PATH = '/api/plugins/device-profiles/profiles';
const user = makeUser();

/** A window whose media queries answer from `matches`; unknown queries answer false, like real browsers. */
function fakeWindow({ width = 1280, height = 800, dpr = 2, matches = [], decode } = {}) {
  return {
    screen: { width, height },
    devicePixelRatio: dpr,
    matchMedia: (q) => ({ matches: matches.includes(q) }),
    navigator: decode === undefined ? {} : { mediaCapabilities: { decodingInfo: async () => ({ supported: decode }) } },
  };
}
const HDR_TABLET = ['(dynamic-range: standard)', '(dynamic-range: high)', '(color-gamut: srgb)', '(color-gamut: p3)'];

beforeEach(() => localStorage.clear());

describe('auto-detection', () => {
  test('HDR and gamut come from media queries; an engine that does not know them reports null', () => {
    expect(detectColor(fakeWindow({ matches: HDR_TABLET }))).toEqual({ hdr: true, gamut: 'p3' });
    expect(detectColor(fakeWindow({ matches: ['(dynamic-range: standard)', '(color-gamut: srgb)'] }))).toEqual({ hdr: false, gamut: 'srgb' });
    expect(detectColor(fakeWindow({ matches: ['(dynamic-range: standard)', '(video-dynamic-range: high)'] })).hdr).toBe(true); // TV browsers: video only
    expect(detectColor(fakeWindow({ matches: [] }))).toEqual({ hdr: null, gamut: null });
    expect(detectColor({})).toEqual({ hdr: null, gamut: null });
    expect(detectColor(fakeWindow({ matches: ['(dynamic-range: standard)', '(color-gamut: srgb)', '(color-gamut: p3)', '(color-gamut: rec2020)'] })).gamut).toBe('rec2020');
  });

  test('screen size is physical pixels, landscape, even', () => {
    expect(nativeResolution(fakeWindow({ width: 1280, height: 800, dpr: 2 }))).toEqual({ width: 2560, height: 1600 });
    expect(nativeResolution(fakeWindow({ width: 820, height: 1180, dpr: 2 }))).toEqual({ width: 2360, height: 1640 }); // portrait iPad Air
    expect(nativeResolution(fakeWindow({ width: 1536, height: 864, dpr: 1.25 }))).toEqual({ width: 1920, height: 1080 }); // Windows 125 %
    expect(nativeResolution(fakeWindow({ width: 1401, height: 876, dpr: 2 }))).toEqual({ width: 2802, height: 1752 });
    expect(nativeResolution({})).toBeNull();
  });

  test('refresh rate snaps to common rates within 4 %', async () => {
    expect(snapRefresh(59.7)).toBe(60);
    expect(snapRefresh(119.2)).toBe(120);
    expect(snapRefresh(143)).toBe(144);
    expect(snapRefresh(110)).toBe(110);
    expect(snapRefresh(0)).toBeNull();
    let t = 0;
    const raf = (cb) => setTimeout(() => cb((t += 1000 / 120)), 0);
    expect(await measureRefresh({ frames: 20, raf })).toBe(120);
    expect(await measureRefresh({ raf: null })).toBeNull();
  });

  test('detectDisplay combines everything and explains the gaps', async () => {
    const hdr = await detectDisplay({ win: fakeWindow({ width: 1400, height: 876, matches: HDR_TABLET, decode: true }), measure: async () => 120 });
    expect(hdr).toMatchObject({ width: 2800, height: 1752, refreshHz: 120, hdr: true, gamut: 'p3', hdrDecode: true, notes: [] });

    const sdr = await detectDisplay({ win: fakeWindow({ matches: ['(dynamic-range: standard)'] }), measure: async () => 60 });
    expect(sdr.hdr).toBe(false);
    expect(sdr.notes.join(' ')).toMatch(/60 Hz or less.*No HDR reported/s);

    const blind = await detectDisplay({ win: {}, measure: async () => null });
    expect(blind.notes.join(' ')).toMatch(/screen size.*refresh rate.*cannot tell whether the screen supports HDR/s);
  });

  test('presets are recognised again from their values', () => {
    expect(presetFor({ mode: 'hdr', hdrPeakNits: 600, sdrWhiteNits: 200 })).toBe('hdr-mobile');
    expect(presetFor({ mode: 'sdr', hdrPeakNits: null, sdrWhiteNits: null })).toBe('sdr');
    expect(presetFor({ mode: 'hdr', hdrPeakNits: 750, sdrWhiteNits: 200 })).toBe('custom');
  });
});

describe('Devices Profile colour', () => {
  const detect = async () => ({ width: 2800, height: 1752, refreshHz: 120, hdr: true, gamut: 'p3', hdrDecode: true, notes: [] });

  test('Auto-Detect fills size, rate and HDR; the result is saved with the device', async () => {
    const api = fakeApi({ [`GET ${PATH}`]: () => ({ profiles: [] }), [`POST ${PATH}`]: (body) => ({ profile: { id: 3, ...body } }) });
    renderWithApp(<DevicesProfile plugin={plugin} api={api} user={user} detect={detect} />, { api });
    fireEvent.change(await screen.findByLabelText('Device name'), { target: { value: 'Tab S9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Auto-Detect this screen' }));
    expect(await screen.findByText('Detected on this device')).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Resolution' }).value).toBe('2800x1752');
    expect(screen.getByRole('combobox', { name: 'Refresh rate (Hz)' }).value).toBe('120');
    const color = within(screen.getByRole('region', { name: 'Colour mode' }));
    expect(color.getByRole('status').textContent).toBe('HDR');
    expect(color.getByText(/This device and the gaming PC both support HDR/)).toBeTruthy();
    expect(color.getByText(/turn HDR on/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Save device' }));
    await screen.findByText('this device');
    expect(api.calls.find((c) => c.method === 'POST').body).toEqual({
      name: 'Tab S9',
      width: 2800,
      height: 1752,
      refreshHz: 120,
      colorMode: 'auto',
      hdrPeakNits: null,
      sdrWhiteNits: null,
      detected: { hdr: true, gamut: 'p3' },
    });
  });

  test('choosing SDR, a preset, and bad brightness values', async () => {
    const api = fakeApi({ [`GET ${PATH}`]: () => ({ profiles: [] }), [`POST ${PATH}`]: (body) => ({ profile: { id: 3, ...body } }) });
    renderWithApp(<DevicesProfile plugin={plugin} api={api} user={user} />, { api });
    fireEvent.change(await screen.findByLabelText('Device name'), { target: { value: 'TV' } });
    fireEvent.change(screen.getByLabelText('Preset'), { target: { value: 'hdr-tv' } });
    expect(screen.getByRole('button', { name: 'HDR' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByLabelText(/HDR peak brightness/).value).toBe('1000');
    fireEvent.change(screen.getByLabelText(/SDR content brightness/), { target: { value: '600' } });
    expect(screen.getByText(/Enter 80 to 480/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save device' }).disabled).toBe(true);
    expect(screen.getByLabelText('Preset').value).toBe('custom');

    fireEvent.click(screen.getByRole('button', { name: 'SDR' }));
    expect(screen.queryByLabelText(/HDR peak brightness/)).toBeNull(); // hidden: nothing to set for SDR
    expect(within(screen.getByRole('region', { name: 'Colour mode' })).getByText(/leave HDR off/)).toBeTruthy();
  });

  test('the list shows each device\'s colour mode; editing keeps it', async () => {
    const TAB = { id: 5, name: 'Tab', width: 2800, height: 1752, refreshHz: 120, color: { mode: 'auto', hdrPeakNits: 600, sdrWhiteNits: null, clientHdr: true, clientGamut: 'p3', detectedAt: 1 } };
    const PHONE = { id: 6, name: 'Phone', width: 2340, height: 1080, refreshHz: 60, color: { mode: 'sdr', hdrPeakNits: null, sdrWhiteNits: null, clientHdr: true, clientGamut: 'p3', detectedAt: 1 } };
    const api = fakeApi({ [`GET ${PATH}`]: () => ({ profiles: [PHONE, TAB] }), [`PUT ${PATH}/:id`]: (body) => ({ profile: { ...TAB, ...body } }) });
    renderWithApp(<DevicesProfile plugin={plugin} api={api} user={user} />, { api });
    const row = async (name) => within((await screen.findByText(name)).closest('li'));
    expect((await row('Tab')).getByText('HDR · auto')).toBeTruthy();
    expect((await row('Phone')).getByText('SDR')).toBeTruthy();
    fireEvent.click((await row('Tab')).getByRole('button', { name: 'Edit Tab' }));
    expect(screen.getByLabelText(/HDR peak brightness/).value).toBe('600');
    expect(screen.getByText(/HDR screen detected, Display P3/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save device' }));
    await waitFor(() => expect(api.calls.some((c) => c.method === 'PUT')).toBe(true));
    const body = api.calls.find((c) => c.method === 'PUT').body;
    expect(body).toMatchObject({ colorMode: 'auto', hdrPeakNits: 600, sdrWhiteNits: null });
    expect('detected' in body).toBe(false); // not re-detected: the stored detection stays
  });
});

describe('session', () => {
  test('the panel shows what the session streams and why', async () => {
    const session = { id: 11, status: 'active', deviceProfileId: 5, colorProfile: { mode: 'hdr', effective: 'sdr', reason: 'host-sdr-only', warnings: ['host-sdr-only'], hostHdr: false, device: 'Tab' } };
    const api = fakeApi({ [`GET ${PATH}`]: () => ({ profiles: [] }) });
    renderWithApp(<DisplayPanel plugin={plugin} api={api} user={user} session={session} />, { api });
    const notice = within(await screen.findByRole('region', { name: 'Colour mode' }));
    expect(notice.getByText('Colour this session (Tab)')).toBeTruthy();
    expect(notice.getByRole('status').textContent).toBe('SDR');
    expect(notice.getByText(/EDID, HDMI dummy plug or monitor/)).toBeTruthy();
    expect(notice.getByText(/washed-out colours/)).toBeTruthy();
  });

  test('session starts carry the device chosen in this browser', () => {
    expect(deviceProfileBody(user)).toEqual({});
    writeThisDevice(user, 5);
    expect(deviceProfileBody(user)).toEqual({ deviceProfileId: 5 });
    expect(deviceProfileBody(makeUser({ id: 2 }))).toEqual({});
  });
});
