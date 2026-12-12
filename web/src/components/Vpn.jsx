/**
 * VPN: one-time profile setup + status (persistent profiles), a manual
 * on/off control for every device, and the banner shown after a session
 * ends so nobody is left with a dead tunnel. See lib/vpnClient.js for what a
 * website can and cannot switch on each platform.
 *
 * API: GET/POST /api/me/vpn, GET /api/me/vpn/config(/download), POST /api/me/vpn/reset.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useApp, useToast } from '../AppContext.jsx';
import { useSessions } from '../SessionContext.jsx';
import { Alert, Button, ConfirmDialog, LoadingBlock, Modal, Pill } from './ui.jsx';
import Icon from './Icon.jsx';
import { detectPlatform, loadShortcutPrefs, runVpnToggle, saveShortcutPrefs, vpnToggle, WIREGUARD_APP_STORE_URL, WIREGUARD_DOWNLOAD_URL, WIREGUARD_PLAY_URL } from '../lib/vpnClient.js';

const DEFAULT_VPN = { persistentProfiles: false, fullTunnel: true };
/** A handshake within this window means the tunnel is (very likely) on. */
const RECENT_HANDSHAKE_MS = 3 * 60_000;

export function useVpnConfig() {
  const { app } = useApp();
  return { ...DEFAULT_VPN, ...(app?.vpn ?? {}) };
}

/** Platform + Shortcuts prefs, shared by every VPN control on the page. */
export function useVpnDevice() {
  const platform = useMemo(() => detectPlatform(), []);
  const [prefs, setPrefsState] = useState(() => loadShortcutPrefs());
  const setPrefs = useCallback((next) => {
    saveShortcutPrefs(next);
    setPrefsState(next);
  }, []);
  return { platform, prefs, setPrefs };
}

/** One button (or instructions) to switch the tunnel on or off on this device. */
export function VpnToggle({ direction, platform, prefs, variant = 'primary', compact = false }) {
  const t = vpnToggle(platform, direction, prefs);
  return (
    <div className="stack tight">
      {t.href ? (
        <Button variant={variant} icon="wifi" onClick={() => runVpnToggle(t)}>
          {t.label}
        </Button>
      ) : null}
      {!compact || !t.href ? <span className="small muted">{t.steps}</span> : null}
    </div>
  );
}

function ago(ms, now) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

const REVOKE_TEXT = {
  admin: 'An admin revoked it.',
  user_disabled: 'Your account was disabled.',
  user_reset: 'You replaced it with a new profile.',
};

function ShortcutSetup({ platform, prefs, setPrefs }) {
  if (platform !== 'ios') return null;
  return (
    <details className="panel">
      <summary className="strong">One-tap on/off with Shortcuts (iPhone, iPad)</summary>
      <ol className="small stack tight" style={{ marginTop: 8 }}>
        <li>
          In the <strong>Shortcuts</strong> app, create a shortcut named <code>{prefs.on}</code> with the action <strong>Set VPN</strong>: Connect, your tcnical tunnel.
        </li>
        <li>
          Create a second one named <code>{prefs.off}</code>: <strong>Set VPN</strong>: Disconnect, the same tunnel.
        </li>
        <li>Tick the box below. This website then runs them when you connect and disconnect; iOS asks once to allow it.</li>
      </ol>
      <label className="check">
        <input type="checkbox" checked={prefs.enabled} onChange={(e) => setPrefs({ ...prefs, enabled: e.target.checked })} /> Use my Shortcuts on this device
      </label>
    </details>
  );
}

export function VpnSettings({ onClose }) {
  const { api } = useApp();
  const toast = useToast();
  const vpn = useVpnConfig();
  const { platform, prefs, setPrefs } = useVpnDevice();
  const [state, setState] = useState(null);
  const [config, setConfig] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const now = Date.now();

  const load = useCallback(async () => {
    try {
      setState(await api.get('/api/me/vpn'));
      setError(null);
    } catch (err) {
      setError(err);
    }
  }, [api]);
  useEffect(() => {
    load();
  }, [load]);

  const profile = state?.profile ?? null;
  const active = profile?.status === 'active';
  useEffect(() => {
    if (!active) return undefined;
    let cancelled = false;
    api
      .get('/api/me/vpn/config')
      .then((c) => !cancelled && setConfig(c))
      .catch((err) => !cancelled && setError(err));
    return () => {
      cancelled = true;
    };
  }, [api, active, profile?.id]);

  async function run(fn, done) {
    setBusy(true);
    try {
      await fn();
      await load();
      if (done) toast.success?.(done);
    } catch (err) {
      toast.error(err, 'VPN');
    } finally {
      setBusy(false);
    }
  }

  const store = platform === 'ios' ? WIREGUARD_APP_STORE_URL : platform === 'android' ? WIREGUARD_PLAY_URL : WIREGUARD_DOWNLOAD_URL;
  const recent = profile?.lastHandshakeAt && now - profile.lastHandshakeAt < RECENT_HANDSHAKE_MS;

  let body;
  if (error && !state) body = <Alert kind="error">{error.message}</Alert>;
  else if (!state) body = <LoadingBlock />;
  else if (!state.enabled) {
    body = (
      <div className="stack">
        <Alert kind="info" title="A new VPN file for every session">
          Each session gives you its own WireGuard file (QR code or download) in the session window. It stops working when the session ends
          {vpn.fullTunnel ? ', and while it is switched on this device has no internet, so switch it off when you are done.' : '.'}
        </Alert>
        <VpnToggle direction="off" platform={platform} prefs={prefs} variant="" />
        <ShortcutSetup platform={platform} prefs={prefs} setPrefs={setPrefs} />
      </div>
    );
  } else if (!profile || profile.status === 'revoked') {
    body = (
      <div className="stack">
        {profile?.status === 'revoked' ? (
          <Alert kind="warning" title="Your VPN profile was revoked">
            {REVOKE_TEXT[profile.revokeReason] ?? ''} Delete the old tcnical tunnel in the WireGuard app (or switch it off), then set up a new profile below.
          </Alert>
        ) : null}
        <p className="small">
          Set up your VPN <strong>once</strong>: you get one WireGuard file that works for every session until it is revoked. It only covers the gaming PCs, so
          your normal internet keeps working whether the tunnel is on or off.
        </p>
        <ol className="small stack tight">
          <li>
            Install <a href={store} target="_blank" rel="noreferrer">WireGuard</a> on this device.
          </li>
          <li>Press the button below, then scan the QR code (phone, tablet) or download the file (PC, Mac) into WireGuard.</li>
        </ol>
        <Button variant="primary" icon="key" loading={busy} onClick={() => run(() => api.post('/api/me/vpn'), 'VPN profile ready')}>
          Set up my VPN
        </Button>
      </div>
    );
  } else {
    body = (
      <div className="stack">
        <div className="row between">
          <div className="row">
            <Pill color={active ? 'green' : 'amber'}>{active ? 'Active' : profile.status === 'revoking' ? 'Being revoked' : 'Setting up'}</Pill>
            <span className="small muted">
              {recent ? `Tunnel connected (seen ${ago(profile.lastHandshakeAt, now)})` : profile.lastHandshakeAt ? `Tunnel last seen ${ago(profile.lastHandshakeAt, now)}` : 'Tunnel not seen yet'}
            </span>
          </div>
          <code className="small">{profile.peerIp}</code>
        </div>
        {active ? (
          <div className="session-layout">
            <div className="stack">
              <div className="qr-box" aria-label="WireGuard QR code">
                {config ? <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(config.qrSvg)}`} alt="WireGuard profile QR code. Scan it with the WireGuard app." /> : <span className="spinner lg" />}
              </div>
              <a className="btn block" href="/api/me/vpn/config/download" download={config?.fileName ?? undefined}>
                <Icon name="download" size={17} />
                Download profile
              </a>
              <span className="tiny faint center mono">{config?.fileName}</span>
            </div>
            <div className="stack">
              <p className="small">
                {profile.lastDownloadedAt ? 'Already imported on this device? Then there is nothing to do here: just switch the tunnel on when you play.' : 'Import this once into the WireGuard app.'}{' '}
                It reaches only the gaming PC you booked, and only during your session.
              </p>
              <div className="row wrap">
                <VpnToggle direction="on" platform={platform} prefs={prefs} />
                <VpnToggle direction="off" platform={platform} prefs={prefs} variant="" compact />
              </div>
              <ShortcutSetup platform={platform} prefs={prefs} setPrefs={setPrefs} />
              <Button variant="ghost" size="sm" icon="refresh" onClick={() => setConfirmReset(true)}>
                Lost a device? Replace my profile
              </Button>
            </div>
          </div>
        ) : (
          <Alert kind="info">Your profile is being {profile.status === 'revoking' ? 'revoked' : 'set up'}. This page updates when you reopen it.</Alert>
        )}
      </div>
    );
  }

  return (
    <Modal title="VPN" subtitle="WireGuard connection to the gaming PCs" onClose={onClose} wide>
      {body}
      {confirmReset ? (
        <ConfirmDialog
          title="Replace your VPN profile?"
          danger
          confirmLabel="Replace"
          busy={busy}
          onCancel={() => setConfirmReset(false)}
          onConfirm={() =>
            run(async () => {
              await api.post('/api/me/vpn/reset');
              setConfig(null);
              setConfirmReset(false);
            }, 'New VPN profile ready: import it again on your devices')
          }
        >
          The current file stops working on every device right away. You then import the new one.
        </ConfirmDialog>
      ) : null}
    </Modal>
  );
}

/**
 * After a session ends: tell the user what to do with the tunnel. Urgent when
 * the file routes all traffic (per-session full tunnel); otherwise a gentle
 * hint, because a persistent split-tunnel profile never blocks the internet.
 */
export function VpnOffBanner() {
  const { ended, dismissEnded } = useSessions();
  const vpn = useVpnConfig();
  const { platform, prefs } = useVpnDevice();
  if (!ended) return null;
  const t = vpnToggle(platform, 'off', prefs);
  const urgent = !ended.vpnProfile && vpn.fullTunnel;
  const title = urgent ? 'Turn off the VPN to restore normal internet' : 'Session ended: you can switch the VPN off';
  const text = ended.vpnProfile
    ? 'Your VPN profile stays set up for next time. It only covers the gaming PCs, so your internet works either way.'
    : urgent
      ? `Access to ${ended.pcName ?? 'the PC'} was revoked. While the tcnical tunnel is switched on, this device has no internet.`
      : `Access to ${ended.pcName ?? 'the PC'} was revoked, so the tunnel no longer does anything.`;
  return (
    <div className={`session-banner${urgent ? ' warn' : ''}`} role={urgent ? 'alert' : 'status'} aria-label="VPN after your session">
      <Icon name={urgent ? 'alert' : 'wifi'} size={26} />
      <div className="grow stack tight">
        <strong className="strong">{title}</strong>
        <span className="small muted">
          {text} {ended.autoAttempted && t.mode === 'automatic' ? 'We asked Shortcuts to switch it off; if it is still on, tap the button. ' : ''}
          {t.steps}
        </span>
      </div>
      {t.href ? (
        <Button variant={urgent ? 'primary' : undefined} icon="wifi" onClick={() => runVpnToggle(t)}>
          {t.mode === 'automatic' ? 'Turn VPN off' : t.label}
        </Button>
      ) : null}
      <Button variant="ghost" icon="check" onClick={dismissEnded}>
        {urgent ? 'It is off' : 'OK'}
      </Button>
    </div>
  );
}
