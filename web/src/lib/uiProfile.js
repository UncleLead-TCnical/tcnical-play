/**
 * Tablet & handheld mode: which UI profile this device uses.
 *
 *   standard  desktop layout (mouse & keyboard), unchanged from before
 *   tablet    large touch targets, quick-action bar, controller navigation
 *
 * Resolution order (first match wins), see docs/TABLET_HANDHELD.md:
 *   1. server mode TABLET_HANDHELD_MODE=off    -> standard for everyone
 *   2. this device's override (localStorage)    -> standard | tablet
 *   3. the account preference (users.ui_profile) when not 'auto'
 *   4. auto-detect: touch-first screen or a connected controller -> tablet
 *
 * Everything here is pure or takes the window explicitly, so it is testable
 * and works the same on Windows, Android, iPadOS and Linux browsers.
 */

export const PROFILES = ['standard', 'tablet'];
export const PREFERENCES = ['auto', 'standard', 'tablet'];

export const STORAGE_KEYS = {
  deviceProfile: 'tcnical.uiProfile',
  controllerNav: 'tcnical.controllerNav',
};

/** Touch-first device: coarse primary pointer and no hover (tablets, phones, handhelds in touch mode). */
export function detectTouchFirst(win = globalThis.window) {
  if (!win?.matchMedia) return false;
  const coarse = win.matchMedia('(pointer: coarse)').matches;
  const noHover = win.matchMedia('(hover: none)').matches;
  const touchPoints = Number(win.navigator?.maxTouchPoints ?? 0) > 0;
  return coarse && (noHover || touchPoints);
}

/** True when the browser reports at least one connected gamepad. */
export function detectGamepad(win = globalThis.window) {
  try {
    const pads = win?.navigator?.getGamepads?.() ?? [];
    return Array.from(pads).some((p) => p && p.connected !== false);
  } catch {
    return false; // e.g. blocked by Permissions-Policy
  }
}

/**
 * @returns {{ profile: 'standard'|'tablet', source: 'server-off'|'device'|'account'|'auto-touch'|'auto-controller'|'default' }}
 */
export function resolveProfile({ serverMode = 'auto', devicePref = null, accountPref = 'auto', touchFirst = false, gamepad = false } = {}) {
  if (serverMode === 'off') return { profile: 'standard', source: 'server-off' };
  if (PROFILES.includes(devicePref)) return { profile: devicePref, source: 'device' };
  if (PROFILES.includes(accountPref)) return { profile: accountPref, source: 'account' };
  if (touchFirst) return { profile: 'tablet', source: 'auto-touch' };
  if (gamepad) return { profile: 'tablet', source: 'auto-controller' };
  return { profile: 'standard', source: 'default' };
}

function storage(win) {
  try {
    return win?.localStorage ?? null;
  } catch {
    return null; // private mode / disabled storage
  }
}

/** This device's override: 'standard' | 'tablet' | null (follow the account / auto-detect). */
export function readDevicePref(win = globalThis.window) {
  const v = storage(win)?.getItem(STORAGE_KEYS.deviceProfile);
  return PROFILES.includes(v) ? v : null;
}

export function writeDevicePref(value, win = globalThis.window) {
  const s = storage(win);
  if (!s) return;
  if (PROFILES.includes(value)) s.setItem(STORAGE_KEYS.deviceProfile, value);
  else s.removeItem(STORAGE_KEYS.deviceProfile);
}

/** Controller navigation on/off for this device (default on). */
export function readControllerNav(win = globalThis.window) {
  return storage(win)?.getItem(STORAGE_KEYS.controllerNav) !== 'off';
}

export function writeControllerNav(enabled, win = globalThis.window) {
  storage(win)?.setItem(STORAGE_KEYS.controllerNav, enabled ? 'on' : 'off');
}

/** Reflects the profile on <html> so CSS can adapt: data-ui-profile="tablet". */
export function applyProfileToDocument(profile, doc = globalThis.document) {
  if (!doc?.documentElement) return;
  doc.documentElement.dataset.uiProfile = profile;
}

/** Input modality for a pointer event: a stylus is 'pen', a finger 'touch', anything else 'pointer'. */
export function modalityForPointer(pointerType) {
  if (pointerType === 'pen') return 'pen';
  if (pointerType === 'touch') return 'touch';
  return 'pointer';
}

/** Last input modality ('pointer' | 'touch' | 'pen' | 'keyboard' | 'gamepad') for focus styling. */
export function setInputModality(modality, doc = globalThis.document) {
  if (doc?.documentElement && doc.documentElement.dataset.input !== modality) doc.documentElement.dataset.input = modality;
}
