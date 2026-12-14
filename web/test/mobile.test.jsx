/**
 * Phone and tablet behaviour: dialogs escape the top bar, menus slide in, and
 * swipes open and close them without getting in the way of scrolling.
 * (Real layout is not computed in jsdom; sizes were checked in a browser.)
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { fakeApi, renderWithApp } from './helpers.jsx';
import AppShell from '../src/components/AppShell.jsx';
import { ConfirmDialog, Modal } from '../src/components/ui.jsx';
import { TestUiProfileProvider } from '../src/UiProfileContext.jsx';
import { blocksSwipe, swipeAxis } from '../src/lib/swipe.js';
import { CalendarGrid } from '../src/views/Calendar.jsx';
import { cycleNav } from '../src/lib/gamepad/actions.js';

const MANIFEST = [
  {
    id: 'playtime-quota',
    name: 'Playtime & Quota',
    apiBase: '/api/plugins/playtime-quota',
    adminTabs: [],
    fleetCardActions: [],
    sessionPanels: [],
    userMenuItems: [{ id: 'my-playtime', label: 'My playtime', icon: 'chart', order: 20, roles: ['member'] }],
  },
];
const api = () =>
  fakeApi({
    'GET /api/plugins/playtime-quota/me': () => ({ usage: { dailyUsedSeconds: 0, weeklyUsedSeconds: 0, remainingSeconds: 60, resetsAt: Date.now() }, history: [] }),
    'GET /api/notifications': () => ({ notifications: [] }),
  });
const shell = (profile = 'tablet') =>
  renderWithApp(
    <TestUiProfileProvider value={{ profile }}>
      <AppShell>
        <p>Page</p>
      </AppShell>
    </TestUiProfileProvider>,
    { api: api(), manifest: MANIFEST },
  );

const at = (x, y) => ({ touches: [{ clientX: x, clientY: y }] });
function swipe(el, from, to) {
  fireEvent.touchStart(el, at(...from));
  fireEvent.touchMove(el, at((from[0] + to[0]) / 2, (from[1] + to[1]) / 2));
  fireEvent.touchMove(el, at(...to));
  fireEvent.touchEnd(el, { touches: [] });
}
const menu = () => screen.queryByRole('menu', { name: 'Menu' });

beforeEach(() => {
  window.innerWidth = 360;
});
afterEach(() => {
  window.innerWidth = 1024;
  delete document.documentElement.dataset.input;
});

describe('plugin dialogs', () => {
  test.each(['standard', 'tablet'])('open outside the top bar, whose blur would push them off-centre (%s)', async (profile) => {
    shell(profile);
    fireEvent.click(screen.getByRole('button', { name: /Alex/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'My playtime' }));
    const dialog = await screen.findByRole('dialog', { name: 'My playtime' });
    expect(dialog.closest('.topbar')).toBeNull();
    expect(dialog.parentElement.parentElement).toBe(document.body);
    expect(menu()).toBeNull();
  });
});

describe('layers', () => {
  test('Escape closes only the top dialog; the page unlocks when both are gone', () => {
    const outer = vi.fn();
    const inner = vi.fn();
    const ui = (both) => (
      <>
        <Modal title="Outer" onClose={outer}>
          {both ? <ConfirmDialog title="Inner" onCancel={inner} /> : null}
        </Modal>
      </>
    );
    const { rerender, unmount } = render(ui(true));
    expect(document.body.style.overflow).toBe('hidden');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect([inner.mock.calls.length, outer.mock.calls.length]).toEqual([1, 0]);
    rerender(ui(false));
    expect(document.body.style.overflow).toBe('hidden');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(outer).toHaveBeenCalledTimes(1);
    rerender(ui(true));
    unmount(); // both at once
    expect(document.body.style.overflow).toBe('');
  });

  test('a new onClose does not steal focus from the field in use; a locked dialog ignores Escape', () => {
    const close = vi.fn();
    const ui = (locked) => (
      <Modal title="Form" onClose={() => close()} locked={locked}>
        <input aria-label="One" />
        <input aria-label="Two" />
      </Modal>
    );
    const { rerender } = render(ui(false));
    expect(document.activeElement).toBe(screen.getByLabelText('One'));
    screen.getByLabelText('Two').focus();
    rerender(ui(true));
    expect(document.activeElement).toBe(screen.getByLabelText('Two'));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(close).not.toHaveBeenCalled();
  });

  test('after a touch the dialog itself gets focus, so no keyboard pops up', () => {
    document.documentElement.dataset.input = 'touch';
    render(
      <Modal title="Form">
        <input aria-label="One" />
      </Modal>,
    );
    expect(document.activeElement).toBe(screen.getByRole('dialog'));
  });
});

describe('slide-in menu', () => {
  test('swipe left from the right side opens it with every page; swipe right closes it', () => {
    shell();
    const page = screen.getByText('Page');
    swipe(page, [340, 300], [220, 310]);
    const items = within(menu()).getAllByRole('menuitem').map((i) => i.textContent);
    expect(items).toEqual(['PC Fleet', 'Booking Calendar', 'My Bookings', 'My playtime', 'Display & controller', 'VPN', 'Sign out']);
    const panel = menu().parentElement;
    fireEvent.touchStart(panel, at(100, 300));
    fireEvent.touchMove(panel, at(130, 302));
    expect(panel.style.transform).toBe('translateX(30px)'); // follows the finger
    fireEvent.touchEnd(panel, { touches: [] });
    expect(panel.style.transform).toBe(''); // too short: snaps back
    expect(menu()).toBeTruthy();
    swipe(panel, [100, 300], [220, 310]);
    expect(menu()).toBeNull();
    expect(document.body.style.overflow).toBe('');
  });

  test('scrolling, short, wrong-way, left-side and two-finger moves do nothing', () => {
    shell();
    const page = screen.getByText('Page');
    swipe(page, [340, 500], [300, 200]); // vertical scroll
    swipe(page, [340, 300], [300, 300]); // too short
    swipe(page, [250, 300], [350, 300]); // to the right
    swipe(page, [200, 300], [60, 300]); // starts on the left two thirds
    fireEvent.touchStart(page, { touches: [{ clientX: 340, clientY: 1 }, { clientX: 300, clientY: 1 }] });
    fireEvent.touchMove(page, at(200, 1));
    expect(menu()).toBeNull();
  });

  test('scrolling inside the open menu does not drag or close it', () => {
    shell();
    fireEvent.click(screen.getByRole('button', { name: /Alex/ }));
    const panel = menu().parentElement;
    swipe(panel, [200, 500], [240, 200]);
    expect(panel.style.transform).toBe('');
    expect(menu()).toBeTruthy();
    fireEvent.click(panel.parentElement); // tap outside
    expect(menu()).toBeNull();
  });

  test('notifications slide in too, and no swipe opens the menu over them', async () => {
    shell();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Notifications' })));
    const panel = await screen.findByRole('dialog', { name: 'Notifications' });
    expect(panel.closest('.drawer-scrim').parentElement).toBe(document.body);
    swipe(screen.getByText('Page'), [340, 300], [200, 300]);
    expect(menu()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close notifications' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  test('desktop keeps the dropdown and ignores swipes', () => {
    shell('standard');
    swipe(screen.getByText('Page'), [340, 300], [200, 300]);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Alex/ }));
    expect(menu().className).toBe('menu');
    expect(within(menu()).queryByRole('menuitem', { name: 'PC Fleet' })).toBeNull();
    fireEvent.mouseDown(document.body);
    expect(menu()).toBeNull();
  });
});

describe('swipe rules', () => {
  test('direction is decided after a few pixels and favours scrolling', () => {
    expect(swipeAxis(-5, 3)).toBeUndefined();
    expect(swipeAxis(-40, 10)).toBe('left');
    expect(swipeAxis(40, 10)).toBe('right');
    expect(swipeAxis(-40, 35)).toBeNull();
  });

  test('fields and sideways scrollers keep their own gesture', () => {
    render(
      <div>
        <input aria-label="f" />
        <div data-testid="wide" style={{ overflowX: 'auto' }}>
          <span>cell</span>
        </div>
      </div>,
    );
    const wide = screen.getByTestId('wide');
    expect(blocksSwipe(screen.getByLabelText('f'))).toBe(true);
    expect(blocksSwipe(screen.getByText('cell'))).toBe(false);
    Object.defineProperty(wide, 'scrollWidth', { value: 500 });
    expect(blocksSwipe(screen.getByText('cell'))).toBe(true);
  });

  test('controller page buttons use the bottom bar when the top links are hidden', () => {
    render(
      <>
        <nav aria-label="Main">
          <a href="#a">A</a>
        </nav>
        <nav aria-label="Quick actions">
          <a href="#x" aria-current="page">
            X
          </a>
          <a href="#y">Y</a>
        </nav>
      </>,
    );
    const size = (name, width) => {
      screen.getByRole('link', { name }).getBoundingClientRect = () => ({ width, height: width, left: 0, top: 0 });
    };
    size('A', 0);
    size('X', 10);
    size('Y', 10);
    expect(cycleNav(document, 1).textContent).toBe('Y');
  });
});

test('calendar: a tap on free space is not replayed as a click on the dialog it opens; bookings stay clickable', () => {
  const start = Date.UTC(2030, 0, 1);
  const booking = { id: 1, pcId: 1, playerName: 'Sam', mine: false, startsAt: start + 3_600_000, endsAt: start + 7_200_000, status: 'scheduled' };
  render(
    <CalendarGrid
      columns={[{ key: 'a', label: 'PC', start, end: start + 86_400_000, pcId: 1, bookings: [booking] }]}
      tz="UTC"
      now={start}
      cfg={{ slotMinutes: 30, minMinutes: 30 }}
      onDraft={() => {}}
      onOpen={() => {}}
    />,
  );
  expect(fireEvent.touchEnd(screen.getByRole('gridcell'))).toBe(false); // default prevented
  expect(fireEvent.touchEnd(screen.getByRole('button', { name: /Sam/ }))).toBe(true);
});
