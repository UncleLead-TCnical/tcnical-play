import { describe, expect, test, vi } from 'vitest';
import {
  addDays,
  dayKey,
  formatClock,
  formatDuration,
  fromLocalInput,
  startOfDay,
  startOfWeek,
  toLocalInput,
  zonedParts,
  HOUR,
  MINUTE,
} from '../src/lib/time.js';
import { canStart, dragToRange, instantEnd, layoutColumn, overlaps, validateDraft } from '../src/lib/booking.js';
import { ApiError, createApi, fillPath, qs } from '../src/lib/api.js';
import { EventHub } from '../src/lib/events.js';
import { matchPath } from '../src/lib/router.js';
import { pcStatus, sessionStatus } from '../src/lib/status.js';
import { previewUsername } from '../src/views/AuthScreens.jsx';

const TZ = 'Europe/Amsterdam';
const CFG = { slotMinutes: 30, minMinutes: 30, maxMinutes: 240, maxAdvanceDays: 14 };

describe('time helpers', () => {
  test('local midnight and day keys follow the portal time zone, across DST', () => {
    // 2026-03-29 is the spring-forward day in Amsterdam (23 hours long).
    const noon = Date.UTC(2026, 2, 29, 11, 0);
    const start = startOfDay(noon, TZ);
    expect(dayKey(start, TZ)).toBe('2026-03-29');
    expect(zonedParts(start, TZ).hour).toBe(0);
    const next = addDays(start, 1, TZ);
    expect(next - start).toBe(23 * HOUR);
    expect(dayKey(next, TZ)).toBe('2026-03-30');
  });

  test('week starts on Monday', () => {
    const sat = Date.UTC(2026, 11, 5, 12);
    const mon = startOfWeek(sat, TZ, 'monday');
    expect(dayKey(mon, TZ)).toBe('2026-11-30');
    expect(zonedParts(mon, TZ).weekday).toBe(1);
  });

  test('datetime-local values round-trip in the portal zone', () => {
    const ts = Date.UTC(2026, 6, 1, 16, 30); // 18:30 CEST
    expect(toLocalInput(ts, TZ)).toBe('2026-07-01T18:30');
    expect(fromLocalInput('2026-07-01T18:30', TZ)).toBe(ts);
    expect(fromLocalInput('nonsense', TZ)).toBeNull();
  });

  test('durations and clocks', () => {
    expect(formatDuration(5400)).toBe('1 h 30 min');
    expect(formatDuration(3600)).toBe('1 h');
    expect(formatDuration(null)).toBe('Unlimited');
    expect(formatDuration(0)).toBe('0 min');
    expect(formatClock(3725)).toBe('1:02:05');
    expect(formatClock(125)).toBe('02:05');
    expect(formatClock(-4)).toBe('00:00');
  });
});

describe('booking rules (mirror server/src/services/bookings.js)', () => {
  const now = Date.UTC(2026, 11, 6, 10, 7);

  test('validateDraft', () => {
    const s = Date.UTC(2026, 11, 6, 18, 0);
    expect(validateDraft({ startsAt: s, endsAt: s + 60 * MINUTE }, CFG, now)).toBeNull();
    expect(validateDraft({ startsAt: s + 10 * MINUTE, endsAt: s + 70 * MINUTE }, CFG, now)).toMatch(/30-minute/);
    expect(validateDraft({ startsAt: s, endsAt: s }, CFG, now)).toMatch(/after start/);
    expect(validateDraft({ startsAt: s, endsAt: s + 300 * MINUTE }, CFG, now)).toMatch(/maximum/);
    expect(validateDraft({ startsAt: s, endsAt: s + 300 * MINUTE }, CFG, now, { admin: true })).toBeNull();
    expect(validateDraft({ startsAt: Date.UTC(2026, 11, 6, 8, 0), endsAt: Date.UTC(2026, 11, 6, 9, 0) }, CFG, now)).toMatch(/over/);
    expect(validateDraft({ startsAt: s + 20 * 86_400_000, endsAt: s + 20 * 86_400_000 + HOUR }, CFG, now)).toMatch(/14 days/);
  });

  test('instantEnd rounds up to the slot, caps length and clips to the next booking', () => {
    expect(instantEnd(now, 60, CFG)).toBe(Date.UTC(2026, 11, 6, 11, 30));
    expect(instantEnd(now, 240, CFG)).toBe(Date.UTC(2026, 11, 6, 14, 0));
    expect(instantEnd(now, 60, CFG, Date.UTC(2026, 11, 6, 11, 0))).toBe(Date.UTC(2026, 11, 6, 11, 0));
    expect(instantEnd(now, 60, CFG, now + 5 * MINUTE)).toBeNull();
  });

  test('canStart allows 5 minutes early until the end', () => {
    const b = { status: 'scheduled', startsAt: now + 5 * MINUTE, endsAt: now + HOUR };
    expect(canStart(b, now)).toBe(true);
    expect(canStart({ ...b, startsAt: now + 6 * MINUTE }, now)).toBe(false);
    expect(canStart({ ...b, status: 'active' }, now)).toBe(false);
  });

  test('layout and drag helpers', () => {
    const col = Date.UTC(2026, 11, 6, 0, 0);
    const day = 24 * HOUR;
    const [item] = layoutColumn([{ id: 1, startsAt: col + 12 * HOUR, endsAt: col + 18 * HOUR }], col, col + day);
    expect(item.top).toBe(50);
    expect(item.height).toBe(25);
    expect(overlaps(0, 10, 10, 20)).toBe(false);
    const r = dragToRange(col, day, 0.5, 0.52, 30, 60);
    expect(r.startsAt).toBe(col + 12 * HOUR);
    expect(r.endsAt).toBe(col + 13 * HOUR);
  });
});

describe('API client', () => {
  function fetchStub(status, body, headers = { 'content-type': 'application/json' }) {
    return vi.fn(async () => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k) => headers[k.toLowerCase()] ?? null },
      json: async () => body,
      text: async () => JSON.stringify(body),
    }));
  }

  test('sends X-CSRF-Token on unsafe methods only, with same-origin cookies', async () => {
    const f = fetchStub(200, { ok: true });
    const api = createApi({ fetchImpl: f });
    api.setCsrfToken('tok');
    await api.get('/api/me');
    await api.post('/api/bookings', { pcId: 1 });
    expect(f.mock.calls[0][1].headers['x-csrf-token']).toBeUndefined();
    expect(f.mock.calls[0][1].credentials).toBe('same-origin');
    expect(f.mock.calls[1][1].headers['x-csrf-token']).toBe('tok');
    expect(f.mock.calls[1][1].body).toBe('{"pcId":1}');
  });

  test('maps error bodies to ApiError and fires onUnauthorized for 401', async () => {
    const onUnauthorized = vi.fn();
    const api = createApi({ fetchImpl: fetchStub(409, { error: 'BOOKING_OVERLAP', message: 'Taken' }), onUnauthorized });
    await expect(api.post('/api/bookings', {})).rejects.toMatchObject({ status: 409, code: 'BOOKING_OVERLAP', message: 'Taken' });
    const api401 = createApi({ fetchImpl: fetchStub(401, { error: 'UNAUTHORIZED', message: 'Sign in' }), onUnauthorized });
    await expect(api401.get('/api/me')).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  test('network failures become a friendly NETWORK error', async () => {
    const api = createApi({ fetchImpl: vi.fn(async () => { throw new TypeError('fetch failed'); }) });
    await expect(api.get('/api/pcs')).rejects.toMatchObject({ code: 'NETWORK', status: 0 });
  });

  test('qs and fillPath', () => {
    expect(qs({ a: 1, b: undefined, c: '', d: 'x y' })).toBe('?a=1&d=x+y');
    expect(qs({})).toBe('');
    expect(fillPath('/pcs/:pcId/wake', { pcId: 3 })).toBe('/pcs/3/wake');
    expect(() => fillPath('/pcs/:pcId', {})).toThrow(/pcId/);
  });
});

describe('realtime hub', () => {
  test('parses SSE events and tracks connection state', () => {
    class FakeES {
      static last;
      constructor(url, opts) {
        this.url = url;
        this.opts = opts;
        this.listeners = {};
        this.readyState = 0;
        FakeES.last = this;
      }
      addEventListener(name, fn) {
        this.listeners[name] = fn;
      }
      close() {
        this.closed = true;
      }
    }
    const hub = new EventHub({ EventSourceImpl: FakeES });
    const states = [];
    hub.onState((s) => states.push(s));
    const seen = [];
    const off = hub.on(['pc_status', 'session'], (d) => seen.push(d));
    hub.connect();
    expect(FakeES.last.url).toBe('/api/events');
    FakeES.last.onopen();
    FakeES.last.listeners.pc_status({ data: '{"pcId":1,"status":"waking"}' });
    FakeES.last.listeners.session({ data: 'not json' });
    expect(seen).toEqual([{ pcId: 1, status: 'waking' }]);
    off();
    FakeES.last.listeners.pc_status({ data: '{"pcId":2}' });
    expect(seen).toHaveLength(1);
    hub.disconnect();
    expect(states).toEqual(['connecting', 'open', 'idle']);
  });
});

describe('misc', () => {
  test('router matching', () => {
    expect(matchPath('/admin/:tab', '/admin/users')).toEqual({ tab: 'users' });
    expect(matchPath('/admin/:tab', '/admin')).toBeNull();
    expect(matchPath('/sessions/:id', '/sessions/42')).toEqual({ id: '42' });
  });

  test('status labels', () => {
    expect(pcStatus('in_session')).toMatchObject({ label: 'In session', color: 'violet' });
    expect(pcStatus('weird').color).toBe('gray');
    expect(sessionStatus('active').label).toBe('Live');
  });

  test('Windows username preview mirrors the server stem rules', () => {
    expect(previewUsername('Alex')).toBe('alex');
    expect(previewUsername('Zoë Anne')).toBe('zoe');
    expect(previewUsername('42')).toBe('player');
    expect(previewUsername('Maximiliansuperlong')).toBe('maximiliansu');
    expect(previewUsername('Al')).toBe('alplayer');
  });
});
