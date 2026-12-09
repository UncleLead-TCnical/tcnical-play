/**
 * Bottom quick-action bar for tablet & handheld mode: big thumb-reachable
 * buttons for the main pages, the live session, the keyboard and display
 * settings. Rendered only in the tablet profile, so desktop users never see it.
 *
 * Keyboard: focuses the first text field of the open dialog or page, which
 * brings up the device's on-screen keyboard on a tablet with no keyboard
 * attached (and with a controller, the handheld's keyboard).
 */
import { useToast } from '../AppContext.jsx';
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
  const toast = useToast();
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
      <button type="button" className={`quick-btn${live ? ' live' : ''}`} disabled={!live} onClick={() => live && openSession(live.id)}>
        <Icon name="gamepad" size={22} />
        <span>{live ? 'Session' : 'No session'}</span>
      </button>
      <button
        type="button"
        className="quick-btn"
        onClick={() => {
          if (focusTextField(document)) return;
          toast.push({
            kind: 'info',
            title: 'No text field here',
            body: live ? 'To type on the PC, open your session and use "Keyboard on the PC", or tap Moonlight with three fingers.' : 'Tap a text field to type.',
          });
        }}
      >
        <Icon name="keyboard" size={22} />
        <span>Keyboard</span>
      </button>
      <button type="button" className="quick-btn" onClick={onOpenSettings}>
        <Icon name="settings" size={22} />
        <span>Display</span>
      </button>
    </nav>
  );
}
