/**
 * PC Fleet: one card per gaming PC with a live status pill, specs, who is
 * playing / next booking, "Connect now", "Book", and plugin card actions
 * (e.g. Wake PC from the Wake-on-LAN & Power module).
 */
import { useMemo, useState } from 'react';
import { useApp, usePluginSlot, useToast } from '../AppContext.jsx';
import { useSessions } from '../SessionContext.jsx';
import { useUiProfile, clientProfileBody } from '../UiProfileContext.jsx';
import { deviceProfileBody } from '../lib/thisDevice.js';
import { Alert, Button, ConfirmDialog, Empty, ErrorAlert, Field, LoadingBlock, Modal, Pill, Segmented } from '../components/ui.jsx';
import Icon from '../components/Icon.jsx';
import { AskToJoin } from '../components/Coop.jsx';
import { useAsync, useDebounced, useEvent, useNow } from '../lib/hooks.js';
import { pcStatus } from '../lib/status.js';
import { formatDateTime, formatDuration, formatRelative, formatTime, MINUTE } from '../lib/time.js';
import { navigate } from '../lib/router.js';
import { instantEnd } from '../lib/booking.js';

export default function Fleet() {
  const { api, user } = useApp();
  const { sessions } = useSessions();
  const fleet = useAsync((signal) => api.get('/api/pcs', { signal }).then((d) => d.pcs), [api], { cacheKey: 'pcs' });
  const reload = useDebounced(fleet.reload, 250);
  const [connectPc, setConnectPc] = useState(null);

  // Live status: patch the card at once, then re-read the fleet.
  useEvent('pc_status', (e) => {
    if (e?.pcId) fleet.setData((list) => list?.map((p) => (p.id === e.pcId ? { ...p, status: e.status ?? p.status, powerState: e.powerState ?? p.powerState } : p)));
    reload();
  });
  useEvent(['fleet', 'bookings', 'session', 'session_admin'], () => reload());

  const mySession = sessions.find((s) => ['provisioning', 'active', 'ending'].includes(s.status));
  const counts = useMemo(() => {
    const c = {};
    for (const p of fleet.data ?? []) c[p.status] = (c[p.status] ?? 0) + 1;
    return c;
  }, [fleet.data]);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>PC Fleet</h1>
          <p>Pick a free PC and connect now, or book a time in the calendar.</p>
        </div>
        <div className="row">
          {Object.entries(counts).map(([status, n]) => {
            const s = pcStatus(status);
            return (
              <Pill key={status} color={s.color}>
                {n} {s.label.toLowerCase()}
              </Pill>
            );
          })}
          <Button variant="ghost" size="sm" icon="refresh" onClick={fleet.reload} aria-label="Refresh fleet" />
        </div>
      </div>

      <ErrorAlert error={fleet.error} onRetry={fleet.reload} />
      {fleet.loading && !fleet.data ? <LoadingBlock label="Loading the fleet…" /> : null}
      {fleet.data && fleet.data.length === 0 ? (
        <div className="card">
          <Empty icon="monitor" title="No gaming PCs yet">
            {user?.role === 'admin' ? 'Add your first PC in the Admin console under PCs.' : 'An admin has not added any PCs yet.'}
          </Empty>
        </div>
      ) : null}

      <div className="grid fleet">
        {(fleet.data ?? []).map((pc) => (
          <PcCard key={pc.id} pc={pc} mySession={mySession} onConnect={() => setConnectPc(pc)} onChanged={reload} />
        ))}
      </div>

      {connectPc ? <ConnectNowDialog pc={connectPc} onClose={() => setConnectPc(null)} /> : null}
    </>
  );
}

function PcCard({ pc, mySession, onConnect, onChanged }) {
  const app = useApp();
  const { api, user, tz } = app;
  const toast = useToast();
  const { openSession } = useSessions();
  const now = useNow(30_000);
  const actions = usePluginSlot('fleetCardActions', pc);
  const [running, setRunning] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const st = pcStatus(pc.status);
  const mineHere = mySession && mySession.pc?.id === pc.id;
  const canConnect = !mySession && ['available', 'sleeping'].includes(pc.status);

  async function runAction(item) {
    const plugin = { id: item.pluginId, name: item.pluginName, apiBase: app.plugins.apiBase(item.pluginId) };
    const ask = (message, opts = {}) =>
      new Promise((resolve) => setConfirm({ message, title: opts.title ?? item.label, danger: opts.danger, confirmLabel: opts.confirmLabel, resolve }));
    setRunning(item.key);
    try {
      const result = await item.handler({ pc, plugin, api, user, toast, confirm: ask });
      if (result?.message) toast.success(result.message);
      onChanged();
    } catch (err) {
      toast.error(err, item.label);
    } finally {
      setRunning(null);
    }
  }

  return (
    <article className="card pc-card" data-status={pc.status} aria-label={`${pc.name}, ${st.label}`}>
      <div className="pc-title">
        <div className="row" style={{ flexWrap: 'nowrap', minWidth: 0 }}>
          <span className="pc-icon">
            <Icon name="monitor" size={20} />
          </span>
          <div style={{ minWidth: 0 }}>
            <h3 style={{ overflowWrap: 'anywhere' }}>{pc.name}</h3>
            <span className="tiny faint mono">{pc.slug}</span>
          </div>
        </div>
        <Pill color={st.color} pulse={st.pulse}>
          {st.label}
        </Pill>
      </div>

      <dl className="specs">
        <dt>CPU</dt>
        <dd title={pc.specs?.cpu ?? ''}>{pc.specs?.cpu || '–'}</dd>
        <dt>GPU</dt>
        <dd title={pc.specs?.gpu ?? ''}>{pc.specs?.gpu || '–'}</dd>
        <dt>RAM</dt>
        <dd>{pc.specs?.ramGb ? `${pc.specs.ramGb} GB` : '–'}</dd>
      </dl>

      <div className="pc-meta">
        <PcMeta pc={pc} tz={tz} now={now} mine={mineHere} />
      </div>
      {pc.notes ? <p className="small muted">{pc.notes}</p> : null}

      <div className="pc-actions">
        {mineHere ? (
          <Button variant="primary" icon="qr" onClick={() => openSession(mySession.id)}>
            Open my session
          </Button>
        ) : (
          <Button variant="primary" icon="play" disabled={!canConnect} onClick={onConnect} title={canConnect ? undefined : connectHint(pc, mySession)}>
            Connect now
          </Button>
        )}
        <Button icon="calendar" disabled={pc.status === 'disabled'} onClick={() => navigate(`/book?pcId=${pc.id}`)}>
          Book
        </Button>
        <AskToJoin pc={pc} />
        {actions.map((item) => (
          <Button key={item.key} size="sm" variant="ghost" icon={item.icon ?? 'puzzle'} loading={running === item.key} onClick={() => runAction(item)}>
            {item.label}
          </Button>
        ))}
      </div>

      {confirm ? (
        <ConfirmDialog
          title={confirm.title}
          danger={confirm.danger}
          confirmLabel={confirm.confirmLabel ?? 'Confirm'}
          onCancel={() => {
            confirm.resolve(false);
            setConfirm(null);
          }}
          onConfirm={() => {
            confirm.resolve(true);
            setConfirm(null);
          }}
        >
          {confirm.message}
        </ConfirmDialog>
      ) : null}
    </article>
  );
}

function connectHint(pc, mySession) {
  if (mySession) return 'You already have a live session.';
  if (pc.status === 'in_session') return 'Someone is playing on this PC.';
  if (pc.status === 'booked') return 'A booking starts soon on this PC.';
  if (pc.status === 'offline') return 'This PC is offline.';
  if (pc.status === 'disabled') return 'This PC is disabled.';
  return undefined;
}

function PcMeta({ pc, tz, now, mine }) {
  if (pc.status === 'disabled') return <span>Temporarily unavailable.</span>;
  if (pc.currentSession) {
    return (
      <div className="stack tight">
        <span>
          <strong className="strong">{mine ? 'You are' : `${pc.currentSession.playerName} is`}</strong> playing until {formatTime(pc.currentSession.endsAt, tz)}
        </span>
        {pc.nextBooking ? (
          <span className="tiny faint">
            Next: {pc.nextBooking.playerName} at {formatTime(pc.nextBooking.startsAt, tz)}
          </span>
        ) : null}
      </div>
    );
  }
  if (pc.nextBooking && pc.nextBooking.startsAt <= now) {
    return (
      <span>
        Booked by <strong className="strong">{pc.nextBooking.playerName}</strong> until {formatTime(pc.nextBooking.endsAt, tz)}
      </span>
    );
  }
  if (pc.nextBooking) {
    const startsSoon = pc.nextBooking.startsAt - now < 24 * 60 * MINUTE;
    return (
      <div className="stack tight">
        <span>
          {pc.status === 'booked' ? 'Booked by ' : 'Next: '}
          <strong className="strong">{pc.nextBooking.playerName}</strong> {startsSoon ? `at ${formatTime(pc.nextBooking.startsAt, tz)}` : formatDateTime(pc.nextBooking.startsAt, tz)}
        </span>
        <span className="tiny faint">
          {pc.nextBooking.startsAt > now ? `Free for ${formatDuration((pc.nextBooking.startsAt - now) / 1000)}` : `Until ${formatTime(pc.nextBooking.endsAt, tz)}`}
        </span>
      </div>
    );
  }
  if (pc.status === 'offline') {
    return <span>{pc.lastSeenAt ? `Last seen ${formatRelative(pc.lastSeenAt, now)}.` : 'Not seen yet. Is the agent installed?'}</span>;
  }
  if (pc.status === 'sleeping') return <span>Asleep. Connecting wakes it automatically.</span>;
  if (pc.nextAvailableAt && pc.nextAvailableAt > now + MINUTE) return <span>Next available at {formatTime(pc.nextAvailableAt, tz)}.</span>;
  return <span>Free now, no bookings ahead.</span>;
}

const DURATIONS = [30, 60, 90, 120, 180, 240, 360, 480, 720];

/** Pick a duration and start an instant booking + session (POST /api/sessions/connect-now). */
export function ConnectNowDialog({ pc, onClose }) {
  const app = useApp();
  const ui = useUiProfile();
  const { api, tz } = app;
  const { upsert, openSession } = useSessions();
  const toast = useToast();
  const booking = app.app?.booking ?? { minMinutes: 30, maxMinutes: 240, slotMinutes: 30 };
  const now = Date.now();
  const freeMinutes = pc.nextBooking && pc.nextBooking.startsAt > now ? Math.floor((pc.nextBooking.startsAt - now) / MINUTE) : null;
  const maxMinutes = Math.max(5, Math.min(booking.maxMinutes, freeMinutes ?? Infinity));
  const fitting = DURATIONS.filter((m) => m >= booking.minMinutes && m <= maxMinutes);
  const options = fitting.length ? fitting : [maxMinutes];
  const [minutes, setMinutes] = useState(options.includes(60) ? 60 : options[options.length - 1] ?? maxMinutes);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const quotaActive = app.plugins.isActive('playtime-quota');
  const quota = useAsync(
    (signal) => (quotaActive ? api.get(`${app.plugins.apiBase('playtime-quota')}/me`, { signal }) : Promise.resolve(null)),
    [quotaActive],
  );
  const remaining = quota.data?.usage?.remainingSeconds;
  const endsAt = instantEnd(now, minutes, booking, pc.nextBooking?.startsAt ?? null);
  const plannedSeconds = endsAt ? Math.floor((endsAt - now) / 1000) : 0;
  const willBeCut = remaining !== null && remaining !== undefined && remaining < plannedSeconds;

  async function start() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.post('/api/sessions/connect-now', { pcId: pc.id, minutes, ...clientProfileBody(ui), ...deviceProfileBody(app.user) });
      upsert(res.session);
      openSession(res.session.id);
      onClose();
    } catch (err) {
      if (err.code === 'NEEDS_DISPLAY_NAME') {
        await app.refreshMe();
        onClose();
        return;
      }
      setError(err);
      if (err.code === 'PC_BUSY' || err.code === 'PC_BOOKED_SOON') toast.error(err, `${pc.name} is not free`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`Connect to ${pc.name}`}
      subtitle="We create a private VPN tunnel and your Windows account, then you pair Moonlight."
      onClose={busy ? undefined : onClose}
      locked={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" icon="play" onClick={start} loading={busy} disabled={remaining === 0 || !endsAt}>
            Start session
          </Button>
        </>
      }
    >
      <Field label="How long do you want to play?">
        {options.length > 4 ? (
          <select className="input" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
            {options.map((m) => (
              <option key={m} value={m}>
                {formatDuration(m * 60)}
              </option>
            ))}
          </select>
        ) : (
          <Segmented
            label="Duration"
            value={minutes}
            onChange={setMinutes}
            options={options.map((m) => ({ value: m, label: formatDuration(m * 60) }))}
          />
        )}
      </Field>
      <div className="kv">
        <dt>Ends at</dt>
        <dd>{endsAt ? `${formatTime(endsAt, tz)} (rounded to the ${booking.slotMinutes}-minute slot)` : 'This PC is booked too soon'}</dd>
        {freeMinutes !== null ? (
          <>
            <dt>Free until</dt>
            <dd>
              {formatTime(pc.nextBooking.startsAt, tz)} ({pc.nextBooking.playerName} booked next)
            </dd>
          </>
        ) : null}
        {quotaActive && quota.data ? (
          <>
            <dt>Playtime left</dt>
            <dd>{formatDuration(remaining)}</dd>
          </>
        ) : null}
      </div>
      {pc.status === 'sleeping' ? <Alert kind="info">This PC is asleep. We wake it first, which can take a minute or two.</Alert> : null}
      {remaining === 0 ? <Alert kind="warning">You have no playtime left right now. It resets at {formatTime(quota.data.usage.resetsAt, tz)}.</Alert> : null}
      {willBeCut && remaining > 0 ? (
        <Alert kind="warning">You have {formatDuration(remaining)} of playtime left, so the session will end early when it runs out.</Alert>
      ) : null}
      {error ? <Alert kind="error">{error.message}</Alert> : null}
    </Modal>
  );
}

