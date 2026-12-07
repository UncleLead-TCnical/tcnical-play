/**
 * PluginRegistry: loads, orders, configures and runs tcnical Play modules.
 *
 * Lifecycle (driven by server start-up in Phase 2):
 *
 *   const registry = new PluginRegistry({ db, logger, appConfig });
 *   registry.provideService('wireguard', wireguardAdapter);   // core services first
 *   for (const plugin of builtInPlugins) registry.register(plugin);
 *   await registry.init();               // order, config, migrations, onRegister
 *   await app.register(async (api) => registry.mountRoutes(api), { prefix: '/api' });
 *   registry.startJobs();
 *   ...
 *   await registry.emit('onSessionStart', payload);            // notify hooks
 *   await registry.guard('beforeBookingCreate', payload);      // may throw HookVetoError
 *   ...
 *   await registry.shutdown('SIGTERM');
 *
 * Plugin states:
 *   not-loaded  registered in code but not listed in PLUGINS_ENABLED
 *   failed      config invalid, migration failed, dependency missing, or onRegister threw
 *   disabled    loaded fine but switched off by an admin (plugin_state.enabled = 0)
 *   active      running: hooks fire, jobs run, routes answer
 * A plugin whose dependency is not active is treated as inactive too.
 */
import { EventEmitter } from 'node:events';
import { definePlugin } from './definePlugin.js';
import { HOOKS, HookKind, HookTimeoutError, HookVetoError, isGuardHook, isKnownHook } from './hooks.js';
import { Scheduler } from './scheduler.js';
import { applyMigrations } from '../../db/migrate.js';

export const PluginState = Object.freeze({
  NOT_LOADED: 'not-loaded',
  FAILED: 'failed',
  DISABLED: 'disabled',
  ACTIVE: 'active',
});

const noopLogger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child() {
    return noopLogger;
  },
};

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/** Plugins receive an immutable copy of every payload. */
function snapshot(payload) {
  if (payload === undefined || payload === null) return deepFreeze({});
  return deepFreeze(structuredClone(payload));
}

function withTimeout(promiseFactory, timeoutMs, onTimeout) {
  let timer;
  return Promise.race([
    Promise.resolve().then(promiseFactory),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(onTimeout()), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

export class PluginRegistry {
  /**
   * @param {object} opts
   * @param {import('better-sqlite3').Database} opts.db
   * @param {object} [opts.logger] pino-compatible logger
   * @param {object} [opts.appConfig] frozen result of loadConfig() (read-only view handed to plugins)
   * @param {Record<string, string|undefined>} [opts.env] source of PLUGIN_<ID>_* variables (default process.env)
   * @param {string[]|null} [opts.enabledIds] PLUGINS_ENABLED; null or [] loads every registered plugin
   * @param {number} [opts.hookTimeoutMs]
   * @param {Scheduler} [opts.scheduler] shared scheduler (core jobs + plugin jobs)
   * @param {() => number} [opts.now] clock, injectable for tests
   */
  constructor({ db, logger = noopLogger, appConfig = {}, env = process.env, enabledIds = null, hookTimeoutMs = 15000, scheduler, now } = {}) {
    if (!db) throw new Error('PluginRegistry requires a database handle');
    this.db = db;
    this.logger = logger.child ? logger.child({ component: 'plugins' }) : logger;
    this.appConfig = appConfig;
    this.env = env;
    this.enabledIds = enabledIds && enabledIds.length ? new Set(enabledIds) : null;
    this.hookTimeoutMs = hookTimeoutMs;
    this.now = now ?? (() => Date.now());
    this.scheduler = scheduler ?? new Scheduler({ logger: this.logger });
    this.events = new EventEmitter();
    this.events.setMaxListeners(100);

    /** @type {Map<string, {def: object, state: string, error: string|null, config: object, ctx: object|null}>} */
    this.plugins = new Map();
    /** @type {string[]} ids in dependency/priority order (filled by init) */
    this.order = [];
    /** @type {Map<string, {owner: string, impl: unknown}>} */
    this.services = new Map();
    this.initialized = false;
    this.jobsScheduled = false;
    this.jobsStarted = false;
  }

  // ------------------------------------------------------------------------
  // Registration & initialisation
  // ------------------------------------------------------------------------

  /** Register a plugin definition (raw object or the result of definePlugin). */
  register(defOrRaw) {
    if (this.initialized) throw new Error('Plugins must be registered before init()');
    const def = defOrRaw?.envPrefix ? defOrRaw : definePlugin(defOrRaw);
    if (this.plugins.has(def.id)) throw new Error(`Plugin "${def.id}" is already registered`);
    this.plugins.set(def.id, { def, state: PluginState.NOT_LOADED, error: null, config: {}, ctx: null });
    return this;
  }

  /** Order, configure, migrate and register every plugin listed in PLUGINS_ENABLED. */
  async init() {
    if (this.initialized) throw new Error('PluginRegistry.init() called twice');
    this.initialized = true;

    if (this.enabledIds) {
      for (const id of this.enabledIds) {
        if (!this.plugins.has(id)) this.logger.warn({ plugin: id }, 'PLUGINS_ENABLED lists a plugin that is not registered');
      }
    }

    this.order = this.#resolveOrder();
    const stateRows = new Map(this.db.prepare('SELECT plugin_id, enabled FROM plugin_state').all().map((r) => [r.plugin_id, r]));
    const upsertState = this.db.prepare(`
      INSERT INTO plugin_state (plugin_id, enabled, version, status, last_error, installed_at, updated_at)
      VALUES (@id, 1, @version, @status, @error, @now, @now)
      ON CONFLICT(plugin_id) DO UPDATE SET version = excluded.version, status = excluded.status,
        last_error = excluded.last_error, updated_at = excluded.updated_at
    `);

    for (const id of this.order) {
      const entry = this.plugins.get(id);
      const { def } = entry;

      if (this.enabledIds && !this.enabledIds.has(id)) {
        entry.state = PluginState.NOT_LOADED;
        continue;
      }
      const missing = def.dependsOn.filter((dep) => {
        const d = this.plugins.get(dep);
        return !d || d.state === PluginState.NOT_LOADED || d.state === PluginState.FAILED;
      });
      if (missing.length) {
        this.#fail(entry, `missing or failed dependency: ${missing.join(', ')}`);
        upsertState.run({ id, version: def.version, status: entry.state, error: entry.error, now: this.now() });
        continue;
      }

      try {
        entry.config = this.#parseConfig(def);
        if (def.migrationsDir) {
          applyMigrations(this.db, {
            scope: id,
            dir: def.migrationsDir,
            tablePrefix: def.tablePrefix,
            logger: this.logger.child ? this.logger.child({ plugin: id }) : this.logger,
          });
        }
        entry.ctx = this.#createContext(entry);
        entry.state = stateRows.get(id)?.enabled === 0 ? PluginState.DISABLED : PluginState.ACTIVE;
        if (def.hooks.onRegister) {
          await withTimeout(
            () => def.hooks.onRegister(entry.ctx, snapshot({})),
            this.hookTimeoutMs,
            () => new HookTimeoutError(id, 'onRegister', this.hookTimeoutMs),
          );
        }
        this.logger.info({ plugin: id, version: def.version, state: entry.state }, 'plugin loaded');
      } catch (err) {
        this.#fail(entry, err?.message ?? String(err));
      }
      upsertState.run({ id, version: def.version, status: entry.state, error: entry.error, now: this.now() });
    }
    this.#scheduleJobs();
    return this.list();
  }

  /** Topological sort by dependsOn, ties broken by priority then id. Cycles fail every plugin in the cycle. */
  #resolveOrder() {
    const ids = [...this.plugins.keys()];
    const indegree = new Map(ids.map((id) => [id, 0]));
    const dependents = new Map(ids.map((id) => [id, []]));
    for (const id of ids) {
      for (const dep of this.plugins.get(id).def.dependsOn) {
        if (!this.plugins.has(dep)) continue; // reported as missing during init
        indegree.set(id, indegree.get(id) + 1);
        dependents.get(dep).push(id);
      }
    }
    const byPriority = (a, b) => {
      const pa = this.plugins.get(a).def.priority;
      const pb = this.plugins.get(b).def.priority;
      return pa - pb || a.localeCompare(b);
    };
    const ready = ids.filter((id) => indegree.get(id) === 0).sort(byPriority);
    const order = [];
    while (ready.length) {
      const id = ready.shift();
      order.push(id);
      for (const next of dependents.get(id)) {
        indegree.set(next, indegree.get(next) - 1);
        if (indegree.get(next) === 0) {
          ready.push(next);
          ready.sort(byPriority);
        }
      }
    }
    for (const id of ids) {
      if (!order.includes(id)) {
        this.#fail(this.plugins.get(id), 'circular dependency');
        order.push(id);
      }
    }
    return order;
  }

  #fail(entry, message) {
    entry.state = PluginState.FAILED;
    entry.error = message;
    this.logger.error({ plugin: entry.def.id, error: message }, 'plugin failed to load');
    this.#audit({ source: entry.def.id, action: 'plugin.load_failed', severity: 'error', details: { error: message } });
  }

  /** Feed PLUGIN_<ID>_* env vars (prefix stripped) to the plugin's zod schema. */
  #parseConfig(def) {
    if (!def.configSchema) return Object.freeze({});
    const raw = {};
    for (const [key, value] of Object.entries(this.env)) {
      if (key.startsWith(def.envPrefix) && value !== undefined) raw[key.slice(def.envPrefix.length)] = value;
    }
    const parsed = def.configSchema.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${def.envPrefix}${i.path.join('.')}: ${i.message}`);
      throw new Error(`invalid configuration (${issues.join('; ')})`);
    }
    return deepFreeze(parsed.data);
  }

  // ------------------------------------------------------------------------
  // Plugin context
  // ------------------------------------------------------------------------

  #createContext(entry) {
    const { def } = entry;
    const registry = this;
    const logger = this.logger.child ? this.logger.child({ plugin: def.id }) : this.logger;
    const kvGet = this.db.prepare('SELECT value FROM plugin_kv WHERE plugin_id = ? AND key = ?');
    const kvSet = this.db.prepare(`
      INSERT INTO plugin_kv (plugin_id, key, value, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(plugin_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    const kvDel = this.db.prepare('DELETE FROM plugin_kv WHERE plugin_id = ? AND key = ?');
    const kvList = this.db.prepare('SELECT key, value FROM plugin_kv WHERE plugin_id = ? AND key LIKE ? ESCAPE \'\\\' ORDER BY key');

    return Object.freeze({
      id: def.id,
      name: def.name,
      version: def.version,
      config: entry.config,
      /** Read-only application config (secrets included: plugins are trusted, first-party code). */
      app: this.appConfig,
      logger,
      /** Raw better-sqlite3 handle. Write only to tables with your prefix (def.tablePrefix). */
      db: this.db,
      tablePrefix: def.tablePrefix,
      now: () => this.now(),

      kv: Object.freeze({
        get(key, fallback = null) {
          const row = kvGet.get(def.id, key);
          return row ? JSON.parse(row.value) : fallback;
        },
        set(key, value) {
          kvSet.run(def.id, key, JSON.stringify(value ?? null), registry.now());
        },
        delete(key) {
          return kvDel.run(def.id, key).changes > 0;
        },
        list(prefix = '') {
          const like = `${prefix.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
          return kvList.all(def.id, like).map((r) => ({ key: r.key, value: JSON.parse(r.value) }));
        },
      }),

      services: Object.freeze({
        get: (name) => registry.getService(name),
        has: (name) => registry.services.has(name),
        provide: (name, impl) => registry.provideService(name, impl, def.id),
      }),

      events: Object.freeze({
        /** Emit "<pluginId>:<name>" for other plugins. */
        emit: (name, payload) => registry.events.emit(`${def.id}:${name}`, snapshot(payload)),
        /** Listen to "<otherPluginId>:<name>" or core events "core:<name>". Errors are contained. */
        on: (fullName, handler) => {
          const wrapped = async (payload) => {
            if (!registry.isActive(def.id)) return;
            try {
              await handler(payload);
            } catch (err) {
              logger.error({ err, event: fullName }, 'event handler failed');
            }
          };
          registry.events.on(fullName, wrapped);
          return () => registry.events.off(fullName, wrapped);
        },
      }),

      audit: (action, { details, targetType, targetId, severity = 'info', actorUserId = null } = {}) =>
        registry.#audit({ source: def.id, actorType: 'plugin', action: `${def.id}.${action}`, details, targetType, targetId, severity, actorUserId }),

      /** Throw from a guard hook to block the action with a user-facing message. */
      veto: (message, opts) => {
        throw new HookVetoError(message, opts);
      },

      http: Object.freeze({
        /** Fastify preHandler: 401 if not signed in, 403 if the role does not match. */
        requireRole: (role) => async (request, reply) => {
          const user = request.user;
          if (!user) return reply.code(401).send({ error: 'UNAUTHENTICATED' });
          if (role === 'admin' && user.role !== 'admin') return reply.code(403).send({ error: 'FORBIDDEN' });
          return undefined;
        },
      }),

      isActive: () => registry.isActive(def.id),
    });
  }

  // ------------------------------------------------------------------------
  // Services (dependency injection between core and plugins)
  // ------------------------------------------------------------------------

  /**
   * Make an implementation available to plugins under `name`.
   * Core services (Phase 2): db, bookings, sessions, pcs, users, wireguard, firewall,
   * sunshine, agent, notify, power. Plugins may provide their own (e.g. "quota").
   */
  provideService(name, impl, owner = 'core') {
    if (typeof name !== 'string' || !name) throw new Error('Service name is required');
    const existing = this.services.get(name);
    if (existing && existing.owner !== owner) {
      throw new Error(`Service "${name}" is already provided by "${existing.owner}"`);
    }
    this.services.set(name, { owner, impl });
    return impl;
  }

  getService(name) {
    const svc = this.services.get(name);
    if (!svc) throw new Error(`Service "${name}" is not available`);
    if (svc.owner !== 'core' && !this.isActive(svc.owner)) {
      throw new Error(`Service "${name}" is unavailable because plugin "${svc.owner}" is not active`);
    }
    return svc.impl;
  }

  /** Optional variant: returns null instead of throwing. */
  tryService(name) {
    try {
      return this.getService(name);
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------------------
  // State queries
  // ------------------------------------------------------------------------

  /** Active = loaded, not disabled by an admin, and every dependency active. */
  isActive(id, seen = new Set()) {
    const entry = this.plugins.get(id);
    if (!entry || entry.state !== PluginState.ACTIVE) return false;
    if (seen.has(id)) return false;
    seen.add(id);
    return entry.def.dependsOn.every((dep) => this.isActive(dep, seen));
  }

  get(id) {
    return this.plugins.get(id)?.def ?? null;
  }

  /** Summary for the admin "Plugins" tab and diagnostics. */
  list() {
    const ordered = this.order.length ? this.order : [...this.plugins.keys()];
    return ordered.map((id) => {
      const { def, state, error } = this.plugins.get(id);
      return {
        id,
        name: def.name,
        version: def.version,
        description: def.description,
        dependsOn: [...def.dependsOn],
        state,
        active: this.isActive(id),
        error,
        hooks: Object.keys(def.hooks),
        jobs: def.jobs.map((j) => ({ name: j.name, intervalMs: j.intervalMs })),
        hasRoutes: Boolean(def.routes),
      };
    });
  }

  /**
   * UI manifest consumed by the web app's plugin registry (web/src/core/pluginRegistry.js).
   * Only metadata, never code. Items are filtered by the viewer's role.
   * @param {'admin'|'member'} role
   */
  manifest(role = 'member') {
    const allowed = (item) => item.roles.includes(role);
    return this.order
      .filter((id) => this.isActive(id))
      .map((id) => {
        const { def } = this.plugins.get(id);
        return {
          id,
          name: def.name,
          version: def.version,
          apiBase: `/api/plugins/${id}`,
          adminTabs: def.ui.adminTabs.filter(allowed),
          fleetCardActions: def.ui.fleetCardActions.filter(allowed),
          sessionPanels: def.ui.sessionPanels.filter(allowed),
          userMenuItems: def.ui.userMenuItems.filter(allowed),
        };
      });
  }

  /** Largest lead time any active plugin wants before a booking starts (drives onBookingUpcoming). */
  bookingLeadMinutes() {
    return this.order
      .filter((id) => this.isActive(id))
      .reduce((max, id) => {
        const { def, config } = this.plugins.get(id);
        const lead = typeof def.bookingLeadMinutes === 'function' ? Number(def.bookingLeadMinutes(config)) : def.bookingLeadMinutes;
        return Number.isFinite(lead) ? Math.max(max, Math.min(Math.max(lead, 0), 120)) : max;
      }, 0);
  }

  /**
   * Admin toggle. Takes effect immediately for hooks, jobs and routes.
   * Re-enabling a FAILED plugin is stored but the plugin stays failed until restart.
   */
  setEnabled(id, enabled, actorUserId = null) {
    const entry = this.plugins.get(id);
    if (!entry) throw new Error(`Unknown plugin "${id}"`);
    if (entry.state === PluginState.NOT_LOADED) throw new Error(`Plugin "${id}" is not listed in PLUGINS_ENABLED`);
    this.db
      .prepare('UPDATE plugin_state SET enabled = ?, updated_at = ? WHERE plugin_id = ?')
      .run(enabled ? 1 : 0, this.now(), id);
    if (entry.state !== PluginState.FAILED) entry.state = enabled ? PluginState.ACTIVE : PluginState.DISABLED;
    this.db.prepare('UPDATE plugin_state SET status = ? WHERE plugin_id = ?').run(entry.state, id);
    this.#audit({
      source: 'core',
      actorType: actorUserId ? 'user' : 'system',
      actorUserId,
      action: enabled ? 'plugin.enabled' : 'plugin.disabled',
      targetType: 'plugin',
      targetId: id,
      details: { state: entry.state },
    });
    return { id, state: entry.state, active: this.isActive(id), restartRequired: entry.state === PluginState.FAILED };
  }

  // ------------------------------------------------------------------------
  // Hook dispatch
  // ------------------------------------------------------------------------

  #implementers(hook) {
    return this.order.filter((id) => this.isActive(id) && typeof this.plugins.get(id).def.hooks[hook] === 'function');
  }

  /**
   * Fire a NOTIFY hook on every active plugin concurrently.
   * Never throws because of a plugin; returns per-plugin results.
   * @param {string} hook
   * @param {object} payload
   * @returns {Promise<Array<{pluginId: string, ok: boolean, error: string|null, durationMs: number}>>}
   */
  async emit(hook, payload) {
    if (!isKnownHook(hook)) throw new Error(`Unknown hook "${hook}"`);
    if (isGuardHook(hook)) throw new Error(`"${hook}" is a guard hook; use guard()`);
    const frozen = snapshot(payload);
    this.events.emit(`core:${hook}`, frozen);
    const ids = this.#implementers(hook);
    return Promise.all(
      ids.map(async (id) => {
        const { def, ctx } = this.plugins.get(id);
        const started = this.now();
        try {
          await withTimeout(() => def.hooks[hook](ctx, frozen), this.hookTimeoutMs, () => new HookTimeoutError(id, hook, this.hookTimeoutMs));
          return { pluginId: id, ok: true, error: null, durationMs: this.now() - started };
        } catch (err) {
          const message = err?.message ?? String(err);
          this.logger.error({ plugin: id, hook, err }, 'plugin hook failed');
          this.#audit({ source: id, actorType: 'plugin', action: 'plugin.hook_failed', severity: 'error', details: { hook, error: message } });
          return { pluginId: id, ok: false, error: message, durationMs: this.now() - started };
        }
      }),
    );
  }

  /**
   * Run a GUARD hook sequentially. Throws HookVetoError on the first veto.
   * @param {string} hook
   * @param {object} payload
   */
  async guard(hook, payload) {
    if (!isKnownHook(hook)) throw new Error(`Unknown hook "${hook}"`);
    if (HOOKS[hook].kind !== HookKind.GUARD) throw new Error(`"${hook}" is a notify hook; use emit()`);
    const frozen = snapshot(payload);
    for (const id of this.#implementers(hook)) {
      const { def, ctx } = this.plugins.get(id);
      try {
        await withTimeout(() => def.hooks[hook](ctx, frozen), this.hookTimeoutMs, () => new HookTimeoutError(id, hook, this.hookTimeoutMs));
      } catch (err) {
        if (err instanceof HookVetoError) {
          err.pluginId = id;
          this.#audit({
            source: id,
            actorType: 'plugin',
            action: 'plugin.veto',
            severity: 'warn',
            details: { hook, code: err.code, message: err.message, details: err.details ?? null },
          });
          throw err;
        }
        const message = err?.message ?? String(err);
        this.logger.error({ plugin: id, hook, err }, 'guard hook failed');
        this.#audit({ source: id, actorType: 'plugin', action: 'plugin.hook_failed', severity: 'error', details: { hook, error: message } });
        if (def.guardFailureMode === 'closed') {
          const veto = new HookVetoError('A safety check could not be completed. Please try again shortly.', {
            code: 'PLUGIN_GUARD_ERROR',
            details: { hook },
          });
          veto.pluginId = id;
          throw veto;
        }
      }
    }
  }

  // ------------------------------------------------------------------------
  // Routes & jobs
  // ------------------------------------------------------------------------

  /**
   * Mount each loaded plugin's routes under <parent prefix>/plugins/<id>.
   * Call inside the authenticated /api scope so plugin routes inherit auth.
   * Routes of inactive plugins answer 404 without reaching plugin code.
   * @param {import('fastify').FastifyInstance} app
   */
  async mountRoutes(app) {
    for (const id of this.order) {
      const entry = this.plugins.get(id);
      if (!entry.def.routes || entry.state === PluginState.NOT_LOADED || entry.state === PluginState.FAILED) continue;
      await app.register(
        async (scope) => {
          scope.addHook('onRequest', async (request, reply) => {
            if (!this.isActive(id)) return reply.code(404).send({ error: 'PLUGIN_INACTIVE', plugin: id });
            return undefined;
          });
          await entry.def.routes(scope, entry.ctx);
        },
        { prefix: `/plugins/${id}` },
      );
    }
  }

  /** Start the scheduler (core + plugin jobs). Jobs of inactive plugins skip their ticks. */
  startJobs() {
    if (this.jobsStarted) return;
    this.jobsStarted = true;
    this.#scheduleJobs();
    this.scheduler.start();
  }

  /** Register plugin jobs on the scheduler without starting timers (idempotent; called by init). */
  #scheduleJobs() {
    if (this.jobsScheduled) return;
    this.jobsScheduled = true;
    for (const id of this.order) {
      const entry = this.plugins.get(id);
      if (entry.state === PluginState.NOT_LOADED || entry.state === PluginState.FAILED) continue;
      for (const job of entry.def.jobs) {
        this.scheduler.add(`${id}:${job.name}`, {
          intervalMs: job.intervalMs,
          runOnStart: job.runOnStart,
          timeoutMs: job.timeoutMs,
          run: async () => {
            if (!this.isActive(id)) return;
            await job.run(entry.ctx);
          },
        });
      }
    }
  }

  stopJobs() {
    this.scheduler.stop();
    this.jobsStarted = false;
  }

  async shutdown(signal = 'shutdown') {
    this.stopJobs();
    const results = await this.emit('onShutdown', { signal });
    this.events.removeAllListeners();
    return results;
  }

  // ------------------------------------------------------------------------
  // Audit
  // ------------------------------------------------------------------------

  #audit({ source = 'core', actorType = 'system', actorUserId = null, action, targetType = null, targetId = null, severity = 'info', details = null }) {
    try {
      this.db
        .prepare(
          `INSERT INTO audit_log (ts, actor_type, actor_user_id, source, action, target_type, target_id, severity, details)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.now(),
          actorType,
          actorUserId,
          source,
          action,
          targetType,
          targetId === null || targetId === undefined ? null : String(targetId),
          severity,
          details === null || details === undefined ? null : JSON.stringify(details),
        );
    } catch (err) {
      this.logger.error({ err, action }, 'failed to write audit log');
    }
  }
}
