/**
 * Tablet & handheld mode for the whole app: resolves the UI profile
 * (lib/uiProfile.js), keeps it on <html data-ui-profile>, tracks touch and
 * controller changes, and runs controller navigation (lib/gamepad/*).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from './AppContext.jsx';
import { useSessions } from './SessionContext.jsx';
import {
  applyProfileToDocument,
  detectGamepad,
  detectTouchFirst,
  modalityForPointer,
  readControllerNav,
  readDevicePref,
  resolveProfile,
  setInputModality,
  STORAGE_KEYS,
  writeControllerNav,
  writeDevicePref,
} from './lib/uiProfile.js';
import { createGamepadNavigator } from './lib/gamepad/navigator.js';
import { createDomActions } from './lib/gamepad/actions.js';
import { installKeyboardWatcher } from './lib/virtualKeyboard.js';

const UiProfileCtx = createContext(null);

/** Used outside the provider (tests, isolated views): plain desktop behaviour. */
const FALLBACK = Object.freeze({
  active: false,
  profile: 'standard',
  source: 'default',
  serverMode: 'auto',
  devicePref: null,
  accountPref: 'auto',
  touchFirst: false,
  gamepad: false,
  gamepadName: null,
  controllerNav: false,
  hostTouchHelpers: false,
  setDevicePref: () => {},
  setAccountPref: async () => {},
  setControllerNav: () => {},
});

function firstPadName(win) {
  try {
    const pad = Array.from(win.navigator.getGamepads?.() ?? []).find((p) => p && p.connected !== false);
    return pad?.id ?? null;
  } catch {
    return null;
  }
}

export function UiProfileProvider({ children, win = window }) {
  const { me, user, api, refreshMe } = useApp();
  const { sessions, openSession } = useSessions();
  const serverMode = me?.app?.tabletHandheld?.mode ?? 'auto';
  const hostTouchHelpers = Boolean(me?.app?.tabletHandheld?.hostTouchHelpers);
  const accountPref = user?.uiProfile ?? 'auto';

  const [devicePref, setDevicePrefState] = useState(() => readDevicePref(win));
  const [controllerNav, setControllerNavState] = useState(() => readControllerNav(win));
  const [touchFirst, setTouchFirst] = useState(() => detectTouchFirst(win));
  const [gamepad, setGamepad] = useState(() => detectGamepad(win));
  const [gamepadName, setGamepadName] = useState(() => firstPadName(win));

  const { profile, source } = resolveProfile({ serverMode, devicePref, accountPref, touchFirst, gamepad });

  useEffect(() => applyProfileToDocument(profile, win.document), [profile, win]);

  // On-screen keyboard: keep dialogs and the focused field above it (tablet profile only,
  // so the desktop layout never changes).
  useEffect(() => (profile === 'tablet' ? installKeyboardWatcher(win) : undefined), [profile, win]);

  // Touch-first can change (Windows 2-in-1 detached, Android desktop mode).
  useEffect(() => {
    const queries = ['(pointer: coarse)', '(hover: none)'].map((q) => win.matchMedia?.(q)).filter(Boolean);
    const onChange = () => setTouchFirst(detectTouchFirst(win));
    queries.forEach((m) => m.addEventListener?.('change', onChange));
    return () => queries.forEach((m) => m.removeEventListener?.('change', onChange));
  }, [win]);

  // Controllers: the browser exposes a pad after its first button press.
  useEffect(() => {
    const onPad = () => {
      setGamepad(detectGamepad(win));
      setGamepadName(firstPadName(win));
    };
    win.addEventListener('gamepadconnected', onPad);
    win.addEventListener('gamepaddisconnected', onPad);
    return () => {
      win.removeEventListener('gamepadconnected', onPad);
      win.removeEventListener('gamepaddisconnected', onPad);
    };
  }, [win]);

  // Focus styling follows the last input method; other tabs' settings sync in.
  useEffect(() => {
    // Capture phase, so the modality is set before the target's own handlers run.
    const onPointer = (e) => setInputModality(modalityForPointer(e.pointerType), win.document);
    const onKey = () => setInputModality('keyboard', win.document);
    const onStorage = (e) => {
      if (e.key === STORAGE_KEYS.deviceProfile) setDevicePrefState(readDevicePref(win));
      if (e.key === STORAGE_KEYS.controllerNav) setControllerNavState(readControllerNav(win));
    };
    win.addEventListener('pointerdown', onPointer, { passive: true, capture: true });
    win.addEventListener('keydown', onKey);
    win.addEventListener('storage', onStorage);
    return () => {
      win.removeEventListener('pointerdown', onPointer, { capture: true });
      win.removeEventListener('keydown', onKey);
      win.removeEventListener('storage', onStorage);
    };
  }, [win]);

  // Latest app handlers for the navigator without restarting it.
  const handlers = useRef({});
  handlers.current = {
    openSession: () => {
      const live = sessions[0];
      if (live) openSession(live.id);
      return Boolean(live);
    },
    focusQuickBar: () => {
      const first = win.document.querySelector('.quickbar button, .quickbar a[href]');
      first?.focus();
      return Boolean(first);
    },
  };

  const navOn = serverMode !== 'off' && controllerNav && gamepad;
  useEffect(() => {
    if (!navOn) return undefined;
    const act = createDomActions(win, {
      openSession: () => handlers.current.openSession(),
      focusQuickBar: () => handlers.current.focusQuickBar(),
    });
    const nav = createGamepadNavigator({
      win,
      onAction: (a) => {
        setInputModality('gamepad', win.document);
        act(a);
      },
      // Regions marked data-gamepad-passthrough (e.g. a future embedded player) keep the pad.
      isEnabled: () => !win.document.activeElement?.closest?.('[data-gamepad-passthrough]'),
    });
    nav.start();
    return () => nav.stop();
  }, [navOn, win]);

  const setDevicePref = useCallback(
    (value) => {
      writeDevicePref(value, win);
      setDevicePrefState(readDevicePref(win));
    },
    [win],
  );
  const setControllerNav = useCallback(
    (enabled) => {
      writeControllerNav(enabled, win);
      setControllerNavState(readControllerNav(win));
    },
    [win],
  );
  const setAccountPref = useCallback(
    async (uiProfile) => {
      await api.put('/api/me/preferences', { uiProfile });
      await refreshMe();
    },
    [api, refreshMe],
  );

  const value = useMemo(
    () => ({
      active: true,
      profile,
      source,
      serverMode,
      devicePref,
      accountPref,
      touchFirst,
      gamepad,
      gamepadName,
      controllerNav: serverMode !== 'off' && controllerNav,
      hostTouchHelpers,
      setDevicePref,
      setAccountPref,
      setControllerNav,
    }),
    [profile, source, serverMode, devicePref, accountPref, touchFirst, gamepad, gamepadName, controllerNav, hostTouchHelpers, setDevicePref, setAccountPref, setControllerNav],
  );
  return <UiProfileCtx.Provider value={value}>{children}</UiProfileCtx.Provider>;
}

/** `{ clientProfile }` for session-start requests, {} outside the provider. */
export function clientProfileBody(ui) {
  return ui?.active ? { clientProfile: ui.profile } : {};
}

export function useUiProfile() {
  return useContext(UiProfileCtx) ?? FALLBACK;
}

/** Test helper. */
export function TestUiProfileProvider({ value, children }) {
  return <UiProfileCtx.Provider value={{ ...FALLBACK, ...value }}>{children}</UiProfileCtx.Provider>;
}
