import { describe, expect, test, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithApp, fakeApi, makePc, makeUser } from './helpers.jsx';
import { ApiError } from '../src/lib/api.js';
import { LoginScreen, SetupScreen } from '../src/views/AuthScreens.jsx';
import Fleet from '../src/views/Fleet.jsx';
import SessionModal from '../src/views/SessionModal.jsx';
import AdminConsole from '../src/views/admin/AdminConsole.jsx';
import Users from '../src/views/admin/Users.jsx';
import { pcBody } from '../src/views/admin/Pcs.jsx';

const MANIFEST = [
  {
    id: 'wol-power',
    name: 'Wake-on-LAN & Power',
    apiBase: '/api/plugins/wol-power',
    adminTabs: [{ id: 'power', label: 'Power Controls', icon: 'power', order: 40, roles: ['admin'] }],
    fleetCardActions: [{ id: 'wake', label: 'Wake PC', icon: 'zap', order: 10, roles: ['admin', 'member'], endpoint: '/pcs/:pcId/wake' }],
    sessionPanels: [],
    userMenuItems: [],
  },
  {
    id: 'playtime-quota',
    name: 'Playtime & Quota',
    apiBase: '/api/plugins/playtime-quota',
    adminTabs: [{ id: 'quotas', label: 'Playtime & Quotas', icon: 'hourglass', order: 30, roles: ['admin'] }],
    fleetCardActions: [],
    sessionPanels: [{ id: 'remaining', label: 'Time left today', icon: 'hourglass', order: 20, roles: ['admin', 'member'] }],
    userMenuItems: [{ id: 'my-playtime', label: 'My playtime', icon: 'chart', order: 20, roles: ['admin', 'member'] }],
  },
];

describe('sign-in screens', () => {
  test('login shows the callback error and keeps returnTo', () => {
    window.history.replaceState(null, '', '/login?error=not_allowed&returnTo=%2Fbook');
    renderWithApp(<LoginScreen />, { ctx: { status: 'anon' } });
    expect(screen.getByRole('alert').textContent).toMatch(/not allowed/);
    expect(screen.getByRole('link', { name: /continue with google/i }).getAttribute('href')).toBe('/auth/google?returnTo=%2Fbook');
  });

  test('login refuses an open redirect in returnTo', () => {
    window.history.replaceState(null, '', '/login?returnTo=%2F%2Fevil.example');
    renderWithApp(<LoginScreen />, { ctx: { status: 'anon' } });
    expect(screen.getByRole('link', { name: /continue with google/i }).getAttribute('href')).toBe('/auth/google?returnTo=%2F');
  });

  test('first-launch setup previews the Windows username and saves the display name', async () => {
    const refreshMe = vi.fn(async () => null);
    const api = fakeApi({ 'PUT /api/me/display-name': (body) => ({ user: makeUser({ windowsDisplayName: body.displayName }) }) });
    renderWithApp(<SetupScreen />, { api, user: makeUser({ windowsDisplayName: null, windowsUsername: null, name: 'Sam Doe' }), ctx: { refreshMe } });
    const input = screen.getByLabelText(/display name/i);
    expect(input.value).toBe('Sam');
    fireEvent.change(input, { target: { value: 'Sammy J' } });
    expect(screen.getByText('sammy')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(refreshMe).toHaveBeenCalled());
    expect(api.calls.find((c) => c.method === 'PUT').body).toEqual({ displayName: 'Sammy J' });
  });
});

describe('PC fleet', () => {
  const pcs = [
    makePc(),
    makePc({ id: 2, slug: 'pc11', name: 'Upstairs PC', status: 'in_session', currentSession: { sessionId: 9, userId: 5, playerName: 'Sam', endsAt: Date.now() + 3_600_000, status: 'active' } }),
    makePc({ id: 3, slug: 'pc12', name: 'Office PC', status: 'sleeping', powerState: 'sleeping' }),
  ];

  test('cards show status pills, who is playing, and plugin actions only where visible', async () => {
    const api = fakeApi({ 'GET /api/pcs': () => ({ pcs }) });
    renderWithApp(<Fleet />, { api, manifest: MANIFEST });
    const upstairs = await screen.findByRole('article', { name: /Upstairs PC, In session/ });
    expect(within(upstairs).getByText(/Sam is/)).toBeTruthy();
    expect(within(upstairs).getByRole('button', { name: /connect now/i }).disabled).toBe(true);
    const office = screen.getByRole('article', { name: /Office PC, Sleeping/ });
    expect(within(office).getByRole('button', { name: /wake pc/i })).toBeTruthy();
    const living = screen.getByRole('article', { name: /Living Room PC, Available/ });
    expect(within(living).queryByRole('button', { name: /wake pc/i })).toBeNull();
  });

  test('plugin actions disappear when the module is disabled on the server', async () => {
    const api = fakeApi({ 'GET /api/pcs': () => ({ pcs }) });
    renderWithApp(<Fleet />, { api, manifest: MANIFEST.slice(1) });
    const office = await screen.findByRole('article', { name: /Office PC/ });
    expect(within(office).queryByRole('button', { name: /wake pc/i })).toBeNull();
  });

  test('wake posts to the module API', async () => {
    const api = fakeApi({ 'GET /api/pcs': () => ({ pcs }), 'POST /api/plugins/wol-power/pcs/:id/wake': () => ({ ok: true, actionId: 1, method: 'opnsense' }) });
    renderWithApp(<Fleet />, { api, manifest: MANIFEST });
    const office = await screen.findByRole('article', { name: /Office PC/ });
    fireEvent.click(within(office).getByRole('button', { name: /wake pc/i }));
    await waitFor(() => expect(api.calls.some((c) => c.method === 'POST' && c.url === '/api/plugins/wol-power/pcs/3/wake')).toBe(true));
  });

  test('connect now starts an instant session and opens it', async () => {
    const upsert = vi.fn();
    const openSession = vi.fn();
    const api = fakeApi({
      'GET /api/pcs': () => ({ pcs }),
      'GET /api/plugins/playtime-quota/me': () => ({ usage: { remainingSeconds: 1800, resetsAt: Date.now() + 3_600_000 }, history: [] }),
      'POST /api/sessions/connect-now': (body) => ({ booking: { id: 7 }, session: { id: 11, status: 'provisioning', bookingId: 7 }, body }),
    });
    renderWithApp(<Fleet />, { api, manifest: MANIFEST, sessions: { upsert, openSession } });
    const living = await screen.findByRole('article', { name: /Living Room PC/ });
    fireEvent.click(within(living).getByRole('button', { name: /connect now/i }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText(/session will end early/);
    fireEvent.click(within(dialog).getByRole('button', { name: /start session/i }));
    await waitFor(() => expect(openSession).toHaveBeenCalledWith(11));
    expect(api.calls.find((c) => c.url === '/api/sessions/connect-now').body).toEqual({ pcId: 1, minutes: 60 });
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ id: 11 }));
  });
});

describe('session modal', () => {
  const active = {
    id: 11,
    bookingId: 7,
    userId: 1,
    playerName: 'Alex',
    pc: { id: 1, slug: 'pc10', name: 'Living Room PC', ipAddress: '10.10.50.10' },
    status: 'active',
    endsAt: Date.now() + 90 * 60_000,
    endsAtSource: 'booking',
    secondsLeft: 5400,
    peerIp: '10.10.50.100',
    configFileName: 'tcnical-session-pc10.conf',
    configAvailable: true,
    sunshinePaired: false,
    windowsUsername: 'alex',
  };

  test('shows the QR code, download link and Moonlight host, and pairs with the PIN', async () => {
    let pairCalls = 0;
    const api = fakeApi({
      'GET /api/sessions/:id': () => ({ session: active }),
      'GET /api/sessions/:id/config': () => ({ fileName: 'tcnical-session-pc10.conf', config: '[Interface]\nAddress = 10.10.50.100/32', qrSvg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>', pcIp: '10.10.50.10', peerIp: '10.10.50.100' }),
      'POST /api/sessions/:id/pair': (body) => {
        pairCalls += 1;
        if (body.pin === '0000') throw new ApiError(400, 'PIN_REJECTED', 'Sunshine did not accept that PIN.');
        return { session: { ...active, sunshinePaired: true } };
      },
    });
    renderWithApp(<SessionModal sessionId={11} onClose={() => {}} />, { api, manifest: [] });
    const img = await screen.findByRole('img', { name: /QR code/ });
    expect(img.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
    expect(screen.getByRole('link', { name: /download config/i }).getAttribute('href')).toBe('/api/sessions/11/config/download');
    expect(screen.getAllByText('10.10.50.10').length).toBeGreaterThan(0);

    const pin = screen.getByLabelText('Moonlight PIN');
    fireEvent.change(pin, { target: { value: '00a00' } });
    expect(pin.value).toBe('0000');
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
    expect(await screen.findByText(/did not accept/)).toBeTruthy();

    fireEvent.change(pin, { target: { value: '1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
    expect(await screen.findByText(/Moonlight is paired/)).toBeTruthy();
    expect(pairCalls).toBe(2);
  });

  test('renders plugin session panels from the manifest', async () => {
    const api = fakeApi({
      'GET /api/sessions/:id': () => ({ session: { ...active, configAvailable: false } }),
      'GET /api/plugins/playtime-quota/me': () => ({ usage: { remainingSeconds: 2700, dailyUsedSeconds: 1800, dailyLimitSeconds: 7200, resetsAt: Date.now() }, history: [] }),
    });
    renderWithApp(<SessionModal sessionId={11} onClose={() => {}} />, { api, manifest: MANIFEST });
    const panel = await screen.findByRole('region', { name: 'Time left today' });
    expect(await within(panel).findByText('45 min')).toBeTruthy();
  });

  test('provisioning progress follows SSE steps; failure shows a retry message', async () => {
    const api = fakeApi({ 'GET /api/sessions/:id': () => ({ session: { ...active, status: 'provisioning', configAvailable: false } }) });
    const { events } = renderWithApp(<SessionModal sessionId={11} onClose={() => {}} />, {
      api,
      sessions: { progress: { 11: { step: 'account', message: "Preparing Alex's Windows account…" } } },
    });
    expect(await screen.findByText("Preparing Alex's Windows account…")).toBeTruthy();
    act(() => events.emit('session', { id: 11, status: 'failed', bookingId: 7 }));
    expect(await screen.findByText(/could not start this session/i)).toBeTruthy();
  });
});

describe('admin console', () => {
  const admin = makeUser({ role: 'admin' });

  test('plugin tabs come from the manifest, ordered with the core tabs', async () => {
    window.history.replaceState(null, '', '/admin');
    const api = fakeApi({ 'GET /api/admin/overview': () => ({ kpis: { activeSessions: 1, onlinePcs: 2, totalPcs: 3, weeklyPlaytimeSeconds: 7200, pendingUsers: 1, upcomingBookings: 4, revocationsPending: 0, sseConnections: 2 }, fleet: [] }) });
    renderWithApp(<AdminConsole />, { api, user: admin, manifest: MANIFEST });
    const tabs = screen.getAllByRole('tab').map((t) => t.textContent);
    expect(tabs).toEqual(['Overview', 'Users & Access', 'PCs', 'Sessions', 'Playtime & Quotas', 'Power Controls', 'Audit log', 'Modules', 'System']);
    expect(await screen.findByText('Waiting for approval')).toBeTruthy();
  });

  test('approving a pending user sends PATCH status=approved', async () => {
    const pending = makeUser({ id: 5, name: 'Kim', email: 'kim@example.com', status: 'pending', windowsDisplayName: null });
    const api = fakeApi({
      'GET /api/admin/users': () => ({ users: [pending] }),
      'GET /api/admin/allowlist': () => ({ allowlist: [] }),
      'PATCH /api/admin/users/:id': (body) => ({ user: { ...pending, ...body } }),
    });
    renderWithApp(<Users />, { api, user: admin });
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(api.calls.find((c) => c.method === 'PATCH')).toMatchObject({ url: '/api/admin/users/5', body: { status: 'approved' } }));
  });

  test('allowlist shows ALLOWLIST_EMAILS entries as server config without a remove button', async () => {
    const api = fakeApi({
      'GET /api/admin/users': () => ({ users: [] }),
      'GET /api/admin/allowlist': () => ({
        allowlist: [
          { email: 'aunt@example.com', role: 'member', note: null, source: 'admin', userId: null, userStatus: null },
          { email: 'kid@example.com', role: 'member', note: null, source: 'env', userId: 2, userStatus: 'approved' },
        ],
      }),
    });
    renderWithApp(<Users />, { api, user: admin });
    expect(await screen.findByText('kid@example.com')).toBeTruthy();
    expect(screen.getByText('Server config', { selector: '.pill' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove aunt@example.com' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Remove kid@example.com' })).toBeNull();
  });

  test('PC form sends only changed fields and never empty secrets', () => {
    const pc = { id: 1, slug: 'pc10', name: 'PC', ipAddress: '10.10.50.10', macAddress: 'AA:BB:CC:DD:EE:FF', specs: { cpu: 'x', gpu: 'y', ramGb: 32 }, notes: null, sortOrder: 100, enabled: true, agentPort: 47800, sunshinePort: 47990, sunshineUsername: null, sunshineCertSha256: null, firewallAlias: 'tcn_pc_pc10' };
    const form = { slug: 'pc10', name: 'Gaming PC', ipAddress: '10.10.50.10', macAddress: 'AA:BB:CC:DD:EE:FF', cpu: 'x', gpu: 'y', ramGb: 32, notes: '', sortOrder: 100, enabled: true, agentPort: 47800, agentToken: '', clearAgentToken: false, sunshinePort: 47990, sunshineUsername: '', sunshinePassword: '', clearSunshinePassword: false, sunshineCertSha256: '', firewallAlias: 'tcn_pc_pc10' };
    expect(pcBody(form, pc)).toEqual({ name: 'Gaming PC' });
    expect(pcBody({ ...form, agentToken: 's3cret' }, pc)).toEqual({ name: 'Gaming PC', agentToken: 's3cret' });
    const created = pcBody({ ...form, firewallAlias: '' }, null);
    expect(created).toMatchObject({ slug: 'pc10', name: 'Gaming PC', ipAddress: '10.10.50.10', macAddress: 'AA:BB:CC:DD:EE:FF', enabled: true });
    expect(created).not.toHaveProperty('agentToken');
    expect(created).not.toHaveProperty('firewallAlias');
    expect(created).not.toHaveProperty('hostOs');
    expect(pcBody({ ...form, hostOs: 'linux' }, pc)).toEqual({ name: 'Gaming PC', hostOs: 'linux' });
  });
});

describe('add time', () => {
  const base = { id: 11, bookingId: 7, status: 'active', pc: makePc(), configAvailable: false, sunshinePaired: true };

  test('adds an hour, and offers only what fits before the limit', async () => {
    const endsAt = Date.now() + 3_600_000;
    const session = { ...base, endsAt, maxEndsAt: endsAt + 2 * 3_600_000 };
    const api = fakeApi({
      'GET /api/sessions/:id': () => ({ session }),
      'POST /api/sessions/:id/extend': (body) => ({ session: { ...session, endsAt: endsAt + body.minutes * 60_000 } }),
    });
    renderWithApp(<SessionModal sessionId={11} onClose={() => {}} />, { api });
    expect(await screen.findByRole('button', { name: '+2 h' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '+1 h' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '+2 h' })).toBeNull());
    expect(api.calls.find((c) => c.method === 'POST')).toMatchObject({ url: '/api/sessions/11/extend', body: { minutes: 60 } });
    expect(screen.getByRole('button', { name: '+1 h' })).toBeTruthy();
  });

  test('says so when no time can be added', async () => {
    const endsAt = Date.now() + 3_600_000;
    const api = fakeApi({ 'GET /api/sessions/:id': () => ({ session: { ...base, endsAt, maxEndsAt: endsAt } }) });
    renderWithApp(<SessionModal sessionId={11} onClose={() => {}} />, { api });
    expect(await screen.findByText(/No more time can be added/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '+30 min' })).toBeNull();
  });
});
