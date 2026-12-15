/**
 * Booking dialogs and actions shared by the calendar and "My bookings":
 * create (member or admin-on-behalf), details, cancel, start session.
 */
import { useMemo, useState } from 'react';
import { useApp, useToast } from '../AppContext.jsx';
import { useSessions } from '../SessionContext.jsx';
import { useUiProfile, clientProfileBody } from '../UiProfileContext.jsx';
import { deviceProfileBody } from '../lib/thisDevice.js';
import { Alert, Button, ConfirmDialog, Field, Modal, Pill } from '../components/ui.jsx';
import { useAsync, useNow } from '../lib/hooks.js';
import { bookingStatus } from '../lib/status.js';
import { formatDateTime, formatDuration, formatRange, fromLocalInput, MINUTE, toLocalInput } from '../lib/time.js';
import { canStart, EARLY_START_MINUTES, validateDraft } from '../lib/booking.js';

/** Start the session for a booking and open the session modal. */
export function useStartSession() {
  const { api, refreshMe, user } = useApp();
  const { upsert, openSession } = useSessions();
  const ui = useUiProfile();
  const toast = useToast();
  const [busyId, setBusyId] = useState(null);
  async function start(booking) {
    setBusyId(booking.id);
    try {
      const { session } = await api.post('/api/sessions', { bookingId: booking.id, ...clientProfileBody(ui), ...deviceProfileBody(user) });
      upsert(session);
      openSession(session.id);
      return session;
    } catch (err) {
      if (err.code === 'NEEDS_DISPLAY_NAME') await refreshMe();
      else toast.error(err, 'Could not start the session');
      return null;
    } finally {
      setBusyId(null);
    }
  }
  return { start, busyId };
}

/**
 * Create a booking. `draft` = { pcId?, startsAt?, endsAt? } prefilled from the calendar.
 */
export function BookingDialog({ draft, pcs, onClose, onCreated }) {
  const app = useApp();
  const { api, tz, isAdmin } = app;
  const toast = useToast();
  const cfg = app.app?.booking ?? { slotMinutes: 30, minMinutes: 30, maxMinutes: 240, maxAdvanceDays: 14 };
  const now = Date.now();
  const slotMs = cfg.slotMinutes * MINUTE;
  const defaultStart = draft?.startsAt ?? Math.ceil(now / slotMs) * slotMs;
  const defaultMinutes = draft?.endsAt && draft?.startsAt ? Math.round((draft.endsAt - draft.startsAt) / MINUTE) : Math.max(cfg.minMinutes, 60);

  const [pcId, setPcId] = useState(draft?.pcId ?? pcs.find((p) => p.enabled !== false)?.id ?? '');
  const [start, setStart] = useState(toLocalInput(defaultStart, tz));
  const [minutes, setMinutes] = useState(defaultMinutes);
  const [note, setNote] = useState('');
  const [forUser, setForUser] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const users = useAsync(
    (signal) => (isAdmin ? api.get('/api/admin/users?status=approved', { signal }).then((d) => d.users) : Promise.resolve([])),
    [isAdmin],
  );

  const asAdmin = isAdmin && forUser !== '';
  const durationOptions = useMemo(() => {
    const out = [];
    const min = asAdmin ? cfg.slotMinutes : cfg.minMinutes;
    const max = asAdmin ? Math.max(cfg.maxMinutes, 12 * 60) : cfg.maxMinutes;
    for (let m = min; m <= max; m += cfg.slotMinutes) out.push(m);
    if (!out.includes(minutes)) out.push(minutes);
    return out.sort((a, b) => a - b);
  }, [cfg, asAdmin, minutes]);

  const startsAt = fromLocalInput(start, tz);
  const endsAt = startsAt === null ? null : startsAt + minutes * MINUTE;
  const problem = startsAt === null ? 'Pick a start time.' : validateDraft({ startsAt, endsAt }, cfg, now, { admin: asAdmin });

  async function submit(e) {
    e.preventDefault();
    if (problem || !pcId) return;
    setBusy(true);
    setError(null);
    try {
      const body = { pcId: Number(pcId), startsAt, endsAt, ...(note.trim() ? { note: note.trim() } : {}) };
      const res = asAdmin ? await api.post('/api/admin/bookings', { ...body, userId: Number(forUser) }) : await api.post('/api/bookings', body);
      toast.success('Booked!', `${res.booking.pcName}, ${formatRange(res.booking.startsAt, res.booking.endsAt, tz)}`);
      onCreated?.(res.booking);
      onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="New booking"
      subtitle={`Times are in ${tz}. Bookings use ${cfg.slotMinutes}-minute slots.`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="booking-form" loading={busy} disabled={Boolean(problem) || !pcId}>
            Book
          </Button>
        </>
      }
    >
      <form id="booking-form" className="form-grid" onSubmit={submit}>
        <Field label="PC" className="span-2">
          <select className="input" value={pcId} onChange={(e) => setPcId(e.target.value)} required>
            {pcs.map((p) => (
              <option key={p.id} value={p.id} disabled={p.status === 'disabled' || p.enabled === false}>
                {p.name}
                {p.status === 'disabled' || p.enabled === false ? ' (disabled)' : ''}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Start">
          <input className="input" type="datetime-local" step={cfg.slotMinutes * 60} value={start} onChange={(e) => setStart(e.target.value)} required />
        </Field>
        <Field label="Length">
          <select className="input" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
            {durationOptions.map((m) => (
              <option key={m} value={m}>
                {formatDuration(m * 60)}
              </option>
            ))}
          </select>
        </Field>
        {isAdmin ? (
          <Field label="Book for" className="span-2" hint="Admin bookings skip the length limits and playtime quotas.">
            <select className="input" value={forUser} onChange={(e) => setForUser(e.target.value)}>
              <option value="">Myself</option>
              {(users.data ?? [])
                .filter((u) => u.id !== app.user?.id)
                .map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.windowsDisplayName ?? u.name} ({u.email})
                  </option>
                ))}
            </select>
          </Field>
        ) : null}
        <Field label="Note (optional)" className="span-2">
          <input className="input" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Ranked match with friends" />
        </Field>
      </form>
      {startsAt !== null && endsAt !== null ? (
        <p className="small muted">
          {formatDateTime(startsAt, tz)} to {formatDateTime(endsAt, tz)}
        </p>
      ) : null}
      {problem ? <Alert kind="warning">{problem}</Alert> : null}
      {error ? <Alert kind="error">{error.message}</Alert> : null}
    </Modal>
  );
}

/** Details for one booking with Start / Open session / Cancel. */
export function BookingDetails({ booking, onClose, onChanged }) {
  const { api, tz, isAdmin } = useApp();
  const toast = useToast();
  const { sessions, openSession } = useSessions();
  const { start, busyId } = useStartSession();
  const now = useNow(15_000);
  const [confirm, setConfirm] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const st = bookingStatus(booking.status);
  const live = sessions.find((s) => s.bookingId === booking.id);
  const startable = booking.mine && canStart(booking, now) && !live;
  const cancellable = (booking.mine && booking.status === 'scheduled') || (isAdmin && ['scheduled', 'active'].includes(booking.status));

  async function cancel() {
    setCancelling(true);
    try {
      await api.del(`/api/bookings/${booking.id}`);
      toast.success('Booking cancelled');
      onChanged?.();
      onClose();
    } catch (err) {
      toast.error(err, 'Could not cancel');
    } finally {
      setCancelling(false);
      setConfirm(false);
    }
  }

  return (
    <Modal
      title={booking.pcName}
      subtitle={formatRange(booking.startsAt, booking.endsAt, tz)}
      onClose={onClose}
      footer={
        <>
          {cancellable ? (
            <Button variant="danger" icon="trash" onClick={() => setConfirm(true)}>
              {booking.status === 'active' ? 'End and cancel' : 'Cancel booking'}
            </Button>
          ) : null}
          {live ? (
            <Button
              variant="primary"
              icon="qr"
              onClick={() => {
                openSession(live.id);
                onClose();
              }}
            >
              Open session
            </Button>
          ) : startable ? (
            <Button
              variant="primary"
              icon="play"
              loading={busyId === booking.id}
              onClick={async () => {
                if (await start(booking)) onClose();
              }}
            >
              Start session
            </Button>
          ) : null}
        </>
      }
    >
      <dl className="kv">
        <dt>Player</dt>
        <dd>
          {booking.playerName}
          {booking.mine ? ' (you)' : ''}
        </dd>
        <dt>Status</dt>
        <dd>
          <Pill color={st.color}>{st.label}</Pill>
        </dd>
        <dt>Length</dt>
        <dd>{formatDuration((booking.endsAt - booking.startsAt) / 1000)}</dd>
        {booking.note ? (
          <>
            <dt>Note</dt>
            <dd>{booking.note}</dd>
          </>
        ) : null}
        {booking.source && booking.source !== 'scheduled' ? (
          <>
            <dt>Type</dt>
            <dd>{booking.source === 'instant' ? 'Connect now' : 'Booked by an admin'}</dd>
          </>
        ) : null}
      </dl>
      {booking.mine && booking.status === 'scheduled' && !startable && booking.startsAt > now ? (
        <p className="small muted">You can start the session from {EARLY_START_MINUTES} minutes before the booking begins.</p>
      ) : null}
      {confirm ? (
        <ConfirmDialog
          title="Cancel this booking?"
          danger
          confirmLabel="Cancel booking"
          busy={cancelling}
          onConfirm={cancel}
          onCancel={() => setConfirm(false)}
        >
          {booking.status === 'active' ? 'The running session is ended and access is revoked right away.' : 'The time slot becomes free for others.'}
        </ConfirmDialog>
      ) : null}
    </Modal>
  );
}
