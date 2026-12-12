/**
 * What this website can do to switch the user's WireGuard tunnel on or off.
 *
 * Browsers have no VPN API, so a web page can never switch a tunnel silently.
 * Per platform:
 *  - iOS / iPadOS: a page may open a Shortcuts URL (shortcuts://run-shortcut).
 *    After a one-time setup of two shortcuts using the built-in "Set VPN"
 *    action (Connect / Disconnect, pick the tcnical tunnel), one tap on the
 *    site switches the tunnel. Safari asks before opening Shortcuts and may
 *    refuse to navigate without a fresh tap, so a button always stays visible.
 *  - Android: the WireGuard app's remote-control intents (SET_TUNNEL_UP/DOWN)
 *    are broadcasts that only installed apps holding its CONTROL_TUNNELS
 *    permission can send; a browser cannot. The site can only open the app
 *    (intent: URL, falling back to its Play Store page) for a one-tap switch.
 *  - Windows, macOS, Linux: no link into the WireGuard client; instructions.
 */
export const WIREGUARD_ANDROID_PACKAGE = 'com.wireguard.android';
export const WIREGUARD_PLAY_URL = 'https://play.google.com/store/apps/details?id=com.wireguard.android';
export const WIREGUARD_APP_STORE_URL = 'https://apps.apple.com/app/wireguard/id1441195209';
export const WIREGUARD_DOWNLOAD_URL = 'https://www.wireguard.com/install/';

const SHORTCUT_PREFS_KEY = 'tcnical.vpnShortcuts';
export const DEFAULT_SHORTCUTS = { enabled: false, on: 'tcnical VPN On', off: 'tcnical VPN Off' };

/** 'ios' | 'android' | 'windows' | 'macos' | 'linux' | 'other' */
export function detectPlatform(nav = globalThis.navigator) {
  const ua = String(nav?.userAgent ?? '');
  if (/android/i.test(ua)) return 'android';
  if (/iPhone|iPad|iPod/.test(ua)) return 'ios';
  // iPadOS 13+ reports a Mac user agent; a Mac has no multi-touch screen.
  if (/Macintosh/.test(ua) && Number(nav?.maxTouchPoints ?? 0) > 1) return 'ios';
  if (/Windows/.test(ua)) return 'windows';
  if (/Macintosh|Mac OS X/.test(ua)) return 'macos';
  if (/Linux|CrOS|X11/.test(ua)) return 'linux';
  return 'other';
}

function storageOrNull(storage) {
  try {
    return storage ?? globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadShortcutPrefs(storage) {
  const s = storageOrNull(storage);
  try {
    const raw = s?.getItem(SHORTCUT_PREFS_KEY);
    const v = raw ? JSON.parse(raw) : {};
    return {
      enabled: Boolean(v.enabled),
      on: typeof v.on === 'string' && v.on.trim() ? v.on.trim() : DEFAULT_SHORTCUTS.on,
      off: typeof v.off === 'string' && v.off.trim() ? v.off.trim() : DEFAULT_SHORTCUTS.off,
    };
  } catch {
    return { ...DEFAULT_SHORTCUTS };
  }
}

export function saveShortcutPrefs(prefs, storage) {
  const s = storageOrNull(storage);
  try {
    s?.setItem(SHORTCUT_PREFS_KEY, JSON.stringify({ enabled: Boolean(prefs.enabled), on: prefs.on, off: prefs.off }));
  } catch {
    /* private mode: keep it for this page only */
  }
}

export function shortcutUrl(name) {
  return `shortcuts://run-shortcut?name=${encodeURIComponent(name)}`;
}

/** Chrome on Android: open the WireGuard app, else its Play Store page. */
export function androidOpenAppUrl() {
  return `intent://#Intent;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;package=${WIREGUARD_ANDROID_PACKAGE};S.browser_fallback_url=${encodeURIComponent(WIREGUARD_PLAY_URL)};end`;
}

const MANUAL = {
  on: {
    ios: 'Open the WireGuard app (or Settings > VPN) and switch the tcnical tunnel on.',
    android: 'Open the WireGuard app and tap the switch next to your tcnical tunnel.',
    windows: 'In the WireGuard window, select your tcnical tunnel and click Activate.',
    macos: 'Click the WireGuard icon in the menu bar and tick your tcnical tunnel.',
    linux: 'Run: sudo wg-quick up <tunnel name>',
    other: 'Switch your tcnical tunnel on in the WireGuard app.',
  },
  off: {
    ios: 'Open the WireGuard app (or Settings > VPN) and switch the tcnical tunnel off.',
    android: 'Open the WireGuard app and tap the switch next to your tcnical tunnel to turn it off.',
    windows: 'In the WireGuard window, select your tcnical tunnel and click Deactivate.',
    macos: 'Click the WireGuard icon in the menu bar and untick your tcnical tunnel.',
    linux: 'Run: sudo wg-quick down <tunnel name>',
    other: 'Switch your tcnical tunnel off in the WireGuard app.',
  },
};

/**
 * How to switch the tunnel `direction` ('on' | 'off') on `platform`.
 * mode: 'automatic' (one tap runs it), 'open-app' (one tap opens WireGuard,
 * one more tap in the app) or 'manual' (instructions only).
 */
export function vpnToggle(platform, direction, prefs = DEFAULT_SHORTCUTS) {
  const verb = direction === 'on' ? 'on' : 'off';
  const steps = MANUAL[verb][platform] ?? MANUAL[verb].other;
  if (platform === 'ios' && prefs?.enabled) {
    return { mode: 'automatic', href: shortcutUrl(verb === 'on' ? prefs.on : prefs.off), label: `Turn VPN ${verb}`, steps };
  }
  if (platform === 'android') {
    return { mode: 'open-app', href: androidOpenAppUrl(), label: 'Open WireGuard', steps };
  }
  return { mode: 'manual', href: null, label: null, steps };
}

/** Navigate to the toggle's link. Returns false when there is nothing to open. */
export function runVpnToggle(toggle, win = globalThis.window) {
  if (!toggle?.href || !win?.location) return false;
  try {
    win.location.href = toggle.href;
    return true;
  } catch {
    return false;
  }
}
