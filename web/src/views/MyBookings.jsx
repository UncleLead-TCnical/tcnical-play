/**
 * The caller's upcoming and recent bookings with Start / Open / Cancel.
 */
import { useMemo, useState } from 'react';
import { useApp } from '../AppContext.jsx';
import { useSessions } from '../SessionContext.jsx';
import { Button, Empty, ErrorAlert, LoadingBlock, Pill } from '../components/ui.jsx';
import { useAsync, useDebounced, useEvent, useNow } from '../lib/hooks.js';
import { bookingStatus } from '../lib/status.js';
import { formatDuration, formatRange, formatRelative, DAY } from '../lib/time.js';
import { canStart } from '../lib/booking.js';
import { BookingDetails, useStartSession } from './bookingActions.jsx';
import { navigate } from '../lib/router.js';

export default function MyBookings() {
  const app = useApp();
  const { api, tz } = app;
  const now = useNow(30_000);
  const { sessions, openSession } = useSessions();
  const { start, busyId } = useStartSession();
  const [details, setDetails] = useState(null);
  const ahead = Math.min(app.app?.booking?.maxAdvanceDays ?? 14, 47);

  const q = useAsync(
    (signal) => {
      const from = Date.now() - 14 * DAY;
      const to = Date.now() + (ahead + 1) * DAY;
      return api.get(`/api/bookings?mine=1&include=all&from=${from}&to=${to}`, { signal }).then((d) => d.bookings ?? []);
    },
    [ahead],
    { cacheKey: 'my-bookings' },
  );
  const reload = useDebounced(q.reload, 250);
  useEvent(['bookings', 'session'], () => reload());

  const { upcoming, past } = useMemo(() => {
    const list = q.data ?? [];
    return {
      upcoming: list.filter((b) => ['scheduled', 'active'].includes(b.status) && b.endsAt > now).sort((a, b) => a.startsAt - b.startsAt),
      past: list.filter((b) => !(['scheduled', 'active'].includes(b.status) && b.endsAt > now)).sort((a, b) => b.startsAt - a.startsAt),
    };
  }, [q.data, now]);

  function Row({ b }) {
    const st = bookingStatus(b.status);
    const live = sessions.find((s) => s.bookingId === b.id);
    return (
      <tr>
        <td>
          <div className="strong">{b.pcName}</div>
          {b.note ? <div className="tiny faint">{b.note}</div> : null}
        </td>
        <td className="nowrap">
          {formatRange(b.startsAt, b.endsAt, tz, now)}
          <div className="tiny faint">{b.startsAt > now ? formatRelative(b.startsAt, now) : formatDuration((b.endsAt - b.startsAt) / 1000)}</div>
        </td>
        <td>
          <Pill color={st.color}>{st.label}</Pill>
        </td>
        <td className="actions">
          {live ? (
            <Button size="sm" variant="primary" icon="qr" onClick={() => openSession(live.id)}>
              Open session
            </Button>
          ) : canStart(b, now) ? (
            <Button size="sm" variant="primary" icon="play" loading={busyId === b.id} onClick={() => start(b)}>
              Start session
            </Button>
          ) : null}{' '}
          <Button size="sm" variant="ghost" onClick={() => setDetails(b)}>
            Details
          </Button>
        </td>
      </tr>
    );
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1>My Bookings</h1>
          <p>Start a session from 5 minutes before your booking. Bookings you do not start in time are released for others.</p>
        </div>
        <Button variant="primary" icon="calendar" onClick={() => navigate('/book')}>
          Book a PC
        </Button>
      </div>
      <ErrorAlert error={q.error} onRetry={q.reload} />
      {q.loading && !q.data ? <LoadingBlock /> : null}

      {q.data ? (
        <section className="card stack">
          <div className="card-head">
            <h2>Upcoming</h2>
          </div>
          {upcoming.length ? (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>PC</th>
                    <th>When</th>
                    <th>Status</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {upcoming.map((b) => (
                    <Row key={b.id} b={b} />
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty icon="calendar" title="Nothing booked">
              Book a PC in the calendar or use Connect now on a free PC.
            </Empty>
          )}
        </section>
      ) : null}

      {past.length ? (
        <section className="card stack">
          <div className="card-head">
            <h2>Last 14 days</h2>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>PC</th>
                  <th>When</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {past.map((b) => (
                  <Row key={b.id} b={b} />
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {details ? <BookingDetails booking={details} onClose={() => setDetails(null)} onChanged={() => q.reload()} /> : null}
    </>
  );
}
