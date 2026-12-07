/**
 * Test helpers: a fake API client recording calls, and providers with a
 * signed-in user so views render without a backend.
 */
import { render } from '@testing-library/react';
import { TestAppProvider } from '../src/AppContext.jsx';
import { TestSessionProvider } from '../src/SessionContext.jsx';
import { EventHub } from '../src/lib/events.js';
import { webPlugins } from '../src/core/pluginRegistry.js';
import '../src/plugins/index.js';
import { ApiError } from '../src/lib/api.js';

export const TZ = 'Europe/Amsterdam';

export function makeUser(over = {}) {
  return {
    id: 1,
    email: 'alex@example.com',
    name: 'Alex Example',
    avatarUrl: null,
    role: 'member',
    status: 'approved',
    windowsDisplayName: 'Alex',
    windowsUsername: 'tcn-alex',
    ...over,
  };
}

export const APP_CONFIG = {
  name: 'tcnical Play',
  url: 'https://play.tcnical.com',
  timezone: TZ,
  booking: { slotMinutes: 30, minMinutes: 30, maxMinutes: 240, maxAdvanceDays: 14, noShowGraceMinutes: 15 },
  sessionWarningMinutes: 10,
};

/**
 * Fake API: routes = { 'GET /api/pcs': (body, url) => data | throws }.
 * Unknown routes reject with 404.
 */
export function fakeApi(routes = {}) {
  const calls = [];
  const handle = (method) => async (url, body) => {
    calls.push({ method, url, body });
    const path = url.split('?')[0];
    const key = Object.keys(routes).find((k) => {
      const [m, p] = k.split(' ');
      if (m !== method) return false;
      const re = new RegExp(`^${p.replace(/:[A-Za-z]+/g, '[^/]+')}$`);
      return re.test(path);
    });
    if (!key) throw new ApiError(404, 'NOT_FOUND', `No fake for ${method} ${url}`);
    return routes[key](body, url);
  };
  return {
    calls,
    get: (url) => handle('GET')(url),
    post: (url, body = {}) => handle('POST')(url, body),
    put: (url, body = {}) => handle('PUT')(url, body),
    patch: (url, body = {}) => handle('PATCH')(url, body),
    del: (url) => handle('DELETE')(url),
    setCsrfToken() {},
  };
}

export function renderWithApp(ui, { api = fakeApi(), user = makeUser(), manifest = [], registry, sessions = {}, toasts, ctx = {} } = {}) {
  const events = new EventHub({ EventSourceImpl: null });
  const plugins = registry ?? webPlugins;
  plugins.setManifest(manifest);
  const value = {
    status: 'ready',
    me: { user, csrfToken: 'csrf-test', needsDisplayName: !user.windowsDisplayName, pendingApproval: user.status !== 'approved', app: APP_CONFIG },
    user,
    app: APP_CONFIG,
    tz: TZ,
    isAdmin: user.role === 'admin' && user.status === 'approved',
    loadError: null,
    refreshMe: async () => null,
    signOut: async () => {},
    unread: 0,
    setUnread: () => {},
    refreshUnread: async () => {},
    liveState: 'open',
    api,
    events,
    plugins,
    ...ctx,
  };
  const sessionValue = {
    sessions: [],
    progress: {},
    reload: async () => {},
    upsert: () => {},
    openId: null,
    openSession: () => {},
    closeSession: () => {},
    ...sessions,
  };
  const utils = render(
    <TestAppProvider value={value} toasts={toasts}>
      <TestSessionProvider value={sessionValue}>{ui}</TestSessionProvider>
    </TestAppProvider>,
  );
  return { ...utils, api, events, plugins, value, sessionValue };
}

export function makePc(over = {}) {
  return {
    id: 1,
    slug: 'pc10',
    name: 'Living Room PC',
    enabled: true,
    sortOrder: 100,
    specs: { cpu: 'Ryzen 7 7800X3D', gpu: 'RTX 4070 Super', ramGb: 32 },
    notes: null,
    imageUrl: null,
    ipAddress: '10.10.50.10',
    status: 'available',
    powerState: 'online',
    lastSeenAt: Date.now(),
    currentSession: null,
    nextBooking: null,
    nextAvailableAt: Date.now(),
    ...over,
  };
}
