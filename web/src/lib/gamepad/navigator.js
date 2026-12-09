/**
 * Controller input for the portal (browser Gamepad API, "standard" mapping:
 * Xbox, PlayStation and most SDL-compatible pads on Windows, Android, iPadOS
 * and Linux browsers).
 *
 *   D-pad / left stick  move focus            A / Cross       confirm (click)
 *   B / Circle          back (Escape)         X / Square      open live session
 *   Y / Triangle        focus a text field    LB / RB         previous / next page
 *   Start / Menu        quick-action bar
 *
 * Pass-through rule: the navigator only acts while the portal page is visible
 * AND focused AND enabled. When Moonlight (or a game) is in front, the page is
 * hidden or blurred, so controller input goes to the stream untouched. Buttons
 * still held when the page comes back are ignored until released, so the
 * button that closed the stream never clicks something in the portal.
 */

export const BUTTONS = {
  0: 'confirm',
  1: 'back',
  2: 'session',
  3: 'keyboard',
  4: 'prevTab',
  5: 'nextTab',
  9: 'menu',
  12: 'up',
  13: 'down',
  14: 'left',
  15: 'right',
};

const DIRS = new Set(['up', 'down', 'left', 'right']);
export const STICK_DEADZONE = 0.55;
export const REPEAT_DELAY_MS = 380;
export const REPEAT_RATE_MS = 110;

/** Actions currently held on any connected pad. */
export function readPressed(pads) {
  const held = new Set();
  for (const pad of pads) {
    if (!pad || pad.connected === false) continue;
    pad.buttons?.forEach((b, i) => {
      const action = BUTTONS[i];
      if (action && (b?.pressed || (b?.value ?? 0) > 0.5)) held.add(action);
    });
    const [x = 0, y = 0] = pad.axes ?? [];
    if (Math.abs(x) >= STICK_DEADZONE || Math.abs(y) >= STICK_DEADZONE) {
      if (Math.abs(x) > Math.abs(y)) held.add(x < 0 ? 'left' : 'right');
      else held.add(y < 0 ? 'up' : 'down');
    }
  }
  return held;
}

/**
 * @param {object} o
 * @param {Window} o.win
 * @param {(action: string) => void} o.onAction
 * @param {() => boolean} [o.isEnabled]  extra gate (user setting, pass-through region)
 */
export function createGamepadNavigator({ win, onAction, isEnabled = () => true }) {
  const doc = win.document;
  let frame = null;
  let latched = new Set(); // held while inactive: ignore until released
  const state = new Map(); // action -> { since, last }

  function active() {
    return isEnabled() && doc.visibilityState !== 'hidden' && (typeof doc.hasFocus !== 'function' || doc.hasFocus());
  }

  function pads() {
    try {
      return Array.from(win.navigator.getGamepads?.() ?? []);
    } catch {
      return [];
    }
  }

  /** One polling step; exported for tests (t = ms timestamp). */
  function poll(t) {
    const held = readPressed(pads());
    for (const a of [...latched]) if (!held.has(a)) latched.delete(a);
    for (const a of [...state.keys()]) if (!held.has(a)) state.delete(a);
    if (!active()) {
      latched = new Set([...latched, ...held]);
      state.clear();
      return;
    }
    for (const a of held) {
      if (latched.has(a)) continue;
      const s = state.get(a);
      if (!s) {
        state.set(a, { since: t, last: t });
        onAction(a);
      } else if (DIRS.has(a) && t - s.since >= REPEAT_DELAY_MS && t - s.last >= REPEAT_RATE_MS) {
        s.last = t;
        onAction(a);
      }
    }
  }

  function loop(t) {
    poll(t);
    frame = win.requestAnimationFrame(loop);
  }

  return {
    poll,
    start() {
      if (frame === null && typeof win.requestAnimationFrame === 'function') frame = win.requestAnimationFrame(loop);
    },
    stop() {
      if (frame !== null) win.cancelAnimationFrame?.(frame);
      frame = null;
      state.clear();
      latched.clear();
    },
    get running() {
      return frame !== null;
    },
  };
}
