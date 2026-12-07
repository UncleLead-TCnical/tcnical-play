/**
 * System: background jobs (run now) and diagnostics (redacted config,
 * OPNsense reachability, migrations).
 */
import { useState } from 'react';
import { useApp, useToast } from '../../AppContext.jsx';
import { Alert, Button, ErrorAlert, LoadingBlock, Pill } from '../../components/ui.jsx';
import { useAsync } from '../../lib/hooks.js';
import { formatDateTime, formatDuration, formatRelative } from '../../lib/time.js';

export default function System() {
  return (
    <>
      <Jobs />
      <Diagnostics />
    </>
  );
}

function Jobs() {
  const { api } = useApp();
  const toast = useToast();
  const q = useAsync((signal) => api.get('/api/admin/jobs', { signal }).then((d) => d.jobs), [api]);
  const [busy, setBusy] = useState(null);

  async function run(key) {
    setBusy(key);
    try {
      const res = await api.post(`/api/admin/jobs/${encodeURIComponent(key)}/run`);
      if (res.skipped) toast.push({ kind: 'info', title: `${key} is already running` });
      else if (res.ok) toast.success(`${key} finished`);
      else toast.push({ kind: 'error', title: `${key} failed`, body: res.error ?? undefined });
      q.reload();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card stack">
      <div className="card-head">
        <div>
          <h2>Background jobs</h2>
          <p>Session sweep, revocation retries, orphan clean-up, agent heartbeats, backups and module jobs.</p>
        </div>
        <Button size="sm" variant="ghost" icon="refresh" onClick={q.reload} aria-label="Refresh jobs" />
      </div>
      <ErrorAlert error={q.error} onRetry={q.reload} />
      {q.loading && !q.data ? <LoadingBlock /> : null}
      {q.data?.length ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Job</th>
                <th>Every</th>
                <th>Last run</th>
                <th>Runs / failures</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.map((j) => (
                <tr key={j.key}>
                  <td className="mono small">
                    {j.key} {j.running ? <Pill color="cyan" pulse>running</Pill> : null}
                  </td>
                  <td className="small">{formatDuration(j.intervalMs / 1000)}</td>
                  <td className="small">
                    {j.lastFinishedAt ? formatRelative(j.lastFinishedAt) : 'never'}
                    {j.lastDurationMs !== null && j.lastDurationMs !== undefined ? <span className="faint"> · {j.lastDurationMs} ms</span> : null}
                    {j.lastError ? <div className="tiny danger-text">{String(j.lastError).slice(0, 120)}</div> : null}
                  </td>
                  <td className="small">
                    {j.runs} / <span className={j.failures ? 'danger-text' : ''}>{j.failures}</span>
                  </td>
                  <td className="actions">
                    <Button size="sm" icon="play" loading={busy === j.key} disabled={j.running} onClick={() => run(j.key)}>
                      Run now
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

function Diagnostics() {
  const { api, tz } = useApp();
  const q = useAsync((signal) => api.get('/api/admin/diagnostics', { signal }), [api]);
  const [showConfig, setShowConfig] = useState(false);
  if (q.loading && !q.data) return <LoadingBlock label="Running diagnostics…" />;
  if (q.error && !q.data) return <ErrorAlert error={q.error} onRetry={q.reload} />;
  const d = q.data;
  return (
    <section className="card stack">
      <div className="card-head">
        <div>
          <h2>Diagnostics</h2>
          <p>Secrets are redacted.</p>
        </div>
        <Button size="sm" icon="refresh" onClick={q.reload} loading={q.loading}>
          Re-run
        </Button>
      </div>
      <Alert kind={d.opnsense?.ok ? 'success' : 'error'} title={d.opnsense?.ok ? 'OPNsense API reachable' : 'OPNsense API not reachable'}>
        {d.opnsense?.ok ? `WireGuard service: ${d.opnsense.wireguard}` : d.opnsense?.error}
      </Alert>
      <div className="grid two">
        <div className="panel stack tight">
          <h3>Migrations</h3>
          <div className="table-wrap">
            <table className="table">
              <tbody>
                {(d.migrations ?? []).map((m) => (
                  <tr key={`${m.scope}/${m.name}`}>
                    <td className="mono small">
                      {m.scope}/{m.name}
                    </td>
                    <td className="small muted">{formatDateTime(m.appliedAt, tz)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <div className="panel stack tight">
          <h3>Network</h3>
          <dl className="kv">
            <dt>Portal</dt>
            <dd>{d.config?.APP_URL}</dd>
            <dt>Time zone</dt>
            <dd>{d.config?.APP_TIMEZONE}</dd>
            <dt>Peer pool</dt>
            <dd className="mono">
              {d.config?.WG_PEER_POOL_START} – {d.config?.WG_PEER_POOL_END}
            </dd>
            <dt>PC range</dt>
            <dd className="mono">
              {d.config?.PC_IP_RANGE_START} – {d.config?.PC_IP_RANGE_END}
            </dd>
            <dt>WG endpoint</dt>
            <dd className="mono">
              {d.config?.WG_ENDPOINT_HOST}:{d.config?.WG_LISTEN_PORT}
            </dd>
            <dt>Modules</dt>
            <dd>{(d.config?.PLUGINS_ENABLED ?? []).join(', ') || 'none'}</dd>
          </dl>
        </div>
      </div>
      <div>
        <Button size="sm" variant="ghost" icon={showConfig ? 'chevronDown' : 'chevronRight'} onClick={() => setShowConfig((v) => !v)}>
          Full configuration
        </Button>
      </div>
      {showConfig ? <pre className="json">{JSON.stringify(d.config, null, 2)}</pre> : null}
    </section>
  );
}
