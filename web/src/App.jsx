/**
 * Top-level routing and screen selection.
 *
 *   loading            -> splash
 *   not signed in      -> /login
 *   pending / disabled -> waiting screen
 *   no display name    -> first-launch setup
 *   approved           -> app shell with Fleet, Calendar, My Bookings, Admin
 */
import { useEffect } from 'react';
import { AppProvider, useApp } from './AppContext.jsx';
import { SessionProvider, useSessions } from './SessionContext.jsx';
import { UiProfileProvider } from './UiProfileContext.jsx';
import AppShell from './components/AppShell.jsx';
import Toasts from './components/Toasts.jsx';
import { Alert, Button, Spinner } from './components/ui.jsx';
import { LoginScreen, PendingScreen, SetupScreen } from './views/AuthScreens.jsx';
import Fleet from './views/Fleet.jsx';
import Calendar from './views/Calendar.jsx';
import MyBookings from './views/MyBookings.jsx';
import SessionModal from './views/SessionModal.jsx';
import AdminConsole from './views/admin/AdminConsole.jsx';
import { matchPath, navigate, useLocation } from './lib/router.js';

export default function App() {
  return (
    <AppProvider>
      <SessionProvider>
        <UiProfileProvider>
          <Screens />
          <Toasts />
        </UiProfileProvider>
      </SessionProvider>
    </AppProvider>
  );
}

function Splash() {
  return (
    <div className="auth-screen">
      <Spinner large label="Loading tcnical Play" />
    </div>
  );
}

function Screens() {
  const { status, me, loadError, refreshMe } = useApp();
  const { path } = useLocation();

  if (path === '/login') return status === 'loading' ? <Splash /> : <LoginScreen />;
  if (status === 'loading' || status === 'anon') return <Splash />;
  if (status === 'error') {
    return (
      <div className="auth-screen">
        <div className="card pad-lg auth-card">
          <Alert kind="error" title="tcnical Play is not responding">
            {loadError?.message}
          </Alert>
          <Button icon="refresh" onClick={refreshMe}>
            Try again
          </Button>
        </div>
      </div>
    );
  }
  if (me.pendingApproval) return <PendingScreen />;
  if (me.needsDisplayName) return <SetupScreen />;
  return <MainApp path={path} />;
}

function MainApp({ path }) {
  const { isAdmin } = useApp();
  const { openId, openSession, closeSession } = useSessions();

  // Deep link: /sessions/:id opens the session modal over the fleet.
  const deep = matchPath('/sessions/:id', path);
  useEffect(() => {
    if (deep?.id) {
      openSession(Number(deep.id));
      navigate('/', { replace: true });
    }
  }, [deep?.id, openSession]);

  // Legacy/pending redirects.
  useEffect(() => {
    if (path === '/pending' || path === '/setup') navigate('/', { replace: true });
  }, [path]);

  let page;
  if (path === '/' || path === '/fleet') page = <Fleet />;
  else if (path === '/book') page = <Calendar />;
  else if (path === '/my-bookings') page = <MyBookings />;
  else if (path === '/admin' || path.startsWith('/admin/')) page = isAdmin ? <AdminConsole /> : <NotFound text="Only admins can open the admin console." />;
  else if (deep) page = <Fleet />;
  else page = <NotFound />;

  return (
    <AppShell>
      {page}
      {openId ? <SessionModal sessionId={openId} onClose={closeSession} /> : null}
    </AppShell>
  );
}

function NotFound({ text = 'This page does not exist.' }) {
  return (
    <div className="card">
      <div className="empty">
        <strong className="strong">Not found</strong>
        <span>{text}</span>
        <Button onClick={() => navigate('/')}>Back to the fleet</Button>
      </div>
    </div>
  );
}
