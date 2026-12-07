#!/usr/bin/env node
/**
 * tcnical Play server entry point.
 *
 *   node src/server.js            (systemd: ExecStart=/usr/bin/node /opt/tcnical-play/server/src/server.js)
 *
 * Reads configuration (EnvironmentFile in production, ./.env or
 * TCNICAL_ENV_FILE in development), applies core migrations, builds the app
 * (plugins apply their own migrations), listens on HOST:PORT behind the
 * reverse proxy and starts the background jobs. SIGTERM/SIGINT close
 * everything cleanly.
 */
import { loadConfig, redactConfig, ConfigError } from './core/config.js';
import { openDatabase, migrateCore } from './db/index.js';
import { buildApp, VERSION } from './app.js';

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(78); // EX_CONFIG: systemd will not hammer restarts on a broken config
    }
    throw err;
  }

  const db = openDatabase(config.DATABASE_PATH);
  migrateCore(db, { info: (o, m) => console.log(`[migrate] ${m}: ${o.scope}/${o.migration}`) });

  const { app, startBackground, registry } = await buildApp({ config, db });
  app.log.info({ version: VERSION, config: redactConfig(config) }, 'tcnical Play starting');
  for (const p of registry.list()) {
    app.log[p.state === 'failed' ? 'error' : 'info']({ plugin: p.id, state: p.state, error: p.error }, 'plugin status');
  }

  await app.listen({ host: config.HOST, port: config.PORT });
  await startBackground();

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'shutting down');
    const timer = setTimeout(() => process.exit(1), 15_000);
    timer.unref();
    try {
      await app.close();
      db.close();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'error during shutdown');
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => app.log.error({ err: reason }, 'unhandled rejection'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
