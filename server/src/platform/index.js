/**
 * Host platform layer: everything that depends on the gaming PC's operating
 * system goes through a HostPlatform, chosen by `pcs.host_os`.
 *
 *   windows  -> WindowsHostPlatform (agent/agent.ps1 over the signed agent API)
 *   linux    -> LinuxHostPlatform   (stub: documents the contract, refuses sessions)
 *
 * HostPlatform contract (every implementation provides all members):
 *
 *   id                                  'windows' | 'linux'
 *   label                               human name for the admin console
 *   sessionsSupported                   boolean; false -> start() refuses with HOST_OS_UNSUPPORTED
 *   assertSessionsSupported(pc)         throws an AppError when sessions cannot run on this host
 *   capabilities(health)                string[] the host reported (from GET /health), [] if unknown
 *   supportsInputProfile(health)        boolean: host can apply tablet/handheld helpers
 *   supportsTabletMode(health)          boolean: host can force the OS tablet mode
 *   prepareFields({ inputProfile, tabletMode, displayModes, colorProfile, health })
 *                                       extra body fields for the session-prepare call;
 *                                       {} when nothing should be sent (keeps old agents' payload)
 *
 * Adding Linux desktop hosts later means implementing linux.js against the
 * same contract (and a Linux agent); nothing else in the session engine changes.
 */
import { WindowsHostPlatform } from './windows.js';
import { LinuxHostPlatform } from './linux.js';
import { INPUT_PROFILES } from './constants.js';

export {
  CAP_CLIENT_PERMISSIONS,
  CAP_COLOR_PROFILE,
  CAP_COOP,
  CAP_INPUT_PROFILE,
  CAP_TABLET_MODE,
  CAP_VIRTUAL_DISPLAY,
  HOST_OS,
  INPUT_PROFILES,
  reportedCapabilities,
} from './constants.js';

/** One platform instance per OS, sharing the loaded config. */
export function createPlatforms(config) {
  return {
    windows: new WindowsHostPlatform({ config }),
    linux: new LinuxHostPlatform({ config }),
  };
}

/** Platform for a PC row (unknown or missing host_os -> windows, the only OS before migration 003). */
export function hostPlatformFor(platforms, pc) {
  return platforms[pc?.host_os] ?? platforms.windows;
}

/** Normalizes the client profile sent by the web app; anything else -> null (not reported). */
/**
 * Co-op readiness of a PC from its last heartbeat:
 * { supported, reason, maxClients, viewOnly } (see platform coopStatus()).
 */
export function coopHostStatus(platforms, pc) {
  if (!pc) return { supported: false, reason: 'HOST_UNSUPPORTED', maxClients: 1, viewOnly: false };
  let health = null;
  try {
    health = pc.last_heartbeat ? JSON.parse(pc.last_heartbeat) : null;
  } catch {
    health = null;
  }
  return hostPlatformFor(platforms, pc).coopStatus(health);
}

export function normalizeInputProfile(value) {
  return INPUT_PROFILES.includes(value) ? value : null;
}
