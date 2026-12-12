/**
 * Users & Access: approve sign-ups, change roles, disable accounts, sign a
 * user out everywhere, and manage the email allowlist.
 */
import { useState } from 'react';
import { useApp, useToast } from '../../AppContext.jsx';
import { Avatar, Button, ConfirmDialog, Empty, ErrorAlert, Field, LoadingBlock, Pill, Segmented } from '../../components/ui.jsx';
import { useAsync } from '../../lib/hooks.js';
import { USER_STATUS } from '../../lib/status.js';
import { formatRelative } from '../../lib/time.js';

export default function Users() {
  return (
    <>
      <UsersTable />
      <Allowlist />
    </>
  );
}

const VPN_STATUS = {
  active: { label: 'active', color: 'green' },
  provisioning: { label: 'setting up', color: 'cyan' },
  revoking: { label: 'revoking', color: 'amber' },
  revoked: { label: 'revoked', color: 'gray' },
};

function UsersTable() {
  const { api, user: me } = useApp();
  const toast = useToast();
  const [filter, setFilter] = useState('');
  const q = useAsync((signal) => api.get(`/api/admin/users${filter ? `?status=${filter}` : ''}`, { signal }).then((d) => d.users), [filter]);
  const [busy, setBusy] = useState(null);
  const [confirm, setConfirm] = useState(null);

  async function patch(u, body, done) {
    setBusy(u.id);
    try {
      const { user } = await api.patch(`/api/admin/users/${u.id}`, body);
      q.setData((list) => list.map((x) => (x.id === user.id ? { ...x, ...user } : x)));
      if (body.status === 'disabled') q.reload?.(); // disabling also revokes the VPN profile
      toast.success(done);
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(null);
      setConfirm(null);
    }
  }

  async function signOut(u) {
    setBusy(u.id);
    try {
      const { sessionsRemoved } = await api.post(`/api/admin/users/${u.id}/sign-out`);
      toast.success(`Signed out ${u.name}`, `${sessionsRemoved} login${sessionsRemoved === 1 ? '' : 's'} ended.`);
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(null);
      setConfirm(null);
    }
  }

  async function revokeVpn(u) {
    setBusy(u.id);
    try {
      const { profile } = await api.post(`/api/admin/users/${u.id}/vpn/revoke`);
      q.setData((list) => list.map((x) => (x.id === u.id ? { ...x, vpn: profile ? { status: profile.status, peerIp: null, revokedAt: profile.revokedAt } : x.vpn } : x)));
      toast.success(profile?.status === 'revoking' ? `Revoking ${u.name}'s VPN (retrying)` : `${u.name}'s VPN revoked`);
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(null);
      setConfirm(null);
    }
  }

  const pending = (q.data ?? []).filter((u) => u.status === 'pending').length;
  return (
    <section className="card stack">
      <div className="card-head">
        <div>
          <h2>Users</h2>
          <p>{pending ? `${pending} waiting for approval.` : 'Everyone who has signed in with Google.'}</p>
        </div>
        <Segmented
          label="Filter users"
          value={filter}
          onChange={setFilter}
          options={[
            { value: '', label: 'All' },
            { value: 'pending', label: 'Pending' },
            { value: 'approved', label: 'Approved' },
            { value: 'disabled', label: 'Disabled' },
          ]}
        />
      </div>
      <ErrorAlert error={q.error} onRetry={q.reload} />
      {q.loading && !q.data ? <LoadingBlock /> : null}
      {q.data && !q.data.length ? <Empty icon="users" title="No users here" /> : null}
      {q.data?.length ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>User</th>
                <th>Windows</th>
                <th>Role</th>
                <th>Status</th>
                <th>VPN</th>
                <th>Last sign-in</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.map((u) => {
                const st = USER_STATUS[u.status] ?? { label: u.status, color: 'gray' };
                const self = u.id === me?.id;
                return (
                  <tr key={u.id}>
                    <td>
                      <div className="row" style={{ flexWrap: 'nowrap' }}>
                        <Avatar user={u} size={30} />
                        <div>
                          <div className="strong">
                            {u.name}
                            {self ? <span className="tag" style={{ marginLeft: 6 }}>you</span> : null}
                          </div>
                          <div className="tiny muted">{u.email}</div>
                        </div>
                      </div>
                    </td>
                    <td className="small">
                      {u.windowsDisplayName ?? <span className="faint">not set</span>}
                      {u.windowsUsername ? <div className="tiny faint mono">{u.windowsUsername}</div> : null}
                    </td>
                    <td>
                      <Pill color={u.role === 'admin' ? 'violet' : 'blue'}>{u.role}</Pill>
                    </td>
                    <td>
                      <Pill color={st.color}>{st.label}</Pill>
                    </td>
                    <td className="small">
                      {u.vpn ? (
                        <>
                          <Pill color={VPN_STATUS[u.vpn.status]?.color ?? 'gray'}>{VPN_STATUS[u.vpn.status]?.label ?? u.vpn.status}</Pill>
                          {u.vpn.peerIp ? <div className="tiny faint mono">{u.vpn.peerIp}</div> : null}
                        </>
                      ) : (
                        <span className="faint">none</span>
                      )}
                    </td>
                    <td className="small muted">{u.lastLoginAt ? formatRelative(u.lastLoginAt) : 'never'}</td>
                    <td className="actions">
                      <div className="row" style={{ justifyContent: 'flex-end' }}>
                        {u.status !== 'approved' ? (
                          <Button size="sm" variant="primary" loading={busy === u.id} onClick={() => patch(u, { status: 'approved' }, `${u.name} approved`)}>
                            Approve
                          </Button>
                        ) : null}
                        {!self ? (
                          <>
                            <Button
                              size="sm"
                              disabled={busy === u.id}
                              onClick={() => patch(u, { role: u.role === 'admin' ? 'member' : 'admin' }, `${u.name} is now ${u.role === 'admin' ? 'a member' : 'an admin'}`)}
                            >
                              {u.role === 'admin' ? 'Make member' : 'Make admin'}
                            </Button>
                            {u.vpn && u.vpn.status !== 'revoked' ? (
                              <Button size="sm" disabled={busy === u.id} onClick={() => setConfirm({ kind: 'vpn', u })}>
                                Revoke VPN
                              </Button>
                            ) : null}
                            {u.status !== 'disabled' ? (
                              <Button size="sm" variant="danger" disabled={busy === u.id} onClick={() => setConfirm({ kind: 'disable', u })}>
                                Disable
                              </Button>
                            ) : null}
                            <Button size="sm" variant="ghost" icon="logout" disabled={busy === u.id} onClick={() => setConfirm({ kind: 'signout', u })} aria-label={`Sign out ${u.name} everywhere`} />
                          </>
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
      {confirm?.kind === 'disable' ? (
        <ConfirmDialog
          title={`Disable ${confirm.u.name}?`}
          danger
          confirmLabel="Disable"
          busy={busy === confirm.u.id}
          onCancel={() => setConfirm(null)}
          onConfirm={() => patch(confirm.u, { status: 'disabled' }, `${confirm.u.name} disabled`)}
        >
          They are signed out everywhere and cannot book or connect until you approve them again.
        </ConfirmDialog>
      ) : null}
      {confirm?.kind === 'vpn' ? (
        <ConfirmDialog
          title={`Revoke ${confirm.u.name}'s VPN?`}
          danger
          confirmLabel="Revoke VPN"
          busy={busy === confirm.u.id}
          onCancel={() => setConfirm(null)}
          onConfirm={() => revokeVpn(confirm.u)}
        >
          Their VPN profile stops working on every device and a running session ends now. They can set up a new profile afterwards unless you also disable
          the account.
        </ConfirmDialog>
      ) : null}
      {confirm?.kind === 'signout' ? (
        <ConfirmDialog
          title={`Sign out ${confirm.u.name} everywhere?`}
          confirmLabel="Sign out"
          busy={busy === confirm.u.id}
          onCancel={() => setConfirm(null)}
          onConfirm={() => signOut(confirm.u)}
        >
          All of their browser logins end. Running game sessions are not affected.
        </ConfirmDialog>
      ) : null}
    </section>
  );
}

function Allowlist() {
  const { api } = useApp();
  const toast = useToast();
  const q = useAsync((signal) => api.get('/api/admin/allowlist', { signal }).then((d) => d.allowlist), [api]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('member');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(null);

  async function add(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const { entry } = await api.post('/api/admin/allowlist', { email: email.trim(), role, ...(note.trim() ? { note: note.trim() } : {}) });
      q.setData((list) => [...(list ?? []).filter((x) => x.email !== entry.email), entry].sort((a, b) => a.email.localeCompare(b.email)));
      setEmail('');
      setNote('');
      toast.success('Added to allowlist', `${entry.email} is approved automatically on first sign-in.`);
    } catch (err) {
      toast.error(err, 'Could not add');
    } finally {
      setBusy(false);
    }
  }

  async function remove(entry) {
    setRemoving(entry.email);
    try {
      await api.del(`/api/admin/allowlist/${encodeURIComponent(entry.email)}`);
      q.setData((list) => list.filter((x) => x.email !== entry.email));
    } catch (err) {
      toast.error(err);
    } finally {
      setRemoving(null);
    }
  }

  return (
    <section className="card stack">
      <div className="card-head">
        <div>
          <h2>Allowlist</h2>
          <p>
            Google accounts on this list are approved automatically when they first sign in. Everyone else waits for approval.
            Entries marked <strong>Server config</strong> come from ALLOWLIST_EMAILS in the server's env file and can only be removed there.
          </p>
        </div>
      </div>
      <form className="row" onSubmit={add} style={{ alignItems: 'flex-end' }}>
        <Field label="Email" className="grow">
          <input className="input" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="kid@gmail.com" />
        </Field>
        <Field label="Role">
          <select className="input" value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="member">Member</option>
            <option value="admin">Admin</option>
          </select>
        </Field>
        <Field label="Note" className="grow">
          <input className="input" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="optional" />
        </Field>
        <Button type="submit" variant="primary" icon="plus" loading={busy}>
          Add
        </Button>
      </form>
      <ErrorAlert error={q.error} onRetry={q.reload} />
      {q.data?.length ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Email</th>
                <th>Role</th>
                <th>Note</th>
                <th>Source</th>
                <th>Account</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.map((e) => (
                <tr key={e.email}>
                  <td className="strong">{e.email}</td>
                  <td>{e.role}</td>
                  <td className="small muted">{e.note ?? ''}</td>
                  <td className="small">{e.source === 'env' ? <span className="pill blue">Server config</span> : 'Admin'}</td>
                  <td className="small">{e.userId ? (USER_STATUS[e.userStatus]?.label ?? e.userStatus) : <span className="faint">not signed in yet</span>}</td>
                  <td className="actions">
                    {e.source === 'env' ? null : (
                      <Button size="sm" variant="ghost" icon="trash" loading={removing === e.email} onClick={() => remove(e)} aria-label={`Remove ${e.email}`} />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : q.data ? (
        <Empty icon="shield" title="The allowlist is empty">
          Nobody is approved automatically; every new sign-up waits for an admin.
        </Empty>
      ) : null}
    </section>
  );
}
