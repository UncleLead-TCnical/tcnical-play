/**
 * Cached page data, start-up prefetching, and sign-out clearing the cache.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import App, { ViewLoadFailed } from '../src/App.jsx';
import { api } from '../src/lib/api.js';
import { queryCache, readSignedInHint, writeSignedInHint } from '../src/lib/queryCache.js';
import { useAsync } from '../src/lib/hooks.js';
import { APP_CONFIG, fakeApi, makePc, makeUser, renderWithApp } from './helpers.jsx';
import Fleet from '../src/views/Fleet.jsx';

beforeEach(() => {
  queryCache.clear();
  writeSignedInHint(false);
});
afterEach(() => {
  queryCache.clear();
  writeSignedInHint(false);
  window.history.replaceState(null, '', '/');
});

const later = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

describe('page cache', () => {
  test('returning to the fleet shows the last data at once, then the fresh data', async () => {
    const first = renderWithApp(<Fleet />, { api: fakeApi({ 'GET /api/pcs': () => ({ pcs: [makePc({ name: 'Old name' })] }) }) });
    await screen.findByText('Old name');
    first.unmount();

    const slow = later();
    renderWithApp(<Fleet />, { api: fakeApi({ 'GET /api/pcs': () => slow.promise }) });
    expect(screen.getByText('Old name')).toBeTruthy(); // no waiting, no spinner
    expect(screen.queryByText(/Loading the fleet/)).toBeNull();
    await act(async () => slow.resolve({ pcs: [makePc({ name: 'New name' })] }));
    expect(await screen.findByText('New name')).toBeTruthy();
    expect(screen.queryByText('Old name')).toBeNull();
  });

  test('each key keeps its own data', async () => {
    function Probe({ k, load }) {
      const q = useAsync(load, [k], { cacheKey: k });
      return <div>{q.data ?? 'none'}</div>;
    }
    queryCache.set('day-2', 'cached day 2');
    const { rerender } = render(<Probe k="day-1" load={async () => 'day 1'} />);
    await screen.findByText('day 1');
    rerender(<Probe k="day-2" load={() => new Promise(() => {})} />);
    expect(await screen.findByText('cached day 2')).toBeTruthy();
    expect(queryCache.get('day-1')).toBe('day 1');
  });

  test('a result that arrives after sign-out is not stored; size is bounded', () => {
    const at = queryCache.epoch();
    queryCache.clear();
    queryCache.set('pcs', ['secret'], at);
    expect(queryCache.get('pcs')).toBeUndefined();
    for (let i = 0; i < 60; i += 1) queryCache.set(`k${i}`, i);
    expect(queryCache.get('k0')).toBeUndefined();
    expect(queryCache.get('k59')).toBe(59);
  });

  test('a prefetch is used once; a failed one falls back to a normal request', async () => {
    const load = vi.fn(async () => 'normal');
    queryCache.prefetch('a', async () => 'early');
    expect(await queryCache.fetch('a', load)).toBe('early');
    expect(await queryCache.fetch('a', load)).toBe('normal');
    queryCache.prefetch('b', async () => {
      throw new Error('offline');
    });
    expect(await queryCache.fetch('b', load)).toBe('normal');
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe('start-up', () => {
  function mockFetch({ signedIn = true, hold } = {}) {
    const urls = [];
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    vi.stubGlobal('EventSource', undefined);
    vi.stubGlobal('fetch', async (url) => {
      urls.push(url);
      if (url === '/api/me') {
        await hold;
        if (!signedIn) return json(401, { error: 'UNAUTHORIZED', message: 'x' });
        return json(200, { user: makeUser(), csrfToken: 'c', needsDisplayName: false, pendingApproval: false, app: APP_CONFIG });
      }
      if (!signedIn) return json(401, { error: 'UNAUTHORIZED', message: 'x' });
      if (url === '/api/pcs') return json(200, { pcs: [makePc({ name: 'Gaming PC 1' })] });
      if (url === '/api/sessions/current') return json(200, { sessions: [] });
      if (url === '/api/plugins/manifest') return json(200, { plugins: [] });
      if (url.startsWith('/api/notifications')) return json(200, { notifications: [] });
      return json(404, { error: 'NOT_FOUND', message: 'x' });
    });
    return urls;
  }
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    api.setCsrfToken(null);
  });

  test('returning user: page data is requested together with /api/me, and only once', async () => {
    writeSignedInHint(true);
    const me = later();
    const urls = mockFetch({ hold: me.promise });
    render(<App />);
    await waitFor(() => expect(urls).toEqual(expect.arrayContaining(['/api/me', '/api/pcs', '/api/sessions/current', '/api/plugins/manifest'])));
    await act(async () => me.resolve());
    expect(await screen.findByText('Gaming PC 1')).toBeTruthy();
    for (const u of ['/api/pcs', '/api/sessions/current', '/api/plugins/manifest']) expect(urls.filter((x) => x === u)).toHaveLength(1);
  });

  test('first visit: nothing but /api/me until signed in', async () => {
    const me = later();
    const urls = mockFetch({ hold: me.promise });
    render(<App />);
    await waitFor(() => expect(urls).toEqual(['/api/me']));
    await act(async () => me.resolve());
    await screen.findByText('Gaming PC 1');
    expect(readSignedInHint()).toBe(true);
  });

  test('expired login: goes to sign-in and forgets cached data and the hint', async () => {
    writeSignedInHint(true);
    queryCache.set('pcs', [makePc({ name: 'Secret PC' })]);
    mockFetch({ signedIn: false });
    render(<App />);
    await waitFor(() => expect(window.location.pathname).toBe('/login'));
    await waitFor(() => expect(queryCache.get('pcs')).toBeUndefined());
    expect(readSignedInHint()).toBe(false);
    expect(screen.queryByText('Secret PC')).toBeNull();
  });

  test('a view that cannot be downloaded offers a reload', () => {
    render(<ViewLoadFailed />);
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  });
});
