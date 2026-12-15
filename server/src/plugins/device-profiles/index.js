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
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { definePlugin } from '../../core/plugins/definePlugin.js';
import { requireApproved } from '../../auth/plugin.js';
import { conflict, notFound } from '../../lib/errors.js';
import { id as idSchema, parse, z } from '../../lib/validate.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Same numbers as the table's CHECKs and web/src/plugins/device-profiles/displayLoad.js. */
export const LIMITS = Object.freeze({ minSide: 240, maxSide: 15360, minHz: 24, maxHz: 540, maxProfiles: 20 });

const side = z.number().int().min(LIMITS.minSide).max(LIMITS.maxSide);
const bodySchema = z.object({
  name: z.string().trim().min(1).max(40),
  width: side,
  height: side,
  refreshHz: z
    .number()
    .min(LIMITS.minHz)
    .max(LIMITS.maxHz)
    .transform((v) => Math.round(v * 1000) / 1000),
});

const toDto = (r) => ({ id: r.id, name: r.name, width: r.width, height: r.height, refreshHz: r.refresh_hz, updatedAt: r.updated_at });

export default definePlugin({
  id: 'device-profiles',
  name: 'Devices Profile',
  version: '1.0.0',
  description: 'Saved resolution and refresh rate per device, with a performance notice that highlights demanding displays.',
  priority: 30,
  migrationsDir: path.join(here, 'migrations'),

  hooks: {
    async onRegister(ctx) {
      ctx.services.provide('deviceDisplays', {
        /** Most recently changed first: that one becomes the preferred mode. */
        modesFor: (userId) =>
          ctx.db
            .prepare('SELECT width, height, refresh_hz AS refreshHz FROM device_profiles_items WHERE user_id = ? ORDER BY updated_at DESC, id DESC')
            .all(userId),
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
      const { lastInsertRowid } = ctx.db
        .prepare('INSERT INTO device_profiles_items (user_id, name, width, height, refresh_hz, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(request.user.id, b.name, b.width, b.height, b.refreshHz, now, now);
      reply.code(201);
      return { profile: read(Number(lastInsertRowid)) };
    });

    app.put('/profiles/:id', guard, async (request) => {
      const row = own(request);
      const b = parse(bodySchema, request.body);
      ctx.db
        .prepare('UPDATE device_profiles_items SET name = ?, width = ?, height = ?, refresh_hz = ?, updated_at = ? WHERE id = ?')
        .run(b.name, b.width, b.height, b.refreshHz, ctx.now(), row.id);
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
