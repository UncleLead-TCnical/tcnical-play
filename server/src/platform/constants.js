/** Shared by the host platform implementations (no imports, so no cycles). */
export const HOST_OS = ['windows', 'linux'];
export const INPUT_PROFILES = ['standard', 'tablet'];

/** Capability a host agent reports in GET /health when it can apply input profiles. */
export const CAP_INPUT_PROFILE = 'input-profile';

/** Capability of agents (1.2+) that can open a keyboard on the player's desktop: POST /session/keyboard. */
export const CAP_HOST_KEYBOARD = 'host-keyboard';

/** Keyboards POST /session/keyboard can toggle: Windows touch keyboard (TabTip) or the classic On-Screen Keyboard. */
export const HOST_KEYBOARDS = ['touch', 'osk'];

/** Capabilities from a stored or live health payload. */
export function reportedCapabilities(health) {
  const caps = health?.capabilities;
  return Array.isArray(caps) ? caps.filter((c) => typeof c === 'string') : [];
}
