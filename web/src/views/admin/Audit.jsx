/**
 * Audit log with filters and "load older" paging (GET /api/admin/audit).
 * New entries stream in over SSE (`audit`).
 */
import { Fragment, useState } from 'react';
import { useApp } from '../../AppContext.jsx';
import { Button, Empty, ErrorAlert, Field, LoadingBlock, Pill } from '../../components/ui.jsx';
import { useAsync, useEvent } from '../../lib/hooks.js';
import { qs } from '../../lib/api.js';
import { formatDateTime } from '../../lib/time.js';
import { HINTS } from '../../lib/inputHints.js';

const SEVERITY = { info: 'blue', warn: 'amber', error: 'red' };

export default function Audit() {
  const { api, tz } = useApp();
  const [action, setAction] = useState('');
  const [severity, setSeverity] = useState('');
  const [applied, setApplied] = useState({ action: '', severity: '' });
  const [older, setOlder] = useState([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [done, setDone] = useState(false);
  const [open, setOpen] = useState(null);
  const q = useAsync(
    (signal) => api.get(`/api/admin/audit${qs({ limit: 100, action: applied.action, severity: applied.severity })}`, { signal }).then((d) => d.entries),
    [applied.action, applied.severity],
  );

  useEvent('audit', (entry) => {
    if (!entry || applied.action || applied.severity) return;
    q.setData((list) => [
      { actorEmail: null, actorName: null, ...entry },
      ...(list ?? []),
    ]);
  });

  async function loadOlder() {
    const all = [...(q.data ?? []), ...older];
    const last = all[all.length - 1];
    if (!last) return;
    setLoadingOlder(true);
    try {
      const { entries } = await api.get(`/api/admin/audit${qs({ limit: 100, before: last.id, action: applied.action, severity: applied.severity })}`);
      setOlder((o) => [...o, ...entries]);
      if (entries.length < 100) setDone(true);
    } finally {
      setLoadingOlder(false);
    }
  }

  const rows = [...(q.data ?? []), ...older];
  return (
    <section className="card stack">
      <div className="card-head">
        <div>
          <h2>Audit log</h2>
          <p>Every sign-in, booking, session step, revocation and admin change.</p>
        </div>
      </div>
      <form
        className="row"
        style={{ alignItems: 'flex-end' }}
        onSubmit={(e) => {
          e.preventDefault();
          setOlder([]);
          setDone(false);
          setApplied({ action: action.trim(), severity });
        }}
      >
        <Field label="Action starts with">
          <input className="input mono" {...HINTS.code} enterKeyHint="search" value={action} onChange={(e) => setAction(e.target.value)} placeholder="session.revoke" />
        </Field>
        <Field label="Severity">
          <select className="input" value={severity} onChange={(e) => setSeverity(e.target.value)}>
            <option value="">Any</option>
            <option value="info">Info</option>
            <option value="warn">Warning</option>
            <option value="error">Error</option>
          </select>
        </Field>
        <Button type="submit" icon="refresh">
          Apply
        </Button>
      </form>
      <ErrorAlert error={q.error} onRetry={q.reload} />
      {q.loading && !q.data ? <LoadingBlock /> : null}
      {q.data && !rows.length ? <Empty icon="list" title="No matching entries" /> : null}
      {rows.length ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Action</th>
                <th>Actor</th>
                <th>Target</th>
                <th>Severity</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <Fragment key={r.id}>
                  <tr style={{ cursor: r.details ? 'pointer' : 'default' }} onClick={() => setOpen(open === r.id ? null : r.id)}>
                    <td className="small nowrap">{formatDateTime(r.ts, tz)}</td>
                    <td className="mono small">{r.action}</td>
                    <td className="small">{r.actorName ?? r.actorEmail ?? (r.actorUserId ? `user #${r.actorUserId}` : r.actorType ?? 'system')}</td>
                    <td className="small mono">{r.targetType ? `${r.targetType}:${r.targetId ?? ''}` : '–'}</td>
                    <td>
                      <Pill color={SEVERITY[r.severity] ?? 'gray'}>{r.severity}</Pill>
                    </td>
                  </tr>
                  {open === r.id && r.details ? (
                    <tr>
                      <td colSpan={5}>
                        <pre className="json">{JSON.stringify(r.details, null, 2)}</pre>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {rows.length >= 100 && !done ? (
        <Button onClick={loadOlder} loading={loadingOlder}>
          Load older
        </Button>
      ) : null}
    </section>
  );
}
