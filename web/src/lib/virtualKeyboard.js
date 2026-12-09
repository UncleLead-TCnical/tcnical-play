/**
 * On-screen (virtual) keyboard handling for tablets without a physical keyboard.
 *
 * When a text field gets focus, Android, iPadOS and Windows tablets slide a
 * keyboard over the bottom of the page. Browsers handle that differently:
 *
 *   - Chrome/Edge on Android shrink the layout (index.html asks for
 *     `interactive-widget=resizes-content`), so `100dvh` already fits.
 *   - Safari on iPad and Firefox keep the layout and only shrink the *visual*
 *     viewport, so fixed footers and dialog buttons end up under the keyboard.
 *
 * The watcher measures what the keyboard covers (layout height minus the
 * visual viewport) and exposes it to CSS as `--vkb-inset` plus
 * `<html data-vkb="open">`; theme.css then hides the quick-action bar and
 * shortens dialogs so their buttons stay reachable. The focused field is
 * scrolled into the visible part.
 *
 * Everything takes the window explicitly, so it is testable.
 */

/** Below this many covered pixels it is browser chrome (URL bar), not a keyboard. */
export const KEYBOARD_MIN_PX = 120;

/** Text entry controls that bring up the on-screen keyboard. */
export const TEXT_ENTRY =
  'input:not([type]), input[type="text"], input[type="search"], input[type="email"], input[type="number"], input[type="tel"], input[type="url"], input[type="password"], textarea, [contenteditable="true"]';

export function isTextEntry(el) {
  return Boolean(el?.matches?.(TEXT_ENTRY)) && !el.disabled && !el.readOnly;
}

/**
 * True when opening a dialog should not focus a text field (which would slide
 * the on-screen keyboard over it): tablet profile, last input touch or pen.
 * Keyboard and controller users still get the first field focused.
 */
export function avoidKeyboardOnOpen(doc = globalThis.document) {
  const root = doc?.documentElement;
  if (!root || root.dataset.uiProfile !== 'tablet') return false;
  return root.dataset.input !== 'keyboard' && root.dataset.input !== 'gamepad';
}

/** Pixels at the bottom of the layout viewport that the keyboard covers (0 if none). */
export function keyboardInset({ innerHeight, viewportHeight, viewportOffsetTop = 0 }) {
  if (!Number.isFinite(innerHeight) || !Number.isFinite(viewportHeight)) return 0;
  const covered = Math.round(innerHeight - (viewportHeight + viewportOffsetTop));
  return covered >= KEYBOARD_MIN_PX ? covered : 0;
}

/** Scrolls the focused text field into the visible part of the screen. Returns true if it moved. */
export function revealFocusedField(win = globalThis.window) {
  const el = win?.document?.activeElement;
  if (!isTextEntry(el)) return false;
  const vv = win.visualViewport;
  const top = vv ? vv.offsetTop : 0;
  const bottom = vv ? vv.offsetTop + vv.height : win.innerHeight;
  const r = el.getBoundingClientRect();
  if (r.top >= top + 8 && r.bottom <= bottom - 8) return false;
  el.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  return true;
}

/**
 * Keeps `--vkb-inset` / `data-vkb` in step with the on-screen keyboard.
 * @returns {() => void} stop
 */
export function installKeyboardWatcher(win = globalThis.window) {
  const doc = win?.document;
  const vv = win?.visualViewport;
  if (!doc?.documentElement || !vv) return () => {};
  const root = doc.documentElement;
  let timer = null;

  const update = () => {
    const inset = keyboardInset({ innerHeight: win.innerHeight, viewportHeight: vv.height, viewportOffsetTop: vv.offsetTop });
    root.style.setProperty('--vkb-inset', `${inset}px`);
    if (inset > 0) {
      if (root.dataset.vkb !== 'open') {
        root.dataset.vkb = 'open';
        revealFocusedField(win);
      }
    } else if (root.dataset.vkb) {
      delete root.dataset.vkb;
    }
  };
  // The keyboard animates in after focus; look again once it has settled.
  const onFocusIn = (e) => {
    if (!isTextEntry(e.target)) return;
    win.clearTimeout(timer);
    timer = win.setTimeout(() => revealFocusedField(win), 350);
  };

  vv.addEventListener('resize', update);
  vv.addEventListener('scroll', update);
  doc.addEventListener('focusin', onFocusIn);
  update();
  return () => {
    win.clearTimeout(timer);
    vv.removeEventListener('resize', update);
    vv.removeEventListener('scroll', update);
    doc.removeEventListener('focusin', onFocusIn);
    root.style.removeProperty('--vkb-inset');
    delete root.dataset.vkb;
  };
}
