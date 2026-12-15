/**
 * Devices Profile module (id: device-profiles).
 *
 * Each user keeps a list of the devices they stream to, with the screen
 * resolution and refresh rate of each. The web half rates the load of a
 * display and highlights the gaming performance notice (displayLoad.js).
 *
 * Nothing here changes Moonlight, Sunshine, the VPN or a running session. With
 * VIRTUAL_DISPLAY=true the session service reads the saved modes through the
 * `deviceDisplays` service, so the gaming PC's virtual display offers them.
 *
 * Each device also carries an HDR/SDR colour profile (migration 002,
 * docs/HDR_COLOR_PROFILES.md): a mode (auto, hdr, sdr), optional brightness
 * values, and what the browser on that device detected. The session service
 * reads it through `deviceDisplays.colorFor` and resolves it against the PC.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { definePlugin } from '../../core/plugins/definePlugin.js';
import { requireApproved } from '../../auth/plugin.js';
import { conflict, notFound } from '../../lib/errors.js';
import { id as idSchema, parse, z } from '../../lib/validate.js';
import { COLOR_LIMITS, COLOR_MODES, GAMUTS } from '../../lib/colorProfile.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Same numbers as the table's CHECKs and web/src/plugins/device-profiles/displayLoad.js. */
export const LIMITS = Object.freeze({ minSide: 240, maxSide: 15360, minHz: 24, maxHz: 540, maxProfiles: 20 });

const side = z.number().int().min(LIMITS.minSide).max(LIMITS.maxSide);
const nits = (min, max) => z.number().int().min(min).max(max).nullable().optional();
/**
 * Colour fields are optional so an older web page (cached before 1.1.16) can
 * still save a device: on PUT, a field left out keeps its stored value.
 */
const bodySchema = z.object({
  name: z.string().trim().min(1).max(40),
  width: side,
  height: side,
  refreshHz: z
    .number()
    .min(LIMITS.minHz)
    .max(LIMITS.maxHz)
    .transform((v) => Math.round(v * 1000) / 1000),
  colorMode: z.enum(COLOR_MODES).optional(),
  hdrPeakNits: nits(COLOR_LIMITS.minPeakNits, COLOR_LIMITS.maxPeakNits),
  sdrWhiteNits: nits(COLOR_LIMITS.minSdrWhiteNits, COLOR_LIMITS.maxSdrWhiteNits),
  // From Auto-Detect in the browser of that device; null clears it.
  detected: z
    .object({ hdr: z.boolean().nullable(), gamut: z.enum(GAMUTS).nullable() })
    .nullable()
    .optional(),
});

const flag = (v) => (v === null || v === undefined ? null : v === 1);
export const toColor = (r) => ({
  mode: r.color_mode ?? 'auto',
  hdrPeakNits: r.hdr_peak_nits ?? null,
  sdrWhiteNits: r.sdr_white_nits ?? null,
  clientHdr: flag(r.client_hdr),
  clientGamut: r.client_gamut ?? null,
  detectedAt: r.detected_at ?? null,
});
const toDto = (r) => ({ id: r.id, name: r.name, width: r.width, height: r.height, refreshHz: r.refresh_hz, color: toColor(r), updatedAt: r.updated_at });

/** Column values for a body; `row` (on PUT) supplies the ones the body leaves out. */
function colorColumns(b, row, now) {
  const pick = (key, column) => (b[key] !== undefined ? b[key] : row ? row[column] : null);
  const detected = b.detected === undefined ? undefined : b.detected;
  return {
    color_mode: b.colorMode ?? row?.color_mode ?? 'auto',
    hdr_peak_nits: pick('hdrPeakNits', 'hdr_peak_nits'),
    sdr_white_nits: pick('sdrWhiteNits', 'sdr_white_nits'),
    client_hdr: detected === undefined ? row?.client_hdr ?? null : detected === null || detected.hdr === null ? null : detected.hdr ? 1 : 0,
    client_gamut: detected === undefined ? row?.client_gamut ?? null : detected?.gamut ?? null,
    detected_at: detected === undefined ? row?.detected_at ?? null : detected === null ? null : now,
  };
}

export default definePlugin({
  id: 'device-profiles',
  name: 'Devices Profile',
  version: '1.1.0',
  description: 'Saved resolution, refresh rate and HDR/SDR colour profile per device, with a performance notice that highlights demanding displays.',
  priority: 30,
  migrationsDir: path.join(here, 'migrations'),

  hooks: {
    async onRegister(ctx) {
      ctx.services.provide('deviceDisplays', {
        /** Most recently changed first: that one becomes the preferred mode. */
        /** `firstId`: the device chosen for the session goes first (its mode is preferred). */
        modesFor: (userId, firstId = null) =>
          ctx.db
            .prepare(
              'SELECT width, height, refresh_hz AS refreshHz FROM device_profiles_items WHERE user_id = ? ORDER BY (id = ?) DESC, updated_at DESC, id DESC',
            )
            .all(userId, firstId ?? -1),
        /**
         * Colour profile of the device chosen for the session, or of the most
         * recently changed one when none was chosen (or it was deleted since).
         * null when the user has no devices.
         */
        colorFor: (userId, profileId = null) => {
          const row =
            (profileId ? ctx.db.prepare('SELECT * FROM device_profiles_items WHERE id = ? AND user_id = ?').get(profileId, userId) : null) ??
            ctx.db.prepare('SELECT * FROM device_profiles_items WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1').get(userId);
          return row ? { profileId: row.id, name: row.name, ...toColor(row) } : null;
        },
      });
    },
  },

  routes(app, ctx) {
    const guard = { preHandler: requireApproved };
    // Every query is scoped to the caller, so another user's id answers 404.
    const own = (request) => {
      const row = ctx.db
        .prepare('SELECT * FROM device_profiles_items WHERE id = ? AND user_id = ?')
        .get(parse(idSchema, request.params.id), request.user.id);
      if (!row) throw notFound('Device profile');
      return row;
    };
    const read = (id) => toDto(ctx.db.prepare('SELECT * FROM device_profiles_items WHERE id = ?').get(id));

    app.get('/profiles', guard, async (request) => ({
      profiles: ctx.db.prepare('SELECT * FROM device_profiles_items WHERE user_id = ? ORDER BY name').all(request.user.id).map(toDto),
    }));

    app.post('/profiles', guard, async (request, reply) => {
      const b = parse(bodySchema, request.body);
      const { n } = ctx.db.prepare('SELECT COUNT(*) AS n FROM device_profiles_items WHERE user_id = ?').get(request.user.id);
      if (n >= LIMITS.maxProfiles) throw conflict('TOO_MANY_PROFILES', `You can save up to ${LIMITS.maxProfiles} devices. Delete one first.`);
      const now = ctx.now();
      const c = colorColumns(b, null, now);
      const { lastInsertRowid } = ctx.db
        .prepare(
          `INSERT INTO device_profiles_items (user_id, name, width, height, refresh_hz, color_mode, hdr_peak_nits, sdr_white_nits, client_hdr, client_gamut, detected_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(request.user.id, b.name, b.width, b.height, b.refreshHz, c.color_mode, c.hdr_peak_nits, c.sdr_white_nits, c.client_hdr, c.client_gamut, c.detected_at, now, now);
      reply.code(201);
      return { profile: read(Number(lastInsertRowid)) };
    });

    app.put('/profiles/:id', guard, async (request) => {
      const row = own(request);
      const b = parse(bodySchema, request.body);
      const now = ctx.now();
      const c = colorColumns(b, row, now);
      ctx.db
        .prepare(
          `UPDATE device_profiles_items SET name = ?, width = ?, height = ?, refresh_hz = ?, color_mode = ?, hdr_peak_nits = ?, sdr_white_nits = ?,
             client_hdr = ?, client_gamut = ?, detected_at = ?, updated_at = ? WHERE id = ?`,
        )
        .run(b.name, b.width, b.height, b.refreshHz, c.color_mode, c.hdr_peak_nits, c.sdr_white_nits, c.client_hdr, c.client_gamut, c.detected_at, now, row.id);
      return { profile: read(row.id) };
    });

    app.delete('/profiles/:id', guard, async (request) => {
      ctx.db.prepare('DELETE FROM device_profiles_items WHERE id = ?').run(own(request).id);
      return { ok: true };
    });
  },

  ui: {
    sessionPanels: [{ id: 'display', label: 'Display & performance', icon: 'monitor', order: 30, roles: ['admin', 'member'] }],
    userMenuItems: [{ id: 'devices-profile', label: 'Devices Profile', icon: 'monitor', order: 30, roles: ['admin', 'member'] }],
  },
});
