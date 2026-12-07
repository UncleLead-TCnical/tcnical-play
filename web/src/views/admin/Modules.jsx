/**
 * Modules: plugin states with a runtime enable/disable switch, plus a check
 * that every UI slot a server module declares has a web implementation.
 */
import { useState } from 'react';
import { useApp, useToast } from '../../AppContext.jsx';
import { Alert, Button, ErrorAlert, LoadingBlock, Pill } from '../../components/ui.jsx';
import { useAsync, useEvent } from '../../lib/hooks.js';
import { moduleState } from '../../lib/status.js';

export default function Modules() {
  const { api, plugins } = useApp();
  const toast = useToast();
  const q = useAsync((signal) => api.get('/api/admin/plugins', { signal }).then((d) => d.plugins), [api]);
  useEvent('plugins', () => q.reload());
  const [busy, setBusy] = useState(null);
  const missing = plugins.missingImplementations();

  async function toggle(p) {
    setBusy(p.id);
    try {
      const res = await api.post(`/api/admin/plugins/${p.id}/${p.active ? 'disable' : 'enable'}`);
      if (res.restartRequired) toast.push({ kind: 'warning', title: `${p.name} needs a restart`, body: 'It failed to start earlier. Fix its settings in .env and restart the server.' });
      else toast.success(`${p.name} ${res.active ? 'enabled' : 'disabled'}`);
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
          <h2>Modules</h2>
          <p>Modules listed in PLUGINS_ENABLED. Disabling one hides its buttons and tabs for everyone right away; settings live in .env (PLUGIN_*).</p>
        </div>
      </div>
      <ErrorAlert error={q.error} onRetry={q.reload} />
      {q.loading && !q.data ? <LoadingBlock /> : null}
      {missing.length ? (
        <Alert kind="warning" title="UI parts without a web implementation">
          {missing.join(', ')}
        </Alert>
      ) : null}
      <div className="grid two">
        {(q.data ?? []).map((p) => {
          const st = moduleState(p);
          return (
            <article key={p.id} className="panel stack tight">
              <div className="row between">
                <div>
                  <h3>{p.name}</h3>
                  <span className="tiny faint mono">
                    {p.id} v{p.version}
                  </span>
                </div>
                <Pill color={st.color}>{st.label}</Pill>
              </div>
              {p.description ? <p className="small muted">{p.description}</p> : null}
              {p.error ? <Alert kind="error">{p.error}</Alert> : null}
              <div className="row tiny faint">
                {p.dependsOn?.length ? <span>needs {p.dependsOn.join(', ')}</span> : null}
                {p.hooks?.length ? <span>· {p.hooks.length} hooks</span> : null}
                {p.jobs?.length ? <span>· jobs: {p.jobs.map((j) => j.name).join(', ')}</span> : null}
                {p.hasRoutes ? <span>· API</span> : null}
              </div>
              {p.state !== 'not-loaded' ? (
                <div>
                  <Button size="sm" variant={p.active ? 'danger' : 'primary'} loading={busy === p.id} onClick={() => toggle(p)}>
                    {p.active ? 'Disable' : 'Enable'}
                  </Button>
                </div>
              ) : null}
            </article>
          );
        })}
      </div>
    </section>
  );
}
