/**
 * Screens shown before the main app: sign-in, waiting for approval, and the
 * first-launch Windows display name setup.
 */
import { useEffect, useMemo, useState } from 'react';
import { useApp } from '../AppContext.jsx';
import { Alert, Button, Field } from '../components/ui.jsx';
import Icon from '../components/Icon.jsx';
import { navigate, useLocation } from '../lib/router.js';
import { HINTS } from '../lib/inputHints.js';

export function BrandMark({ size = 30 }) {
  return (
    <span className="brand-mark" style={{ width: size, height: size }} aria-hidden="true">
      <Icon name="play" size={Math.round(size * 0.5)} />
    </span>
  );
}

export function BrandName() {
  return (
    <span className="brand-name">
      tcnical <b>Play</b>
    </span>
  );
}

const LOGIN_ERRORS = {
  cancelled: 'Sign-in was cancelled. Try again whenever you are ready.',
  not_allowed: 'This Google account is not allowed to use tcnical Play. Ask a family admin to add your email.',
  state_mismatch: 'Your sign-in link expired or was opened in another browser. Please try again.',
  expired: 'Your sign-in took too long. Please try again.',
  login_failed: 'Google sign-in failed. Please try again.',
  google_error: 'Google reported a problem. Please try again.',
  invalid_request: 'The sign-in request was incomplete. Please try again.',
};

function safeReturnTo(v) {
  return typeof v === 'string' && v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/\\') ? v : '/';
}

export function LoginScreen() {
  const { status } = useApp();
  const { query } = useLocation();
  const returnTo = safeReturnTo(query.returnTo);
  const error = query.error ? LOGIN_ERRORS[query.error] ?? LOGIN_ERRORS.login_failed : null;

  useEffect(() => {
    if (status === 'ready') navigate(returnTo, { replace: true });
  }, [status, returnTo]);

  const href = `/auth/google?returnTo=${encodeURIComponent(returnTo)}`;
  return (
    <main className="auth-screen">
      <div className="card pad-lg auth-card">
        <div className="brand">
          <BrandMark size={40} />
          <BrandName />
        </div>
        <div className="stack tight">
          <p className="hero-glow">Your family's cloud gaming rig</p>
          <p className="muted">Book a gaming PC, get a private VPN tunnel in seconds, and stream it to any device with Moonlight.</p>
        </div>
        {error ? <Alert kind="error">{error}</Alert> : null}
        <a className="btn lg block google-btn" href={href}>
          <GoogleG />
          Continue with Google
        </a>
        <p className="tiny faint">Only family accounts approved by an admin can sign in. Access is private to play.tcnical.com.</p>
      </div>
    </main>
  );
}

function GoogleG() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}

export function PendingScreen() {
  const { user, refreshMe, signOut } = useApp();
  const [checking, setChecking] = useState(false);

  // Poll for approval (the SSE notification also triggers a refresh).
  useEffect(() => {
    const t = setInterval(() => refreshMe(), 20_000);
    return () => clearInterval(t);
  }, [refreshMe]);

  const disabled = user?.status === 'disabled';
  return (
    <main className="auth-screen">
      <div className="card pad-lg auth-card">
        <div className="brand">
          <BrandMark size={40} />
          <BrandName />
        </div>
        <Icon name={disabled ? 'shield' : 'clock'} size={40} className={disabled ? 'danger-text' : 'warn-text'} />
        <h1>{disabled ? 'Account disabled' : 'Waiting for approval'}</h1>
        <p className="muted">
          {disabled
            ? 'A family admin has disabled this account. Ask them if you think this is a mistake.'
            : `You are signed in as ${user?.email ?? 'your Google account'}. A family admin needs to approve you before you can book a PC. This page updates on its own.`}
        </p>
        <div className="row" style={{ justifyContent: 'center' }}>
          {!disabled ? (
            <Button
              icon="refresh"
              loading={checking}
              onClick={async () => {
                setChecking(true);
                await refreshMe();
                setChecking(false);
              }}
            >
              Check again
            </Button>
          ) : null}
          <Button variant="ghost" icon="logout" onClick={signOut}>
            Sign out
          </Button>
        </div>
      </div>
    </main>
  );
}

const DISPLAY_NAME_RE = /^[\p{L}\p{N} .'_-]{1,64}$/u;

/** Mirrors server windowsUsernameBase(): first ASCII word, lowercase, max 12 chars, at least 3. */
export function previewUsername(displayName) {
  const ascii = String(displayName ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')[0];
  const stem = (ascii || 'player').replace(/^[^a-z]+/, '') || 'player';
  const base = stem.slice(0, 12);
  return base.length >= 3 ? base : `${base}player`.slice(0, 16);
}

export function SetupScreen() {
  const { user, api, refreshMe, signOut } = useApp();
  const [name, setName] = useState(() => (user?.name ?? '').split(' ')[0] ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const clean = name.trim().replace(/\s+/g, ' ');
  const valid = DISPLAY_NAME_RE.test(clean);
  const username = useMemo(() => user?.windowsUsername ?? previewUsername(clean), [user, clean]);

  async function submit(e) {
    e.preventDefault();
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      await api.put('/api/me/display-name', { displayName: clean });
      await refreshMe();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-screen">
      <form className="card pad-lg auth-card" onSubmit={submit} style={{ textAlign: 'left' }}>
        <div className="brand">
          <BrandMark size={40} />
          <BrandName />
        </div>
        <div className="stack tight center">
          <h1>Welcome, {user?.name?.split(' ')[0] ?? 'player'}!</h1>
          <p className="muted">Choose the name for your Windows account on the gaming PCs. It is shown on the Windows sign-in screen and in the family calendar.</p>
        </div>
        <Field
          label="Display name"
          error={clean && !valid ? 'Use 1-64 letters, numbers, spaces, dots, apostrophes, dashes or underscores.' : null}
          hint="You can ask an admin to change it later."
        >
          <input className="input" {...HINTS.name} enterKeyHint="done" value={name} maxLength={64} autoComplete="nickname" onChange={(e) => setName(e.target.value)} data-autofocus required />
        </Field>
        <div className="panel small">
          <div className="row between">
            <span className="muted">Windows username</span>
            <code className="strong">{username}</code>
          </div>
          <p className="tiny faint" style={{ marginTop: 6 }}>
            Created automatically on the PC at the start of your first session. The final name may get a number if it is already taken.
          </p>
        </div>
        {error ? <Alert kind="error">{error.message}</Alert> : null}
        <Button type="submit" variant="primary" size="lg" block loading={busy} disabled={!valid}>
          Continue
        </Button>
        <Button variant="ghost" size="sm" onClick={signOut}>
          Not you? Sign out
        </Button>
      </form>
    </main>
  );
}
