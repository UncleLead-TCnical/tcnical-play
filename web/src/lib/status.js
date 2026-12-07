/**
 * Labels and colours for statuses coming from the API.
 */

/** PC status (server/src/services/pcs.js deriveStatus) plus the transient "waking" from the Power module. */
export const PC_STATUS = Object.freeze({
  available: { label: 'Available', color: 'green' },
  in_session: { label: 'In session', color: 'violet', pulse: true },
  booked: { label: 'Booked soon', color: 'amber' },
  sleeping: { label: 'Sleeping', color: 'blue' },
  waking: { label: 'Waking up', color: 'cyan', pulse: true },
  offline: { label: 'Offline', color: 'red' },
  disabled: { label: 'Disabled', color: 'gray' },
});

export function pcStatus(status) {
  return PC_STATUS[status] ?? { label: String(status ?? 'Unknown'), color: 'gray' };
}

export const SESSION_STATUS = Object.freeze({
  provisioning: { label: 'Setting up', color: 'cyan', pulse: true },
  active: { label: 'Live', color: 'green', pulse: true },
  ending: { label: 'Ending', color: 'amber', pulse: true },
  ended: { label: 'Ended', color: 'gray' },
  failed: { label: 'Failed', color: 'red' },
});

export function sessionStatus(status) {
  return SESSION_STATUS[status] ?? { label: String(status ?? 'Unknown'), color: 'gray' };
}

export const BOOKING_STATUS = Object.freeze({
  scheduled: { label: 'Scheduled', color: 'blue' },
  active: { label: 'Playing', color: 'green' },
  completed: { label: 'Completed', color: 'gray' },
  cancelled: { label: 'Cancelled', color: 'gray' },
  no_show: { label: 'No-show', color: 'amber' },
});

export function bookingStatus(status) {
  return BOOKING_STATUS[status] ?? { label: String(status ?? 'Unknown'), color: 'gray' };
}

export const USER_STATUS = Object.freeze({
  approved: { label: 'Approved', color: 'green' },
  pending: { label: 'Pending', color: 'amber' },
  disabled: { label: 'Disabled', color: 'gray' },
});

export const END_REASONS = Object.freeze({
  user_disconnect: 'Disconnected by the player',
  expired: 'Booking time ended',
  admin_revoke: 'Ended by an admin',
  quota: 'Playtime limit reached',
  pc_offline: 'The PC went offline',
  error: 'Ended after an error',
  provision_failed: 'Setup failed',
});

/** Server provisioning steps (session_progress.step) in display order. */
export const PROVISION_STEPS = Object.freeze([
  { step: 'waking', label: 'Waking the PC' },
  { step: 'vpn', label: 'Creating your private VPN tunnel' },
  { step: 'account', label: 'Preparing your Windows account' },
  { step: 'ready', label: 'Ready to connect' },
]);

/** Plugin module state from GET /api/admin/plugins. */
export function moduleState(p) {
  if (p.active) return { label: 'Active', color: 'green' };
  if (p.state === 'failed') return { label: 'Failed', color: 'red' };
  if (p.state === 'disabled') return { label: 'Disabled', color: 'gray' };
  return { label: p.state ?? 'Inactive', color: 'amber' };
}
