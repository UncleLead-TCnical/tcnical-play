/**
 * Which Devices Profile entry belongs to the browser in use. Kept in this
 * browser only, so a tablet and a desktop on one account each have their own.
 * Session starts send it as `deviceProfileId` (HDR/SDR colour profile and the
 * preferred virtual display mode, docs/HDR_COLOR_PROFILES.md).
 */
export const thisDeviceKey = (user) => `tcnical.thisDevice.${user?.id}`;

export function readThisDevice(user) {
  try {
    return Number(globalThis.localStorage?.getItem(thisDeviceKey(user))) || null;
  } catch {
    return null; // storage blocked (private mode)
  }
}

export function writeThisDevice(user, id) {
  try {
    globalThis.localStorage?.setItem(thisDeviceKey(user), String(id));
  } catch {
    /* storage blocked: the choice lasts until the page closes */
  }
}

/** `{ deviceProfileId }` for session-start requests, {} when none is chosen. */
export function deviceProfileBody(user) {
  const id = readThisDevice(user);
  return id ? { deviceProfileId: id } : {};
}
