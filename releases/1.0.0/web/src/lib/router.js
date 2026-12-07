/**
 * Tiny history-API router (no dependency).
 *
 * Routes used by the app (the backend serves index.html for every non-API GET):
 *   /login  /pending  /setup  /  (fleet)  /book  /sessions/:id  /admin  /admin/:tab
 */
import { useSyncExternalStore } from 'react';

const listeners = new Set();

function snapshot() {
  return window.location.pathname + window.location.search;
}

function emit() {
  for (const l of listeners) l();
}

if (typeof window !== 'undefined') {
  window.addEventListener('popstate', emit);
}

/** Navigate inside the app. External or /auth/* URLs do a full page load. */
export function navigate(to, { replace = false } = {}) {
  if (/^https?:/i.test(to) || to.startsWith('/auth/')) {
    window.location.assign(to);
    return;
  }
  if (to === snapshot()) return;
  if (replace) window.history.replaceState(null, '', to);
  else window.history.pushState(null, '', to);
  window.scrollTo?.(0, 0);
  emit();
}

function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Current location as { path, query, href }. */
export function useLocation() {
  const href = useSyncExternalStore(subscribe, snapshot, () => '/');
  const url = new URL(href, 'http://local');
  return { path: url.pathname, query: Object.fromEntries(url.searchParams), href };
}

/**
 * Match a pattern like "/admin/:tab" against a path.
 * @returns {Record<string,string>|null}
 */
export function matchPath(pattern, path) {
  const pp = pattern.split('/').filter(Boolean);
  const ap = path.split('/').filter(Boolean);
  if (pp.length !== ap.length) return null;
  const params = {};
  for (let i = 0; i < pp.length; i += 1) {
    if (pp[i].startsWith(':')) params[pp[i].slice(1)] = decodeURIComponent(ap[i]);
    else if (pp[i] !== ap[i]) return null;
  }
  return params;
}

/** Click handler for in-app anchors: keeps modifier-clicks working. */
export function linkClick(event, to) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  navigate(to);
}
