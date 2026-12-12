/**
 * In-memory cache of the last API results, so a page that was open before shows
 * its data at once and refreshes in the background (useAsync `cacheKey`).
 *
 * Memory only, and cleared when the signed-in user changes: nothing is written
 * to disk and one user never sees another user's data.
 */
const MAX_ENTRIES = 40;
const PREFETCH_TTL_MS = 15_000;
const HINT_KEY = 'tcnical.signedIn';

const entries = new Map();
const pending = new Map();
let epoch = 0;

export const queryCache = {
  get: (key) => (key ? entries.get(key) : undefined),

  /** @param {number} [at] epoch() when the request started: results from before a clear() are dropped. */
  set(key, data, at = epoch) {
    if (!key || data === undefined || at !== epoch) return;
    entries.delete(key);
    entries.set(key, data);
    if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
  },

  epoch: () => epoch,

  /** Start a request before the view that needs it is mounted. */
  prefetch(key, load) {
    const promise = load();
    promise.catch(() => {}); // the view retries and reports errors itself
    pending.set(key, { promise, at: Date.now() });
  },

  /** Run `load`, or use a recent prefetch of the same key (once). */
  async fetch(key, load) {
    const p = key ? pending.get(key) : undefined;
    if (p) {
      pending.delete(key);
      if (Date.now() - p.at < PREFETCH_TTL_MS) {
        try {
          return await p.promise;
        } catch {
          /* fall through to a normal request */
        }
      }
    }
    return load();
  },

  clear() {
    epoch += 1;
    entries.clear();
    pending.clear();
  },
};

/** Was an approved user signed in here last time? Only decides whether to prefetch. */
export function readSignedInHint() {
  try {
    return window.localStorage.getItem(HINT_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeSignedInHint(on) {
  try {
    if (on) window.localStorage.setItem(HINT_KEY, '1');
    else window.localStorage.removeItem(HINT_KEY);
  } catch {
    /* storage blocked: no prefetch */
  }
}
