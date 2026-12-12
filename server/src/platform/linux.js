/**
 * Linux desktop hosts: NOT IMPLEMENTED YET. This stub fixes the contract so
 * Linux support can be added without touching the session engine.
 *
 * What a Linux implementation needs (docs/TABLET_HANDHELD.md, "Linux later"):
 *   - a host agent speaking the same signed API as agent/agent.ps1
 *     (/health, /session/prepare, /session/teardown, /sunshine/*, /power/*),
 *     e.g. a systemd service; Sunshine already runs on Linux.
 *   - player accounts: useradd + autologin via the display manager
 *     (GDM AutomaticLogin / SDDM Autologin) instead of Winlogon.
 *   - input profile "tablet": enable the on-screen keyboard for the player
 *     (GNOME: org.gnome.desktop.a11y.applications screen-keyboard-enabled;
 *      KDE Plasma: Maliit / KWin virtual keyboard), report the
 *     'input-profile' capability in /health.
 *   - controllers: Sunshine's uinput gamepads; the user must be in the
 *     `input` group or have a udev rule for /dev/uinput.
 * Until then PCs marked host_os = 'linux' are listed but cannot start sessions.
 */
import { unavailable } from '../lib/errors.js';
import { CAP_INPUT_PROFILE, reportedCapabilities } from './constants.js';

export class LinuxHostPlatform {
  constructor({ config }) {
    this.config = config;
    this.id = 'linux';
    this.label = 'Linux desktop (not supported yet)';
    this.sessionsSupported = false;
  }

  assertSessionsSupported(pc) {
    throw unavailable('HOST_OS_UNSUPPORTED', `${pc?.name ?? 'This PC'} is a Linux host; sessions on Linux hosts are not supported yet.`);
  }

  capabilities(health) {
    return reportedCapabilities(health);
  }

  supportsInputProfile(health) {
    return this.capabilities(health).includes(CAP_INPUT_PROFILE);
  }

  /** No OS tablet mode on Linux desktops yet (GNOME/KDE have no direct equivalent). */
  supportsTabletMode() {
    return false;
  }

  coopStatus() {
    return { supported: false, reason: 'HOST_UNSUPPORTED', maxClients: 1, viewOnly: false };
  }

  prepareFields() {
    return {};
  }
}
