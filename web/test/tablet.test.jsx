/**
 * Tablet & handheld mode: profile resolution, controller input, spatial focus,
 * pass-through, and the quick bar / settings / session-start integration.
 */
import { describe, expect, test, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithApp, fakeApi, makePc, makeUser } from './helpers.jsx';
import { detectTouchFirst, readControllerNav, readDevicePref, resolveProfile, writeControllerNav, writeDevicePref } from '../src/lib/uiProfile.js';
import { pickNext } from '../src/lib/gamepad/spatial.js';
import { createGamepadNavigator, readPressed, REPEAT_DELAY_MS, REPEAT_RATE_MS } from '../src/lib/gamepad/navigator.js';
import { createDomActions, moveFocus } from '../src/lib/gamepad/actions.js';
import { TestUiProfileProvider, UiProfileProvider, useUiProfile } from '../src/UiProfileContext.jsx';
import QuickActionBar from '../src/components/QuickActionBar.jsx';
import DisplaySettings from '../src/components/DisplaySettings.jsx';
import { ConnectNowDialog } from '../src/views/Fleet.jsx';

const rect = (left, top, width = 100, height = 40) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top });

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

describe('profile resolution', () => {
  test('server off > device > account > touch > controller > standard', () => {
    expect(resolveProfile({ serverMode: 'off', devicePref: 'tablet', accountPref: 'tablet', touchFirst: true })).toEqual({ profile: 'standard', source: 'server-off' });
    expect(resolveProfile({ devicePref: 'standard', accountPref: 'tablet', touchFirst: true })).toEqual({ profile: 'standard', source: 'device' });
    expect(resolveProfile({ accountPref: 'tablet' })).toEqual({ profile: 'tablet', source: 'account' });
    expect(resolveProfile({ accountPref: 'standard', touchFirst: true })).toEqual({ profile: 'standard', source: 'account' });
    expect(resolveProfile({ touchFirst: true })).toEqual({ profile: 'tablet', source: 'auto-touch' });
    expect(resolveProfile({ gamepad: true })).toEqual({ profile: 'tablet', source: 'auto-controller' });
    expect(resolveProfile({})).toEqual({ profile: 'standard', source: 'default' });
  });

  test('touch-first detection needs a coarse pointer plus no hover or touch points', () => {
    const win = (q, touchPoints = 0) => ({ matchMedia: (query) => ({ matches: q.includes(query) }), navigator: { maxTouchPoints: touchPoints } });
    expect(detectTouchFirst(win(['(pointer: coarse)', '(hover: none)']))).toBe(true);
    expect(detectTouchFirst(win(['(pointer: coarse)'], 10))).toBe(true);
    expect(detectTouchFirst(win(['(hover: none)'], 10))).toBe(false); // fine pointer (mouse) wins
    expect(detectTouchFirst({})).toBe(false);
  });

  test('device override and controller setting persist per browser', () => {
    const win = { localStorage: memoryStorage() };
    expect(readDevicePref(win)).toBe(null);
    writeDevicePref('tablet', win);
    expect(readDevicePref(win)).toBe('tablet');
    writeDevicePref(null, win);
    expect(readDevicePref(win)).toBe(null);
    writeDevicePref('bogus', win);
    expect(readDevicePref(win)).toBe(null);
    expect(readControllerNav(win)).toBe(true);
    writeControllerNav(false, win);
    expect(readControllerNav(win)).toBe(false);
  });
});

describe('spatial navigation', () => {
  // 2 x 2 grid of cards plus a wide button below.
  const rects = [rect(0, 0), rect(200, 0), rect(0, 100), rect(200, 100), rect(0, 200, 300)];
  test('moves within rows and columns, -1 at the edge', () => {
    expect(pickNext(rects[0], rects, 'right')).toBe(1);
    expect(pickNext(rects[0], rects, 'down')).toBe(2);
    expect(pickNext(rects[3], rects, 'left')).toBe(2);
    expect(pickNext(rects[3], rects, 'up')).toBe(1);
    expect(pickNext(rects[2], rects, 'down')).toBe(4);
    expect(pickNext(rects[0], rects, 'up')).toBe(-1);
    expect(pickNext(null, rects, 'down')).toBe(0);
    expect(pickNext(rects[0], [], 'down')).toBe(-1);
  });
});

function pad(pressed = [], axes = [0, 0]) {
  const buttons = Array.from({ length: 17 }, (_, i) => ({ pressed: pressed.includes(i), value: pressed.includes(i) ? 1 : 0 }));
  return { id: 'Xbox Wireless Controller', connected: true, buttons, axes };
}

function fakeWin() {
  const state = { pads: [], hidden: false, focused: true };
  const win = {
    state,
    navigator: { getGamepads: () => state.pads },
    document: { get visibilityState() { return state.hidden ? 'hidden' : 'visible'; }, hasFocus: () => state.focused },
  };
  return win;
}

describe('controller input', () => {
  test('standard mapping and stick deadzone', () => {
    expect([...readPressed([pad([0, 12])])].sort()).toEqual(['confirm', 'up']);
    expect([...readPressed([pad([], [0.9, 0.1])])]).toEqual(['right']);
    expect([...readPressed([pad([], [0.3, -0.4])])]).toEqual([]);
    expect([...readPressed([null, pad([4, 5, 9])])].sort()).toEqual(['menu', 'nextTab', 'prevTab']);
  });

  test('edges fire once, directions repeat after a delay', () => {
    const win = fakeWin();
    const onAction = vi.fn();
    const nav = createGamepadNavigator({ win, onAction });
    win.state.pads = [pad([0, 13])];
    nav.poll(0);
    nav.poll(50);
    expect(onAction.mock.calls.map((c) => c[0]).sort()).toEqual(['confirm', 'down']);
    onAction.mockClear();
    nav.poll(REPEAT_DELAY_MS + 1);
    nav.poll(REPEAT_DELAY_MS + 1 + REPEAT_RATE_MS);
    expect(onAction.mock.calls.map((c) => c[0])).toEqual(['down', 'down']); // confirm never repeats
  });

  test('pass-through: silent while the page is hidden or blurred, held buttons latch', () => {
    const win = fakeWin();
    const onAction = vi.fn();
    const nav = createGamepadNavigator({ win, onAction });
    win.state.hidden = true; // Moonlight in front
    win.state.pads = [pad([0])];
    nav.poll(0);
    expect(onAction).not.toHaveBeenCalled();
    win.state.hidden = false; // back in the portal, A still held from the game
    nav.poll(16);
    expect(onAction).not.toHaveBeenCalled();
    win.state.pads = [pad([])]; // released
    nav.poll(32);
    win.state.pads = [pad([0])]; // a fresh press works
    nav.poll(48);
    expect(onAction).toHaveBeenCalledWith('confirm');

    onAction.mockClear();
    win.state.focused = false;
    win.state.pads = [pad([13])];
    nav.poll(64);
    expect(onAction).not.toHaveBeenCalled();
  });

  test('the isEnabled gate (setting or passthrough region) also silences input', () => {
    const win = fakeWin();
    const onAction = vi.fn();
    let enabled = false;
    const nav = createGamepadNavigator({ win, onAction, isEnabled: () => enabled });
    win.state.pads = [pad([1])];
    nav.poll(0);
    enabled = true;
    nav.poll(16);
    expect(onAction).not.toHaveBeenCalled(); // latched until released
  });
});

describe('DOM actions', () => {
  function grid() {
    document.body.innerHTML = `
      <nav aria-label="Main"><a href="/" aria-current="page">Fleet</a><a href="/book">Book</a></nav>
      <button id="a">A</button><button id="b">B</button><input id="t" type="text" />`;
    const place = { a: rect(0, 100), b: rect(200, 100), t: rect(0, 200) };
    for (const [id, r] of Object.entries(place)) document.getElementById(id).getBoundingClientRect = () => r;
    document.querySelectorAll('nav a').forEach((a, i) => {
      a.getBoundingClientRect = () => rect(i * 100, 0);
    });
  }

  test('D-pad moves focus spatially; left/right inside a text field keep the caret', () => {
    grid();
    document.getElementById('a').focus();
    moveFocus(document, 'right');
    expect(document.activeElement.id).toBe('b');
    moveFocus(document, 'down');
    expect(document.activeElement.id).toBe('t');
    expect(moveFocus(document, 'right')).toBe(null);
    expect(document.activeElement.id).toBe('t');
  });

  test('A clicks, B sends Escape, LB/RB cycle pages, X and Start call the app', () => {
    grid();
    const clicked = vi.fn();
    document.getElementById('a').addEventListener('click', clicked);
    const escape = vi.fn((e) => e.key === 'Escape');
    document.addEventListener('keydown', escape);
    const navClicks = [];
    document.querySelectorAll('nav a').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); navClicks.push(a.textContent); }));
    const handlers = { openSession: vi.fn(), focusQuickBar: vi.fn() };
    const act = createDomActions(window, handlers);
    document.getElementById('a').focus();
    act('confirm');
    expect(clicked).toHaveBeenCalledTimes(1);
    act('back');
    expect(escape).toHaveBeenCalled();
    act('nextTab');
    expect(navClicks).toEqual(['Book']);
    act('keyboard');
    expect(document.activeElement.id).toBe('t');
    act('session');
    act('menu');
    expect(handlers.openSession).toHaveBeenCalled();
    expect(handlers.focusQuickBar).toHaveBeenCalled();
    document.removeEventListener('keydown', escape);
  });
});

describe('components', () => {
  test('quick-action bar only renders in the tablet profile', () => {
    const { unmount } = renderWithApp(
      <TestUiProfileProvider value={{ active: true, profile: 'standard' }}>
        <QuickActionBar onOpenSettings={() => {}} />
      </TestUiProfileProvider>,
    );
    expect(screen.queryByRole('navigation', { name: 'Quick actions' })).toBe(null);
    unmount();

    const openSession = vi.fn();
    const onOpenSettings = vi.fn();
    renderWithApp(
      <TestUiProfileProvider value={{ active: true, profile: 'tablet', gamepad: true }}>
        <QuickActionBar onOpenSettings={onOpenSettings} />
      </TestUiProfileProvider>,
      { sessions: { sessions: [{ id: 11, status: 'active' }], openSession } },
    );
    const bar = screen.getByRole('navigation', { name: 'Quick actions' });
    expect(within(bar).getByRole('link', { name: /Fleet/ }).getAttribute('aria-current')).toBe('page');
    fireEvent.click(within(bar).getByRole('button', { name: /Session/ }));
    expect(openSession).toHaveBeenCalledWith(11);
    expect(within(bar).getByRole('button', { name: /Keyboard/ })).toBeTruthy();
    fireEvent.click(within(bar).getByRole('button', { name: /Display/ }));
    expect(onOpenSettings).toHaveBeenCalled();
  });

  test('display settings change the device layout and save the account default', async () => {
    const setDevicePref = vi.fn();
    const setAccountPref = vi.fn(async () => {});
    renderWithApp(
      <TestUiProfileProvider value={{ active: true, profile: 'standard', setDevicePref, setAccountPref, accountPref: 'auto', controllerNav: true }}>
        <DisplaySettings onClose={() => {}} />
      </TestUiProfileProvider>,
    );
    const device = screen.getByRole('group', { name: 'Layout on this device' });
    fireEvent.click(within(device).getByRole('button', { name: 'Tablet & handheld' }));
    expect(setDevicePref).toHaveBeenCalledWith('tablet');
    fireEvent.click(within(device).getByRole('button', { name: 'Automatic' }));
    expect(setDevicePref).toHaveBeenLastCalledWith(null);
    const account = screen.getByRole('group', { name: 'Account default layout' });
    fireEvent.click(within(account).getByRole('button', { name: 'Tablet & handheld' }));
    await waitFor(() => expect(setAccountPref).toHaveBeenCalledWith('tablet'));
    expect(screen.getByRole('table', { name: 'Controller buttons' })).toBeTruthy();
  });

  test('the Windows tablet mode toggle only shows when the server can apply it, and saves it', async () => {
    const setForceTabletMode = vi.fn(async () => {});
    const { unmount } = renderWithApp(
      <TestUiProfileProvider value={{ active: true, profile: 'tablet', hostTabletMode: false, setForceTabletMode }}>
        <DisplaySettings onClose={() => {}} />
      </TestUiProfileProvider>,
    );
    expect(screen.queryByRole('checkbox', { name: /Force Windows tablet mode/ })).toBeNull();
    unmount();

    renderWithApp(
      <TestUiProfileProvider value={{ active: true, profile: 'tablet', hostTabletMode: true, forceTabletMode: false, setForceTabletMode }}>
        <DisplaySettings onClose={() => {}} />
      </TestUiProfileProvider>,
    );
    const box = screen.getByRole('checkbox', { name: /Force Windows tablet mode/ });
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    await waitFor(() => expect(setForceTabletMode).toHaveBeenCalledWith(true));
  });

  test('the provider saves forceTabletMode through /api/me/preferences', async () => {
    const api = fakeApi({ 'PUT /api/me/preferences': () => ({ user: makeUser({ forceTabletMode: true }) }) });
    let ctx = null;
    function Grab() {
      ctx = useUiProfile();
      return null;
    }
    renderWithApp(
      <UiProfileProvider>
        <Grab />
      </UiProfileProvider>,
      { api, user: makeUser({ forceTabletMode: false }), ctx: { me: { app: { tabletHandheld: { mode: 'auto', hostTouchHelpers: true, hostTabletMode: true } } } } },
    );
    await waitFor(() => expect(ctx?.hostTabletMode).toBe(true));
    expect(ctx.forceTabletMode).toBe(false);
    await ctx.setForceTabletMode(true);
    expect(api.calls.find((c) => c.url === '/api/me/preferences').body).toEqual({ forceTabletMode: true });
  });

  test('sessions started in tablet mode report clientProfile', async () => {
    const api = fakeApi({
      'GET /api/plugins/playtime-quota/me': () => ({ usage: { remainingSeconds: null }, history: [] }),
      'POST /api/sessions/connect-now': () => ({ booking: { id: 7 }, session: { id: 11, status: 'provisioning', bookingId: 7 } }),
    });
    renderWithApp(
      <TestUiProfileProvider value={{ active: true, profile: 'tablet' }}>
        <ConnectNowDialog pc={makePc()} onClose={() => {}} />
      </TestUiProfileProvider>,
      { api, sessions: { upsert: vi.fn(), openSession: vi.fn() } },
    );
    fireEvent.click(await screen.findByRole('button', { name: /start session/i }));
    await waitFor(() => expect(api.calls.some((c) => c.url === '/api/sessions/connect-now')).toBe(true));
    expect(api.calls.find((c) => c.url === '/api/sessions/connect-now').body).toEqual({ pcId: 1, minutes: 60, clientProfile: 'tablet' });
  });

  test('the provider applies the account preference to <html>', async () => {
    renderWithApp(
      <UiProfileProvider>
        <span>app</span>
      </UiProfileProvider>,
      { user: makeUser({ uiProfile: 'tablet' }) },
    );
    await waitFor(() => expect(document.documentElement.dataset.uiProfile).toBe('tablet'));
  });
});
