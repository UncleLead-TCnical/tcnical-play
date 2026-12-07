/**
 * Sessions and revocation: live and recent sessions with the five revocation
 * checkpoints (firewall, states, WireGuard, Sunshine, agent), plus Revoke,
 * Retry revocation and Shorten.
 */
import { useState } from 'react';
import { useApp, useToast } from '../../AppContext.jsx';
import { Alert, Button, ConfirmDialog, Empty, ErrorAlert, Field, LoadingBlock, Modal, Pill, Segmented } from '../../components/ui.jsx';
import { useAsync, useDebounced, useEvent } from '../../lib/hooks.js';
import { END_REASONS, sessionStatus } from '../../lib/status.js';
import { formatDateTime, formatRelative, formatTime, fromLocalInput, MINUTE, toLocalInput } from '../../lib/time.js';

const CHECKPOINTS = [
  ['firewallRevokedAt', 'Firewall'],
  ['statesKilledAt', 'States'],
  ['wireguardRevokedAt', 'WireGuard'],
  ['sunshineRevokedAt', 'Sunshine'],
  ['agentTeardownAt', 'Agent'],
];

export function revocationPending(s) {
  if (!s.revocation || !['ending', 'ended'].includes(s.status)) return false;
  return CHECKPOINTS.some(([k]) => !s.revocation[k]);
}

export default function Sessions() {
  const { api, tz } = useApp();
  const toast = useToast();
  const [filter, setFilter] = useState('');
  const q = useAsync((signal) => api.get(`/api/admin/sessions?limit=100${filter ? `&status=${filter}` : ''}`, { signal }).then((d) => d.sessions), [filter]);
  const reload = useDebounced(q.reload, 300);
  useEvent(['session_admin'], () => reload());
  const [confirm, setConfirm] = useState(null);
  const [shorten, setShorten] = useState(null);
  const [busy, setBusy] = useState(null);

  async function revoke(s) {
    setBusy(s.id);
    try {
      await api.post(`/api/admin/sessions/${s.id}/revoke`);
      toast.success(`Session on ${s.pc?.name} revoked`);
      q.reload();
    } catch (err) {
      toast.error(err, 'Revoke failed');
    } finally {
      setBusy(null);
      setConfirm(null);
    }
  }

  async function retry(s) {
    setBusy(s.id);
    try {
      const res = await api.post(`/api/admin/sessions/${s.id}/retry-revocation`);
      const failed = Object.entries(res.result ?? {})
        .filter(([, ok]) => ok === false)
        .map(([step]) => step);
      if (failed.length) {
        toast.push({ kind: 'warning', title: `Still failing: ${failed.join(', ')}`, body: res.session?.revocation?.lastError ?? undefined });
      } else toast.success('Revocation steps completed');
      q.reload();
    } catch (err) {
      toast.error(err, 'Retry failed');
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card stack">
      <div className="card-head">
        <div>
          <h2>Sessions</h2>
          <p>Access is revoked in this order: firewall alias, open states, WireGuard peer, Sunshine pairing, Windows account clean-up.</p>
        </div>
        <Segmented
          label="Filter sessions"
          value={filter}
          onChange={setFilter}
          options={[
            { value: '', label: 'All' },
            { value: 'active', label: 'Live' },
            { value: 'ending', label: 'Ending' },
            { value: 'ended', label: 'Ended' },
          ]}
        />
      </div>
      <ErrorAlert error={q.error} onRetry={q.reload} />
      {q.loading && !q.data ? <LoadingBlock /> : null}
      {q.data && !q.data.length ? <Empty icon="wifi" title="No sessions" /> : null}
      {q.data?.length ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Session</th>
                <th>Status</th>
                <th>Time</th>
                <th>Revocation</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.map((s) => {
                const st = sessionStatus(s.status);
                const pending = revocationPending(s);
                const live = ['provisioning', 'active'].includes(s.status);
                return (
                  <tr key={s.id}>
                    <td>
                      <div className="strong">
                        {s.playerName} · {s.pc?.name}
                      </div>
                      <div className="tiny faint mono">
                        #{s.id} · {s.peerIp ?? '–'}
                      </div>
                    </td>
                    <td>
                      <Pill color={st.color} pulse={st.pulse}>
                        {st.label}
                      </Pill>
                      {s.endReason ? <div className="tiny faint">{END_REASONS[s.endReason] ?? s.endReason}</div> : null}
                    </td>
                    <td className="small">
                      {s.startedAt ? formatDateTime(s.startedAt, tz) : formatDateTime(s.createdAt, tz)}
                      <div className="tiny faint">
                        {s.endedAt ? `ended ${formatRelative(s.endedAt)}` : s.endsAt ? `until ${formatTime(s.endsAt, tz)}${s.endsAtSource && s.endsAtSource !== 'booking' ? ` (${s.endsAtSource})` : ''}` : ''}
                      </div>
                    </td>
                    <td className="small">
                      {s.revocation && s.status !== 'active' && s.status !== 'provisioning' ? (
                        <div className="row" style={{ gap: 4 }}>
                          {CHECKPOINTS.map(([k, label]) => (
                            <span key={k} className={`tag ${s.revocation[k] ? 'ok-text' : 'warn-text'}`} title={s.revocation[k] ? formatDateTime(s.revocation[k], tz) : 'pending'}>
                              {s.revocation[k] ? '✓' : '…'} {label}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="faint">–</span>
                      )}
                      {s.revocation?.lastError && pending ? (
                        <div className="tiny danger-text" title={s.revocation.lastError}>
                          {s.revocation.attempts} attempt(s): {s.revocation.lastError.slice(0, 90)}
                        </div>
                      ) : null}
                    </td>
                    <td className="actions">
                      <div className="row" style={{ justifyContent: 'flex-end' }}>
                        {live ? (
                          <>
                            <Button size="sm" onClick={() => setShorten(s)} disabled={s.status !== 'active'}>
                              Shorten
                            </Button>
                            <Button size="sm" variant="danger" loading={busy === s.id} onClick={() => setConfirm(s)}>
                              Revoke
                            </Button>
                          </>
                        ) : null}
                        {pending ? (
                          <Button size="sm" icon="refresh" loading={busy === s.id} onClick={() => retry(s)}>
                            Retry
                          </Button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {confirm ? (
        <ConfirmDialog title={`Revoke ${confirm.playerName}'s session?`} danger confirmLabel="Revoke now" busy={busy === confirm.id} onConfirm={() => revoke(confirm)} onCancel={() => setConfirm(null)}>
          VPN and Moonlight access to {confirm.pc?.name} end immediately and the player is notified.
        </ConfirmDialog>
      ) : null}
      {shorten ? <ShortenDialog session={shorten} onClose={() => setShorten(null)} onDone={() => q.reload()} /> : null}
    </section>
  );
}

function ShortenDialog({ session, onClose, onDone }) {
  const { api, tz } = useApp();
  const toast = useToast();
  const suggested = Math.max(Date.now() + 5 * MINUTE, session.endsAt - 30 * MINUTE);
  const [value, setValue] = useState(toLocalInput(suggested, tz));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const endsAt = fromLocalInput(value, tz);
  const invalid = !endsAt || endsAt >= session.endsAt;

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await api.post(`/api/admin/sessions/${session.id}/shorten`, { endsAt });
      toast.success('Session shortened', `Now ends at ${formatTime(endsAt, tz)}.`);
      onDone();
      onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Shorten session"
      subtitle={`${session.playerName} on ${session.pc?.name}, currently until ${formatTime(session.endsAt, tz)}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={submit} loading={busy} disabled={invalid}>
            Shorten
          </Button>
        </>
      }
    >
      <Field label="New end time" hint="The player gets the usual warning before access is revoked.">
        <input className="input" type="datetime-local" value={value} onChange={(e) => setValue(e.target.value)} />
      </Field>
      {invalid ? <Alert kind="warning">Pick a time before the current end.</Alert> : null}
      {error ? <Alert kind="error">{error.message}</Alert> : null}
    </Modal>
  );
}
