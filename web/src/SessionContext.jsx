/**
 * The caller's live sessions (GET /api/sessions/current), kept fresh by the
 * `session` and `session_progress` SSE events, plus which session modal is open.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useApp } from './AppContext.jsx';

const SessionCtx = createContext(null);

export function SessionProvider({ children }) {
  const { api, events, status, me } = useApp();
  const [sessions, setSessions] = useState([]);
  const [progress, setProgress] = useState({}); // sessionId -> { step, message }
  const [openId, setOpenId] = useState(null);
  const enabled = status === 'ready' && !me?.pendingApproval;

  const reload = useCallback(async () => {
    try {
      const data = await api.get('/api/sessions/current');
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
    }),
    [sessions, progress, reload, upsert, openId],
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
