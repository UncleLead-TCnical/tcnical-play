/**
 * definePlugin(): the single entry point for writing a tcnical Play module.
 *
 * A plugin is a plain object. definePlugin() validates it, fills defaults and
 * freezes it, so mistakes (typo in a hook name, bad id, missing job interval)
 * surface at start-up with a clear message.
 *
 * Minimal example:
 *
 *   import { z } from 'zod';
 *   import { definePlugin } from '../../core/plugins/definePlugin.js';
 *
 *   export default definePlugin({
 *     id: 'hello-world',
 *     name: 'Hello World',
 *     version: '1.0.0',
 *     description: 'Logs every session start.',
 *     configSchema: z.object({ GREETING: z.string().default('hi') }),
 *     hooks: {
 *       async onSessionStart(ctx, { session, user }) {
 *         ctx.logger.info({ sessionId: session.id }, `${ctx.config.GREETING} ${user.name}`);
 *       },
 *     },
 *     routes(app, ctx) {
 *       app.get('/ping', async () => ({ ok: true }));   // -> GET /api/plugins/hello-world/ping
 *     },
 *     jobs: [{ name: 'tick', intervalMs: 60_000, run: async (ctx) => {} }],
 *     ui: { adminTabs: [{ id: 'hello', label: 'Hello', order: 90 }] },
 *   });
 *
 * See docs/PLUGINS.md for the full contract.
 */
import { isKnownHook, HOOKS } from './hooks.js';

export const PLUGIN_ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const JOB_NAME_RE = /^[a-z][a-zA-Z0-9-]{0,63}$/;
const UI_ID_RE = /^[a-z][a-z0-9-]{0,63}$/;
const ROLES = new Set(['admin', 'member']);

export class PluginDefinitionError extends Error {
  constructor(pluginId, message) {
    super(`Invalid plugin "${pluginId ?? '(unknown)'}": ${message}`);
    this.name = 'PluginDefinitionError';
    this.pluginId = pluginId;
  }
}

/** "playtime-quota" -> "PLAYTIME_QUOTA" (env prefix PLUGIN_PLAYTIME_QUOTA_). */
export function pluginEnvPrefix(id) {
  return `PLUGIN_${id.replace(/-/g, '_').toUpperCase()}_`;
}

/** "playtime-quota" -> "playtime_quota_" (table prefix for plugin migrations). */
export function pluginTablePrefix(id) {
  return `${id.replace(/-/g, '_')}_`;
}

function assert(cond, id, message) {
  if (!cond) throw new PluginDefinitionError(id, message);
}

function normalizeUiItems(id, items, kind, extraCheck) {
  if (items === undefined) return [];
  assert(Array.isArray(items), id, `ui.${kind} must be an array`);
  const seen = new Set();
  return items.map((item, i) => {
    assert(item && typeof item === 'object', id, `ui.${kind}[${i}] must be an object`);
    assert(typeof item.id === 'string' && UI_ID_RE.test(item.id), id, `ui.${kind}[${i}].id must be kebab-case`);
    assert(!seen.has(item.id), id, `ui.${kind} has duplicate id "${item.id}"`);
    seen.add(item.id);
    assert(typeof item.label === 'string' && item.label.length > 0, id, `ui.${kind}[${i}].label is required`);
    const roles = item.roles ?? ['admin'];
    assert(Array.isArray(roles) && roles.every((r) => ROLES.has(r)), id, `ui.${kind}[${i}].roles must be admin/member`);
    if (extraCheck) extraCheck(item, i);
    return Object.freeze({ order: 100, icon: null, ...item, roles: Object.freeze([...roles]) });
  });
}

/**
 * @template {import('zod').ZodTypeAny} S
 * @param {object} def
 * @param {string} def.id                 kebab-case, unique, stable forever (used in URLs, env, tables)
 * @param {string} def.name               human name shown in the admin console
 * @param {string} def.version            semver
 * @param {string} [def.description]
 * @param {string[]} [def.dependsOn]      ids of plugins that must be enabled and register first
 * @param {number} [def.priority]         lower runs earlier among plugins without dependency order (default 100)
 * @param {S} [def.configSchema]          zod object; fed with PLUGIN_<ID>_* env vars (prefix stripped)
 * @param {string} [def.migrationsDir]    absolute path to *.sql files (applied in name order, tracked per plugin)
 * @param {'open'|'closed'} [def.guardFailureMode] what an unexpected guard error means (default open)
 * @param {Record<string, Function>} [def.hooks] hook name -> async (ctx, payload) => void
 * @param {(app: import('fastify').FastifyInstance, ctx: object) => void|Promise<void>} [def.routes]
 * @param {Array<{name: string, intervalMs: number, runOnStart?: boolean, timeoutMs?: number, run: (ctx: object) => Promise<void>}>} [def.jobs]
 * @param {object} [def.ui]               metadata for the web app (no code): adminTabs, fleetCardActions, sessionPanels, userMenuItems
 * @param {number|((config: object) => number)} [def.bookingLeadMinutes] minutes before a booking starts at which
 *   onBookingUpcoming should fire for this plugin (a function receives the parsed plugin config)
 */
export function definePlugin(def) {
  const id = def?.id;
  assert(def && typeof def === 'object', id, 'definition must be an object');
  assert(typeof id === 'string' && PLUGIN_ID_RE.test(id) && id.length <= 32, id, 'id must be kebab-case, max 32 chars');
  assert(typeof def.name === 'string' && def.name.trim().length > 0, id, 'name is required');
  assert(typeof def.version === 'string' && SEMVER_RE.test(def.version), id, 'version must be semver (e.g. 1.0.0)');

  const dependsOn = def.dependsOn ?? [];
  assert(Array.isArray(dependsOn) && dependsOn.every((d) => PLUGIN_ID_RE.test(d)), id, 'dependsOn must be a list of plugin ids');
  assert(!dependsOn.includes(id), id, 'a plugin cannot depend on itself');

  const priority = def.priority ?? 100;
  assert(Number.isInteger(priority), id, 'priority must be an integer');

  if (def.configSchema !== undefined) {
    assert(typeof def.configSchema?.safeParse === 'function', id, 'configSchema must be a zod schema');
  }
  if (def.migrationsDir !== undefined) {
    assert(typeof def.migrationsDir === 'string' && def.migrationsDir.length > 0, id, 'migrationsDir must be a path');
  }
  const guardFailureMode = def.guardFailureMode ?? 'open';
  assert(['open', 'closed'].includes(guardFailureMode), id, 'guardFailureMode must be "open" or "closed"');

  const hooks = def.hooks ?? {};
  assert(typeof hooks === 'object', id, 'hooks must be an object');
  for (const [name, fn] of Object.entries(hooks)) {
    assert(isKnownHook(name), id, `unknown hook "${name}". Known hooks: ${Object.keys(HOOKS).join(', ')}`);
    assert(typeof fn === 'function', id, `hook "${name}" must be a function`);
  }

  if (def.routes !== undefined) assert(typeof def.routes === 'function', id, 'routes must be a function (app, ctx) => {}');

  const jobs = (def.jobs ?? []).map((job, i) => {
    assert(job && typeof job === 'object', id, `jobs[${i}] must be an object`);
    assert(typeof job.name === 'string' && JOB_NAME_RE.test(job.name), id, `jobs[${i}].name must be camelCase/kebab-case`);
    assert(Number.isInteger(job.intervalMs) && job.intervalMs >= 1000, id, `jobs[${i}].intervalMs must be >= 1000`);
    assert(typeof job.run === 'function', id, `jobs[${i}].run must be a function`);
    if (job.timeoutMs !== undefined) {
      assert(Number.isInteger(job.timeoutMs) && job.timeoutMs >= 100, id, `jobs[${i}].timeoutMs must be >= 100`);
    }
    return Object.freeze({ runOnStart: false, timeoutMs: Math.max(job.intervalMs, 1000), ...job });
  });
  const jobNames = jobs.map((j) => j.name);
  assert(new Set(jobNames).size === jobNames.length, id, 'job names must be unique');

  const ui = def.ui ?? {};
  assert(typeof ui === 'object', id, 'ui must be an object');
  const normalizedUi = Object.freeze({
    adminTabs: Object.freeze(normalizeUiItems(id, ui.adminTabs, 'adminTabs')),
    fleetCardActions: Object.freeze(
      normalizeUiItems(id, ui.fleetCardActions, 'fleetCardActions', (item, i) => {
        if (item.endpoint !== undefined) {
          assert(
            typeof item.endpoint === 'string' && item.endpoint.startsWith('/'),
            id,
            `ui.fleetCardActions[${i}].endpoint must be a path relative to /api/plugins/${id}`,
          );
        }
      }),
    ),
    sessionPanels: Object.freeze(normalizeUiItems(id, ui.sessionPanels, 'sessionPanels')),
    userMenuItems: Object.freeze(normalizeUiItems(id, ui.userMenuItems, 'userMenuItems')),
  });

  const bookingLeadMinutes = def.bookingLeadMinutes ?? 0;
  assert(
    typeof bookingLeadMinutes === 'function' ||
      (Number.isInteger(bookingLeadMinutes) && bookingLeadMinutes >= 0 && bookingLeadMinutes <= 120),
    id,
    'bookingLeadMinutes must be an integer between 0 and 120, or a function (config) => minutes',
  );

  return Object.freeze({
    id,
    name: def.name.trim(),
    version: def.version,
    description: def.description ?? '',
    dependsOn: Object.freeze([...dependsOn]),
    priority,
    configSchema: def.configSchema,
    migrationsDir: def.migrationsDir,
    guardFailureMode,
    hooks: Object.freeze({ ...hooks }),
    routes: def.routes,
    jobs: Object.freeze(jobs),
    ui: normalizedUi,
    bookingLeadMinutes,
    envPrefix: pluginEnvPrefix(id),
    tablePrefix: pluginTablePrefix(id),
  });
}
