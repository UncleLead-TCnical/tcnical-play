/**
 * Web half of the "Playtime & Quota" module (server: server/src/plugins/playtime-quota).
 *
 * Slots (ids must match the server plugin's `ui` block):
 *   sessionPanels.remaining   "Time left today" in the session modal   admin + member
 *   userMenuItems.my-playtime "My playtime" in the user menu            admin + member
 *   adminTabs.quotas          "Playtime & Quotas" in the admin console  admin
 *
 * API (docs/API.md, /api/plugins/playtime-quota):
 *   GET /me   GET /stats?days=   GET /policies   PUT/DELETE /policies/:userId
 *   GET/POST /bonuses   DELETE /bonuses/:id   GET /users/:userId/usage
 */
import { useState } from 'react';
import { webPlugins } from '../../core/pluginRegistry.js';
import { useApp, useToast } from '../../AppContext.jsx';
import { Alert, Button, ConfirmDialog, Empty, ErrorAlert, Field, LoadingBlock, Meter, Modal, Pill, Segmented } from '../../components/ui.jsx';
import { useAsync, useEvent } from '../../lib/hooks.js';
import { formatDuration, formatTime, dayKey } from '../../lib/time.js';
import { HINTS } from '../../lib/inputHints.js';

export const PLUGIN_ID = 'playtime-quota';

/** "45 min of 2 h" style label for a used/limit pair (seconds; limit null = unlimited). */
export function usageLabel(used, limit) {
  if (limit === null || limit === undefined) return `${formatDuration(used, { unlimited: '0 min' })} · no limit`;
  return `${formatDuration(used, { unlimited: '0 min' })} of ${formatDuration(limit)}`;
}

function UsageMeters({ usage }) {
  const { tz } = useApp();
  if (!usage) return null;
  return (
    <div className="stack">
      {usage.exempt ? <Pill color="blue">No limits apply to you</Pill> : null}
      <div className="stack tight">
        <div className="row between small">
          <span className="muted">Today</span>
          <span>{usageLabel(usage.dailyUsedSeconds, usage.dailyLimitSeconds)}</span>
        </div>
        <Meter value={usage.dailyUsedSeconds} max={usage.dailyLimitSeconds} label="Playtime today" />
        {usage.dailyBonusMinutes ? <span className="tiny ok-text">Includes a +{usage.dailyBonusMinutes} min bonus today</span> : null}
      </div>
      <div className="stack tight">
        <div className="row between small">
          <span className="muted">This week</span>
          <span>{usageLabel(usage.weeklyUsedSeconds, usage.weeklyLimitSeconds)}</span>
        </div>
        <Meter value={usage.weeklyUsedSeconds} max={usage.weeklyLimitSeconds} label="Playtime this week" />
      </div>
      <div className="row between small">
        <span className="muted">Left right now</span>
        <strong className="strong">{formatDuration(usage.remainingSeconds)}</strong>
      </div>
      <span className="tiny faint">Daily time resets at {formatTime(usage.resetsAt, tz)}.</span>
    </div>
  );
}

/** Session modal panel: remaining playtime, refreshed every minute. */
function RemainingPanel({ plugin, api }) {
  const q = useAsync((signal) => api.get(`${plugin.apiBase}/me`, { signal }), [plugin.apiBase]);
  useEvent('session', () => q.reload());
  if (q.error) return <span className="small danger-text">{q.error.message}</span>;
  if (!q.data) return <span className="small muted">Loading…</span>;
  const u = q.data.usage;
  return (
    <div className="stack tight">
      <strong className="countdown" style={{ fontSize: '1.4rem' }}>
        {formatDuration(u.remainingSeconds)}
      </strong>
      <Meter value={u.dailyUsedSeconds} max={u.dailyLimitSeconds} label="Playtime today" />
      <span className="tiny faint">{usageLabel(u.dailyUsedSeconds, u.dailyLimitSeconds)} today</span>
    </div>
  );
}

function Bars({ days, labelFor }) {
  const max = Math.max(1, ...days.map((d) => d.seconds));
  return (
    <div className="bars" role="img" aria-label="Playtime per day">
      {days.map((d) => (
        <div key={d.day} className="bar" title={`${d.day}: ${formatDuration(d.seconds, { unlimited: '0 min' })}`}>
          <span style={{ height: `${Math.max(2, (d.seconds / max) * 100)}%`, opacity: d.seconds ? 1 : 0.25 }} />
          <small>{labelFor ? labelFor(d.day) : d.day.slice(5)}</small>
        </div>
      ))}
    </div>
  );
}

/** User menu: "My playtime". */
function MyPlaytime({ plugin, api }) {
  const { tz } = useApp();
  const q = useAsync((signal) => api.get(`${plugin.apiBase}/me`, { signal }), [plugin.apiBase]);
  if (q.error) return <ErrorAlert error={q.error} onRetry={q.reload} />;
  if (!q.data) return <LoadingBlock />;
  // Fill the last 14 days, oldest first, including days with no play.
  const byDay = new Map((q.data.history ?? []).map((h) => [h.day, h.seconds]));
  const days = [];
  for (let i = 13; i >= 0; i -= 1) {
    const day = dayKey(Date.now() - i * 86_400_000, tz);
    days.push({ day, seconds: byDay.get(day) ?? 0 });
  }
  return (
    <div className="stack">
      <UsageMeters usage={q.data.usage} />
      <hr className="divider" />
      <div className="stack tight">
        <span className="small muted">Last 14 days</span>
        <Bars days={days} labelFor={(d) => d.slice(8)} />
      </div>
    </div>
  );
}

/** Admin tab: stats, per-user limits, bonuses. */
function QuotasTab({ plugin, api }) {
  return (
    <>
      <Stats plugin={plugin} api={api} />
      <Policies plugin={plugin} api={api} />
      <Bonuses plugin={plugin} api={api} />
    </>
  );
}

function Stats({ plugin, api }) {
  const [days, setDays] = useState(7);
  const q = useAsync((signal) => api.get(`${plugin.apiBase}/stats?days=${days}`, { signal }), [days]);
  return (
    <section className="card stack">
      <div className="card-head">
        <div>
          <h2>Family playtime</h2>
          <p>{q.data ? `${formatDuration(q.data.totalSeconds, { unlimited: '0 min' })} in the last ${days} days.` : ' '}</p>
        </div>
        <Segmented
          label="Period"
          value={days}
          onChange={setDays}
          options={[
            { value: 7, label: '7 days' },
            { value: 14, label: '14 days' },
            { value: 30, label: '30 days' },
          ]}
        />
      </div>
      <ErrorAlert error={q.error} onRetry={q.reload} />
      {q.loading && !q.data ? <LoadingBlock /> : null}
      {q.data ? (
        <>
          <Bars days={q.data.days} labelFor={(d) => (days > 14 ? d.slice(8) : d.slice(5))} />
          <div className="grid two">
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Player</th>
                    <th>Played</th>
                    <th>Left now</th>
                  </tr>
                </thead>
                <tbody>
                  {q.data.users.map((u) => (
                    <tr key={u.userId}>
                      <td className="strong">{u.name}</td>
                      <td className="small">{formatDuration(u.seconds, { unlimited: '0 min' })}</td>
                      <td className="small">{formatDuration(u.usage?.remainingSeconds)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>PC</th>
                    <th>In use</th>
                  </tr>
                </thead>
                <tbody>
                  {q.data.pcs.map((p) => (
                    <tr key={p.pcId}>
                      <td className="strong">{p.name}</td>
                      <td className="small">{formatDuration(p.seconds, { unlimited: '0 min' })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}

function Policies({ plugin, api }) {
  const toast = useToast();
  const q = useAsync((signal) => api.get(`${plugin.apiBase}/policies`, { signal }), [plugin.apiBase]);
  const [editing, setEditing] = useState(null);
  const [resetting, setResetting] = useState(null);

  async function reset(p) {
    try {
      await api.del(`${plugin.apiBase}/policies/${p.userId}`);
      toast.success(`${p.name} uses the family defaults again`);
      q.reload();
    } catch (err) {
      toast.error(err);
    } finally {
      setResetting(null);
    }
  }

  const d = q.data?.defaults;
  return (
    <section className="card stack">
      <div className="card-head">
        <div>
          <h2>Limits</h2>
          <p>
            {d
              ? `Family default: ${d.dailyMinutes === null ? 'no daily limit' : `${formatDuration(d.dailyMinutes * 60)} a day`}, ${
                  d.weeklyMinutes === null ? 'no weekly limit' : `${formatDuration(d.weeklyMinutes * 60)} a week`
                }. Weeks start on ${d.weekStartsOn}.`
              : ' '}
          </p>
        </div>
      </div>
      <ErrorAlert error={q.error} onRetry={q.reload} />
      {q.loading && !q.data ? <LoadingBlock /> : null}
      {q.data?.policies?.length ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Player</th>
                <th>Daily</th>
                <th>Weekly</th>
                <th>Today</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.policies.map((p) => (
                <tr key={p.userId}>
                  <td>
                    <div className="strong">{p.name}</div>
                    <div className="tiny faint">
                      {p.email}
                      {p.role === 'admin' ? ' · admin' : ''}
                    </div>
                  </td>
                  <td className="small">{!p.enabled ? <Pill color="gray">off</Pill> : p.dailyMinutes === null ? 'Unlimited' : formatDuration(p.dailyMinutes * 60)}</td>
                  <td className="small">{!p.enabled ? '–' : p.weeklyMinutes === null ? 'Unlimited' : formatDuration(p.weeklyMinutes * 60)}</td>
                  <td className="small" style={{ minWidth: 140 }}>
                    <Meter value={p.usage?.dailyUsedSeconds ?? 0} max={p.usage?.dailyLimitSeconds} label={`${p.name} today`} />
                    <span className="tiny faint">{usageLabel(p.usage?.dailyUsedSeconds ?? 0, p.usage?.dailyLimitSeconds)}</span>
                  </td>
                  <td className="actions">
                    {p.custom ? <Pill color="violet">custom</Pill> : null}{' '}
                    <Button size="sm" icon="edit" onClick={() => setEditing(p)}>
                      Edit
                    </Button>{' '}
                    {p.custom ? (
                      <Button size="sm" variant="ghost" onClick={() => setResetting(p)}>
                        Reset
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {editing ? <PolicyDialog policy={editing} plugin={plugin} api={api} onClose={() => setEditing(null)} onSaved={() => q.reload()} /> : null}
      {resetting ? (
        <ConfirmDialog title={`Reset ${resetting.name}'s limits?`} confirmLabel="Reset" onConfirm={() => reset(resetting)} onCancel={() => setResetting(null)}>
          They go back to the family default limits.
        </ConfirmDialog>
      ) : null}
    </section>
  );
}

function PolicyDialog({ policy, plugin, api, onClose, onSaved }) {
  const toast = useToast();
  const [enabled, setEnabled] = useState(policy.enabled);
  const [daily, setDaily] = useState(policy.dailyMinutes ?? '');
  const [weekly, setWeekly] = useState(policy.weeklyMinutes ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api.put(`${plugin.apiBase}/policies/${policy.userId}`, {
        enabled,
        dailyMinutes: daily === '' ? null : Number(daily),
        weeklyMinutes: weekly === '' ? null : Number(weekly),
      });
      toast.success(`Limits saved for ${policy.name}`);
      onSaved();
      onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`Limits for ${policy.name}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={save} loading={busy}>
            Save
          </Button>
        </>
      }
    >
      <label className="check">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Enforce limits for this player
      </label>
      <div className="form-grid">
        <Field label="Minutes per day" hint="Empty = unlimited">
          <input className="input" type="number" {...HINTS.number} min={0} max={1440} value={daily} onChange={(e) => setDaily(e.target.value)} disabled={!enabled} />
        </Field>
        <Field label="Minutes per week" hint="Empty = unlimited">
          <input className="input" type="number" {...HINTS.number} min={0} max={10080} value={weekly} onChange={(e) => setWeekly(e.target.value)} disabled={!enabled} />
        </Field>
      </div>
      <p className="small muted">Running sessions are cut short when a limit is reached. Bookings that do not fit are refused.</p>
      {error ? <Alert kind="error">{error.message}</Alert> : null}
    </Modal>
  );
}

function Bonuses({ plugin, api }) {
  const { tz } = useApp();
  const toast = useToast();
  const q = useAsync((signal) => api.get(`${plugin.apiBase}/bonuses`, { signal }).then((d) => d.bonuses), [plugin.apiBase]);
  const users = useAsync((signal) => api.get(`${plugin.apiBase}/policies`, { signal }).then((d) => d.policies), [plugin.apiBase]);
  const [userId, setUserId] = useState('');
  const [minutes, setMinutes] = useState(30);
  const [day, setDay] = useState(() => dayKey(Date.now(), tz));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  async function grant(e) {
    e.preventDefault();
    if (!userId) return;
    setBusy(true);
    try {
      await api.post(`${plugin.apiBase}/bonuses`, { userId: Number(userId), day, extraMinutes: Number(minutes), ...(reason.trim() ? { reason: reason.trim() } : {}) });
      toast.success(`+${minutes} min granted`);
      setReason('');
      q.reload();
    } catch (err) {
      toast.error(err, 'Could not grant bonus');
    } finally {
      setBusy(false);
    }
  }

  async function remove(b) {
    try {
      await api.del(`${plugin.apiBase}/bonuses/${b.id}`);
      q.setData((list) => list.filter((x) => x.id !== b.id));
    } catch (err) {
      toast.error(err);
    }
  }

  return (
    <section className="card stack">
      <div className="card-head">
        <div>
          <h2>Bonus time</h2>
          <p>Extra minutes for one day, on top of the daily limit (and the weekly limit for that week).</p>
        </div>
      </div>
      <form className="row" style={{ alignItems: 'flex-end' }} onSubmit={grant}>
        <Field label="Player">
          <select className="input" value={userId} onChange={(e) => setUserId(e.target.value)} required>
            <option value="">Choose…</option>
            {(users.data ?? []).map((u) => (
              <option key={u.userId} value={u.userId}>
                {u.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Extra minutes">
          <input className="input" type="number" {...HINTS.number} min={1} max={1440} value={minutes} onChange={(e) => setMinutes(e.target.value)} style={{ width: 120 }} />
        </Field>
        <Field label="Day">
          <input className="input" type="date" value={day} onChange={(e) => setDay(e.target.value)} />
        </Field>
        <Field label="Reason" className="grow">
          <input className="input" {...HINTS.text} enterKeyHint="done" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} placeholder="Homework done!" />
        </Field>
        <Button type="submit" variant="primary" icon="plus" loading={busy} disabled={!userId}>
          Grant
        </Button>
      </form>
      <ErrorAlert error={q.error} onRetry={q.reload} />
      {q.data?.length ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Day</th>
                <th>Player</th>
                <th>Extra</th>
                <th>Reason</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.map((b) => (
                <tr key={b.id}>
                  <td className="small mono">{b.day}</td>
                  <td className="small">{b.userName}</td>
                  <td className="small">+{b.extraMinutes} min</td>
                  <td className="small muted">{b.reason ?? ''}</td>
                  <td className="actions">
                    <Button size="sm" variant="ghost" icon="trash" onClick={() => remove(b)} aria-label="Remove bonus" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : q.data ? (
        <Empty icon="hourglass" title="No bonuses yet" />
      ) : null}
    </section>
  );
}

webPlugins.register({
  id: PLUGIN_ID,
  slots: {
    sessionPanels: { remaining: { component: RemainingPanel } },
    userMenuItems: { 'my-playtime': { component: MyPlaytime } },
    adminTabs: { quotas: { component: QuotasTab } },
  },
});
