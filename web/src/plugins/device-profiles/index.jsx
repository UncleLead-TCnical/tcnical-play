/**
 * Web half of the "Devices Profile" module (server: server/src/plugins/device-profiles).
 *
 * Slots (ids must match the server plugin's `ui` block):
 *   userMenuItems.devices-profile "Devices Profile" in the user menu           admin + member
 *   sessionPanels.display         "Display & performance" in the session modal  admin + member
 *
 * API (docs/API.md, /api/plugins/device-profiles): GET/POST /profiles, PUT/DELETE /profiles/:id
 *
 * Which profile belongs to the browser in use is remembered in that browser
 * only, so a tablet and a desktop on one account each show their own.
 */
import { useState } from 'react';
import { webPlugins } from '../../core/pluginRegistry.js';
import { useToast } from '../../AppContext.jsx';
import { Button, ErrorAlert, Field, LoadingBlock, Pill } from '../../components/ui.jsx';
import { useAction, useAsync } from '../../lib/hooks.js';
import ComboBox from './ComboBox.jsx';
import PerformanceNotice, { LOOK } from './PerformanceNotice.jsx';
import { assessDisplay, formatDisplay, parseRefresh, parseResolution, REFRESH_RATES, RESOLUTIONS } from './displayLoad.js';

export const PLUGIN_ID = 'device-profiles';
const storageKey = (user) => `tcnical.thisDevice.${user?.id}`;

function readThisDevice(user) {
  try {
    return Number(localStorage.getItem(storageKey(user))) || null;
  } catch {
    return null; // storage blocked (private mode)
  }
}

function useThisDevice(user) {
  const [id, setId] = useState(() => readThisDevice(user));
  const choose = (next) => {
    setId(next);
    try {
      localStorage.setItem(storageKey(user), String(next));
    } catch {
      /* storage blocked: the choice lasts until the page closes */
    }
  };
  return [id, choose];
}

function ProfileForm({ profile, plugin, api, onSaved, onCancel }) {
  const [name, setName] = useState(profile?.name ?? '');
  const [sizeText, setSizeText] = useState(profile ? `${profile.width}x${profile.height}` : '1920x1080');
  const [hzText, setHzText] = useState(String(profile?.refreshHz ?? 60));
  const { busy, error, run } = useAction();

  const size = parseResolution(sizeText);
  const refreshHz = parseRefresh(hzText);
  const ready = Boolean(name.trim() && size && refreshHz);

  function changeSize(text) {
    const parsed = parseResolution(text);
    if (parsed?.refreshHz) setHzText(String(parsed.refreshHz)); // "2560x1440@120" fills both
    setSizeText(text);
  }

  async function submit(e) {
    e.preventDefault();
    if (!ready) return;
    const body = { name: name.trim(), width: size.width, height: size.height, refreshHz };
    try {
      const res = await run(() => (profile ? api.put(`${plugin.apiBase}/profiles/${profile.id}`, body) : api.post(`${plugin.apiBase}/profiles`, body)));
      onSaved(res.profile);
    } catch {
      /* shown below */
    }
  }

  return (
    <form className="stack" onSubmit={submit} aria-label={profile ? `Edit ${profile.name}` : 'Add a device'}>
      <Field label="Device name">
        <input className="input" value={name} maxLength={40} placeholder="e.g. Living room tablet" onChange={(e) => setName(e.target.value)} />
      </Field>
      <div className="form-grid">
        <ComboBox
          label="Resolution"
          options={RESOLUTIONS}
          value={sizeText}
          onChange={changeSize}
          placeholder="Search or type, e.g. 2800x1752"
          hint="Search the list or type any size."
          error={size ? null : 'Enter width x height, e.g. 2800x1752.'}
        />
        <ComboBox
          label="Refresh rate (Hz)"
          options={REFRESH_RATES}
          value={hzText}
          onChange={setHzText}
          inputMode="decimal"
          placeholder="e.g. 60"
          hint="Pick one or type any rate."
          error={refreshHz ? null : 'Enter a rate from 24 to 540 Hz.'}
        />
      </div>
      <PerformanceNotice display={{ width: size?.width, height: size?.height, refreshHz }} />
      <ErrorAlert error={error} />
      <div className="row">
        <Button type="submit" variant="primary" loading={busy} disabled={!ready}>
          Save device
        </Button>
        {onCancel ? (
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
        ) : null}
      </div>
    </form>
  );
}

function ProfileRow({ profile, current, busy, onUse, onEdit, onDelete }) {
  const [confirming, setConfirming] = useState(false);
  const look = LOOK[assessDisplay(profile).level];
  return (
    <li className="panel stack tight">
      <div className="row between">
        <strong className="strong">{profile.name}</strong>
        {current ? <span className="tag">this device</span> : null}
      </div>
      <div className="row between">
        <span className="small muted">{formatDisplay(profile)}</span>
        <Pill color={look.color}>{look.badge}</Pill>
      </div>
      <div className="row">
        {confirming ? (
          <>
            <Button size="sm" variant="danger" onClick={onDelete} loading={busy}>
              Delete {profile.name}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirming(false)} disabled={busy}>
              Keep
            </Button>
          </>
        ) : (
          <>
            {current ? null : (
              <Button size="sm" onClick={onUse}>
                Use on this device
              </Button>
            )}
            <Button size="sm" variant="ghost" icon="edit" onClick={onEdit} aria-label={`Edit ${profile.name}`} />
            <Button size="sm" variant="ghost" icon="trash" onClick={() => setConfirming(true)} aria-label={`Delete ${profile.name}`} />
          </>
        )}
      </div>
    </li>
  );
}

/** User menu: "Devices Profile". */
export function DevicesProfile({ plugin, api, user }) {
  const toast = useToast();
  const q = useAsync((signal) => api.get(`${plugin.apiBase}/profiles`, { signal }), [plugin.apiBase]);
  const [thisDevice, chooseThisDevice] = useThisDevice(user);
  const [editing, setEditing] = useState(null); // null | 'new' | profile
  const [deleting, setDeleting] = useState(null);

  if (!q.data) return q.error ? <ErrorAlert error={q.error} onRetry={q.reload} /> : <LoadingBlock />;
  const { profiles } = q.data;

  function saved(profile) {
    // The first device added in a browser is taken to be the one in use.
    const isNew = !profiles.some((p) => p.id === profile.id);
    if (isNew && !profiles.some((p) => p.id === thisDevice)) chooseThisDevice(profile.id);
    setEditing(null);
    toast.success?.('Device saved');
    q.setData((d) => ({ profiles: [...d.profiles.filter((p) => p.id !== profile.id), profile].sort((a, b) => a.name.localeCompare(b.name)) }));
  }

  async function remove(profile) {
    setDeleting(profile.id);
    try {
      await api.del(`${plugin.apiBase}/profiles/${profile.id}`);
      q.setData((d) => ({ profiles: d.profiles.filter((p) => p.id !== profile.id) }));
    } catch (err) {
      toast.error(err, 'Could not delete the device');
    } finally {
      setDeleting(null);
    }
  }

  if (editing !== null || profiles.length === 0) {
    const profile = editing !== null && editing !== 'new' ? editing : null;
    return <ProfileForm key={profile?.id ?? 'new'} profile={profile} plugin={plugin} api={api} onSaved={saved} onCancel={profiles.length ? () => setEditing(null) : null} />;
  }
  return (
    <div className="stack">
      <p className="small muted">These are notes for you. Set the same resolution and refresh rate in Moonlight on each device.</p>
      <ul className="device-list">
        {profiles.map((p) => (
          <ProfileRow
            key={p.id}
            profile={p}
            current={p.id === thisDevice}
            busy={deleting === p.id}
            onUse={() => chooseThisDevice(p.id)}
            onEdit={() => setEditing(p)}
            onDelete={() => remove(p)}
          />
        ))}
      </ul>
      <PerformanceNotice display={profiles.find((p) => p.id === thisDevice)} />
      <div>
        <Button icon="plus" onClick={() => setEditing('new')}>
          Add a device
        </Button>
      </div>
    </div>
  );
}

/** Session modal panel: this device's display and its performance notice. */
export function DisplayPanel({ plugin, api, user }) {
  const q = useAsync((signal) => api.get(`${plugin.apiBase}/profiles`, { signal }), [plugin.apiBase]);
  const [thisDevice, chooseThisDevice] = useThisDevice(user);
  const profiles = q.data?.profiles ?? [];
  const selected = profiles.find((p) => p.id === thisDevice) ?? null;
  return (
    <div className="stack tight">
      {q.error ? <span className="small danger-text">{q.error.message}</span> : null}
      {profiles.length ? (
        <Field label="Device you are playing on" hint={selected ? `In Moonlight, set ${selected.width} × ${selected.height} and ${selected.refreshHz} FPS.` : null}>
          <select className="input" value={selected?.id ?? ''} onChange={(e) => chooseThisDevice(Number(e.target.value))}>
            {selected ? null : (
              <option value="" disabled>
                Choose a device
              </option>
            )}
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({formatDisplay(p)})
              </option>
            ))}
          </select>
        </Field>
      ) : q.data ? (
        <span className="small muted">Add this device under Devices Profile in the user menu to see how demanding its display is.</span>
      ) : null}
      <PerformanceNotice display={selected} />
    </div>
  );
}

webPlugins.register({
  id: PLUGIN_ID,
  slots: {
    userMenuItems: { 'devices-profile': { component: DevicesProfile } },
    sessionPanels: { display: { component: DisplayPanel } },
  },
});
