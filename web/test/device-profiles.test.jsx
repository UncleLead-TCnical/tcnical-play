/**
 * Devices Profile module: load thresholds, the searchable pickers, and the
 * gaming performance notice in the form, the list and the session panel.
 */
import { beforeEach, describe, expect, test } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { fakeApi, makePc, makeUser, renderWithApp } from './helpers.jsx';
import { ApiError } from '../src/lib/api.js';
import AppShell from '../src/components/AppShell.jsx';
import SessionModal from '../src/views/SessionModal.jsx';
import { DevicesProfile, DisplayPanel } from '../src/plugins/device-profiles/index.jsx';
import { assessDisplay, parseRefresh, parseResolution, REFRESH_RATES, RESOLUTIONS, searchOptions } from '../src/plugins/device-profiles/displayLoad.js';

const plugin = { id: 'device-profiles', name: 'Devices Profile', apiBase: '/api/plugins/device-profiles' };
const MANIFEST = [
  {
    ...plugin,
    adminTabs: [],
    fleetCardActions: [],
    sessionPanels: [{ id: 'display', label: 'Display & performance', icon: 'monitor', order: 30, roles: ['admin', 'member'] }],
    userMenuItems: [{ id: 'devices-profile', label: 'Devices Profile', icon: 'monitor', order: 30, roles: ['admin', 'member'] }],
  },
];
const PATH = '/api/plugins/device-profiles/profiles';
const TV = { id: 1, name: 'TV', width: 3840, height: 2160, refreshHz: 60 };
const LAPTOP = { id: 2, name: 'Laptop', width: 1920, height: 1080, refreshHz: 60 };
const user = makeUser();

const notice = () => screen.getByRole('region', { name: 'Gaming performance' });
const level = () => notice().dataset.level;
const type = (label, value) => fireEvent.change(screen.getByRole('combobox', { name: label }), { target: { value } });
const rate = (width, height, refreshHz) => assessDisplay({ width, height, refreshHz }).level;

beforeEach(() => localStorage.clear());

describe('load thresholds', () => {
  test.each([
    [1280, 720, 60, 'standard'],
    [1920, 1080, 60, 'standard'],
    [1920, 1200, 75, 'standard'],
    [1920, 1080, 89.9, 'standard'],
    [1920, 1080, 90, 'elevated'],
    [2560, 1440, 60, 'elevated'],
    [2560, 1600, 60, 'elevated'],
    [2360, 1640, 60, 'elevated'], // native tablet size
    [1752, 2800, 60, 'elevated'], // portrait
    [2560, 1440, 100, 'elevated'],
    [1920, 1080, 119.9, 'elevated'],
    [1920, 1080, 120, 'high'],
    [2560, 1440, 144, 'high'],
    [3440, 1440, 100, 'high'], // about 4K60 in total
    [5120, 1440, 60, 'high'],
    [3840, 2160, 30, 'high'],
    [7680, 4320, 60, 'high'],
  ])('%i x %i at %d Hz is %s', (w, h, hz, expected) => {
    expect(rate(w, h, hz)).toBe(expected);
  });

  test('one known value is enough; nothing usable is "unknown"', () => {
    expect(rate(3840, 2160, null)).toBe('high');
    expect(rate(undefined, undefined, 120)).toBe('high');
    expect(rate(1920, undefined, undefined)).toBe('unknown');
    expect(assessDisplay().level).toBe('unknown');
    expect(assessDisplay({ width: 3840, height: 2160, refreshHz: 60 }).relative).toBe(4);
  });

  test('parsing accepts custom and native values, refuses the rest', () => {
    expect(parseResolution('2800x1752')).toEqual({ width: 2800, height: 1752, refreshHz: null });
    expect(parseResolution(' 2560 × 1440 @ 59,94 Hz ')).toEqual({ width: 2560, height: 1440, refreshHz: 59.94 });
    for (const bad of ['', '1920', '1920x', '1920x10', '99999x1080', 'abc', '1920x1080 foo']) expect(parseResolution(bad)).toBeNull();
    expect(parseRefresh('120hz')).toBe(120);
    for (const bad of ['', '1', '12', '999', 'fast', '60.12345']) expect(parseRefresh(bad)).toBeNull();
  });

  test('every preset can be parsed, and search matches value or label', () => {
    expect(RESOLUTIONS.filter((o) => !parseResolution(o.value))).toEqual([]);
    expect(REFRESH_RATES.filter((o) => !parseRefresh(o.value))).toEqual([]);
    expect(searchOptions(RESOLUTIONS, '4k').map((o) => o.value)).toEqual(['3840x2160']);
    expect(searchOptions(RESOLUTIONS, 'ipad pro 12').map((o) => o.value)).toEqual(['2732x2048']);
    expect(searchOptions(RESOLUTIONS, '2560 1440').map((o) => o.value)).toEqual(['2560x1440']);
  });
});

describe('Devices Profile form', () => {
  const open = async (routes = {}, opts = {}) => {
    const api = fakeApi({ [`GET ${PATH}`]: () => ({ profiles: [] }), ...routes });
    renderWithApp(<DevicesProfile plugin={plugin} api={api} user={user} />, { api, ...opts });
    await screen.findByLabelText('Device name');
    return api;
  };

  test('the notice is always there and highlights while typing, then calms down again', async () => {
    await open();
    expect(level()).toBe('standard');
    expect(notice().textContent).toMatch(/GPU and video encoder.*less time per frame.*power and heat.*bandwidth.*latency/s);
    type('Resolution', '2560x1440');
    expect(level()).toBe('elevated');
    expect(within(notice()).getByRole('status').textContent).toBe('Elevated load');
    expect(notice().textContent).toMatch(/step down to a 1080p-class resolution\./);
    type('Refresh rate (Hz)', '144');
    expect(level()).toBe('high');
    expect(within(notice()).getByRole('status').textContent).toBe('High load');
    expect(notice().textContent).toMatch(/1080p-class resolution or 60 Hz/);
    type('Resolution', '1920x1080');
    expect(level()).toBe('high'); // the refresh rate alone
    expect(notice().textContent).toMatch(/step down to 60 Hz\./);
    type('Refresh rate (Hz)', '60');
    expect(level()).toBe('standard');
  });

  test('picking from the searchable list highlights too', async () => {
    await open();
    const box = screen.getByRole('combobox', { name: 'Resolution' });
    fireEvent.click(box);
    expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(RESOLUTIONS.length); // full list before typing
    fireEvent.change(box, { target: { value: '4k' } });
    fireEvent.click(screen.getByRole('option', { name: /3840 × 2160/ }));
    expect(box.value).toBe('3840x2160');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(level()).toBe('high');
  });

  test('keyboard: arrows and Enter choose without submitting; Escape closes only the list', async () => {
    const api = await open();
    const box = screen.getByRole('combobox', { name: 'Refresh rate (Hz)' });
    fireEvent.change(box, { target: { value: '12' } });
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(box.value).toBe('120');
    expect(level()).toBe('high');
    let reached = 0;
    const onKey = () => (reached += 1);
    document.addEventListener('keydown', onKey);
    fireEvent.click(box);
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(reached).toBe(0);
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(reached).toBe(1);
    document.removeEventListener('keydown', onKey);
    expect(api.calls.some((c) => c.method === 'POST')).toBe(false);
  });

  test('a custom tablet size saves as numbers; "size@rate" fills both fields; invalid input cannot be saved', async () => {
    const api = await open({ [`POST ${PATH}`]: (body) => ({ profile: { id: 9, ...body } }) });
    const save = screen.getByRole('button', { name: 'Save device' });
    fireEvent.change(screen.getByLabelText('Device name'), { target: { value: ' Tab ' } });
    type('Resolution', 'big');
    expect(save.disabled).toBe(true);
    expect(screen.getByText(/Enter width x height/)).toBeTruthy();
    type('Resolution', '2800x1752@59.94');
    expect(screen.getByRole('combobox', { name: 'Refresh rate (Hz)' }).value).toBe('59.94');
    fireEvent.click(save);
    expect(await screen.findByText('this device')).toBeTruthy();
    expect(api.calls.find((c) => c.method === 'POST').body).toEqual({
      name: 'Tab',
      width: 2800,
      height: 1752,
      refreshHz: 59.94,
      colorMode: 'auto',
      hdrPeakNits: null,
      sdrWhiteNits: null,
    });
    expect(level()).toBe('elevated'); // stays visible in the list, for this device
  });

  test('a refused save keeps the form and shows why', async () => {
    await open({
      [`POST ${PATH}`]: () => {
        throw new ApiError(409, 'DUPLICATE', 'Another record already uses this name.');
      },
    });
    fireEvent.change(screen.getByLabelText('Device name'), { target: { value: 'TV' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save device' }));
    expect(await screen.findByText(/already uses this name/)).toBeTruthy();
    expect(screen.getByLabelText('Device name').value).toBe('TV');
  });
});

describe('Devices Profile list', () => {
  test('choose this device, edit, and delete after a confirmation', async () => {
    const api = fakeApi({
      [`GET ${PATH}`]: () => ({ profiles: [LAPTOP, TV] }),
      [`PUT ${PATH}/:id`]: (body) => ({ profile: { id: 2, ...body } }),
      [`DELETE ${PATH}/:id`]: () => ({ ok: true }),
    });
    renderWithApp(<DevicesProfile plugin={plugin} api={api} user={user} />, { api });
    await screen.findByText('TV');
    expect(level()).toBe('unknown');
    const row = (name) => within(screen.getByText(name).closest('li'));
    expect(row('TV').getByText('High load')).toBeTruthy();
    fireEvent.click(row('TV').getByRole('button', { name: 'Use on this device' }));
    expect(level()).toBe('high');

    fireEvent.click(row('Laptop').getByRole('button', { name: 'Edit Laptop' }));
    type('Refresh rate (Hz)', '90');
    fireEvent.click(screen.getByRole('button', { name: 'Save device' }));
    expect(await screen.findByText('1920 × 1080 at 90 Hz')).toBeTruthy();
    expect(level()).toBe('high'); // editing another device does not change which one this is

    fireEvent.click(row('TV').getByRole('button', { name: 'Delete TV' }));
    expect(api.calls.some((c) => c.method === 'DELETE')).toBe(false);
    fireEvent.click(row('TV').getByRole('button', { name: 'Delete TV' }));
    await waitFor(() => expect(screen.queryByText('TV')).toBeNull());
    expect(level()).toBe('unknown');
  });

  test('opens from the user menu', async () => {
    const api = fakeApi({ [`GET ${PATH}`]: () => ({ profiles: [] }) });
    renderWithApp(<AppShell />, { api, manifest: MANIFEST });
    fireEvent.click(screen.getByRole('button', { name: /Alex/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Devices Profile' }));
    const dialog = await screen.findByRole('dialog', { name: 'Devices Profile' });
    expect(await within(dialog).findByRole('region', { name: 'Gaming performance' })).toBeTruthy();
  });
});

describe('session panel', () => {
  test('the live session shows the notice for the chosen device and follows the selection', async () => {
    const session = { id: 11, bookingId: 7, status: 'active', pc: makePc(), endsAt: Date.now() + 3_600_000, configAvailable: false, sunshinePaired: true };
    const api = fakeApi({ 'GET /api/sessions/:id': () => ({ session }), [`GET ${PATH}`]: () => ({ profiles: [LAPTOP, TV] }) });
    renderWithApp(<SessionModal sessionId={11} onClose={() => {}} />, { api, manifest: MANIFEST });
    const panel = within(await screen.findByRole('region', { name: 'Display & performance' }));
    const select = await panel.findByLabelText(/Device you are playing on/);
    expect(level()).toBe('unknown');
    fireEvent.change(select, { target: { value: '1' } });
    expect(level()).toBe('high');
    expect(panel.getByText('In Moonlight, set 3840 × 2160 and 60 FPS.')).toBeTruthy();
    fireEvent.change(select, { target: { value: '2' } });
    expect(level()).toBe('standard');
  });

  test('without saved devices the notice still shows; the choice is remembered per user', async () => {
    const empty = fakeApi({ [`GET ${PATH}`]: () => ({ profiles: [] }) });
    const first = renderWithApp(<DisplayPanel plugin={plugin} api={empty} user={user} />, { api: empty });
    expect(await screen.findByText(/Add this device under Devices Profile/)).toBeTruthy();
    expect(notice()).toBeTruthy();
    first.unmount();

    localStorage.setItem('tcnical.thisDevice.1', '1');
    const api = fakeApi({ [`GET ${PATH}`]: () => ({ profiles: [LAPTOP, TV] }) });
    const second = renderWithApp(<DisplayPanel plugin={plugin} api={api} user={user} />, { api });
    await waitFor(() => expect(level()).toBe('high'));
    second.unmount();
    renderWithApp(<DisplayPanel plugin={plugin} api={api} user={makeUser({ id: 2 })} />, { api });
    await screen.findByLabelText(/Device you are playing on/);
    expect(level()).toBe('unknown');
  });
});
