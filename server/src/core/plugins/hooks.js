/**
 * The hook catalogue: every lifecycle point a plugin can attach to.
 *
 * Two kinds of hooks exist:
 *
 *  - NOTIFY hooks ("on*"): fired after something happened. Every enabled
 *    plugin that implements the hook runs, concurrently, each with its own
 *    timeout. A plugin that throws or times out is logged and audited but
 *    never breaks the core flow or other plugins.
 *
 *  - GUARD hooks ("before*"): fired before the core commits an action. They
 *    run one plugin at a time in dependency/priority order. A plugin blocks
 *    the action by throwing `HookVetoError` (or calling `ctx.veto()`); the
 *    message is shown to the user. Any other error in a guard is treated as
 *    a failure of that plugin only and does NOT block the action (fail-open),
 *    unless the plugin declares `guardFailureMode: 'closed'`.
 *
 * Payload shapes are documented below with JSDoc so editors can autocomplete
 * them inside plugin code.
 */

/**
 * @typedef {object} PcSnapshot
 * @property {number} id
 * @property {string} slug
 * @property {string} name
 * @property {string} ipAddress        static address in 10.10.50.10-.99
 * @property {string} macAddress       AA:BB:CC:DD:EE:FF
 * @property {boolean} enabled
 * @property {'unknown'|'online'|'sleeping'|'offline'} powerState
 * @property {'available'|'booked'|'in_session'|'sleeping'|'offline'|'disabled'} status
 */

/**
 * @typedef {object} UserSnapshot
 * @property {number} id
 * @property {string} email
 * @property {string} name
 * @property {'admin'|'member'} role
 * @property {'pending'|'approved'|'disabled'} status
 * @property {string|null} windowsDisplayName
 */

/**
 * @typedef {object} BookingSnapshot
 * @property {number} id
 * @property {number} userId
 * @property {number} pcId
 * @property {number} startsAt   unix ms
 * @property {number} endsAt     unix ms
 * @property {'scheduled'|'active'|'completed'|'cancelled'|'expired'|'no_show'} status
 * @property {'scheduled'|'instant'|'admin'} source
 */

/**
 * @typedef {object} SessionSnapshot
 * @property {number} id
 * @property {number} bookingId
 * @property {number} userId
 * @property {number} pcId
 * @property {'provisioning'|'active'|'ending'|'ended'|'failed'} status
 * @property {number|null} startedAt
 * @property {number} endsAt
 * @property {number|null} endedAt
 * @property {string|null} endReason
 * @property {string|null} wgPeerIp   10.10.50.100-.250
 */

export const HookKind = Object.freeze({ NOTIFY: 'notify', GUARD: 'guard' });

/**
 * name -> { kind, description, payload }
 * `payload` is informational (used by docs and the admin "Plugins" tab).
 */
export const HOOKS = Object.freeze({
  // ---- Registry lifecycle ------------------------------------------------
  onRegister: {
    kind: HookKind.NOTIFY,
    description:
      'Called once per plugin after its config is parsed and its migrations ran. Register services, warm caches, validate external dependencies.',
    payload: '{ }',
  },
  onShutdown: {
    kind: HookKind.NOTIFY,
    description: 'Called once when the server stops (SIGTERM/SIGINT). Flush buffers, close sockets.',
    payload: '{ signal: string }',
  },

  // ---- Users ---------------------------------------------------------------
  onUserApproved: {
    kind: HookKind.NOTIFY,
    description: 'An admin approved a pending account, or an allowlisted account signed in for the first time.',
    payload: '{ user: UserSnapshot, approvedBy: number|null }',
  },

  // ---- Bookings ------------------------------------------------------------
  beforeBookingCreate: {
    kind: HookKind.GUARD,
    description: 'Veto a booking before it is written (quota, maintenance windows, parental rules).',
    payload: '{ user: UserSnapshot, pc: PcSnapshot, startsAt: number, endsAt: number, source: string }',
  },
  onBookingCreated: {
    kind: HookKind.NOTIFY,
    description: 'A booking was stored.',
    payload: '{ booking: BookingSnapshot, user: UserSnapshot, pc: PcSnapshot }',
  },
  onBookingCancelled: {
    kind: HookKind.NOTIFY,
    description: 'A booking was cancelled by its owner or an admin, or marked no-show.',
    payload: '{ booking: BookingSnapshot, cancelledBy: number|null, reason: string }',
  },
  onBookingUpcoming: {
    kind: HookKind.NOTIFY,
    description:
      'Fired once per booking when it is `leadMinutes` away from starting (lead time = max lead requested by any plugin; WoL uses it to wake the PC early).',
    payload: '{ booking: BookingSnapshot, pc: PcSnapshot, minutesUntilStart: number }',
  },

  // ---- Sessions ------------------------------------------------------------
  beforeSessionStart: {
    kind: HookKind.GUARD,
    description: 'Veto a session right before network access is provisioned (e.g. quota exhausted today).',
    payload: '{ user: UserSnapshot, pc: PcSnapshot, booking: BookingSnapshot }',
  },
  onSessionStart: {
    kind: HookKind.NOTIFY,
    description:
      'A session moved to `active`: WireGuard peer exists, OPNsense alias allows the peer to reach its PC, agent prepared the Windows account.',
    payload: '{ session: SessionSnapshot, user: UserSnapshot, pc: PcSnapshot, booking: BookingSnapshot }',
  },
  beforeSessionExtend: {
    kind: HookKind.GUARD,
    description: 'Veto adding time to a live session (e.g. not enough playtime left). `endsAt` is the wanted new end.',
    payload: '{ session: SessionSnapshot, user: UserSnapshot, pc: PcSnapshot, endsAt: number }',
  },
  onSessionExtended: {
    kind: HookKind.NOTIFY,
    description: 'Time was added to a live session. `session.endsAt` is the new end.',
    payload: '{ session: SessionSnapshot, previousEndsAt: number }',
  },
  onSessionWarning: {
    kind: HookKind.NOTIFY,
    description: 'Fired for each SESSION_WARNING_MINUTES threshold (default 10, 5, 1 minutes left).',
    payload: '{ session: SessionSnapshot, user: UserSnapshot, pc: PcSnapshot, minutesLeft: number }',
  },
  onSessionExpire: {
    kind: HookKind.NOTIFY,
    description:
      'The session reached its end time (or a plugin such as Playtime/Quota cut it short). Fired BEFORE revocation starts; onSessionEnd follows.',
    payload: '{ session: SessionSnapshot, user: UserSnapshot, pc: PcSnapshot, reason: "expired"|"quota" }',
  },
  onSessionEnd: {
    kind: HookKind.NOTIFY,
    description:
      'Revocation finished for any reason (user disconnect, expiry, admin revoke, quota, error). WireGuard peer and Sunshine client are gone.',
    payload:
      '{ session: SessionSnapshot, user: UserSnapshot, pc: PcSnapshot, reason: string, durationSeconds: number, revocation: { wireguard: boolean, firewall: boolean, sunshine: boolean, agent: boolean } }',
  },

  // ---- PCs -----------------------------------------------------------------
  onPcStatusChange: {
    kind: HookKind.NOTIFY,
    description: 'Derived PC status or power state changed (heartbeat, WoL, shutdown, booking state).',
    payload: '{ pc: PcSnapshot, previous: { status: string, powerState: string }, cause: string }',
  },
  onPcAdded: {
    kind: HookKind.NOTIFY,
    description: 'An admin added a PC to the fleet.',
    payload: '{ pc: PcSnapshot, addedBy: number }',
  },
  onPcRemoved: {
    kind: HookKind.NOTIFY,
    description: 'An admin removed a PC. Clean up plugin rows referencing it (FKs cascade for plugin tables that declare them).',
    payload: '{ pc: PcSnapshot, removedBy: number }',
  },
});

export const HOOK_NAMES = Object.freeze(Object.keys(HOOKS));

export function isGuardHook(name) {
  return HOOKS[name]?.kind === HookKind.GUARD;
}

export function isKnownHook(name) {
  return Object.prototype.hasOwnProperty.call(HOOKS, name);
}

/**
 * Thrown by a guard hook to block an action. `message` is user-facing,
 * `code` is machine-readable and returned in API error bodies.
 */
export class HookVetoError extends Error {
  /**
   * @param {string} message user-facing explanation
   * @param {object} [opts]
   * @param {string} [opts.code]
   * @param {object} [opts.details]
   */
  constructor(message, { code = 'PLUGIN_VETO', details } = {}) {
    super(message);
    this.name = 'HookVetoError';
    this.code = code;
    this.details = details;
    this.statusCode = 409;
    /** @type {string|undefined} set by the registry */
    this.pluginId = undefined;
  }
}

export class HookTimeoutError extends Error {
  constructor(pluginId, hook, timeoutMs) {
    super(`Plugin "${pluginId}" hook ${hook} timed out after ${timeoutMs} ms`);
    this.name = 'HookTimeoutError';
    this.pluginId = pluginId;
    this.hook = hook;
  }
}
