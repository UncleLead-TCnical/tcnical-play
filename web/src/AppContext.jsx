/**
 * App-wide state: the signed-in user (/api/me), CSRF token, realtime events,
 * plugin manifest, toasts and notifications.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { api } from './lib/api.js';
import { events } from './lib/events.js';
import { webPlugins } from './core/pluginRegistry.js';
import { navigate } from './lib/router.js';
import { queryCache, readSignedInHint, writeSignedInHint } from './lib/queryCache.js';

const AppCtx = createContext(null);
const ToastCtx = createContext(null);

const PUBLIC_PATHS = new Set(['/login']);
const FLEET_PATHS = new Set(['/', '/fleet', '/book']);

/** Returning user: ask for the first page's data together with /api/me, not after it. */
function prefetchStart() {
  if (!readSignedInHint()) return;
  queryCache.prefetch('sessions', () => api.get('/api/sessions/current'));
  queryCache.prefetch('manifest', () => api.get('/api/plugins/manifest'));
  if (FLEET_PATHS.has(window.location.pathname)) queryCache.prefetch('pcs', () => api.get('/api/pcs').then((d) => d.pcs));
}

export function AppProvider({ children }) {
  const [status, setStatus] = useState('loading'); // loading | anon | ready | error
  const [me, setMe] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [unread, setUnread] = useState(0);
  const [liveState, setLiveState] = useState(events.state);
  const toasts = useToastState();
  const meRef = useRef(null);

  const loadManifest = useCallback(async () => {
    try {
      await webPlugins.load((url) => queryCache.fetch('manifest', () => api.get(url)));
    } catch {
      webPlugins.setManifest([]);
    }
  }, []);

  const refreshUnread = useCallback(async () => {
    try {
      const { notifications } = await api.get('/api/notifications?unread=1');
      setUnread(notifications.length);
    } catch {
      /* not critical */
    }
  }, []);

  const refreshMe = useCallback(async () => {
    try {
      const data = await api.get('/api/me');
      api.setCsrfToken(data.csrfToken);
      if (meRef.current && meRef.current.user?.id !== data.user?.id) queryCache.clear();
      writeSignedInHint(!data.pendingApproval);
      meRef.current = data;
      setMe(data);
      setStatus('ready');
      setLoadError(null);
      return data;
    } catch (err) {
      if (err.status === 401) {
        api.setCsrfToken(null);
        meRef.current = null;
        setMe(null);
        setStatus('anon');
        return null;
      }
      setLoadError(err);
      setStatus((s) => (s === 'ready' ? s : 'error'));
      return null;
    }
  }, []);

  // First load.
  useEffect(() => {
    api.setOnUnauthorized(() => {
      if (meRef.current) {
        meRef.current = null;
        setMe(null);
        setStatus('anon');
      }
    });
    prefetchStart();
    refreshMe();
  }, [refreshMe]);

  // Signed out (here, or the login expired): forget everything that was cached.
  useEffect(() => {
    if (status !== 'anon') return;
    queryCache.clear();
    writeSignedInHint(false);
  }, [status]);

  // After sign-in: realtime + plugins + unread count.
  const signedIn = status === 'ready';
  const approved = signedIn && !me?.pendingApproval;
  useEffect(() => {
    if (!signedIn) return undefined;
    events.connect();
    const offState = events.onState(setLiveState);
    refreshUnread();
    return () => {
      offState();
      events.disconnect();
    };
  }, [signedIn, refreshUnread]);

  useEffect(() => {
    if (approved) loadManifest();
  }, [approved, loadManifest]);

  // Realtime: notifications become toasts; plugin toggles refresh the manifest.
  useEffect(() => {
    if (!signedIn) return undefined;
    const offN = events.on('notification', (n) => {
      if (!n) return;
      toasts.push({ kind: n.kind, title: n.title, body: n.body });
      setUnread((u) => u + 1);
      // Approval/role changes arrive as notifications: re-read /api/me.
      refreshMe();
    });
    const offP = events.on('plugins', () => loadManifest());
    return () => {
      offN();
      offP();
    };
  }, [signedIn, toasts, refreshMe, loadManifest]);

  // Route guards.
  useEffect(() => {
    if (status === 'anon' && !PUBLIC_PATHS.has(window.location.pathname)) {
      const back = window.location.pathname + window.location.search;
      navigate(`/login${back && back !== '/' ? `?returnTo=${encodeURIComponent(back)}` : ''}`, { replace: true });
    }
  }, [status]);

  const signOut = useCallback(async () => {
    try {
      await api.post('/auth/logout');
    } catch {
      /* already signed out */
    }
    events.disconnect();
    api.setCsrfToken(null);
    meRef.current = null;
    setMe(null);
    setStatus('anon');
    navigate('/login', { replace: true });
  }, []);

  const value = useMemo(
    () => ({
      status,
      me,
      user: me?.user ?? null,
      app: me?.app ?? null,
      tz: me?.app?.timezone ?? 'UTC',
      isAdmin: me?.user?.role === 'admin' && me?.user?.status === 'approved',
      loadError,
      refreshMe,
      signOut,
      unread,
      setUnread,
      refreshUnread,
      liveState,
      api,
      events,
      plugins: webPlugins,
    }),
    [status, me, loadError, refreshMe, signOut, unread, refreshUnread, liveState],
  );

  return (
    <AppCtx.Provider value={value}>
      <ToastCtx.Provider value={toasts}>{children}</ToastCtx.Provider>
    </AppCtx.Provider>
  );
}

function useToastState() {
  const [items, setItems] = useState([]);
  const seq = useRef(0);
  const dismiss = useCallback((id) => setItems((list) => list.filter((t) => t.id !== id)), []);
  const push = useCallback(
    (t) => {
      seq.current += 1;
      const id = seq.current;
      const item = { id, kind: t.kind ?? 'info', title: t.title ?? '', body: t.body ?? null };
      setItems((list) => [...list.slice(-4), item]);
      setTimeout(() => dismiss(id), t.timeoutMs ?? (item.kind === 'error' ? 9000 : 6000));
      return id;
    },
    [dismiss],
  );
  const error = useCallback((err, title = 'Something went wrong') => push({ kind: 'error', title, body: err?.message ?? String(err) }), [push]);
  const success = useCallback((title, body) => push({ kind: 'success', title, body }), [push]);
  return useMemo(() => ({ items, push, dismiss, error, success }), [items, push, dismiss, error, success]);
}

export function useApp() {
  const ctx = useContext(AppCtx);
  if (!ctx) throw new Error('useApp must be used inside <AppProvider>');
  return ctx;
}

export function useToast() {
  const ctx = useContext(ToastCtx);
  if (!ctx) throw new Error('useToast must be used inside <AppProvider>');
  return ctx;
}

/** The realtime hub from context (tests inject their own), else the shared one. */
export function useEventsHub() {
  return useContext(AppCtx)?.events ?? events;
}

/** Resolved plugin slot items; re-renders when the manifest changes. */
export function usePluginSlot(slot, context) {
  const registry = useContext(AppCtx)?.plugins ?? webPlugins;
  const manifest = useSyncExternalStore(
    (fn) => registry.subscribe(fn),
    () => registry.manifest,
    () => registry.manifest,
  );
  void manifest;
  return registry.slot(slot, context);
}

/** Test helper: provide a fixed context value. */
export function TestAppProvider({ value, toasts, children }) {
  const fallbackToasts = { items: [], push: () => 0, dismiss: () => {}, error: () => 0, success: () => 0 };
  return (
    <AppCtx.Provider value={value}>
      <ToastCtx.Provider value={toasts ?? fallbackToasts}>{children}</ToastCtx.Provider>
    </AppCtx.Provider>
  );
}
