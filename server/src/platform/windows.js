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
 * On-demand keyboard (agent 1.2+, same HOST_TOUCH_HELPERS switch): the player
 * can open or hide the touch keyboard or the On-Screen Keyboard on the PC from
 * the session dialog, for a tablet without a keyboard.
 */
import { unavailable } from '../lib/errors.js';
import { CAP_HOST_KEYBOARD, CAP_INPUT_PROFILE, reportedCapabilities } from './constants.js';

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

  supportsHostKeyboard(health) {
    if (!this.config.HOST_TOUCH_HELPERS || this.config.TABLET_HANDHELD_MODE === 'off') return false;
    return this.capabilities(health).includes(CAP_HOST_KEYBOARD);
  }

  /** Only send inputProfile when helpers are enabled and the client reported a profile. */
  prepareFields({ inputProfile } = {}) {
    if (!this.config.HOST_TOUCH_HELPERS || this.config.TABLET_HANDHELD_MODE === 'off') return {};
    return inputProfile ? { inputProfile } : {};
  }
}
