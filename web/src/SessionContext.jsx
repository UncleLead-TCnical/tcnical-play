/**
 * The caller's live sessions (GET /api/sessions/current), kept fresh by the
 * `session` and `session_progress` SSE events, plus which session modal is open
 * and the session that just ended (for the "switch your VPN off" banner).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from './AppContext.jsx';
import { queryCache } from './lib/queryCache.js';

const SessionCtx = createContext(null);

export function SessionProvider({ children }) {
  const { api, events, status, me } = useApp();
  const [sessions, setSessions] = useState([]);
  const [progress, setProgress] = useState({}); // sessionId -> { step, message }
  const [openId, setOpenId] = useState(null);
  // { id, pcName, vpnProfile, autoAttempted, at } of a session of mine that was live and ended.
  const [ended, setEnded] = useState(null);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const noteEnded = useCallback((session, extra = {}) => {
    if (!session?.id) return;
    setEnded({ id: session.id, pcName: session.pc?.name ?? null, vpnProfile: Boolean(session.vpnProfile), autoAttempted: false, at: Date.now(), ...extra });
  }, []);
  const enabled = status === 'ready' && !me?.pendingApproval;

  const reload = useCallback(async () => {
    try {
      const data = await queryCache.fetch('sessions', () => api.get('/api/sessions/current'));
      setSessions(data.sessions ?? []);
    } catch {
      /* keep what we have */
    }
  }, [api]);

  useEffect(() => {
    if (!enabled) {
      setSessions([]);
      return undefined;
    }
    reload();
    const offSession = events.on(['session', 'session_progress'], (data) => {
      if (!data) return;
      if (data.step && data.sessionId) {
        setProgress((p) => ({
          ...p,
          [data.sessionId]: { step: data.step, message: data.message, sawWake: Boolean(p[data.sessionId]?.sawWake || data.step === 'waking') },
        }));
        return;
      }
      if (data.id && data.status) {
        // A session that had been running is over (user, expiry, admin, quota): the tunnel is now useless.
        const was = sessionsRef.current.find((s) => s.id === data.id);
        if (was && ['active', 'ending'].includes(was.status) && ['ending', 'ended'].includes(data.status)) {
          setEnded((e) => (e?.id === data.id ? e : { id: data.id, pcName: was.pc?.name ?? null, vpnProfile: Boolean(was.vpnProfile), autoAttempted: false, at: Date.now() }));
        }
        setSessions((list) => {
          const live = ['provisioning', 'active', 'ending'].includes(data.status);
          const rest = list.filter((s) => s.id !== data.id);
          if (!live) return rest;
          const prev = list.find((s) => s.id === data.id);
          // Failure pushes carry only { id, status, bookingId }: merge onto what we had.
          return [{ ...(prev ?? {}), ...data }, ...rest];
        });
        if (data.status === 'active') setProgress((p) => ({ ...p, [data.id]: { ...(p[data.id] ?? {}), step: 'ready', message: 'Ready to connect' } }));
      }
    });
    // Countdowns drift if the tab sleeps; refresh when it becomes visible again.
    const onVis = () => document.visibilityState === 'visible' && reload();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      offSession();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [enabled, events, reload]);

  const upsert = useCallback((session) => {
    if (!session?.id) return;
    setSessions((list) => {
      const rest = list.filter((s) => s.id !== session.id);
      return ['provisioning', 'active', 'ending'].includes(session.status) ? [session, ...rest] : rest;
    });
  }, []);

  const value = useMemo(
    () => ({
      sessions,
      progress,
      reload,
      upsert,
      openId,
      openSession: (id) => setOpenId(id),
      closeSession: () => setOpenId(null),
      ended,
      noteEnded,
      dismissEnded: () => setEnded(null),
    }),
    [sessions, progress, reload, upsert, openId, ended, noteEnded],
  );
  return <SessionCtx.Provider value={value}>{children}</SessionCtx.Provider>;
}

export function useSessions() {
  const ctx = useContext(SessionCtx);
  if (!ctx) throw new Error('useSessions must be used inside <SessionProvider>');
  return ctx;
}

/** Test helper. */
export function TestSessionProvider({ value, children }) {
  return <SessionCtx.Provider value={value}>{children}</SessionCtx.Provider>;
}
