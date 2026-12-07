/**
 * Admin overview: KPIs and a compact fleet table (GET /api/admin/overview).
 */
import { useApp } from '../../AppContext.jsx';
import { ErrorAlert, Kpi, LoadingBlock, Pill } from '../../components/ui.jsx';
import { useAsync, useDebounced, useEvent } from '../../lib/hooks.js';
import { pcStatus } from '../../lib/status.js';
import { formatDuration, formatRelative, formatTime } from '../../lib/time.js';
import { navigate } from '../../lib/router.js';

export default function Overview() {
  const { api, tz } = useApp();
  const q = useAsync((signal) => api.get('/api/admin/overview', { signal }), [api]);
  const reload = useDebounced(q.reload, 500);
  useEvent(['pc_status', 'fleet', 'session_admin', 'bookings'], () => reload());

  if (q.loading && !q.data) return <LoadingBlock />;
  if (q.error && !q.data) return <ErrorAlert error={q.error} onRetry={q.reload} />;
  const { kpis, fleet } = q.data;
  return (
    <>
      <div className="grid kpis">
        <Kpi label="Live sessions" icon="wifi" value={kpis.activeSessions} />
        <Kpi label="PCs online" icon="monitor" value={`${kpis.onlinePcs} / ${kpis.totalPcs}`} />
        <Kpi label="Playtime this week" icon="hourglass" value={formatDuration(kpis.weeklyPlaytimeSeconds, { unlimited: '0 min' })} />
        <Kpi label="Waiting for approval" icon="users" value={kpis.pendingUsers} alerting={kpis.pendingUsers > 0} hint={kpis.pendingUsers ? 'Approve them under Users & Access' : null} />
        <Kpi label="Upcoming bookings" icon="calendar" value={kpis.upcomingBookings} />
        <Kpi
          label="Revocations pending"
          icon="shield"
          value={kpis.revocationsPending}
          alerting={kpis.revocationsPending > 0}
          hint={kpis.revocationsPending ? 'Retry them under Sessions' : 'All access cleaned up'}
        />
        <Kpi label="Browsers connected" icon="activity" value={kpis.sseConnections} />
      </div>
      <section className="card stack">
        <div className="card-head">
          <h2>Fleet</h2>
        </div>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>PC</th>
                <th>Status</th>
                <th>IP</th>
                <th>Agent</th>
                <th>Now</th>
                <th>Last seen</th>
              </tr>
            </thead>
            <tbody>
              {fleet.map((pc) => {
                const st = pcStatus(pc.status);
                return (
                  <tr key={pc.id} style={{ cursor: 'pointer' }} onClick={() => navigate('/admin/pcs')}>
                    <td className="strong">{pc.name}</td>
                    <td>
                      <Pill color={st.color} pulse={st.pulse}>
                        {st.label}
                      </Pill>
                    </td>
                    <td className="mono">{pc.ipAddress}</td>
                    <td>
                      {pc.agentStatus ?? 'unknown'}
                      {pc.agentVersion ? <span className="tiny faint"> v{pc.agentVersion}</span> : null}
                    </td>
                    <td className="small">
                      {pc.currentSession
                        ? `${pc.currentSession.playerName} until ${formatTime(pc.currentSession.endsAt, tz)}`
                        : pc.nextBooking
                          ? `Next: ${pc.nextBooking.playerName} ${formatTime(pc.nextBooking.startsAt, tz)}`
                          : '–'}
                    </td>
                    <td className="small muted">{pc.lastSeenAt ? formatRelative(pc.lastSeenAt) : 'never'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
