/**
 * Signed-in layout: top bar (brand, navigation, live indicator, notifications,
 * user menu with plugin entries), the live-session banner, and page content.
 */
import { useEffect, useRef, useState } from 'react';
import { useApp, usePluginSlot, useToast } from '../AppContext.jsx';
import { useSessions } from '../SessionContext.jsx';
import QuickActionBar from './QuickActionBar.jsx';
import DisplaySettings from './DisplaySettings.jsx';
import { VpnOffBanner, VpnSettings } from './Vpn.jsx';
import { CoopBanner } from './Coop.jsx';
import MenuSurface, { useDrawerMode } from './MenuSurface.jsx';
import { Avatar, Button, Link, Modal, Pill } from './ui.jsx';
import Icon from './Icon.jsx';
import { BrandMark, BrandName } from '../views/AuthScreens.jsx';
import { useLocation } from '../lib/router.js';
import { formatClock, formatRelative } from '../lib/time.js';
import { sessionStatus } from '../lib/status.js';
import { useNow } from '../lib/hooks.js';
import { useSwipeToOpen } from '../lib/swipe.js';

const PAGES = [
  { to: '/', label: 'PC Fleet', icon: 'monitor', exact: true },
  { to: '/book', label: 'Booking Calendar', icon: 'calendar' },
  { to: '/my-bookings', label: 'My Bookings', icon: 'list' },
];

function NavLink({ to, children, exact, ...rest }) {
  const { path } = useLocation();
  const active = exact ? path === to : path === to || path.startsWith(`${to}/`);
  return (
    <Link to={to} aria-current={active ? 'page' : undefined} {...rest}>
      {children}
    </Link>
  );
}

function useClickOutside(ref, onOutside, active) {
  useEffect(() => {
    if (!active) return undefined;
    const handler = (e) => {
      if (ref.current && !ref.current.contains(e.target)) onOutside();
    };
    const onKey = (e) => e.key === 'Escape' && onOutside();
    document.addEventListener('mousedown', handler);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('keydown', onKey);
    };
  }, [ref, onOutside, active]);
}

function LiveDot() {
  const { liveState } = useApp();
  const map = {
    open: { color: 'green', label: 'Live' },
    connecting: { color: 'amber', label: 'Reconnecting' },
    closed: { color: 'red', label: 'Offline' },
  };
  const s = map[liveState];
  if (!s) return null;
  return (
    <span className="hide-sm" title="Realtime updates">
      <Pill color={s.color} pulse={liveState === 'connecting'}>
        {s.label}
      </Pill>
    </span>
  );
}

function NotificationsMenu() {
  const { api, unread, setUnread } = useApp();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState(null);
  const ref = useRef(null);
  const drawer = useDrawerMode();
  useClickOutside(ref, () => setOpen(false), open && !drawer);

  async function toggle() {
    const next = !open;
    setOpen(next);
    if (next) {
      try {
        const { notifications } = await api.get('/api/notifications');
        setItems(notifications);
      } catch (err) {
        toast.error(err, 'Could not load notifications');
      }
    }
  }

  async function markAll() {
    try {
      await api.post('/api/notifications/read', {});
      setUnread(0);
      setItems((list) => (list ?? []).map((n) => ({ ...n, readAt: n.readAt ?? Date.now() })));
    } catch (err) {
      toast.error(err);
    }
  }

  return (
    <div className="menu-wrap" ref={ref}>
      <Button variant="ghost" icon="bell" aria-label={`Notifications${unread ? ` (${unread} unread)` : ''}`} aria-expanded={open} onClick={toggle} />
      {unread > 0 ? (
        <span className="badge" style={{ position: 'absolute', top: -2, right: -2, pointerEvents: 'none' }}>
          {unread > 9 ? '9+' : unread}
        </span>
      ) : null}
      {open ? (
        <MenuSurface drawer={drawer} label="Notifications" role="dialog" wide onClose={() => setOpen(false)}>
          <div className="row between menu-head">
            {drawer ? <span className="small muted">{unread ? `${unread} unread` : 'All read'}</span> : <strong>Notifications</strong>}
            <Button size="sm" variant="ghost" onClick={markAll} disabled={!unread}>
              Mark all read
            </Button>
          </div>
          <div className="notif-list">
            {items === null ? (
              <div className="empty small">Loading…</div>
            ) : items.length === 0 ? (
              <div className="empty small">No notifications yet.</div>
            ) : (
              items.map((n) => (
                <div key={n.id} className={`notif${n.readAt ? '' : ' unread'}`}>
                  <span className="title">{n.title}</span>
                  {n.body ? <span className="small muted">{n.body}</span> : null}
                  <span className="tiny faint">{formatRelative(n.createdAt)}</span>
                </div>
              ))
            )}
          </div>
        </MenuSurface>
      ) : null}
    </div>
  );
}

function UserMenu({ onOpenDisplay, onOpenVpn }) {
  const app = useApp();
  const { user, signOut, isAdmin, api } = app;
  const toast = useToast();
  const items = usePluginSlot('userMenuItems', user ?? undefined);
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState(null);
  const ref = useRef(null);
  const drawer = useDrawerMode();
  useClickOutside(ref, () => setOpen(false), open && !drawer);
  useSwipeToOpen(drawer && !open && !panel, () => setOpen(true));

  async function runItem(item) {
    setOpen(false);
    const plugin = { id: item.pluginId, name: item.pluginName, apiBase: app.plugins.apiBase(item.pluginId) };
    if (typeof item.component === 'function') {
      setPanel({ item, plugin });
      return;
    }
    try {
      await item.handler({ plugin, api, user, toast });
    } catch (err) {
      toast.error(err, item.label);
    }
  }

  const Panel = panel?.item.component;
  return (
    <div className="menu-wrap" ref={ref}>
      <button type="button" className="btn ghost" style={{ paddingLeft: 4 }} aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen((o) => !o)}>
        <Avatar user={user} size={28} />
        <span className="hide-sm">{user?.windowsDisplayName ?? user?.name}</span>
        <Icon name="chevronDown" size={14} />
      </button>
      {open ? (
        <MenuSurface drawer={drawer} label="Menu" role="menu" onClose={() => setOpen(false)}>
          <div className="menu-head">
            <div className="strong">{user?.name}</div>
            <div className="tiny muted">{user?.email}</div>
            {user?.windowsUsername ? (
              <div className="tiny faint">
                Windows: <code>{user.windowsUsername}</code>
              </div>
            ) : null}
          </div>
          <div className="menu-sep" />
          {drawer ? (
            <>
              {PAGES.map((p) => (
                <NavLink key={p.to} to={p.to} exact={p.exact} className="menu-item" role="menuitem" onClick={() => setOpen(false)}>
                  <Icon name={p.icon} size={16} />
                  {p.label}
                </NavLink>
              ))}
              <div className="menu-sep" />
            </>
          ) : null}
          {items.map((item) => (
            <button key={item.key} type="button" role="menuitem" className="menu-item" onClick={() => runItem(item)}>
              <Icon name={item.icon ?? 'puzzle'} size={16} />
              {item.label}
            </button>
          ))}
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              setOpen(false);
              onOpenDisplay?.();
            }}
          >
            <Icon name="settings" size={16} />
            Display &amp; controller
          </button>
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              setOpen(false);
              onOpenVpn?.();
            }}
          >
            <Icon name="wifi" size={16} />
            VPN
          </button>
          {isAdmin ? (
            <Link to="/admin" className="menu-item" role="menuitem" onClick={() => setOpen(false)}>
              <Icon name="shield" size={16} />
              Admin console
            </Link>
          ) : null}
          <div className="menu-sep" />
          <button type="button" role="menuitem" className="menu-item" onClick={signOut}>
            <Icon name="logout" size={16} />
            Sign out
          </button>
        </MenuSurface>
      ) : null}
      {Panel ? (
        <Modal title={panel.item.label} onClose={() => setPanel(null)}>
          <Panel plugin={panel.plugin} api={api} user={user} close={() => setPanel(null)} />
        </Modal>
      ) : null}
    </div>
  );
}

/** Banner for the caller's live session, visible on every page. */
export function SessionBanner() {
  const { sessions, progress, openSession } = useSessions();
  const now = useNow(1000);
  if (!sessions.length) return null;
  return sessions.map((s) => {
    const st = sessionStatus(s.status);
    const left = s.status === 'active' && s.endsAt ? Math.max(0, Math.floor((s.endsAt - now) / 1000)) : null;
    const step = progress[s.id];
    return (
      <div key={s.id} className="session-banner" role="region" aria-label="Your live session">
        <Icon name="gamepad" size={26} />
        <div className="grow stack tight">
          <div className="row">
            <strong className="strong">{s.pc?.name ?? 'Gaming PC'}</strong>
            <Pill color={st.color} pulse={st.pulse}>
              {st.label}
            </Pill>
          </div>
          <span className="small muted">
            {s.status === 'provisioning'
              ? step?.message ?? 'Setting up your session…'
              : s.status === 'ending'
                ? 'Revoking access…'
                : s.sunshinePaired
                  ? 'Moonlight is paired. Have fun!'
                  : 'Next: import the VPN config and pair Moonlight.'}
          </span>
        </div>
        {left !== null ? <span className="countdown" style={{ fontSize: '1.4rem' }}>{formatClock(left)}</span> : null}
        <Button variant="primary" icon="qr" onClick={() => openSession(s.id)}>
          Open session
        </Button>
      </div>
    );
  });
}

export default function AppShell({ children }) {
  const { isAdmin } = useApp();
  const [displayOpen, setDisplayOpen] = useState(false);
  const [vpnOpen, setVpnOpen] = useState(false);
  return (
    <div className="shell">
      <header className="topbar">
        <Link to="/" className="brand" aria-label="tcnical Play home">
          <BrandMark />
          <BrandName />
        </Link>
        <nav className="nav" aria-label="Main">
          {PAGES.map((p) => (
            <NavLink key={p.to} to={p.to} exact={p.exact}>
              {p.label}
            </NavLink>
          ))}
          {isAdmin ? <NavLink to="/admin">Admin</NavLink> : null}
        </nav>
        <div className="topbar-right">
          <LiveDot />
          <NotificationsMenu />
          <UserMenu onOpenDisplay={() => setDisplayOpen(true)} onOpenVpn={() => setVpnOpen(true)} />
        </div>
      </header>
      <main className="page">
        <SessionBanner />
        <VpnOffBanner />
        <CoopBanner />
        {children}
      </main>
      <QuickActionBar onOpenSettings={() => setDisplayOpen(true)} />
      {displayOpen ? <DisplaySettings onClose={() => setDisplayOpen(false)} /> : null}
      {vpnOpen ? <VpnSettings onClose={() => setVpnOpen(false)} /> : null}
    </div>
  );
}
