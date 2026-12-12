/**
 * React hooks shared by views.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useEventsHub } from '../AppContext.jsx';
import { queryCache } from './queryCache.js';

/**
 * Run an async loader and keep { data, error, loading }. `reload()` reruns it
 * (silently: existing data stays on screen while refreshing).
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} loader
 * @param {any[]} deps
 * @param {{ cacheKey?: string }} [opts] cacheKey: show the last result for this key at once, then refresh
 */
export function useAsync(loader, deps = [], { cacheKey } = {}) {
  const [state, setState] = useState(() => ({ data: queryCache.get(cacheKey), error: null, loading: true }));
  const keyRef = useRef(cacheKey);
  keyRef.current = cacheKey;
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const ctrlRef = useRef(null);

  const run = useCallback(async () => {
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    const key = keyRef.current;
    const at = queryCache.epoch();
    setState((s) => ({ ...s, data: queryCache.get(key) ?? s.data, loading: true }));
    try {
      const data = await queryCache.fetch(key, () => loaderRef.current(ctrl.signal));
      if (!ctrl.signal.aborted) {
        queryCache.set(key, data, at);
        setState({ data, error: null, loading: false });
      }
    } catch (error) {
      if (error?.name === 'AbortError' || ctrl.signal.aborted) return;
      setState((s) => ({ ...s, error, loading: false }));
    }
  }, []);

  useEffect(() => {
    run();
    return () => ctrlRef.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  const setData = useCallback((updater) => {
    setState((s) => {
      const data = typeof updater === 'function' ? updater(s.data) : updater;
      queryCache.set(keyRef.current, data);
      return { ...s, data };
    });
  }, []);

  return { ...state, reload: run, setData };
}

/** Current time, re-rendering every `intervalMs`. */
export function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

/**
 * Subscribe to realtime events while mounted.
 * @param {string|string[]} names
 * @param {(data: any, name?: string) => void} handler
 */
export function useEvent(names, handler) {
  const ref = useRef(handler);
  ref.current = handler;
  const hub = useEventsHub();
  const key = Array.isArray(names) ? names.join('|') : names;
  useEffect(() => {
    const list = key.split('|');
    const offs = list.map((n) => hub.on(n, (data) => ref.current(data, n)));
    return () => offs.forEach((off) => off());
  }, [key, hub]);
}

/**
 * Debounced callback: collapses bursts of SSE events into one reload.
 * @param {() => void} fn
 * @param {number} ms
 */
export function useDebounced(fn, ms = 300) {
  const ref = useRef(fn);
  ref.current = fn;
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  return useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => ref.current(), ms);
  }, [ms]);
}

/** Run an async action with a busy flag and error capture. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const run = useCallback(async (fn) => {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (err) {
      setError(err);
      throw err;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, setError, run };
}
