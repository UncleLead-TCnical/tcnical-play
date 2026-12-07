/**
 * HTTP client for the tcnical Play API (docs/API.md).
 *
 * - Same-origin cookie auth (`tcnical_sid`, HttpOnly, set by the Google callback).
 * - Every POST/PUT/PATCH/DELETE carries `X-CSRF-Token` from GET /api/me.
 * - Errors come back as `{ error, message, details?, plugin? }` and are thrown
 *   as ApiError so views can show `message` and branch on `code`.
 * - A 401 fires the onUnauthorized callback (the app returns to /login).
 */

export class ApiError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {object} [extra]
   */
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = extra.details;
    this.plugin = extra.plugin;
  }
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * @param {{ fetchImpl?: typeof fetch, onUnauthorized?: () => void }} [opts]
 */
export function createApi({ fetchImpl, onUnauthorized } = {}) {
  let csrfToken = null;
  let unauthorizedHandler = onUnauthorized ?? null;
  const doFetch = (...args) => (fetchImpl ?? globalThis.fetch)(...args);

  async function request(method, url, body, { signal, raw = false } = {}) {
    const headers = { accept: 'application/json' };
    const init = { method, headers, credentials: 'same-origin', signal };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    if (UNSAFE.has(method) && csrfToken) headers['x-csrf-token'] = csrfToken;

    let res;
    try {
      res = await doFetch(url, init);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      throw new ApiError(0, 'NETWORK', 'Cannot reach tcnical Play. Check your connection and try again.');
    }
    if (raw && res.ok) return res;

    const type = res.headers.get('content-type') ?? '';
    let data = null;
    if (res.status !== 204) {
      if (type.includes('application/json')) {
        try {
          data = await res.json();
        } catch {
          data = null;
        }
      } else {
        const text = await res.text().catch(() => '');
        data = text ? { message: text.slice(0, 300) } : null;
      }
    }

    if (!res.ok) {
      if (res.status === 401 && unauthorizedHandler) unauthorizedHandler();
      throw new ApiError(
        res.status,
        data?.error ?? `HTTP_${res.status}`,
        data?.message ?? defaultMessage(res.status),
        { details: data?.details, plugin: data?.plugin },
      );
    }
    return data;
  }

  return {
    setCsrfToken(token) {
      csrfToken = token || null;
    },
    getCsrfToken() {
      return csrfToken;
    },
    setOnUnauthorized(fn) {
      unauthorizedHandler = fn;
    },
    get: (url, opts) => request('GET', url, undefined, opts),
    post: (url, body = {}, opts) => request('POST', url, body, opts),
    put: (url, body = {}, opts) => request('PUT', url, body, opts),
    patch: (url, body = {}, opts) => request('PATCH', url, body, opts),
    del: (url, opts) => request('DELETE', url, undefined, opts),
    request,
  };
}

function defaultMessage(status) {
  if (status === 401) return 'Please sign in again.';
  if (status === 403) return 'You do not have permission to do that.';
  if (status === 404) return 'Not found.';
  if (status === 429) return 'Too many requests. Slow down a little.';
  if (status >= 500) return 'Something went wrong on our side.';
  return 'Request failed.';
}

/** Build a query string from defined values: qs({ a: 1, b: undefined }) -> "?a=1". */
export function qs(params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

/** Fill ":param" placeholders: fillPath('/pcs/:pcId/wake', { pcId: 3 }) -> '/pcs/3/wake'. */
export function fillPath(template, params) {
  return template.replace(/:([A-Za-z]+)/g, (_, k) => {
    if (params?.[k] === undefined) throw new Error(`Missing path parameter "${k}"`);
    return encodeURIComponent(String(params[k]));
  });
}

/** Shared client used by the app. */
export const api = createApi();
