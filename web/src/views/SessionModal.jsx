/**
 * Session modal: live provisioning progress, then the WireGuard config
 * (QR code + .conf download), Moonlight pairing by PIN, countdown,
 * plugin session panels and Disconnect.
 *
 * API: GET /api/sessions/:id, GET /api/sessions/:id/config,
 *      GET /api/sessions/:id/config/download, POST /api/sessions/:id/pair,
 *      POST /api/sessions/:id/extend, POST /api/sessions/:id/disconnect. Updates over SSE (session, session_progress).
 */
import { useEffect, useState } from 'react';
import { useApp, usePluginSlot, useToast } from '../AppContext.jsx';
import { useSessions } from '../SessionContext.jsx';
import { Alert, Button, ConfirmDialog, CopyButton, Field, LoadingBlock, Modal, Pill } from '../components/ui.jsx';
import Icon from '../components/Icon.jsx';
import { useEvent, useNow } from '../lib/hooks.js';
import { END_REASONS, PROVISION_STEPS, sessionStatus } from '../lib/status.js';
import { formatClock, formatDuration, formatTime, MINUTE } from '../lib/time.js';
import { useVpnDevice, VpnToggle } from '../components/Vpn.jsx';
import { useUiProfile } from '../UiProfileContext.jsx';
import { CoopOwnerPanel } from '../components/Coop.jsx';
import { runVpnToggle, vpnToggle } from '../lib/vpnClient.js';

export function qrDataUrl(svg) {
  return svg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` : null;
}

export default function SessionModal({ sessionId, onClose }) {
  const { api } = useApp();
  const { progress, upsert } = useSessions();
  const [session, setSession] = useState(null);
  const [error, setError] = useState(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setSession(null);
    setError(null);
    setFailed(false);
    api
      .get(`/api/sessions/${sessionId}`)
      .then((d) => !cancelled && setSession(d.session))
      .catch((err) => !cancelled && setError(err));
    return () => {
      cancelled = true;
    };
  }, [api, sessionId]);

  useEvent(['session', 'session_progress'], (data) => {
    if (!data || data.id !== sessionId || !data.status) return;
    if (data.status === 'failed') {
      setFailed(true);
      return;
    }
    setSession((prev) => ({ ...(prev ?? {}), ...data }));
  });

  const step = progress[sessionId];
  const title = session?.pc?.name ? `Session on ${session.pc.name}` : 'Your session';

  let body;
  if (failed) {
    body = (
      <Alert kind="error" title="We could not start this session">
        Your booking is still there, so you can try again in a minute. If it keeps failing, ask an admin to check the PC.
      </Alert>
    );
  } else if (error) {
    body = <Alert kind="error">{error.status === 404 ? 'This session no longer exists. If setup failed, your booking is still there and you can try again.' : error.message}</Alert>;
  } else if (!session) {
    body = <LoadingBlock label="Loading your session…" />;
  } else if (session.status === 'provisioning') {
    body = <Provisioning session={session} step={step} />;
  } else if (session.status === 'active') {
    body = <ActiveSession session={session} onChange={(s) => { setSession(s); upsert(s); }} onEnded={(s) => { setSession(s); upsert(s); }} />;
  } else {
    body = <Ended session={session} />;
  }

  const st = session ? sessionStatus(failed ? 'failed' : session.status) : null;
  return (
    <Modal
      wide
      title={
        <span className="row">
          {title}
          {st ? (
            <Pill color={st.color} pulse={st.pulse}>
              {st.label}
            </Pill>
          ) : null}
        </span>
      }
      onClose={onClose}
    >
      {body}
    </Modal>
  );
}

function Provisioning({ session, step }) {
  const { tz } = useApp();
  const list = PROVISION_STEPS.filter((s) => s.step !== 'waking' || step?.sawWake);
  const current = step?.step ?? list[0].step;
  const idx = Math.max(0, list.findIndex((s) => s.step === current));
  return (
    <div className="stack">
      <div className="row">
        <span className="spinner lg" aria-hidden="true" />
        <div className="stack tight">
          <strong className="strong">{step?.message ?? 'Setting up your session…'}</strong>
          <span className="small muted">This usually takes under a minute. You can close this window; we will notify you when it is ready.</span>
        </div>
      </div>
      <ol className="steps">
        {list.map((s, i) => {
          const state = i < idx ? 'done' : i === idx ? 'active' : 'todo';
          return (
            <li key={s.step} data-state={state}>
              <span className="step-icon">{state === 'done' ? <Icon name="check" size={14} /> : i + 1}</span>
              <span className="step-label">{s.label}</span>
            </li>
          );
        })}
      </ol>
      {session.endsAt ? <p className="small faint">Your booking runs until {formatTime(session.endsAt, tz)}.</p> : null}
    </div>
  );
}

const ADD_MINUTES = [30, 60, 120];

/** "+30 min / +1 h / +2 h": moves the end of the running session, without a disconnect. */
function AddTime({ session, onChange }) {
  const { api, tz } = useApp();
  const toast = useToast();
  const [busy, setBusy] = useState(null);
  const maxEndsAt = session.maxEndsAt ?? Infinity;
  const options = ADD_MINUTES.filter((m) => session.endsAt + m * MINUTE <= maxEndsAt);

  async function add(minutes) {
    globalThis.navigator?.vibrate?.(15);
    setBusy(minutes);
    try {
      const res = await api.post(`/api/sessions/${session.id}/extend`, { minutes });
      onChange(res.session);
      toast.success(`+${formatDuration(minutes * 60)} added`, `Your session now ends at ${formatTime(res.session.endsAt, tz)}.`);
    } catch (err) {
      toast.error(err, 'Could not add time');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="stack tight" role="group" aria-label="Add time">
      <span className="small muted">Add time</span>
      {options.length ? (
        <div className="row">
          {options.map((m) => (
            <Button key={m} onClick={() => add(m)} loading={busy === m} disabled={busy !== null}>
              +{formatDuration(m * 60)}
            </Button>
          ))}
        </div>
      ) : (
        <span className="small">No more time can be added: the session is at its longest, or another booking follows.</span>
      )}
    </div>
  );
}

function ActiveSession({ session, onChange, onEnded }) {
  const vpnDevice = useVpnDevice();
  const ui = useUiProfile();
  const tablet = session.inputProfile === 'tablet' || ui.profile === 'tablet';
  const { noteEnded } = useSessions();
  const app = useApp();
  const { api, user, tz } = app;
  const toast = useToast();
  const now = useNow(1000);
  const panels = usePluginSlot('sessionPanels', session);
  const [config, setConfig] = useState(null);
  const [configError, setConfigError] = useState(null);
  const [showText, setShowText] = useState(false);
  const [pin, setPin] = useState('');
  const [pairing, setPairing] = useState(false);
  const [pairError, setPairError] = useState(null);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [ending, setEnding] = useState(false);

  const secondsLeft = session.endsAt ? Math.max(0, Math.floor((session.endsAt - now) / 1000)) : session.secondsLeft;
  const warnAt = (app.app?.sessionWarningMinutes ?? 10) * 60;

  useEffect(() => {
    if (!session.configAvailable) return undefined;
    let cancelled = false;
    api
      .get(`/api/sessions/${session.id}/config`)
      .then((c) => !cancelled && setConfig(c))
      .catch((err) => !cancelled && setConfigError(err));
    return () => {
      cancelled = true;
    };
  }, [api, session.id, session.configAvailable]);

  async function pair(e) {
    e.preventDefault();
    if (!/^\d{4}$/.test(pin)) return;
    setPairing(true);
    setPairError(null);
    try {
      const res = await api.post(`/api/sessions/${session.id}/pair`, { pin });
      onChange(res.session);
      setPin('');
      toast.success('Moonlight paired', 'Pick a game in Moonlight and have fun!');
    } catch (err) {
      setPairError(err);
    } finally {
      setPairing(false);
    }
  }

  async function disconnect() {
    setEnding(true);
    try {
      const res = await api.post(`/api/sessions/${session.id}/disconnect`);
      // Switch the tunnel off where the device lets a website do it (iOS Shortcuts);
      // the banner keeps a one-tap button and instructions either way.
      const off = vpnToggle(vpnDevice.platform, 'off', vpnDevice.prefs);
      const autoAttempted = off.mode === 'automatic' && runVpnToggle(off);
      noteEnded({ ...session, ...res.session }, { autoAttempted });
      onEnded(res.session);
      setConfirmEnd(false);
    } catch (err) {
      toast.error(err, 'Could not disconnect');
    } finally {
      setEnding(false);
    }
  }

  const pcIp = config?.pcIp ?? session.pc?.ipAddress;
  return (
    <div className="stack">
      {secondsLeft <= warnAt ? (
        <Alert kind="warning" title={`${Math.ceil(secondsLeft / 60)} minutes left`}>
          Save your game or add time. Access is revoked automatically when the time is up.
        </Alert>
      ) : null}

      <div className="session-layout">
        <div className="stack">
          <div className="qr-box" aria-label="WireGuard QR code">
            {config ? <img src={qrDataUrl(config.qrSvg)} alt="WireGuard configuration QR code. Scan it with the WireGuard app." /> : configError ? null : <span className="spinner lg" />}
          </div>
          {configError ? <Alert kind="error">{configError.message}</Alert> : null}
          <a className="btn block" href={`/api/sessions/${session.id}/config/download`} download={config?.fileName ?? session.configFileName ?? undefined}>
            <Icon name="download" size={17} />
            Download config
          </a>
          <span className="tiny faint center mono">{config?.fileName ?? session.configFileName}</span>
          <Button variant="ghost" size="sm" onClick={() => setShowText((v) => !v)} disabled={!config}>
            {showText ? 'Hide config text' : 'Show config text'}
          </Button>
        </div>

        <div className="stack">
          <div className="row between">
            <div className="stack tight">
              <span className="small muted">Time left</span>
              <span className={`countdown${secondsLeft <= warnAt ? ' warn' : ''}`} aria-live="off">
                {formatClock(secondsLeft)}
              </span>
            </div>
            <Button variant="danger" icon="stop" onClick={() => setConfirmEnd(true)}>
              Disconnect
            </Button>
          </div>

          <AddTime session={session} onChange={onChange} />

          <dl className="kv">
            <dt>Ends at</dt>
            <dd>
              {formatTime(session.endsAt, tz)}
              {session.endsAtSource === 'quota' ? <span className="tag" style={{ marginLeft: 8 }}>playtime limit</span> : null}
            </dd>
            <dt>Moonlight host</dt>
            <dd>
              <code className="strong">{pcIp}</code>
            </dd>
            <dt>Your VPN IP</dt>
            <dd>
              <code>{config?.peerIp ?? session.peerIp}</code>
            </dd>
            {session.windowsUsername ? (
              <>
                <dt>Windows user</dt>
                <dd>
                  <code>{session.windowsUsername}</code> ({user?.windowsDisplayName})
                </dd>
              </>
            ) : null}
            {session.forceTabletMode ? (
              <>
                <dt>Windows mode</dt>
                <dd>
                  <span className="tag">tablet mode forced</span>
                </dd>
              </>
            ) : null}
          </dl>

          <ol className="steps">
            <li data-state={session.sunshinePaired ? 'done' : 'active'}>
              <span className="step-icon">{session.sunshinePaired ? <Icon name="check" size={14} /> : 1}</span>
              <span className="step-label">
                {session.vpnProfile ? (
                  <>
                    Switch on your <strong>tcnical</strong> tunnel in the <strong>WireGuard</strong> app. It is the same profile every session: import the QR code or
                    file only if this device does not have it yet.
                  </>
                ) : (
                  <>
                    Open the <strong>WireGuard</strong> app, add a tunnel from the QR code (phone, tablet) or the downloaded file (PC, Mac), and switch it on.
                  </>
                )}
                {!session.sunshinePaired ? (
                  <span style={{ display: 'block', marginTop: 6 }}>
                    <VpnToggle direction="on" platform={vpnDevice.platform} prefs={vpnDevice.prefs} variant="" compact />
                  </span>
                ) : null}
              </span>
            </li>
            <li data-state={session.sunshinePaired ? 'done' : 'active'}>
              <span className="step-icon">{session.sunshinePaired ? <Icon name="check" size={14} /> : 2}</span>
              <span className="step-label">
                In <strong>Moonlight</strong>, add the host <code>{pcIp}</code> manually and select it. Moonlight shows a 4-digit PIN.
              </span>
            </li>
            <li data-state={session.sunshinePaired ? 'done' : 'todo'}>
              <span className="step-icon">{session.sunshinePaired ? <Icon name="check" size={14} /> : 3}</span>
              <span className="step-label">{session.sunshinePaired ? 'Paired. Pick a game in Moonlight and play!' : 'Enter the PIN below to pair.'}</span>
            </li>
          </ol>

          {!session.sunshinePaired ? (
            <form className="panel stack" onSubmit={pair}>
              <Field label="Moonlight PIN" hint="Shown in Moonlight after you select the host.">
                <div className="row">
                  <input
                    className="input pin"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="\d{4}"
                    maxLength={4}
                    value={pin}
                    onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                    aria-label="Moonlight PIN"
                  />
                  <Button type="submit" variant="primary" loading={pairing} disabled={pin.length !== 4}>
                    Pair
                  </Button>
                </div>
              </Field>
              {pairError ? <Alert kind="error">{pairError.message}</Alert> : null}
            </form>
          ) : (
            <Alert kind="success">Moonlight is paired with this PC for this session.</Alert>
          )}
          <CoopOwnerPanel session={session} />
          {tablet ? (
            <Alert kind="info" title="Typing on a tablet">
              In Moonlight, tap the screen with <strong>three fingers</strong> to open your keyboard. On the gaming PC you can also tap the keyboard icon at the
              right end of the Windows taskbar.
            </Alert>
          ) : null}
        </div>
      </div>

      {showText && config ? (
        <div className="stack tight">
          <div className="row between">
            <span className="small muted">{config.fileName}</span>
            <CopyButton text={config.config} label="Copy config" />
          </div>
          <pre className="config-text">{config.config}</pre>
          <p className="tiny faint">Keep this private: it contains your session key. It stops working when the session ends.</p>
        </div>
      ) : null}

      {panels.length ? (
        <div className="grid two">
          {panels.map((p) => {
            const Comp = p.component;
            if (typeof Comp !== 'function') return null;
            const plugin = { id: p.pluginId, name: p.pluginName, apiBase: app.plugins.apiBase(p.pluginId) };
            return (
              <section key={p.key} className="panel stack tight" aria-label={p.label}>
                <div className="row small muted">
                  <Icon name={p.icon ?? 'puzzle'} size={15} />
                  {p.label}
                </div>
                <Comp session={session} plugin={plugin} api={api} user={user} />
              </section>
            );
          })}
        </div>
      ) : null}

      {confirmEnd ? (
        <ConfirmDialog title="Disconnect now?" danger confirmLabel="Disconnect" busy={ending} onConfirm={disconnect} onCancel={() => setConfirmEnd(false)}>
          Your VPN access and Moonlight pairing are removed right away and the PC is freed for others. Unsaved game progress may be lost.
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

function Ended({ session }) {
  const ending = session.status === 'ending';
  return (
    <div className="stack">
      {ending ? (
        <div className="row">
          <span className="spinner lg" />
          <div className="stack tight">
            <strong className="strong">Revoking access…</strong>
            <span className="small muted">Removing the VPN peer, firewall rule and Moonlight pairing.</span>
          </div>
        </div>
      ) : (
        <Alert kind="success" title="Session ended">
          {END_REASONS[session.endReason] ?? 'Access has been revoked.'} Thanks for playing!
        </Alert>
      )}
      <p className="small muted">You can switch off the WireGuard tunnel now. The config file will not work again.</p>
    </div>
  );
}
