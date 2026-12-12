/**
 * VPN: platform detection and what the site can switch per platform, the
 * one-time setup panel, the after-session banner, and disconnect wiring.
 */
import { describe, expect, test, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { APP_CONFIG, fakeApi, renderWithApp } from './helpers.jsx';
import {
  androidOpenAppUrl,
  DEFAULT_SHORTCUTS,
  detectPlatform,
  loadShortcutPrefs,
  runVpnToggle,
  saveShortcutPrefs,
  shortcutUrl,
  vpnToggle,
} from '../src/lib/vpnClient.js';
import { VpnOffBanner, VpnSettings } from '../src/components/Vpn.jsx';
import { SessionProvider, useSessions } from '../src/SessionContext.jsx';
import SessionModal from '../src/views/SessionModal.jsx';

const UA = {
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  ipad: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  android: 'Mozilla/5.0 (Linux; Android 15; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
};

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

describe('vpnClient', () => {
  test('detects iOS (including iPadOS desktop mode), Android and desktops', () => {
    expect(detectPlatform({ userAgent: UA.iphone })).toBe('ios');
    expect(detectPlatform({ userAgent: UA.ipad, maxTouchPoints: 5 })).toBe('ios');
    expect(detectPlatform({ userAgent: UA.ipad, maxTouchPoints: 0 })).toBe('macos');
    expect(detectPlatform({ userAgent: UA.android })).toBe('android');
    expect(detectPlatform({ userAgent: UA.windows })).toBe('windows');
    expect(detectPlatform({})).toBe('other');
  });

  test('iOS: automatic only after the Shortcuts setup; otherwise instructions', () => {
    expect(vpnToggle('ios', 'off').mode).toBe('manual');
    expect(vpnToggle('ios', 'off').href).toBeNull();
    const t = vpnToggle('ios', 'off', { ...DEFAULT_SHORTCUTS, enabled: true });
    expect(t.mode).toBe('automatic');
    expect(t.href).toBe('shortcuts://run-shortcut?name=tcnical%20VPN%20Off');
    expect(vpnToggle('ios', 'on', { enabled: true, on: 'Game VPN & on', off: 'x' }).href).toBe(shortcutUrl('Game VPN & on'));
    expect(shortcutUrl('Game VPN & on')).toBe('shortcuts://run-shortcut?name=Game%20VPN%20%26%20on');
  });

  test('Android: one tap opens the WireGuard app (Play Store fallback); a browser cannot toggle it', () => {
    const t = vpnToggle('android', 'off');
    expect(t.mode).toBe('open-app');
    expect(t.href).toBe(androidOpenAppUrl());
    expect(t.href).toMatch(/^intent:\/\/#Intent;.*package=com\.wireguard\.android;/);
    expect(t.href).toContain('S.browser_fallback_url=https%3A%2F%2Fplay.google.com');
    expect(t.steps).toMatch(/turn it off/);
  });

  test('desktops get instructions only', () => {
    for (const p of ['windows', 'macos', 'linux', 'other']) {
      const t = vpnToggle(p, 'off');
      expect(t.mode).toBe('manual');
      expect(t.href).toBeNull();
      expect(t.steps.length).toBeGreaterThan(10);
    }
    expect(vpnToggle('windows', 'on').steps).toMatch(/Activate/);
  });

  test('Shortcut prefs round-trip and fall back to defaults', () => {
    const s = memoryStorage();
    expect(loadShortcutPrefs(s)).toEqual(DEFAULT_SHORTCUTS);
    saveShortcutPrefs({ enabled: true, on: 'A', off: 'B' }, s);
    expect(loadShortcutPrefs(s)).toEqual({ enabled: true, on: 'A', off: 'B' });
    s.setItem('tcnical.vpnShortcuts', '{bad json');
    expect(loadShortcutPrefs(s)).toEqual(DEFAULT_SHORTCUTS);
  });

  test('runVpnToggle navigates only when there is a link', () => {
    const win = { location: { href: 'https://play.tcnical.com/' } };
    expect(runVpnToggle(vpnToggle('windows', 'off'), win)).toBe(false);
    expect(runVpnToggle(vpnToggle('ios', 'off', { ...DEFAULT_SHORTCUTS, enabled: true }), win)).toBe(true);
    expect(win.location.href).toBe('shortcuts://run-shortcut?name=tcnical%20VPN%20Off');
  });
});

describe('VpnOffBanner', () => {
  const app = (vpn) => ({ ctx: { app: { ...APP_CONFIG, vpn } } });

  test('per-session full tunnel: urgent "restore normal internet" banner', () => {
    const dismissEnded = vi.fn();
    renderWithApp(<VpnOffBanner />, { ...app({ persistentProfiles: false, fullTunnel: true }), sessions: { ended: { id: 3, pcName: 'PC1', vpnProfile: false }, dismissEnded } });
    expect(screen.getByRole('alert').textContent).toMatch(/Turn off the VPN to restore normal internet/);
    expect(screen.getByText(/this device has no internet/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /It is off/ }));
    expect(dismissEnded).toHaveBeenCalled();
  });

  test('persistent profile: calm hint, internet unaffected', () => {
    renderWithApp(<VpnOffBanner />, { ...app({ persistentProfiles: true, fullTunnel: false }), sessions: { ended: { id: 3, pcName: 'PC1', vpnProfile: true }, dismissEnded: () => {} } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status').textContent).toMatch(/stays set up for next time/);
  });

  test('nothing when no session ended', () => {
    const { container } = renderWithApp(<VpnOffBanner />, { sessions: { ended: null } });
    expect(container.textContent).toBe('');
  });
});

describe('VpnSettings', () => {
  const activeProfile = { id: 4, status: 'active', peerIp: '10.10.50.100', allowedIps: ['10.10.50.0/24'], createdAt: 1, activatedAt: 1, lastDownloadedAt: null, revokedAt: null, revokeReason: null, lastHandshakeAt: Date.now() - 30_000 };

  test('one-time setup posts once and then shows the QR code and download', async () => {
    let profile = null;
    const api = fakeApi({
      'GET /api/me/vpn': () => ({ enabled: true, profile }),
      'POST /api/me/vpn': () => {
        profile = activeProfile;
        return { profile };
      },
      'GET /api/me/vpn/config': () => ({ fileName: 'alexvpn.conf', config: '[Interface]', qrSvg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>', peerIp: '10.10.50.100' }),
    });
    renderWithApp(<VpnSettings onClose={() => {}} />, { api });
    fireEvent.click(await screen.findByRole('button', { name: /Set up my VPN/ }));
    expect(await screen.findByRole('img', { name: /QR code/ })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Download profile/ }).getAttribute('href')).toBe('/api/me/vpn/config/download');
    expect(screen.getByText(/Tunnel connected/)).toBeTruthy();
    expect(api.calls.filter((c) => c.method === 'POST' && c.url === '/api/me/vpn')).toHaveLength(1);
  });

  test('a revoked profile says so and offers a new setup', async () => {
    const api = fakeApi({ 'GET /api/me/vpn': () => ({ enabled: true, profile: { ...activeProfile, status: 'revoked', revokeReason: 'admin' } }) });
    renderWithApp(<VpnSettings onClose={() => {}} />, { api });
    expect(await screen.findByText(/Your VPN profile was revoked/)).toBeTruthy();
    expect(screen.getByText(/An admin revoked it/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Set up my VPN/ })).toBeTruthy();
  });

  test('per-session mode explains the file and how to switch it off', async () => {
    const api = fakeApi({ 'GET /api/me/vpn': () => ({ enabled: false, profile: null }) });
    renderWithApp(<VpnSettings onClose={() => {}} />, { api });
    expect(await screen.findByText(/A new VPN file for every session/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Set up my VPN/ })).toBeNull();
  });
});

describe('session end wiring', () => {
  test('SessionProvider remembers a session that ended while it was running', async () => {
    const session = { id: 9, status: 'active', pc: { name: 'PC1' }, vpnProfile: true };
    const api = fakeApi({ 'GET /api/sessions/current': () => ({ sessions: [session] }) });
    let ctx = null;
    function Probe() {
      ctx = useSessions();
      return null;
    }
    const { events } = renderWithApp(
      <SessionProvider>
        <Probe />
      </SessionProvider>,
      { api },
    );
    await waitFor(() => expect(ctx.sessions).toHaveLength(1));
    expect(ctx.ended).toBeNull();
    act(() => events.emit('session', { id: 9, status: 'ended' }));
    await waitFor(() => expect(ctx.ended).toMatchObject({ id: 9, pcName: 'PC1', vpnProfile: true }));
    act(() => ctx.dismissEnded());
    await waitFor(() => expect(ctx.ended).toBeNull());
  });

  test('Disconnect in the session window records the end for the VPN banner', async () => {
    const active = { id: 11, status: 'active', pc: { id: 1, name: 'Living Room PC', ipAddress: '10.10.50.10' }, endsAt: Date.now() + 3_600_000, secondsLeft: 3600, peerIp: '10.10.50.100', configAvailable: false, sunshinePaired: true, vpnProfile: true };
    const api = fakeApi({
      'GET /api/sessions/:id': () => ({ session: active }),
      'POST /api/sessions/:id/disconnect': () => ({ session: { ...active, status: 'ending' } }),
    });
    const noteEnded = vi.fn();
    renderWithApp(<SessionModal sessionId={11} onClose={() => {}} />, { api, sessions: { noteEnded } });
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    const buttons = await screen.findAllByRole('button', { name: 'Disconnect' });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(noteEnded).toHaveBeenCalled());
    const [s, extra] = noteEnded.mock.calls[0];
    expect(s).toMatchObject({ id: 11, vpnProfile: true });
    expect(extra).toEqual({ autoAttempted: false }); // jsdom is not iOS with Shortcuts
  });
});
describe("admin users: VPN column", () => {
  test("shows the profile status and revokes it", async () => {
    const { default: AdminConsole } = await import("../src/views/admin/AdminConsole.jsx");
    const { makeUser } = await import("./helpers.jsx");
    window.history.replaceState(null, "", "/admin/users");
    const kid = makeUser({ id: 5, name: "Kim", email: "kim@example.com", vpn: { status: "active", peerIp: "10.10.50.101", revokedAt: null } });
    const api = fakeApi({
      "GET /api/admin/users": () => ({ users: [kid] }),
      "GET /api/admin/allowlist": () => ({ allowlist: [] }),
      "GET /api/admin/overview": () => ({ kpis: {}, fleet: [] }),
      "POST /api/admin/users/:id/vpn/revoke": () => ({ profile: { status: "revoked", revokedAt: 1 } }),
    });
    renderWithApp(<AdminConsole />, { api, user: makeUser({ role: "admin" }), manifest: [] });
    const tab = screen.queryByRole("tab", { name: "Users & Access" });
    if (tab) fireEvent.click(tab);
    expect(await screen.findByText("10.10.50.101")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Revoke VPN" }));
    const buttons = await screen.findAllByRole("button", { name: "Revoke VPN" });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(api.calls.some((c) => c.method === "POST" && c.url === "/api/admin/users/5/vpn/revoke")).toBe(true));
    expect(await screen.findByText("revoked")).toBeTruthy();
  });
});

describe("session window: tablet keyboard hint", () => {
  const base = { id: 12, status: "active", pc: { id: 1, name: "Living Room PC", ipAddress: "10.10.50.10" }, endsAt: Date.now() + 3_600_000, secondsLeft: 3600, peerIp: "10.10.50.129", configAvailable: false, sunshinePaired: true };

  test("shown for sessions started from a tablet", async () => {
    const api = fakeApi({ "GET /api/sessions/:id": () => ({ session: { ...base, inputProfile: "tablet" } }) });
    renderWithApp(<SessionModal sessionId={12} onClose={() => {}} />, { api });
    expect(await screen.findByText("Typing on a tablet")).toBeTruthy();
    expect(screen.getByText("three fingers")).toBeTruthy();
  });

  test("hidden on a standard device", async () => {
    const api = fakeApi({ "GET /api/sessions/:id": () => ({ session: { ...base, inputProfile: null } }) });
    renderWithApp(<SessionModal sessionId={12} onClose={() => {}} />, { api });
    expect(await screen.findByText(/Moonlight is paired/)).toBeTruthy();
    expect(screen.queryByText("Typing on a tablet")).toBeNull();
  });
});
