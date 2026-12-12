/**
 * Co-op / shared sessions (docs/COOP.md).
 *  - CoopOwnerPanel: in the owner's session window; invite, approve/decline
 *    requests, see and remove guests.
 *  - CoopBanner: on every page for the guest side; accept/decline invitations,
 *    open the co-op window, cancel a request.
 *  - CoopWindow: the guest's view; Moonlight host, pairing PIN, time left, leave.
 *  - AskToJoin: fleet card button for a PC someone else is playing on.
 * Updates arrive over SSE ('coop').
 */
import { useCallback, useEffect, useState } from 'react';
import { useApp, useToast } from '../AppContext.jsx';
import { Alert, Button, ConfirmDialog, Field, Modal, Pill, Segmented } from './ui.jsx';
import Icon from './Icon.jsx';
import { useEvent, useNow } from '../lib/hooks.js';
import { formatClock } from '../lib/time.js';

const PURPOSES = [
  { value: 'gaming', label: 'Co-op gaming' },
  { value: 'work', label: 'Work together' },
];

const REASON_TEXT = {
  COOP_DISABLED: 'Co-op is turned off on this server.',
  VPN_PROFILES_REQUIRED: 'Co-op needs persistent VPN profiles, which are off on this server.',
  AGENT_TOO_OLD: 'This PC needs a newer agent (1.3) for co-op.',
  HOST_SINGLE_CLIENT: 'This PC streams to one device at a time. An admin can raise Sunshine "Maximum Connected Clients".',
  HOST_UNSUPPORTED: 'This PC does not support co-op.',
  SESSION_NOT_ACTIVE: 'Co-op is possible once the session is running.',
};

const STATUS = {
  pending: { label: 'waiting', color: 'amber' },
  approved: { label: 'in session', color: 'green' },
  revoking: { label: 'removing…', color: 'amber' },
  ended: { label: 'ended', color: 'gray' },
};

const END_TEXT = {
  declined: 'declined',
  cancelled: 'cancelled',
  revoked: 'removed',
  left: 'left',
  session_ended: 'session ended',
  user_disabled: 'account disabled',
  vpn_revoked: 'VPN revoked',
  admin: 'removed by an admin',
};

export function useCoopConfig() {
  const { app } = useApp();
  return { enabled: false, maxParticipants: 1, ...(app?.coop ?? {}) };
}

export const SHARED_STREAM_NOTE =
  'Everyone in a co-op session sees the same screen, and every guest can use mouse, keyboard and controllers. Only let in people you trust; you can remove them at any time.';

// ---- Owner ------------------------------------------------------------------------

export function CoopOwnerPanel({ session }) {
  const { api } = useApp();
  const toast = useToast();
  const coop = useCoopConfig();
  const [state, setState] = useState(null);
  const [cands, setCands] = useState([]);
  const [guestId, setGuestId] = useState('');
  const [purpose, setPurpose] = useState('gaming');
  const [busy, setBusy] = useState(null);
  const [confirm, setConfirm] = useState(null);

  const load = useCallback(async () => {
    try {
      const s = await api.get(`/api/sessions/${session.id}/coop`);
      setState(s);
      if (s.available) setCands((await api.get(`/api/sessions/${session.id}/coop/candidates`)).users ?? []);
    } catch {
      /* keep the last state */
    }
  }, [api, session.id]);
  useEffect(() => {
    if (coop.enabled) load();
  }, [coop.enabled, load]);
  useEvent(['coop'], (d) => d?.sessionId === session.id && load());

  if (!coop.enabled || !state) return null;

  async function act(key, fn, done) {
    setBusy(key);
    try {
      await fn();
      if (done) toast.success(done);
      await load();
    } catch (err) {
      toast.error(err, 'Co-op');
    } finally {
      setBusy(null);
      setConfirm(null);
    }
  }

  const open = state.participants.filter((p) => p.status !== 'ended');
  const inSession = open.filter((p) => p.status === 'approved').length;
  return (
    <section className="panel stack" aria-label="Co-op">
      <div className="row between">
        <strong className="strong">
          <Icon name="users" size={16} /> Co-op
        </strong>
        {state.available ? <span className="small muted">{`${inSession} of ${state.capacity} guest${state.capacity === 1 ? '' : 's'}`}</span> : null}
      </div>
      {!state.available ? <span className="small muted">{REASON_TEXT[state.reason] ?? 'Co-op is not available for this session.'}</span> : null}
      {open.length ? (
        <ul className="stack tight" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {open.map((p) => (
            <li key={p.id} className="row between">
              <span className="row">
                <Pill color={STATUS[p.status]?.color}>{STATUS[p.status]?.label}</Pill>
                <span>
                  <strong>{p.guest?.name}</strong>{' '}
                  <span className="small muted">
                    {p.origin === 'request' && p.status === 'pending' ? 'asks to join' : p.origin === 'invite' && p.status === 'pending' ? 'invited' : ''}
                    {p.purpose === 'work' ? ' (work)' : ''}
                    {p.status === 'approved' ? (p.paired ? ', Moonlight paired' : ', not paired yet') : ''}
                  </span>
                  {p.message ? <div className="tiny faint">"{p.message}"</div> : null}
                </span>
              </span>
              <span className="row">
                {p.origin === 'request' && p.status === 'pending' ? (
                  <>
                    <Button size="sm" variant="primary" loading={busy === `a${p.id}`} onClick={() => setConfirm({ kind: 'approve', p })}>
                      Approve
                    </Button>
                    <Button size="sm" disabled={busy === `a${p.id}`} onClick={() => act(`d${p.id}`, () => api.post(`/api/coop/${p.id}/decline`), `Declined ${p.guest?.name}`)}>
                      Decline
                    </Button>
                  </>
                ) : null}
                {p.origin === 'invite' && p.status === 'pending' ? (
                  <Button size="sm" variant="ghost" loading={busy === `d${p.id}`} onClick={() => act(`d${p.id}`, () => api.post(`/api/coop/${p.id}/decline`), 'Invitation cancelled')}>
                    Cancel
                  </Button>
                ) : null}
                {p.status === 'approved' ? (
                  <Button size="sm" variant="danger" loading={busy === `r${p.id}`} onClick={() => act(`r${p.id}`, () => api.post(`/api/coop/${p.id}/revoke`), `${p.guest?.name} removed`)}>
                    Remove
                  </Button>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {state.available && inSession < state.capacity ? (
        <div className="row wrap">
          <select className="input" aria-label="Invite who" value={guestId} onChange={(e) => setGuestId(e.target.value)} style={{ maxWidth: 220 }}>
            <option value="">Invite someone…</option>
            {cands.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
          </select>
          <Segmented label="Purpose" value={purpose} onChange={setPurpose} options={PURPOSES} />
          <Button
            icon="plus"
            disabled={!guestId}
            loading={busy === 'invite'}
            onClick={() =>
              act('invite', async () => {
                await api.post(`/api/sessions/${session.id}/coop/invites`, { userId: Number(guestId), purpose });
                setGuestId('');
              }, 'Invitation sent')
            }
          >
            Invite
          </Button>
        </div>
      ) : null}
      {state.available ? <span className="tiny faint">{SHARED_STREAM_NOTE}</span> : null}
      {confirm?.kind === 'approve' ? (
        <ConfirmDialog
          title={`Let ${confirm.p.guest?.name} join?`}
          confirmLabel="Approve"
          busy={busy === `a${confirm.p.id}`}
          onCancel={() => setConfirm(null)}
          onConfirm={() => act(`a${confirm.p.id}`, () => api.post(`/api/coop/${confirm.p.id}/accept`), `${confirm.p.guest?.name} can join now`)}
        >
          {SHARED_STREAM_NOTE}
        </ConfirmDialog>
      ) : null}
    </section>
  );
}

// ---- Guest ------------------------------------------------------------------------

export function CoopWindow({ participantId, onClose }) {
  const { api } = useApp();
  const toast = useToast();
  const now = useNow(1000);
  const [p, setP] = useState(null);
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    try {
      setP((await api.get(`/api/coop/${participantId}`)).participant);
    } catch (err) {
      setError(err);
    }
  }, [api, participantId]);
  useEffect(() => {
    load();
  }, [load]);
  useEvent(['coop'], (d) => d?.id === participantId && setP(d));

  async function pair(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setP((await api.post(`/api/coop/${participantId}/pair`, { pin })).participant);
      setPin('');
      toast.success('Moonlight paired', 'Select the PC in Moonlight and join in.');
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function leave() {
    setBusy(true);
    try {
      setP((await api.post(`/api/coop/${participantId}/revoke`)).participant);
    } catch (err) {
      toast.error(err, 'Co-op');
    } finally {
      setBusy(false);
    }
  }

  const left = p?.sessionEndsAt ? Math.max(0, Math.floor((p.sessionEndsAt - now) / 1000)) : 0;
  return (
    <Modal title={p ? `Co-op with ${p.owner?.name ?? 'a friend'}` : 'Co-op'} subtitle={p?.pc?.name} onClose={onClose}>
      {!p ? (
        error ? <Alert kind="error">{error.message}</Alert> : <span className="spinner lg" />
      ) : p.status !== 'approved' ? (
        <Alert kind="info" title={p.status === 'pending' ? 'Waiting for an answer' : 'This co-op session is over'}>
          {p.status === 'pending' ? 'You get access once it is accepted.' : `Access ended (${END_TEXT[p.endReason] ?? p.endReason}). You can switch your VPN off.`}
        </Alert>
      ) : (
        <div className="stack">
          <div className="row between">
            <span className="small muted">{p.purpose === 'work' ? 'Working together' : 'Co-op gaming'} · session time left</span>
            <span className="countdown">{formatClock(left)}</span>
          </div>
          <ol className="steps">
            <li data-state="active">
              <span className="step-icon">1</span>
              <span className="step-label">
                Switch on <strong>your own</strong> tcnical VPN profile (user menu → VPN; set it up there once if you have not yet).
              </span>
            </li>
            <li data-state={p.paired ? 'done' : 'active'}>
              <span className="step-icon">{p.paired ? <Icon name="check" size={14} /> : 2}</span>
              <span className="step-label">
                In <strong>Moonlight</strong>, add the host <code>{p.pc?.ipAddress}</code> and select it. {p.paired ? 'Paired.' : 'Enter the PIN it shows below.'}
              </span>
            </li>
          </ol>
          {!p.paired ? (
            <form className="row" onSubmit={pair}>
              <input
                className="input pin"
                inputMode="numeric"
                maxLength={4}
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                aria-label="Moonlight PIN"
              />
              <Button type="submit" variant="primary" loading={busy} disabled={pin.length !== 4}>
                Pair
              </Button>
            </form>
          ) : null}
          {error ? <Alert kind="error">{error.message}</Alert> : null}
          <span className="tiny faint">You see {p.owner?.name}'s screen and share mouse, keyboard and controllers. They can remove you at any time.</span>
          <Button variant="danger" icon="stop" loading={busy} onClick={leave}>
            Leave co-op
          </Button>
        </div>
      )}
    </Modal>
  );
}

export function CoopBanner() {
  const { api, status } = useApp();
  const toast = useToast();
  const coop = useCoopConfig();
  const [items, setItems] = useState([]);
  const [openId, setOpenId] = useState(null);
  const [busy, setBusy] = useState(null);

  const load = useCallback(async () => {
    try {
      setItems((await api.get('/api/coop')).items ?? []);
    } catch {
      /* ignore */
    }
  }, [api]);
  useEffect(() => {
    if (coop.enabled && status === 'ready') load();
  }, [coop.enabled, status, load]);
  useEvent(['coop'], () => coop.enabled && load());

  async function act(p, path, done) {
    setBusy(p.id);
    try {
      if (path === 'accept') await api.post(`/api/coop/${p.id}/accept`);
      else await api.post(`/api/coop/${p.id}/decline`);
      if (done) toast.success(done);
      await load();
      if (path === 'accept') setOpenId(p.id);
    } catch (err) {
      toast.error(err, 'Co-op');
    } finally {
      setBusy(null);
    }
  }

  const mine = (p) => p.guest && p.owner; // every item here is the caller's own guest side
  const visible = items.filter((p) => mine(p) && ['pending', 'approved'].includes(p.status));
  return (
    <>
      {visible.map((p) => (
        <div key={p.id} className="session-banner" role="region" aria-label="Co-op">
          <Icon name="users" size={26} />
          <div className="grow stack tight">
            <strong className="strong">
              {p.status === 'approved'
                ? `You are in ${p.owner.name}'s session on ${p.pc?.name}`
                : p.origin === 'invite'
                  ? `${p.owner.name} invites you to ${p.purpose === 'work' ? 'work together' : 'play co-op'} on ${p.pc?.name}`
                  : `Waiting for ${p.owner.name} to let you join on ${p.pc?.name}`}
            </strong>
            {p.status === 'pending' && p.origin === 'invite' ? <span className="small muted">{SHARED_STREAM_NOTE}</span> : null}
          </div>
          {p.status === 'approved' ? (
            <Button variant="primary" icon="gamepad" onClick={() => setOpenId(p.id)}>
              Open co-op
            </Button>
          ) : p.origin === 'invite' ? (
            <>
              <Button variant="primary" icon="check" loading={busy === p.id} onClick={() => act(p, 'accept', 'Joined')}>
                Accept
              </Button>
              <Button disabled={busy === p.id} onClick={() => act(p, 'decline')}>
                Decline
              </Button>
            </>
          ) : (
            <Button variant="ghost" loading={busy === p.id} onClick={() => act(p, 'decline')}>
              Cancel request
            </Button>
          )}
        </div>
      ))}
      {openId ? <CoopWindow participantId={openId} onClose={() => setOpenId(null)} /> : null}
    </>
  );
}

/** Fleet card: ask the player on this PC to let you join. */
export function AskToJoin({ pc }) {
  const { api, user } = useApp();
  const toast = useToast();
  const coop = useCoopConfig();
  const [open, setOpen] = useState(false);
  const [purpose, setPurpose] = useState('gaming');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const cs = pc.currentSession;
  if (!coop.enabled || !pc.coopReady || !cs || cs.status !== 'active' || cs.userId === user?.id) return null;

  async function send() {
    setBusy(true);
    try {
      await api.post(`/api/sessions/${cs.sessionId}/coop/requests`, { purpose, ...(message.trim() ? { message: message.trim() } : {}) });
      toast.success(`Asked ${cs.playerName}`, 'You get access once they approve.');
      setOpen(false);
    } catch (err) {
      toast.error(err, 'Co-op');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button icon="users" onClick={() => setOpen(true)}>
        Ask to join
      </Button>
      {open ? (
        <Modal
          title={`Ask ${cs.playerName} to join`}
          subtitle={pc.name}
          onClose={() => setOpen(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>
                Cancel
              </Button>
              <Button variant="primary" icon="users" loading={busy} onClick={send}>
                Send request
              </Button>
            </>
          }
        >
          <div className="stack">
            <Segmented label="Purpose" value={purpose} onChange={setPurpose} options={PURPOSES} />
            <Field label="Message (optional)">
              <input className="input" maxLength={200} value={message} onChange={(e) => setMessage(e.target.value)} />
            </Field>
            <span className="small muted">{SHARED_STREAM_NOTE}</span>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
