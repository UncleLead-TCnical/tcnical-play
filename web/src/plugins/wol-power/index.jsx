/**
 * Web half of the "Wake-on-LAN & Power" module (server: server/src/plugins/wol-power).
 *
 * Slots (ids must match the server plugin's `ui` block):
 *   fleetCardActions.wake      Wake PC        admin + member, shown for sleeping/offline PCs
 *   fleetCardActions.shutdown  Graceful Shutdown  admin, shown for online PCs
 *   adminTabs.power            Power Controls  admin
 *
 * API (docs/API.md, /api/plugins/wol-power):
 *   POST /pcs/:pcId/wake | /shutdown { delaySeconds?, force? } | /restart | /cancel-shutdown
 *   GET  /actions?pcId=   GET/PUT /pcs/:pcId/settings
 */
import { Fragment, useState } from 'react';
import { webPlugins } from '../../core/pluginRegistry.js';
import { useApp, useToast } from '../../AppContext.jsx';
import { Button, ErrorAlert, Field, LoadingBlock, Pill } from '../../components/ui.jsx';
import { useAsync, useDebounced, useEvent } from '../../lib/hooks.js';
import { fillPath, qs } from '../../lib/api.js';
import { pcStatus } from '../../lib/status.js';
import { formatDateTime } from '../../lib/time.js';
import { HINTS } from '../../lib/inputHints.js';

export const PLUGIN_ID = 'wol-power';

/** Module routes (relative to the module's apiBase). */
export const ROUTES = Object.freeze({
  wake: '/pcs/:pcId/wake',
  shutdown: '/pcs/:pcId/shutdown',
  restart: '/pcs/:pcId/restart',
  'cancel-shutdown': '/pcs/:pcId/cancel-shutdown',
  settings: '/pcs/:pcId/settings',
  actions: '/actions',
});

const ACTION_STATUS = { pending: 'amber', sent: 'cyan', done: 'green', succeeded: 'green', failed: 'red', cancelled: 'gray' };

export async function wakePc({ pc, plugin, api }) {
  const res = await api.post(plugin.apiBase + fillPath(ROUTES.wake, { pcId: pc.id }));
  return { message: res.alreadyOnline ? `${pc.name} is already on.` : `Wake signal sent to ${pc.name}. It should be ready in a minute or two.` };
}

export async function shutdownPc({ pc, plugin, api, confirm }) {
  const ok = confirm
    ? await confirm(`${pc.name} shows a warning on screen and shuts down after a short delay. Anyone playing loses unsaved progress.`, {
        title: `Shut down ${pc.name}?`,
        danger: true,
        confirmLabel: 'Shut down',
      })
    : true;
  if (!ok) return null;
  await api.post(plugin.apiBase + fillPath(ROUTES.shutdown, { pcId: pc.id }), {});
  return { message: `Shutdown scheduled for ${pc.name}.` };
}

function PowerTab({ plugin, api }) {
  const { tz } = useApp();
  const toast = useToast();
  const pcs = useAsync((signal) => api.get('/api/admin/pcs', { signal }).then((d) => d.pcs), [api]);
  const actions = useAsync((signal) => api.get(plugin.apiBase + ROUTES.actions + qs({ limit: 50 }), { signal }).then((d) => d.actions), [api, plugin.apiBase]);
  const reload = useDebounced(() => {
    pcs.reload();
    actions.reload();
  }, 400);
  useEvent(['pc_status', 'fleet'], () => reload());
  const [busy, setBusy] = useState(null);
  const [delay, setDelay] = useState(60);
  const [settingsFor, setSettingsFor] = useState(null);

  async function run(pc, action, body) {
    setBusy(`${pc.id}:${action}`);
    try {
      const res = await api.post(plugin.apiBase + fillPath(ROUTES[action], { pcId: pc.id }), body ?? {});
      const msg = {
        wake: res.alreadyOnline ? `${pc.name} is already on` : `Wake signal sent to ${pc.name}`,
        shutdown: `${pc.name} shuts down in ${body?.delaySeconds ?? delay} s`,
        restart: `${pc.name} restarts shortly`,
        'cancel-shutdown': `Pending shutdown on ${pc.name} cancelled`,
      }[action];
      toast.success(msg);
      reload();
    } catch (err) {
      toast.error(err, `${action} failed`);
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <section className="card stack">
        <div className="card-head">
          <div>
            <h2>Power Controls</h2>
            <p>Wake PCs over the network and shut them down gracefully. PCs wake automatically before bookings and can shut down after sessions.</p>
          </div>
          <Field label="Shutdown delay">
            <select className="input" value={delay} onChange={(e) => setDelay(Number(e.target.value))}>
              {[0, 30, 60, 120, 300, 600].map((s) => (
                <option key={s} value={s}>
                  {s === 0 ? 'Immediately' : s < 60 ? `${s} s` : `${s / 60} min`}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <ErrorAlert error={pcs.error} onRetry={pcs.reload} />
        {pcs.loading && !pcs.data ? <LoadingBlock /> : null}
        {pcs.data?.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>PC</th>
                  <th>Status</th>
                  <th>MAC</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {pcs.data.map((pc) => {
                  const st = pcStatus(pc.status);
                  const b = (a) => busy === `${pc.id}:${a}`;
                  return (
                    <Fragment key={pc.id}>
                      <tr>
                        <td className="strong">{pc.name}</td>
                        <td>
                          <Pill color={st.color} pulse={st.pulse}>
                            {st.label}
                          </Pill>
                          <div className="tiny faint">power: {pc.powerState}</div>
                        </td>
                        <td className="mono small">{pc.macAddress}</td>
                        <td className="actions">
                          <div className="row" style={{ justifyContent: 'flex-end' }}>
                            <Button size="sm" icon="zap" loading={b('wake')} onClick={() => run(pc, 'wake')}>
                              Wake
                            </Button>
                            <Button size="sm" variant="danger" icon="power" loading={b('shutdown')} onClick={() => run(pc, 'shutdown', { delaySeconds: delay })}>
                              Shut down
                            </Button>
                            <Button size="sm" icon="refresh" loading={b('restart')} onClick={() => run(pc, 'restart', { delaySeconds: Math.max(delay, 30) })}>
                              Restart
                            </Button>
                            <Button size="sm" variant="ghost" loading={b('cancel-shutdown')} onClick={() => run(pc, 'cancel-shutdown')}>
                              Cancel shutdown
                            </Button>
                            <Button size="sm" variant="ghost" icon="settings" aria-label={`Power settings for ${pc.name}`} onClick={() => setSettingsFor(settingsFor === pc.id ? null : pc.id)} />
                          </div>
                        </td>
                      </tr>
                      {settingsFor === pc.id ? (
                        <tr>
                          <td colSpan={4}>
                            <PowerSettings pc={pc} plugin={plugin} api={api} onSaved={() => setSettingsFor(null)} />
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>

      <section className="card stack">
        <div className="card-head">
          <h2>Power history</h2>
          <Button size="sm" variant="ghost" icon="refresh" onClick={actions.reload} aria-label="Refresh history" />
        </div>
        <ErrorAlert error={actions.error} onRetry={actions.reload} />
        {actions.data?.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>PC</th>
                  <th>Action</th>
                  <th>Trigger</th>
                  <th>By</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {actions.data.map((a) => (
                  <tr key={a.id}>
                    <td className="small nowrap">{formatDateTime(a.createdAt ?? a.scheduledFor, tz)}</td>
                    <td className="small">{a.pcName}</td>
                    <td className="small">
                      {a.action}
                      {a.method ? <span className="faint"> · {a.method}</span> : null}
                    </td>
                    <td className="small mono">{a.trigger}</td>
                    <td className="small">{a.requestedByName ?? 'system'}</td>
                    <td>
                      <Pill color={ACTION_STATUS[a.status] ?? 'gray'}>{a.status}</Pill>
                      {a.error ? <div className="tiny faint">{a.error}</div> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : actions.data ? (
          <p className="small muted">No power actions yet.</p>
        ) : null}
      </section>
    </>
  );
}

function PowerSettings({ pc, plugin, api, onSaved }) {
  const toast = useToast();
  const q = useAsync((signal) => api.get(plugin.apiBase + fillPath(ROUTES.settings, { pcId: pc.id }), { signal }), [pc.id]);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const data = q.data;
  const f = form ?? (data ? { autoWake: data.autoWake, autoShutdown: data.autoShutdown, shutdownDelayMinutes: data.shutdownDelayMinutes } : null);

  async function save(reset = false) {
    setBusy(true);
    try {
      const body = reset ? { autoWake: null, autoShutdown: null, shutdownDelayMinutes: null } : { ...f, shutdownDelayMinutes: Number(f.shutdownDelayMinutes) };
      await api.put(plugin.apiBase + fillPath(ROUTES.settings, { pcId: pc.id }), body);
      toast.success(reset ? `${pc.name} uses the defaults again` : `Power settings saved for ${pc.name}`);
      onSaved();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  }

  if (q.error) return <ErrorAlert error={q.error} onRetry={q.reload} />;
  if (!f) return <LoadingBlock />;
  return (
    <div className="row" style={{ alignItems: 'flex-end', gap: 16 }}>
      <label className="check">
        <input type="checkbox" checked={f.autoWake} onChange={(e) => setForm({ ...f, autoWake: e.target.checked })} /> Wake before bookings
      </label>
      <label className="check">
        <input type="checkbox" checked={f.autoShutdown} onChange={(e) => setForm({ ...f, autoShutdown: e.target.checked })} /> Shut down after sessions
      </label>
      <Field label="Idle minutes before shutdown" hint={`Default ${data.defaults?.shutdownDelayMinutes ?? '–'}`}>
        <input className="input" type="number" {...HINTS.number} min={0} max={1440} value={f.shutdownDelayMinutes} onChange={(e) => setForm({ ...f, shutdownDelayMinutes: e.target.value })} style={{ width: 120 }} />
      </Field>
      <Button size="sm" variant="primary" loading={busy} onClick={() => save(false)}>
        Save
      </Button>
      {data.overrides ? (
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => save(true)}>
          Use defaults
        </Button>
      ) : null}
    </div>
  );
}

webPlugins.register({
  id: PLUGIN_ID,
  slots: {
    fleetCardActions: {
      wake: { handler: wakePc, isVisible: (pc) => ['sleeping', 'offline'].includes(pc.status) },
      shutdown: { handler: shutdownPc, isVisible: (pc) => pc.powerState === 'online' && pc.status !== 'disabled' },
    },
    adminTabs: {
      power: { component: PowerTab },
    },
  },
});
