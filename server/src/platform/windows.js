/**
 * Windows hosts: agent/agent.ps1 (scheduled task \tcnical\TcnicalAgent) plus
 * Sunshine. Session work goes through adapters/agent.js; this class only adds
 * the platform-specific decisions.
 *
 * Tablet/handheld helpers (HOST_TOUCH_HELPERS=true): when a session starts
 * from a tablet the prepare call carries `inputProfile: "tablet"` and the
 * agent turns on the touch keyboard auto-invoke and taskbar keyboard button
 * for the player's account (HKU\<SID>\Software\Microsoft\TabletTip\1.7).
 * "standard" removes those values again. Agents older than 1.1 ignore the
 * field, so the call is safe either way; capabilities() tells the admin
 * console whether the PC actually supports it.
 *
 * Forced tablet mode (same switch, user preference force_tablet_mode): the
 * prepare call carries `tabletMode: true` and agent 1.2+ turns on Windows 10
 * tablet mode, or on Windows 11 the slate posture plus touch settings, and
 * restores them at teardown. Older agents ignore the field.
 *
 * Virtual display (VIRTUAL_DISPLAY=true, docs/VIRTUAL_DISPLAY.md): the prepare
 * call carries `virtualDisplay: { modes }` with the sizes from the player's
 * Devices Profile, and agent 1.5+ turns on an HDR capable virtual monitor that
 * offers them. Older agents and PCs without the driver ignore it.
 *
 * Colour profile (docs/HDR_COLOR_PROFILES.md): `colorProfile: { mode,
 * effective, reason, hdrPeakNits?, sdrWhiteNits? }` goes only to an agent that
 * reports CAP_COLOR_PROFILE (1.6+), so older agents keep their payload.
 */
import { unavailable } from '../lib/errors.js';
import { CAP_CLIENT_PERMISSIONS, CAP_COLOR_PROFILE, CAP_COOP, CAP_INPUT_PROFILE, CAP_TABLET_MODE, reportedCapabilities } from './constants.js';

export class WindowsHostPlatform {
  constructor({ config }) {
    this.config = config;
    this.id = 'windows';
    this.label = 'Windows';
    this.sessionsSupported = true;
  }

  assertSessionsSupported(pc) {
    if (!pc) throw unavailable('PC_MISSING', 'PC not found.');
  }

  capabilities(health) {
    return reportedCapabilities(health);
  }

  supportsInputProfile(health) {
    return this.capabilities(health).includes(CAP_INPUT_PROFILE);
  }

  supportsTabletMode(health) {
    return this.capabilities(health).includes(CAP_TABLET_MODE);
  }

  /**
   * Co-op needs agent 1.3 (single-client unpair) and Sunshine "Maximum Connected
   * Clients" (channels) of 2+, which the agent reads from sunshine.conf. Sunshine has
   * no per-client input permissions, so view-only is available only on a host that
   * reports CAP_CLIENT_PERMISSIONS (none today).
   */
  coopStatus(health) {
    const caps = this.capabilities(health);
    const maxClients = Math.max(1, Number(health?.sunshine?.maxClients ?? 1) || 1);
    if (!caps.includes(CAP_COOP)) return { supported: false, reason: 'AGENT_TOO_OLD', maxClients, viewOnly: false };
    return { supported: true, reason: null, maxClients, viewOnly: caps.includes(CAP_CLIENT_PERMISSIONS) };
  }

  /**
   * Only send helper fields when host helpers are enabled: inputProfile when the
   * client reported one, tabletMode only when it is forced (never `false`, so
   * the payload of a normal session stays what older agents expect).
   * virtualDisplay has its own switch.
   */
  prepareFields({ inputProfile, tabletMode, displayModes, colorProfile, health } = {}) {
    const display = {
      ...(this.config.VIRTUAL_DISPLAY ? { virtualDisplay: { modes: displayModes ?? [] } } : {}),
      ...(colorProfile && this.capabilities(health).includes(CAP_COLOR_PROFILE) ? { colorProfile } : {}),
    };
    if (!this.config.HOST_TOUCH_HELPERS || this.config.TABLET_HANDHELD_MODE === 'off') return display;
    return { ...(inputProfile ? { inputProfile } : {}), ...(tabletMode ? { tabletMode: true } : {}), ...display };
  }
}
