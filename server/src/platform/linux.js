/**
 * Linux desktop hosts (Bazzite / SteamOS-like Game Mode, and other distros with the
 * same agent): the Linux host agent (tcnical-agent-linux, 1.6.0-linux.1), a Python agent with
 * the same signed API as agent/agent.ps1. Session work goes through adapters/agent.js;
 * this class only adds the platform-specific decisions, the same way windows.js does.
 *
 * What the Linux agent does (and does not) do, reported through GET /health:
 *   - player accounts: one Linux account per website user (create-user), made the
 *     autologin user on prepare (switch-session), ended on teardown (end-session).
 *     Root work runs through a single helper with fixed subcommands.
 *   - pairing, unpairing, close-app and power: same contract as Windows.
 *   - capabilities: "coop" only. No input profile (tablet/handheld helpers), no OS
 *     tablet mode, no virtual display, no colour profile. Those fields are never sent
 *     to a Linux host, so the payload stays what the agent understands.
 */
import { unavailable } from '../lib/errors.js';
import { CAP_COLOR_PROFILE, CAP_COOP, CAP_INPUT_PROFILE, CAP_TABLET_MODE, reportedCapabilities } from './constants.js';

export class LinuxHostPlatform {
  constructor({ config }) {
    this.config = config;
    this.id = 'linux';
    this.label = 'Linux';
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
   * Same rule as Windows: co-op needs the agent's single-client unpair (CAP_COOP) and
   * Sunshine "Maximum Connected Clients" (channels) of 2+, which the agent reports in
   * sunshine.maxClients. Sunshine has no per-client input permissions, so view-only
   * stays off on Linux.
   */
  coopStatus(health) {
    const caps = this.capabilities(health);
    const maxClients = Math.max(1, Number(health?.sunshine?.maxClients ?? 1) || 1);
    if (!caps.includes(CAP_COOP)) return { supported: false, reason: 'AGENT_TOO_OLD', maxClients, viewOnly: false };
    return { supported: true, reason: null, maxClients, viewOnly: false };
  }

  /**
   * Only what this agent understands. The colour profile goes out only when the agent
   * reports CAP_COLOR_PROFILE (it does not today), so a session never sends a field the
   * host would ignore. Input profile, tablet mode and virtual display are never sent.
   */
  prepareFields({ colorProfile, health } = {}) {
    if (colorProfile && this.capabilities(health).includes(CAP_COLOR_PROFILE)) return { colorProfile };
    return {};
  }
}
