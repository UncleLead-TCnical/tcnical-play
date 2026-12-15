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
 * only, so a tablet and a desktop on one account each show their own
 * (lib/thisDevice.js); session starts send it as `deviceProfileId`.
 *
 * Each device also has an HDR/SDR colour profile and an Auto-Detect button
 * (ColorSettings.jsx, docs/HDR_COLOR_PROFILES.md).
 */
import { useState } from 'react';
import { webPlugins } from '../../core/pluginRegistry.js';
import { useToast } from '../../AppContext.jsx';
import { Button, ErrorAlert, Field, LoadingBlock, Pill } from '../../components/ui.jsx';
import { useAction, useAsync } from '../../lib/hooks.js';
import ComboBox from './ComboBox.jsx';
import PerformanceNotice, { LOOK } from './PerformanceNotice.jsx';
import { assessDisplay, formatDisplay, parseRefresh, parseResolution, REFRESH_RATES, RESOLUTIONS } from './displayLoad.js';
import { AutoDetectButton, ColorFields, ColorNotice, colorBadge, DetectionSummary, useColorForm } from './ColorSettings.jsx';
import { resolveColor } from './colorProfile.js';
import { readThisDevice, writeThisDevice } from '../../lib/thisDevice.js';

export const PLUGIN_ID = 'device-profiles';

function useThisDevice(user) {
  const [id, setId] = useState(() => readThisDevice(user));
  const choose = (next) => {
    setId(next);
    writeThisDevice(user, next);
  };
  return [id, choose];
}

function ProfileForm({ profile, plugin, api, onSaved, onCancel, detect }) {
  const [name, setName] = useState(profile?.name ?? '');
  const [sizeText, setSizeText] = useState(profile ? `${profile.width}x${profile.height}` : '1920x1080');
  const [hzText, setHzText] = useState(String(profile?.refreshHz ?? 60));
  const color = useColorForm(profile?.color);
  const [detection, setDetection] = useState(null);
  const { busy, error, run } = useAction();

  const size = parseResolution(sizeText);
  const refreshHz = parseRefresh(hzText);
  const ready = Boolean(name.trim() && size && refreshHz && color.valid);

  function detected(result) {
    setDetection(result);
    if (result.width && result.height && parseResolution(`${result.width}x${result.height}`)) setSizeText(`${result.width}x${result.height}`);
    if (result.refreshHz && parseRefresh(String(result.refreshHz))) setHzText(String(result.refreshHz));
    color.setDetected({ hdr: result.hdr, gamut: result.gamut });
  }

  function changeSize(text) {
    const parsed = parseResolution(text);
    if (parsed?.refreshHz) setHzText(String(parsed.refreshHz)); // "2560x1440@120" fills both
    setSizeText(text);
  }

  async function submit(e) {
    e.preventDefault();
    if (!ready) return;
    const body = { name: name.trim(), width: size.width, height: size.height, refreshHz, ...color.body() };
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
      <AutoDetectButton onDetected={detected} detect={detect} />
      <DetectionSummary result={detection} />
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
      <ColorFields form={color} />
      <ColorNotice title="Colour on this device" resolved={resolveColor({ mode: color.mode, clientHdr: color.client.hdr }, null)} />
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
  const badge = colorBadge(profile.color);
  return (
    <li className="panel stack tight">
      <div className="row between">
        <strong className="strong">{profile.name}</strong>
        {current ? <span className="tag">this device</span> : null}
      </div>
      <div className="row between">
        <span className="small muted">{formatDisplay(profile)}</span>
        <span className="row tight">
          <Pill color={badge.color}>{badge.label}</Pill>
          <Pill color={look.color}>{look.badge}</Pill>
        </span>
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
export function DevicesProfile({ plugin, api, user, detect }) {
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
    return (
      <ProfileForm
        key={profile?.id ?? 'new'}
        profile={profile}
        plugin={plugin}
        api={api}
        detect={detect}
        onSaved={saved}
        onCancel={profiles.length ? () => setEditing(null) : null}
      />
    );
  }
  return (
    <div className="stack">
      <p className="small muted">
        Set the same resolution, refresh rate and HDR setting in Moonlight on each device. The gaming PC offers these sizes, and the device marked
        &quot;this device&quot; decides the colour mode of your sessions started from this browser.
      </p>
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

/** Session modal panel: this device's display, its performance notice, and the session's colour mode. */
export function DisplayPanel({ plugin, api, user, session }) {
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
      {session?.colorProfile ? (
        <ColorNotice title={session.colorProfile.device ? `Colour this session (${session.colorProfile.device})` : 'Colour this session'} resolved={session.colorProfile} />
      ) : selected ? (
        <ColorNotice title="Colour on this device" resolved={resolveColor({ mode: selected.color?.mode, clientHdr: selected.color?.clientHdr ?? null }, null)} />
      ) : null}
      {session?.colorProfile && session.deviceProfileId && selected && session.deviceProfileId !== selected.id ? (
        <span className="small muted">This session was started for another device; a different choice here applies from your next session.</span>
      ) : null}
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
