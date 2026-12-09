/**
 * PC fleet manager: add / edit / enable / remove PCs, live agent + alias
 * check, and per-PC agent token rotation (shown once).
 */
import { useState } from 'react';
import { useApp, useToast } from '../../AppContext.jsx';
import { Alert, Button, ConfirmDialog, CopyButton, Empty, ErrorAlert, Field, LoadingBlock, Modal, Pill } from '../../components/ui.jsx';
import { useAsync, useDebounced, useEvent } from '../../lib/hooks.js';
import { pcStatus } from '../../lib/status.js';
import { formatRelative } from '../../lib/time.js';
import { HINTS } from '../../lib/inputHints.js';

export default function Pcs() {
  const { api } = useApp();
  const toast = useToast();
  const q = useAsync((signal) => api.get('/api/admin/pcs', { signal }).then((d) => d.pcs), [api]);
  const reload = useDebounced(q.reload, 300);
  useEvent(['pc_status', 'fleet'], () => reload());
  const [editing, setEditing] = useState(null); // null | 'new' | pc
  const [checkResult, setCheckResult] = useState(null);
  const [checking, setChecking] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const [token, setToken] = useState(null);
  const [busy, setBusy] = useState(false);

  async function check(pc) {
    setChecking(pc.id);
    try {
      const res = await api.post(`/api/admin/pcs/${pc.id}/check`);
      setCheckResult({ pc: res.pc, result: res.result });
      q.setData((list) => list.map((p) => (p.id === res.pc.id ? res.pc : p)));
    } catch (err) {
      toast.error(err, `Check failed for ${pc.name}`);
    } finally {
      setChecking(null);
    }
  }

  async function toggle(pc) {
    try {
      const { pc: updated } = await api.patch(`/api/admin/pcs/${pc.id}`, { enabled: !pc.enabled });
      q.setData((list) => list.map((p) => (p.id === updated.id ? updated : p)));
      toast.success(`${pc.name} ${updated.enabled ? 'enabled' : 'disabled'}`);
    } catch (err) {
      toast.error(err);
    }
  }

  async function runConfirm() {
    setBusy(true);
    const { kind, pc } = confirm;
    try {
      if (kind === 'delete') {
        await api.del(`/api/admin/pcs/${pc.id}`);
        q.setData((list) => list.filter((p) => p.id !== pc.id));
        toast.success(`${pc.name} removed`);
      } else if (kind === 'rotate') {
        const res = await api.post(`/api/admin/pcs/${pc.id}/rotate-agent-token`);
        setToken({ pc, ...res });
        reload();
      }
      setConfirm(null);
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card stack">
      <div className="card-head">
        <div>
          <h2>PCs</h2>
          <p>Gaming PCs on VLAN 50. Each needs the Windows agent (Phase 4) and an OPNsense host alias.</p>
        </div>
        <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
          Add PC
        </Button>
      </div>
      <ErrorAlert error={q.error} onRetry={q.reload} />
      {q.loading && !q.data ? <LoadingBlock /> : null}
      {q.data && !q.data.length ? (
        <Empty icon="monitor" title="No PCs yet" action={<Button icon="plus" onClick={() => setEditing('new')}>Add your first PC</Button>}>
          You need its static IP on VLAN 50 and its MAC address for Wake-on-LAN.
        </Empty>
      ) : null}
      {q.data?.length ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>PC</th>
                <th>Status</th>
                <th>Network</th>
                <th>Agent</th>
                <th>Sunshine</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.map((pc) => {
                const st = pcStatus(pc.status);
                return (
                  <tr key={pc.id}>
                    <td>
                      <div className="strong">{pc.name}</div>
                      <div className="tiny faint mono">{pc.slug}</div>
                    </td>
                    <td>
                      <Pill color={st.color} pulse={st.pulse}>
                        {st.label}
                      </Pill>
                      <div className="tiny faint">power: {pc.powerState}</div>
                    </td>
                    <td className="small">
                      <div className="mono">{pc.ipAddress}</div>
                      <div className="tiny faint mono">{pc.macAddress}</div>
                      <div className="tiny faint mono">{pc.firewallAlias}</div>
                    </td>
                    <td className="small">
                      {pc.agentStatus ?? 'unknown'} <span className="faint">:{pc.agentPort}</span>
                      <div className="tiny faint">
                        {pc.agentVersion ? `v${pc.agentVersion} · ` : ''}
                        {pc.lastSeenAt ? `seen ${formatRelative(pc.lastSeenAt)}` : 'never seen'}
                      </div>
                      <div className="tiny faint">{pc.hasCustomAgentToken ? 'own token' : 'shared secret'}</div>
                    </td>
                    <td className="small">
                      {pc.sunshineStatus ?? 'unknown'} <span className="faint">:{pc.sunshinePort}</span>
                      <div className="tiny faint">{pc.sunshineCertSha256 ? 'cert pinned' : 'no cert pin'}</div>
                    </td>
                    <td className="actions">
                      <div className="row" style={{ justifyContent: 'flex-end' }}>
                        <Button size="sm" icon="activity" loading={checking === pc.id} onClick={() => check(pc)}>
                          Check
                        </Button>
                        <Button size="sm" icon="edit" onClick={() => setEditing(pc)} aria-label={`Edit ${pc.name}`} />
                        <Button size="sm" onClick={() => toggle(pc)}>
                          {pc.enabled ? 'Disable' : 'Enable'}
                        </Button>
                        <Button size="sm" variant="ghost" icon="key" onClick={() => setConfirm({ kind: 'rotate', pc })} aria-label={`Rotate agent token for ${pc.name}`} />
                        <Button size="sm" variant="ghost" icon="trash" onClick={() => setConfirm({ kind: 'delete', pc })} aria-label={`Remove ${pc.name}`} />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {editing ? (
        <PcForm
          pc={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(pc) => {
            q.setData((list) => {
              const rest = (list ?? []).filter((p) => p.id !== pc.id);
              return [...rest, pc].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
            });
            setEditing(null);
          }}
        />
      ) : null}

      {checkResult ? <CheckResult data={checkResult} onClose={() => setCheckResult(null)} /> : null}

      {confirm?.kind === 'delete' ? (
        <ConfirmDialog title={`Remove ${confirm.pc.name}?`} danger confirmLabel="Remove PC" busy={busy} onConfirm={runConfirm} onCancel={() => setConfirm(null)}>
          Its bookings are removed too. The OPNsense alias and the agent on the PC are not touched.
        </ConfirmDialog>
      ) : null}
      {confirm?.kind === 'rotate' ? (
        <ConfirmDialog title={`New agent token for ${confirm.pc.name}?`} confirmLabel="Rotate token" busy={busy} onConfirm={runConfirm} onCancel={() => setConfirm(null)}>
          The portal switches to the new token at once, so the agent stops answering until you paste the new token into agent.config.json on the PC.
        </ConfirmDialog>
      ) : null}
      {token ? (
        <Modal title={`Agent token for ${token.pc.name}`} onClose={() => setToken(null)} footer={<Button onClick={() => setToken(null)}>Done</Button>}>
          <Alert kind="warning">{token.note}</Alert>
          <div className="row">
            <code className="config-text grow" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
              {token.agentToken}
            </code>
          </div>
          <CopyButton text={token.agentToken} label="Copy token" size={undefined} />
        </Modal>
      ) : null}
    </section>
  );
}

function CheckResult({ data, onClose }) {
  const { pc, result } = data;
  const health = result.agent?.health;
  return (
    <Modal title={`Check: ${pc.name}`} onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
      <Alert kind={result.agent?.ok ? 'success' : 'error'} title={result.agent?.ok ? 'Agent answered' : 'Agent unreachable'}>
        {result.agent?.ok ? `${health?.hostname ?? pc.name} · agent v${health?.version ?? '?'}` : result.agent?.error}
      </Alert>
      {health ? (
        <dl className="kv">
          <dt>Uptime</dt>
          <dd>{Math.round((health.uptimeSeconds ?? 0) / 3600)} h</dd>
          <dt>Sunshine</dt>
          <dd>{health.sunshine?.running ? `running${health.sunshine.version ? ` v${health.sunshine.version}` : ''}` : 'not running'}</dd>
          <dt>Signed-in user</dt>
          <dd>{health.activeUser ?? 'nobody'}</dd>
          <dt>Idle</dt>
          <dd>{health.idleSeconds != null ? `${Math.round(health.idleSeconds / 60)} min` : '–'}</dd>
          <dt>Pending shutdown</dt>
          <dd>{health.pendingShutdown ? 'yes' : 'no'}</dd>
        </dl>
      ) : null}
      <Alert kind={result.alias?.ok ? 'success' : 'error'} title={`OPNsense alias ${result.alias?.name}`}>
        {result.alias?.ok ? 'Found on OPNsense.' : result.alias?.error ?? 'Not found. Create it in Firewall > Aliases (type Host, empty).'}
      </Alert>
    </Modal>
  );
}

const EMPTY = {
  slug: '',
  name: '',
  ipAddress: '',
  macAddress: '',
  cpu: '',
  gpu: '',
  ramGb: '',
  notes: '',
  sortOrder: 100,
  enabled: true,
  agentPort: '',
  agentToken: '',
  clearAgentToken: false,
  sunshinePort: '',
  sunshineUsername: '',
  sunshinePassword: '',
  clearSunshinePassword: false,
  sunshineCertSha256: '',
  firewallAlias: '',
  hostOs: 'windows',
};

function fromPc(pc) {
  if (!pc) return { ...EMPTY };
  return {
    ...EMPTY,
    slug: pc.slug,
    name: pc.name,
    ipAddress: pc.ipAddress,
    macAddress: pc.macAddress ?? '',
    cpu: pc.specs?.cpu ?? '',
    gpu: pc.specs?.gpu ?? '',
    ramGb: pc.specs?.ramGb ?? '',
    notes: pc.notes ?? '',
    sortOrder: pc.sortOrder ?? 100,
    enabled: pc.enabled,
    agentPort: pc.agentPort ?? '',
    sunshinePort: pc.sunshinePort ?? '',
    sunshineUsername: pc.sunshineUsername ?? '',
    sunshineCertSha256: pc.sunshineCertSha256 ?? '',
    hostOs: pc.hostOs ?? 'windows',
    firewallAlias: pc.firewallAlias ?? '',
  };
}

/** Build the POST/PATCH body: only changed fields on edit; secrets only when typed. */
export function pcBody(form, original) {
  const base = fromPc(original);
  const body = {};
  const text = ['slug', 'name', 'ipAddress', 'macAddress', 'cpu', 'gpu', 'notes', 'sunshineUsername', 'sunshineCertSha256'];
  for (const k of text) {
    const v = String(form[k] ?? '').trim();
    if (!original || v !== String(base[k] ?? '')) {
      if (['cpu', 'gpu', 'notes', 'sunshineUsername', 'sunshineCertSha256'].includes(k)) body[k] = v === '' ? null : v;
      else if (v !== '' || original) body[k] = v;
    }
  }
  for (const k of ['ramGb', 'agentPort', 'sunshinePort', 'sortOrder']) {
    const raw = form[k];
    if (raw === '' || raw === null || raw === undefined) {
      if (k === 'ramGb' && original && base.ramGb !== '') body.ramGb = null;
      continue;
    }
    const n = Number(raw);
    if (!original || n !== Number(base[k])) body[k] = n;
  }
  if (!original || form.enabled !== base.enabled) body.enabled = Boolean(form.enabled);
  if (form.clearAgentToken) body.agentToken = null;
  else if (form.agentToken) body.agentToken = form.agentToken;
  if (form.clearSunshinePassword) body.sunshinePassword = null;
  else if (form.sunshinePassword) body.sunshinePassword = form.sunshinePassword;
  if (!original && form.firewallAlias.trim()) body.firewallAlias = form.firewallAlias.trim();
  if (form.hostOs && form.hostOs !== (original ? base.hostOs : 'windows')) body.hostOs = form.hostOs;
  return body;
}

function PcForm({ pc, onClose, onSaved }) {
  const { api } = useApp();
  const toast = useToast();
  const [form, setForm] = useState(() => fromPc(pc));
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = pcBody(form, pc);
      const res = pc ? await api.patch(`/api/admin/pcs/${pc.id}`, body) : await api.post('/api/admin/pcs', body);
      toast.success(pc ? `${res.pc.name} saved` : `${res.pc.name} added`, pc ? null : `Firewall alias: ${res.pc.firewallAlias}`);
      onSaved(res.pc);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      wide
      title={pc ? `Edit ${pc.name}` : 'Add PC'}
      subtitle="Static IP on VLAN 50 in the PC range (10.10.50.10-.99 by default)."
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="pc-form" loading={busy}>
            {pc ? 'Save' : 'Add PC'}
          </Button>
        </>
      }
    >
      <form id="pc-form" className="form-grid" onSubmit={submit}>
        <Field label="Name">
          <input className="input" {...HINTS.name} required maxLength={64} value={form.name} onChange={set('name')} placeholder="Living room PC" />
        </Field>
        <Field label="Short name" hint="2-16 lowercase letters, digits, dashes. Used in alias and peer names.">
          <input className="input mono" {...HINTS.code} required pattern="[a-z0-9][a-z0-9-]{1,15}" value={form.slug} onChange={set('slug')} placeholder="pc10" />
        </Field>
        <Field label="IP address">
          <input className="input mono" {...HINTS.ipv4} required value={form.ipAddress} onChange={set('ipAddress')} placeholder="10.10.50.10" />
        </Field>
        <Field label="MAC address" hint="For Wake-on-LAN.">
          <input className="input mono" {...HINTS.code} required value={form.macAddress} onChange={set('macAddress')} placeholder="AA:BB:CC:DD:EE:FF" />
        </Field>
        <Field label="CPU">
          <input className="input" value={form.cpu} maxLength={120} onChange={set('cpu')} placeholder="Ryzen 7 7800X3D" />
        </Field>
        <Field label="GPU">
          <input className="input" value={form.gpu} maxLength={120} onChange={set('gpu')} placeholder="RTX 4070 Super" />
        </Field>
        <Field label="RAM (GB)">
          <input className="input" type="number" {...HINTS.number} min={1} max={4096} value={form.ramGb} onChange={set('ramGb')} />
        </Field>
        <Field label="Sort order">
          <input className="input" type="number" {...HINTS.number} min={0} value={form.sortOrder} onChange={set('sortOrder')} />
        </Field>
        <Field label="Notes" className="span-2">
          <input className="input" {...HINTS.text} value={form.notes} maxLength={500} onChange={set('notes')} placeholder="Shown on the fleet card" />
        </Field>
        <label className="check span-2">
          <input type="checkbox" checked={form.enabled} onChange={set('enabled')} /> Enabled (bookable)
        </label>
        <div className="span-2">
          <Button size="sm" variant="ghost" icon={advanced ? 'chevronDown' : 'chevronRight'} onClick={() => setAdvanced((a) => !a)}>
            Agent, Sunshine and firewall
          </Button>
        </div>
        {advanced ? (
          <>
            <Field label="Host OS" hint="Linux hosts are listed but cannot start sessions yet.">
              <select className="input" value={form.hostOs} onChange={set('hostOs')}>
                <option value="windows">Windows</option>
                <option value="linux">Linux (not supported yet)</option>
              </select>
            </Field>
            <Field label="Agent port" hint="Default 47800.">
              <input className="input" type="number" {...HINTS.number} min={1} max={65535} value={form.agentPort} onChange={set('agentPort')} />
            </Field>
            <Field label="Agent token" hint={pc?.hasCustomAgentToken ? 'Set. Leave empty to keep it.' : 'Empty = AGENT_SHARED_SECRET.'}>
              <input className="input mono" type="password" autoComplete="new-password" value={form.agentToken} onChange={set('agentToken')} disabled={form.clearAgentToken} />
            </Field>
            {pc?.hasCustomAgentToken ? (
              <label className="check span-2">
                <input type="checkbox" checked={form.clearAgentToken} onChange={set('clearAgentToken')} /> Remove this PC's token and use the shared secret
              </label>
            ) : null}
            <Field label="Sunshine port" hint="Default 47990 (never opened to players).">
              <input className="input" type="number" {...HINTS.number} min={1} max={65535} value={form.sunshinePort} onChange={set('sunshinePort')} />
            </Field>
            <Field label="Sunshine username" hint="Empty = SUNSHINE_DEFAULT_USERNAME.">
              <input className="input" {...HINTS.code} value={form.sunshineUsername} onChange={set('sunshineUsername')} autoComplete="off" />
            </Field>
            <Field label="Sunshine password" hint={pc?.hasCustomSunshinePassword ? 'Set. Leave empty to keep it.' : 'Empty = SUNSHINE_DEFAULT_PASSWORD.'}>
              <input className="input" type="password" autoComplete="new-password" value={form.sunshinePassword} onChange={set('sunshinePassword')} disabled={form.clearSunshinePassword} />
            </Field>
            <Field label="Sunshine cert SHA-256" hint="Optional pin for Sunshine's self-signed certificate.">
              <input className="input mono" {...HINTS.code} value={form.sunshineCertSha256} onChange={set('sunshineCertSha256')} />
            </Field>
            {pc?.hasCustomSunshinePassword ? (
              <label className="check span-2">
                <input type="checkbox" checked={form.clearSunshinePassword} onChange={set('clearSunshinePassword')} /> Remove this PC's Sunshine password
              </label>
            ) : null}
            <Field label="OPNsense alias" className="span-2" hint={pc ? 'Set when the PC was added.' : 'Empty = tcn_pc_<short name>. Must already exist on OPNsense (type Host).'}>
              <input className="input mono" {...HINTS.code} value={form.firewallAlias} onChange={set('firewallAlias')} disabled={Boolean(pc)} />
            </Field>
          </>
        ) : null}
      </form>
      {error ? <Alert kind="error">{error.message}</Alert> : null}
    </Modal>
  );
}
