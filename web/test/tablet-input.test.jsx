/**
 * Tablets without a keyboard, and pens: on-screen keyboard handling, input
 * hints, pen modality, the quick-bar Keyboard button and the keyboard on the PC.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { renderWithApp, fakeApi } from './helpers.jsx';
import { ApiError } from '../src/lib/api.js';
import { avoidKeyboardOnOpen, installKeyboardWatcher, isTextEntry, keyboardInset, KEYBOARD_MIN_PX, revealFocusedField } from '../src/lib/virtualKeyboard.js';
import { HINTS } from '../src/lib/inputHints.js';
import { modalityForPointer } from '../src/lib/uiProfile.js';
import { TestUiProfileProvider, UiProfileProvider } from '../src/UiProfileContext.jsx';
import QuickActionBar from '../src/components/QuickActionBar.jsx';
import { Modal } from '../src/components/ui.jsx';
import SessionModal from '../src/views/SessionModal.jsx';

const root = () => document.documentElement;
afterEach(() => {
  delete root().dataset.uiProfile;
  delete root().dataset.input;
  delete root().dataset.vkb;
  root().style.removeProperty('--vkb-inset');
  document.body.innerHTML = '';
});

/** A window whose visual viewport we control (jsdom has none). */
function fakeWindow({ innerHeight = 800, height = 800, offsetTop = 0 } = {}) {
  const vv = new EventTarget();
  Object.assign(vv, { height, offsetTop });
  return {
    win: { document, innerHeight, visualViewport: vv, setTimeout: (fn) => setTimeout(fn, 0), clearTimeout },
    resize(h) {
      vv.height = h;
      vv.dispatchEvent(new Event('resize'));
    },
  };
}

describe('on-screen keyboard', () => {
  test('keyboardInset ignores browser chrome and measures a keyboard', () => {
    expect(keyboardInset({ innerHeight: 800, viewportHeight: 800 })).toBe(0);
    expect(keyboardInset({ innerHeight: 800, viewportHeight: 800 - (KEYBOARD_MIN_PX - 1) })).toBe(0); // URL bar
    expect(keyboardInset({ innerHeight: 800, viewportHeight: 480 })).toBe(320);
    expect(keyboardInset({ innerHeight: 800, viewportHeight: 430, viewportOffsetTop: 50 })).toBe(320);
    expect(keyboardInset({ innerHeight: 800, viewportHeight: Number.NaN })).toBe(0);
  });

  test('the watcher marks the page while the keyboard is open and reveals the focused field', () => {
    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    input.getBoundingClientRect = () => ({ top: 600, bottom: 640, left: 0, right: 100 });
    input.scrollIntoView = vi.fn();
    const f = fakeWindow();
    const stop = installKeyboardWatcher(f.win);
    expect(root().dataset.vkb).toBeUndefined();
    f.resize(450);
    expect(root().dataset.vkb).toBe('open');
    expect(root().style.getPropertyValue('--vkb-inset')).toBe('350px');
    expect(input.scrollIntoView).toHaveBeenCalledWith({ block: 'center', inline: 'nearest' });
    f.resize(800);
    expect(root().dataset.vkb).toBeUndefined();
    expect(root().style.getPropertyValue('--vkb-inset')).toBe('0px');
    stop();
    expect(root().style.getPropertyValue('--vkb-inset')).toBe('');
  });

  test('revealFocusedField leaves a visible field alone and skips non-text controls', () => {
    const f = fakeWindow({ height: 450 });
    const input = document.createElement('input');
    input.scrollIntoView = vi.fn();
    document.body.append(input);
    input.focus();
    input.getBoundingClientRect = () => ({ top: 100, bottom: 140 });
    expect(revealFocusedField(f.win)).toBe(false);
    input.getBoundingClientRect = () => ({ top: 500, bottom: 540 });
    expect(revealFocusedField(f.win)).toBe(true);
    const box = document.createElement('input');
    box.type = 'checkbox';
    expect(isTextEntry(box)).toBe(false);
    const ro = document.createElement('input');
    ro.readOnly = true;
    expect(isTextEntry(ro)).toBe(false);
    expect(installKeyboardWatcher({ document })).toBeTypeOf('function'); // no visualViewport: no-op
  });

  test('dialogs do not pop the keyboard on touch or pen tablets, but do for keyboard users', () => {
    const open = () =>
      render(
        <Modal title="Note" onClose={() => {}}>
          <input aria-label="Note text" />
        </Modal>,
      );
    root().dataset.uiProfile = 'tablet';
    root().dataset.input = 'touch';
    expect(avoidKeyboardOnOpen(document)).toBe(true);
    let view = open();
    expect(document.activeElement).toBe(screen.getByRole('dialog'));
    view.unmount();

    root().dataset.input = 'pen';
    view = open();
    expect(document.activeElement).toBe(screen.getByRole('dialog'));
    view.unmount();

    root().dataset.input = 'keyboard';
    view = open();
    expect(document.activeElement).toBe(screen.getByLabelText('Note text'));
    view.unmount();

    root().dataset.uiProfile = 'standard';
    root().dataset.input = 'touch';
    expect(avoidKeyboardOnOpen(document)).toBe(false);
  });
});

describe('pen and touch', () => {
  test('a stylus is its own input modality', () => {
    expect(modalityForPointer('pen')).toBe('pen');
    expect(modalityForPointer('touch')).toBe('touch');
    expect(modalityForPointer('mouse')).toBe('pointer');
    expect(modalityForPointer(undefined)).toBe('pointer');
  });

  test('the profile provider records pen, touch and mouse taps on <html>', () => {
    renderWithApp(
      <UiProfileProvider>
        <button type="button">Tap</button>
      </UiProfileProvider>,
    );
    const tap = (pointerType) => {
      const e = new Event('pointerdown', { bubbles: true });
      Object.defineProperty(e, 'pointerType', { value: pointerType });
      act(() => {
        screen.getByRole('button').dispatchEvent(e);
      });
      return root().dataset.input;
    };
    expect(tap('pen')).toBe('pen');
    expect(tap('touch')).toBe('touch');
    expect(tap('mouse')).toBe('pointer');
  });
});

describe('input hints for on-screen keyboards', () => {
  test('presets pick the right keyboard and switch off autocorrect on codes', () => {
    expect(HINTS.pin).toMatchObject({ inputMode: 'numeric', autoComplete: 'one-time-code', maxLength: 4, autoCapitalize: 'none' });
    expect(HINTS.email).toMatchObject({ type: 'email', inputMode: 'email', autoCapitalize: 'none', spellCheck: false });
    expect(HINTS.ipv4.inputMode).toBe('decimal');
    expect(HINTS.code).toEqual({ autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false });
    expect(HINTS.number).toEqual({ inputMode: 'numeric' });
    expect(Object.isFrozen(HINTS.pin)).toBe(true);
  });
});

describe('quick-bar Keyboard button', () => {
  const tablet = (ui, opts) =>
    renderWithApp(<TestUiProfileProvider value={{ active: true, profile: 'tablet', gamepad: false }}>{ui}</TestUiProfileProvider>, opts);

  test('shows on a touch tablet without a controller and focuses the first text field', () => {
    tablet(
      <>
        <input aria-label="Search" />
        <QuickActionBar onOpenSettings={() => {}} />
      </>,
    );
    const search = screen.getByLabelText('Search');
    search.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 48, right: 200, bottom: 48 }); // jsdom has no layout
    const bar = screen.getByRole('navigation', { name: 'Quick actions' });
    fireEvent.click(within(bar).getByRole('button', { name: /Keyboard/ }));
    expect(document.activeElement).toBe(search);
  });

  test('explains what to do when the page has no text field', () => {
    const toasts = { items: [], push: vi.fn(), dismiss: vi.fn(), error: vi.fn(), success: vi.fn() };
    tablet(<QuickActionBar onOpenSettings={() => {}} />, { toasts, sessions: { sessions: [{ id: 3, status: 'active' }] } });
    fireEvent.click(screen.getByRole('button', { name: /Keyboard/ }));
    expect(toasts.push).toHaveBeenCalledWith(expect.objectContaining({ title: 'No text field here', body: expect.stringMatching(/Keyboard on the PC/) }));
  });
});

describe('session dialog: typing without a keyboard', () => {
  const active = {
    id: 11,
    bookingId: 5,
    userId: 2,
    playerName: 'Alex',
    pc: { id: 1, slug: 'pc10', name: 'Living Room PC', ipAddress: '10.10.50.10' },
    status: 'active',
    endsAt: Date.now() + 90 * 60_000,
    endsAtSource: 'booking',
    secondsLeft: 5400,
    peerIp: '10.10.50.100',
    configFileName: 'tcnical-session-pc10.conf',
    configAvailable: false,
    sunshinePaired: true,
    windowsUsername: 'alex',
    hostKeyboard: true,
  };

  test('opens the touch keyboard or On-Screen Keyboard on the PC', async () => {
    const sent = [];
    const api = fakeApi({
      'GET /api/sessions/:id': () => ({ session: active }),
      'POST /api/sessions/:id/keyboard': (body) => {
        sent.push(body);
        if (body.keyboard === 'osk') throw new ApiError(409, 'PLAYER_NOT_SIGNED_IN', 'Windows is still signing you in on the PC.');
        return { ok: true, keyboard: body.keyboard, skipped: false };
      },
    });
    const toasts = { items: [], push: vi.fn(), dismiss: vi.fn(), error: vi.fn(), success: vi.fn() };
    renderWithApp(<SessionModal sessionId={11} onClose={() => {}} />, { api, toasts });
    const panel = await screen.findByRole('region', { name: 'Typing on the PC' });
    expect(within(panel).getByText(/three fingers/)).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: /Keyboard on the PC/ }));
    await waitFor(() => expect(sent).toEqual([{ keyboard: 'touch' }]));
    fireEvent.click(within(panel).getByRole('button', { name: /On-Screen Keyboard/ }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith(expect.objectContaining({ code: 'PLAYER_NOT_SIGNED_IN' }), expect.any(String)));
    expect(sent).toEqual([{ keyboard: 'touch' }, { keyboard: 'osk' }]);
  });

  test('a tablet without host support still gets the Moonlight tip; desktops see nothing', async () => {
    const api = fakeApi({ 'GET /api/sessions/:id': () => ({ session: { ...active, hostKeyboard: false } }) });
    const view = renderWithApp(
      <TestUiProfileProvider value={{ active: true, profile: 'tablet' }}>
        <SessionModal sessionId={11} onClose={() => {}} />
      </TestUiProfileProvider>,
      { api },
    );
    const panel = await screen.findByRole('region', { name: 'Typing on the PC' });
    expect(within(panel).queryByRole('button')).toBe(null);
    view.unmount();

    renderWithApp(<SessionModal sessionId={11} onClose={() => {}} />, { api });
    await screen.findByText(/Moonlight is paired/);
    expect(screen.queryByRole('region', { name: 'Typing on the PC' })).toBe(null);
  });

  test('the PIN field asks for the number pad with a Go key', async () => {
    const api = fakeApi({ 'GET /api/sessions/:id': () => ({ session: { ...active, sunshinePaired: false } }) });
    renderWithApp(<SessionModal sessionId={11} onClose={() => {}} />, { api });
    const pin = await screen.findByLabelText('Moonlight PIN');
    expect(pin.getAttribute('inputmode')).toBe('numeric');
    expect(pin.getAttribute('enterkeyhint')).toBe('go');
    expect(pin.getAttribute('autocapitalize')).toBe('none');
    expect(pin.getAttribute('autocomplete')).toBe('one-time-code');
  });
});
