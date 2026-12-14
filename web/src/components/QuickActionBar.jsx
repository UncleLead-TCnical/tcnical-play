/**
 * Bottom quick-action bar for tablet & handheld mode: big thumb-reachable
 * buttons for the main pages, the live session and display settings.
 * Rendered only in the tablet profile, so desktop users never see it.
 */
import { useSessions } from '../SessionContext.jsx';
import { useUiProfile } from '../UiProfileContext.jsx';
import { useLocation } from '../lib/router.js';
import { focusTextField } from '../lib/gamepad/actions.js';
import { Link } from './ui.jsx';
import Icon from './Icon.jsx';

const PAGES = [
  { to: '/', label: 'Fleet', icon: 'monitor', exact: true },
  { to: '/book', label: 'Book', icon: 'calendar' },
  { to: '/my-bookings', label: 'Bookings', icon: 'list' },
];

export default function QuickActionBar({ onOpenSettings }) {
  const ui = useUiProfile();
  const { sessions, openSession } = useSessions();
  const { path } = useLocation();
  if (ui.profile !== 'tablet') return null;
  const live = sessions[0];

  return (
    <nav className="quickbar" aria-label="Quick actions">
      {PAGES.map((p) => {
        const active = p.exact ? path === p.to : path === p.to || path.startsWith(`${p.to}/`);
        return (
          <Link key={p.to} to={p.to} className="quick-btn" aria-current={active ? 'page' : undefined}>
            <Icon name={p.icon} size={22} />
            <span>{p.label}</span>
          </Link>
        );
      })}
      <button type="button" className={`quick-btn${live ? ' live' : ''}`} disabled={!live} aria-label={live ? undefined : 'No session'} onClick={() => live && openSession(live.id)}>
        <Icon name="gamepad" size={22} />
        <span>Session</span>
      </button>
      {ui.gamepad ? (
        <button type="button" className="quick-btn" onClick={() => focusTextField(document)}>
          <Icon name="keyboard" size={22} />
          <span>Keyboard</span>
        </button>
      ) : null}
      <button type="button" className="quick-btn" onClick={onOpenSettings}>
        <Icon name="settings" size={22} />
        <span>Display</span>
      </button>
    </nav>
  );
}
