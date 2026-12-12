/**
 * Application factory: wires config, database, adapters, services, the plugin
 * registry, auth and routes into one Fastify instance.
 *
 * buildApp() does not listen or start jobs, so tests can build an app with
 * mocked adapters and use app.inject(). server.js calls buildApp(), then
 * listen() and startBackground().
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';

import { PluginRegistry } from './core/plugins/registry.js';
import { Scheduler } from './core/plugins/scheduler.js';
import { HookVetoError } from './core/plugins/hooks.js';
import { AppError, UpstreamError, fromSqliteError } from './lib/errors.js';

import { OpnsenseAdapter } from './adapters/opnsense.js';
import { AgentAdapter } from './adapters/agent.js';
import { SunshineAdapter } from './adapters/sunshine.js';
import { GoogleOAuth } from './auth/google.js';
import { HttpSessionStore } from './auth/sessionStore.js';
import { installAuth } from './auth/plugin.js';
import authRoutes from './auth/routes.js';

import { AuditService } from './services/audit.js';
import { Notifier } from './services/notify.js';
import { UserService } from './services/users.js';
import { PcService } from './services/pcs.js';
import { BookingService } from './services/bookings.js';
import { SessionService } from './services/sessions.js';
import { VpnProfileService } from './services/vpnProfiles.js';
import { CoopService } from './services/coop.js';
import { registerCoreJobs } from './jobs/core.js';

import healthRoutes from './routes/health.js';
import meRoutes from './routes/me.js';
import pcRoutes from './routes/pcs.js';
import bookingRoutes from './routes/bookings.js';
import sessionRoutes from './routes/sessions.js';
import vpnRoutes from './routes/vpn.js';
import coopRoutes from './routes/coop.js';
import adminRoutes from './routes/admin.js';
import { builtInPlugins } from './plugins/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const VERSION = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8')).version;

/**
 * @param {object} opts
 * @param {object} opts.config     loadConfig() result
 * @param {import('better-sqlite3').Database} opts.db  migrated core schema
 * @param {object|boolean} [opts.logger]  Fastify logger option
 * @param {object} [opts.adapters] { opnsense, agent, sunshine, google } overrides (tests)
 * @param {object[]} [opts.plugins] plugin definitions (default: built-ins)
 * @param {Record<string,string>} [opts.env] source of PLUGIN_* variables (default process.env)
 * @param {() => number} [opts.now]
 */
/**
 * TRUST_PROXY: "true" | "false" | hop count ("2") | addresses/CIDRs/keywords
 * ("loopback", "127.0.0.1,10.0.0.5"). A hop count is needed when more than one
 * proxy sits in front of the app (e.g. Cloudflare -> Pangolin -> Newt).
 * @param {string} value
 */
export function trustProxySetting(value) {
  const v = String(value ?? '').trim();
  if (v === 'true') return true;
  if (v === 'false' || v === '') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

/**
 * Cache policy for the built web app. /assets/* names contain a content hash, so
 * they never change. The HTML is reused briefly and refreshed in the background:
 * opening the portal does not wait for the network, and a release shows up within
 * about an hour at most (as before).
 * @param {string} relPath path below the web root
 */
export function staticCacheControl(relPath) {
  const p = relPath.replaceAll('\\', '/');
  if (p.startsWith('assets/')) return 'public, max-age=31536000, immutable';
  if (/\.html(\.(br|gz))?$/.test(p)) return 'public, max-age=300, stale-while-revalidate=3300';
  return 'public, max-age=86400';
}

export async function buildApp({ config, db, logger, adapters = {}, plugins = builtInPlugins, env = process.env, now = () => Date.now() }) {
  const app = Fastify({
    logger: logger ?? {
      level: config.LOG_LEVEL,
      redact: {
        paths: ['req.headers.cookie', 'req.headers.authorization', 'req.headers["x-csrf-token"]', 'res.headers["set-cookie"]'],
        censor: '[redacted]',
      },
    },
    trustProxy: trustProxySetting(config.TRUST_PROXY),
    bodyLimit: 64 * 1024,
  });
  const log = app.log;

  // ---- Adapters, services, registry --------------------------------------------
  const scheduler = new Scheduler({ logger: log.child({ component: 'scheduler' }) });
  const registry = new PluginRegistry({
    db,
    logger: log,
    appConfig: config,
    env,
    enabledIds: config.PLUGINS_ENABLED,
    hookTimeoutMs: config.PLUGIN_HOOK_TIMEOUT_MS,
    scheduler,
    now,
  });
  const notifier = new Notifier({ db, logger: log, now });
  const audit = new AuditService({ db, logger: log, notifier, now });
  const opnsense = adapters.opnsense ?? new OpnsenseAdapter({ config, logger: log });
  const agent = adapters.agent ?? new AgentAdapter({ config, logger: log });
  const sunshine = adapters.sunshine ?? new SunshineAdapter({ config, logger: log });
  const google = adapters.google ?? new GoogleOAuth({ config });
  const sessionStore = new HttpSessionStore({ db, config, now });

  const deps = { db, config, audit, notifier, registry, now };
  const users = new UserService(deps);
  const pcs = new PcService(deps);
  const bookings = new BookingService({ ...deps, pcs, users });
  const vpnProfiles = new VpnProfileService({ ...deps, logger: log, opnsense, pcs });
  const sessions = new SessionService({ ...deps, logger: log, pcs, users, bookings, opnsense, agent, sunshine, vpnProfiles });
  vpnProfiles.attachSessions(sessions);
  users.vpnProfiles = vpnProfiles;
  const coop = new CoopService({ ...deps, logger: log, users, pcs, sessions, vpnProfiles, opnsense, agent, sunshine });
  sessions.coop = coop;
  vpnProfiles.coop = coop;
  users.coop = coop;

  const services = { audit, notifier, notify: notifier, users, pcs, bookings, sessions, vpnProfiles, coop, opnsense, agent, sunshine, sessionStore, google };
  for (const name of ['audit', 'notify', 'users', 'pcs', 'bookings', 'sessions', 'opnsense', 'agent', 'sunshine']) {
    registry.provideService(name, services[name]);
  }
  registry.provideService('db', db);

  for (const p of plugins) registry.register(p);
  await registry.init();
  registerCoreJobs(scheduler, { config, db, logger: log, services });

  // ---- HTTP plumbing ----------------------------------------------------------------
  await app.register(cookie, { secret: config.SESSION_SECRET, hook: 'onRequest' });
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https://*.googleusercontent.com'],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'", 'https://accounts.google.com'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    strictTransportSecurity: config.COOKIE_SECURE ? { maxAge: 31_536_000, includeSubDomains: false } : false,
  });
  await app.register(rateLimit, {
    global: true,
    max: config.RATE_LIMIT_MAX,
    timeWindow: config.RATE_LIMIT_WINDOW_SECONDS * 1000,
    keyGenerator: (request) => (request.user ? `u${request.user.id}` : request.ip),
    allowList: (request) => request.url.startsWith('/assets/'),
  });

  installAuth(app, { config, sessionStore });

  app.setErrorHandler((err, request, reply) => {
    const mapped = fromSqliteError(err);
    const e = mapped ?? err;
    if (e instanceof HookVetoError) {
      return reply.code(409).send({ error: e.code, message: e.message, plugin: e.pluginId, details: e.details ?? undefined });
    }
    if (e instanceof AppError) {
      return reply.code(e.statusCode).send({ error: e.code, message: e.message, details: e.details ?? undefined });
    }
    if (e instanceof UpstreamError) {
      request.log.warn({ err: e.message, service: e.service, status: e.status }, 'upstream error');
      return reply.code(502).send({ error: e.code, message: `A home-network service did not respond correctly (${e.service}). Please try again.` });
    }
    if (e.statusCode === 429) return reply.code(429).send({ error: 'RATE_LIMITED', message: 'Too many requests. Slow down a little.' });
    if (e.validation || e.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' || e.statusCode === 400) {
      return reply.code(400).send({ error: 'BAD_REQUEST', message: e.message });
    }
    if (e.statusCode === 413) return reply.code(413).send({ error: 'TOO_LARGE', message: 'Request body too large.' });
    request.log.error({ err: e }, 'unhandled error');
    return reply.code(500).send({ error: 'INTERNAL', message: 'Something went wrong on our side.' });
  });

  // ---- Routes ---------------------------------------------------------------------------
  const routeDeps = { config, db, services, registry, scheduler, google, users, sessionStore, audit, now, version: VERSION };
  await app.register(async (auth) => authRoutes(auth, routeDeps));
  await app.register(
    async (api) => {
      await healthRoutes(api, routeDeps);
      await meRoutes(api, routeDeps);
      await pcRoutes(api, routeDeps);
      await bookingRoutes(api, routeDeps);
      await sessionRoutes(api, routeDeps);
      await vpnRoutes(api, routeDeps);
      await coopRoutes(api, routeDeps);
      await api.register(async (admin) => adminRoutes(admin, routeDeps), { prefix: '/admin' });
      await registry.mountRoutes(api);
    },
    { prefix: '/api' },
  );

  // ---- Web app (Phase 3 build output) ----------------------------------------------------------
  const webDir = path.resolve(path.join(here, '..'), config.WEB_DIST_DIR);
  const hasWeb = fs.existsSync(path.join(webDir, 'index.html'));
  if (hasWeb) {
    await app.register(fastifyStatic, {
      root: webDir,
      prefix: '/',
      index: ['index.html'],
      // .br/.gz siblings are written by the web build (web/vite.config.js); no CPU per request.
      preCompressed: true,
      cacheControl: false,
      setHeaders: (reply, file) => reply.header('cache-control', staticCacheControl(path.relative(webDir, file))),
    });
  }
  app.setNotFoundHandler((request, reply) => {
    const p = request.url.split('?')[0];
    // A missing hashed file (old tab after a release) must be a 404, never index.html.
    if (request.method === 'GET' && hasWeb && !p.startsWith('/api/') && !p.startsWith('/auth/') && !p.startsWith('/assets/')) {
      return reply.type('text/html').sendFile('index.html');
    }
    return reply.code(404).send({ error: 'NOT_FOUND', message: 'Not found.' });
  });

  app.addHook('onClose', async () => {
    await registry.shutdown('close');
  });

  /** Start background jobs (core + plugins) and compute initial PC states. */
  async function startBackground() {
    registry.startJobs();
    await pcs.refreshAll('startup');
  }

  return { app, services, registry, scheduler, startBackground };
}
