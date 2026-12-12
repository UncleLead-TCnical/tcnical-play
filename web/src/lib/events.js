/**
 * Realtime hub over Server-Sent Events (GET /api/events).
 *
 * Events (docs/API.md): hello, notification, pc_status, fleet, bookings,
 * session, session_progress, plugins; admins also audit, session_admin.
 *
 * One EventSource per tab. Views subscribe to event names; the browser
 * reconnects on its own (the server sends `retry: 5000`), and we expose the
 * connection state so the header can show a "live" dot.
 */

export const EVENT_NAMES = Object.freeze([
  'hello',
  'notification',
  'pc_status',
  'fleet',
  'bookings',
  'session',
  'session_progress',
  'plugins',
  'audit',
  'session_admin',
  'coop',
]);

export class EventHub {
  /** @param {{ url?: string, EventSourceImpl?: typeof EventSource }} [opts] */
  constructor({ url = '/api/events', EventSourceImpl } = {}) {
    this.url = url;
    this.EventSourceImpl = EventSourceImpl;
    /** @type {Map<string, Set<(data: any) => void>>} */
    this.handlers = new Map();
    /** @type {Set<(state: string) => void>} */
    this.stateListeners = new Set();
    this.state = 'idle';
    this.source = null;
  }

  connect() {
    if (this.source) return;
    const Impl = this.EventSourceImpl ?? globalThis.EventSource;
    if (!Impl) {
      this.#setState('unsupported');
      return;
    }
    this.#setState('connecting');
    const es = new Impl(this.url, { withCredentials: true });
    this.source = es;
    es.onopen = () => this.#setState('open');
    es.onerror = () => {
      // readyState 2 = CLOSED: the browser gave up (e.g. 401); 0 = reconnecting.
      this.#setState(es.readyState === 2 ? 'closed' : 'connecting');
    };
    for (const name of EVENT_NAMES) {
      es.addEventListener(name, (ev) => {
        let data = null;
        try {
          data = ev.data ? JSON.parse(ev.data) : null;
        } catch {
          return;
        }
        this.emit(name, data);
      });
    }
  }

  disconnect() {
    this.source?.close();
    this.source = null;
    this.#setState('idle');
  }

  /** Deliver an event to subscribers (also used by tests). */
  emit(name, data) {
    for (const fn of this.handlers.get(name) ?? []) {
      try {
        fn(data);
      } catch (err) {
        console.error('event handler failed', name, err);
      }
    }
    for (const fn of this.handlers.get('*') ?? []) {
      try {
        fn({ name, data });
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * @param {string|string[]} names event name(s) or '*'
   * @param {(data: any) => void} fn
   * @returns {() => void} unsubscribe
   */
  on(names, fn) {
    const list = Array.isArray(names) ? names : [names];
    for (const n of list) {
      if (!this.handlers.has(n)) this.handlers.set(n, new Set());
      this.handlers.get(n).add(fn);
    }
    return () => {
      for (const n of list) this.handlers.get(n)?.delete(fn);
    };
  }

  onState(fn) {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  #setState(state) {
    this.state = state;
    for (const fn of this.stateListeners) fn(state);
  }
}

export const events = new EventHub();
