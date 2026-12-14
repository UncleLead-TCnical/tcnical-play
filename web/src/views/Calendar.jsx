/**
 * Booking calendar.
 *   Day view:  one column per PC for the chosen day.
 *   Week view: one column per day for the chosen PC.
 * Drag (or click) on free space to book; click a booking for details.
 * Times are shown in the portal time zone (APP_TIMEZONE).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../AppContext.jsx';
import { Button, ErrorAlert, LoadingBlock, Segmented } from '../components/ui.jsx';
import { useAsync, useDebounced, useEvent, useNow } from '../lib/hooks.js';
import { addDays, dayKey, formatDay, formatTime, HOUR, startOfDay, startOfWeek } from '../lib/time.js';
import { dragToRange, layoutColumn } from '../lib/booking.js';
import { navigate, useLocation } from '../lib/router.js';
import { BookingDetails, BookingDialog } from './bookingActions.jsx';

const HOUR_PX = 44;

export default function Calendar() {
  const app = useApp();
  const { api, tz } = app;
  const { query } = useLocation();
  const now = useNow(60_000);
  const cfg = app.app?.booking ?? { slotMinutes: 30, minMinutes: 30, maxMinutes: 240, maxAdvanceDays: 14 };

  const [view, setView] = useState(query.view === 'week' ? 'week' : 'day');
  const [anchor, setAnchor] = useState(() => startOfDay(Date.now(), tz));
  const [weekPcId, setWeekPcId] = useState(query.pcId ? Number(query.pcId) : null);
  const [draft, setDraft] = useState(null);
  const [details, setDetails] = useState(null);

  // Re-anchor when the time zone arrives / changes.
  useEffect(() => setAnchor(startOfDay(Date.now(), tz)), [tz]);

  const pcsQ = useAsync((signal) => api.get('/api/pcs', { signal }).then((d) => d.pcs), [api], { cacheKey: 'pcs' });
  const pcs = useMemo(() => pcsQ.data ?? [], [pcsQ.data]);
  useEffect(() => {
    if (!weekPcId && pcs.length) setWeekPcId(pcs[0].id);
  }, [pcs, weekPcId]);

  // Coming from a PC card ("Book"): open the dialog for that PC.
  const openedFromQuery = useRef(false);
  useEffect(() => {
    if (openedFromQuery.current || !query.pcId || !pcs.length) return;
    openedFromQuery.current = true;
    setDraft({ pcId: Number(query.pcId) });
    navigate('/book', { replace: true });
  }, [query.pcId, pcs.length]);

  const range = useMemo(() => {
    if (view === 'day') return { from: anchor, to: addDays(anchor, 1, tz) };
    const from = startOfWeek(anchor, tz, 'monday');
    return { from, to: addDays(from, 7, tz) };
  }, [view, anchor, tz]);

  const bookingsQ = useAsync(
    (signal) => {
      const params = new URLSearchParams({ from: String(range.from), to: String(range.to) });
      if (view === 'week' && weekPcId) params.set('pcId', String(weekPcId));
      return api.get(`/api/bookings?${params}`, { signal }).then((d) => d.bookings ?? []);
    },
    [range.from, range.to, view, weekPcId],
    { cacheKey: `bookings:${range.from}:${range.to}:${view === 'week' ? weekPcId : 'all'}` },
  );
  const reload = useDebounced(bookingsQ.reload, 250);
  useEvent(['bookings', 'session', 'fleet'], () => reload());

  const columns = useMemo(() => {
    const bookings = bookingsQ.data ?? [];
    if (view === 'day') {
      return pcs.map((pc) => ({
        key: `pc-${pc.id}`,
        label: pc.name,
        sub: pc.status === 'disabled' ? 'disabled' : `${pc.specs?.gpu ?? ''}`,
        start: range.from,
        end: range.to,
        pcId: pc.id,
        disabled: pc.status === 'disabled',
        bookings: bookings.filter((b) => b.pcId === pc.id),
      }));
    }
    const cols = [];
    for (let i = 0; i < 7; i += 1) {
      const start = addDays(range.from, i, tz);
      const end = addDays(range.from, i + 1, tz);
      cols.push({
        key: `d-${i}`,
        label: formatDay(start, tz),
        sub: dayKey(start, tz) === dayKey(now, tz) ? 'Today' : '',
        today: dayKey(start, tz) === dayKey(now, tz),
        start,
        end,
        pcId: weekPcId,
        bookings,
      });
    }
    return cols;
  }, [view, pcs, bookingsQ.data, range, tz, now, weekPcId]);

  const step = view === 'day' ? 1 : 7;
  const title = view === 'day' ? formatDay(anchor, tz) : `${formatDay(range.from, tz)} – ${formatDay(range.to - 1, tz)}`;
  const isToday = dayKey(anchor, tz) === dayKey(now, tz);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Booking Calendar</h1>
          <p>Tap or drag on a free slot to book. Times are in {tz}.</p>
        </div>
        <Button variant="primary" icon="plus" onClick={() => setDraft({ pcId: view === 'week' ? weekPcId : undefined })} disabled={!pcs.length}>
          New booking
        </Button>
      </div>

      <div className="cal-toolbar">
        <Segmented
          label="Calendar view"
          value={view}
          onChange={setView}
          options={[
            { value: 'day', label: 'Day · all PCs' },
            { value: 'week', label: 'Week · one PC' },
          ]}
        />
        <div className="row">
          <Button size="sm" icon="chevronLeft" aria-label="Previous" onClick={() => setAnchor((a) => addDays(a, -step, tz))} />
          <Button size="sm" onClick={() => setAnchor(startOfDay(Date.now(), tz))} disabled={view === 'day' && isToday}>
            Today
          </Button>
          <Button size="sm" icon="chevronRight" aria-label="Next" onClick={() => setAnchor((a) => addDays(a, step, tz))} />
        </div>
        <strong className="strong">{title}</strong>
        {view === 'week' ? (
          <select className="input" style={{ width: 'auto', minWidth: 180 }} value={weekPcId ?? ''} onChange={(e) => setWeekPcId(Number(e.target.value))} aria-label="PC">
            {pcs.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        ) : null}
        <span className="grow" />
        <span className="row small muted">
          <span className="cal-legend mine" /> Yours
          <span className="cal-legend other" /> Family
        </span>
      </div>

      <ErrorAlert error={pcsQ.error || bookingsQ.error} onRetry={() => { pcsQ.reload(); bookingsQ.reload(); }} />
      {pcsQ.loading && !pcsQ.data ? <LoadingBlock label="Loading calendar…" /> : null}

      {pcs.length ? (
        <CalendarGrid
          columns={columns}
          tz={tz}
          now={now}
          cfg={cfg}
          onDraft={(d) => setDraft(d)}
          onOpen={(b) => setDetails(b)}
        />
      ) : null}

      {draft ? <BookingDialog draft={draft} pcs={pcs} onClose={() => setDraft(null)} onCreated={() => bookingsQ.reload()} /> : null}
      {details ? <BookingDetails booking={details} onClose={() => setDetails(null)} onChanged={() => bookingsQ.reload()} /> : null}
    </>
  );
}

/**
 * The time grid. Each column spans one local day (23-25 h around DST); the
 * hour gutter is drawn for a standard 24 h day.
 */
export function CalendarGrid({ columns, tz, now, cfg, onDraft, onOpen }) {
  const scrollRef = useRef(null);
  const [drag, setDrag] = useState(null); // { key, y0, y1, rect }

  // Scroll to a sensible hour on first render.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const p = new Date(now);
    const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(p));
    el.scrollTop = Math.max(0, (Math.min(hour, 20) - 1) * HOUR_PX);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tz]);

  function startDrag(e, col) {
    if (e.button !== 0 || col.disabled || !col.pcId) return;
    if (col.end <= now) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const y = (e.clientY - rect.top) / rect.height;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDrag({ key: col.key, y0: y, y1: y, rect });
  }
  function moveDrag(e) {
    if (!drag) return;
    setDrag((d) => ({ ...d, y1: (e.clientY - d.rect.top) / d.rect.height }));
  }
  function endDrag(col) {
    if (!drag || drag.key !== col.key) return;
    const r = dragToRange(col.start, col.end - col.start, drag.y0, drag.y1, cfg.slotMinutes, Math.max(cfg.minMinutes, 60));
    setDrag(null);
    onDraft({ pcId: col.pcId, startsAt: r.startsAt, endsAt: r.endsAt });
  }

  const hours = Array.from({ length: 24 }, (_, i) => i);
  return (
    <div ref={scrollRef} className="cal-scroll">
      <div className="cal" style={{ '--cols': columns.length, '--hour-h': `${HOUR_PX}px` }} role="grid" aria-label="Bookings">
        <div className="cal-corner" />
        {columns.map((c) => (
          <div key={c.key} className={`cal-head${c.today ? ' today' : ''}`} role="columnheader">
            {c.label}
            {c.sub ? <span className="sub">{c.sub}</span> : null}
          </div>
        ))}

        <div className="cal-times" style={{ height: 24 * HOUR_PX }} aria-hidden="true">
          {hours.map((h) =>
            h === 0 ? null : (
              <span key={h} style={{ top: h * HOUR_PX }}>
                {String(h).padStart(2, '0')}:00
              </span>
            ),
          )}
        </div>

        {columns.map((col) => {
          const span = col.end - col.start;
          const height = (span / HOUR) * HOUR_PX;
          const pastPct = Math.min(100, Math.max(0, ((now - col.start) / span) * 100));
          const nowVisible = now >= col.start && now < col.end;
          const items = layoutColumn(col.bookings, col.start, col.end);
          const draftRange = drag && drag.key === col.key ? dragToRange(col.start, span, drag.y0, drag.y1, cfg.slotMinutes, cfg.slotMinutes) : null;
          return (
            <div
              key={col.key}
              className={`cal-col${col.end <= now || col.disabled ? ' past-day' : ''}`}
              style={{ height }}
              onPointerDown={(e) => startDrag(e, col)}
              onPointerMove={moveDrag}
              onPointerUp={() => endDrag(col)}
              onPointerCancel={() => setDrag(null)}
              onTouchEnd={(e) => {
                // The booking dialog opens on pointerup. Without this, the browser then replays the
                // tap as a mouse click on the new dialog's backdrop, which closes it again.
                if (e.target === e.currentTarget && e.cancelable) e.preventDefault();
              }}
              role="gridcell"
              aria-label={`${col.label} column`}
            >
              {pastPct > 0 ? <div className="cal-past" style={{ height: `${pastPct}%` }} /> : null}
              {nowVisible ? <div className="cal-now" style={{ top: `${pastPct}%` }} /> : null}
              {items.map(({ booking: b, top, height: h }) => (
                <button
                  key={b.id}
                  type="button"
                  className={`cal-event ${b.mine ? 'mine' : 'other'}${b.status === 'active' ? ' active' : ''}`}
                  style={{ top: `${top}%`, height: `${h}%` }}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => onOpen(b)}
                  title={`${b.playerName} · ${formatTime(b.startsAt, tz)}–${formatTime(b.endsAt, tz)}`}
                >
                  <span className="t">{b.mine ? 'You' : b.playerName}</span>
                  <span className="s">
                    {formatTime(b.startsAt, tz)}–{formatTime(b.endsAt, tz)}
                    {b.status === 'active' ? ' · playing' : ''}
                  </span>
                </button>
              ))}
              {draftRange ? (
                <div className="cal-draft" style={{ top: `${((draftRange.startsAt - col.start) / span) * 100}%`, height: `${((draftRange.endsAt - draftRange.startsAt) / span) * 100}%` }}>
                  {formatTime(draftRange.startsAt, tz)}–{formatTime(draftRange.endsAt, tz)}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

