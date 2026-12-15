/** Shared by the host platform implementations (no imports, so no cycles). */
export const HOST_OS = ['windows', 'linux'];
export const INPUT_PROFILES = ['standard', 'tablet'];

/** Capability a host agent reports in GET /health when it can apply input profiles. */
export const CAP_INPUT_PROFILE = 'input-profile';

/** Capability a Windows agent (1.2+) reports when it can force tablet mode. */
export const CAP_TABLET_MODE = 'tablet-mode';
/** Agent 1.3: reports sunshine.maxClients and unpairs a single client (co-op). */
export const CAP_COOP = 'coop';
/** Agent 1.5 with the virtual display driver installed (docs/VIRTUAL_DISPLAY.md). */
export const CAP_VIRTUAL_DISPLAY = 'virtual-display';
/** Agent 1.6: reports display.hdrCapable and checks a session's HDR/SDR colour profile (docs/HDR_COLOR_PROFILES.md). */
export const CAP_COLOR_PROFILE = 'color-profile';
/** A host whose Sunshine can restrict a client's input (view-only co-op). No agent reports it yet. */
export const CAP_CLIENT_PERMISSIONS = 'sunshine-client-permissions';

/** Capabilities from a stored or live health payload. */
export function reportedCapabilities(health) {
  const caps = health?.capabilities;
  return Array.isArray(caps) ? caps.filter((c) => typeof c === 'string') : [];
}
