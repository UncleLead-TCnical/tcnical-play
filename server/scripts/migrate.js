#!/usr/bin/env node
/**
 * Database & configuration CLI.
 *
 *   node scripts/migrate.js migrate   apply core + built-in plugin migrations
 *   node scripts/migrate.js status    list every migration and whether it ran
 *   node scripts/migrate.js config    validate .env and print the derived network plan
 *
 * Reads configuration like the server does (process env, systemd
 * EnvironmentFile, or TCNICAL_ENV_FILE / ./.env in development).
 * Exit code 0 = success, 1 = failure (message on stderr).
 *
 * Plugin migrations listed here are the built-in modules' SQL folders, so the
 * full schema can be created before the plugins' code exists (Phase 1). From
 * Phase 2 on, the PluginRegistry applies them automatically at start-up and
 * this list stays as a convenience for offline schema creation.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, redactConfig } from '../src/core/config.js';
import { openDatabase, migrateCore, CORE_MIGRATIONS_DIR } from '../src/db/index.js';
import { applyMigrations, migrationStatus } from '../src/db/migrate.js';
import { pluginTablePrefix } from '../src/core/plugins/definePlugin.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const BUILT_IN_PLUGIN_MIGRATIONS = [
  { id: 'wol-power', dir: path.resolve(here, '../src/plugins/wol-power/migrations') },
  { id: 'playtime-quota', dir: path.resolve(here, '../src/plugins/playtime-quota/migrations') },
  { id: 'device-profiles', dir: path.resolve(here, '../src/plugins/device-profiles/migrations') },
];

const consoleLogger = {
  info: (obj, msg) => console.log(`[migrate] ${msg}: ${obj.scope}/${obj.migration}`),
};

function main() {
  const command = process.argv[2] ?? 'migrate';
  const config = loadConfig();

  if (command === 'config') {
    const safe = redactConfig(config);
    console.log('Configuration OK.\n');
    console.log(`App URL ............ ${safe.APP_URL}`);
    console.log(`OAuth callback ..... ${safe.GOOGLE_CALLBACK_URL}`);
    console.log(`Subnet ............. ${safe.WG_SUBNET} (gateway ${safe.WG_GATEWAY}, broadcast ${safe.derived.subnetBroadcast})`);
    console.log(`Gaming PCs ......... ${safe.PC_IP_RANGE_START} - ${safe.PC_IP_RANGE_END} (${safe.derived.pcRangeSize} addresses)`);
    console.log(`WireGuard peers .... ${safe.WG_PEER_POOL_START} - ${safe.WG_PEER_POOL_END} (${safe.derived.peerPoolSize} x /32)`);
    console.log(`WG tunnel address .. ${safe.WG_TUNNEL_ADDRESS}/32 on OPNsense`);
    console.log(`WG endpoint ........ ${safe.derived.wgEndpoint}`);
    console.log(`WG client tunnel ... ${safe.WG_CLIENT_ALLOWED_IPS.length ? `custom AllowedIPs (${safe.WG_CLIENT_ALLOWED_IPS.join(', ')})` : safe.WG_TUNNEL_MODE}`);
    console.log(`WG client DNS ...... ${safe.derived.wgClientDns.length ? safe.derived.wgClientDns.join(', ') : '(none: clients keep their own resolver)'}`);
    console.log(`Proxy ARP blocks ... ${safe.derived.peerPoolCidrs.join(' ')}`);
    console.log(`Backend server IP .. ${safe.BACKEND_SERVER_IP}`);
    console.log(`Plugins ............ ${safe.PLUGINS_ENABLED.length ? safe.PLUGINS_ENABLED.join(', ') : '(all registered)'}`);
    console.log(`Database ........... ${safe.DATABASE_PATH}`);
    console.log(`Admins (bootstrap) . ${safe.derived.adminEmails.length} address(es) in BOOTSTRAP_ADMIN_EMAILS`);
    console.log(
      `Env allowlist ...... ${safe.derived.allowlistEmails.length} address(es) in ALLOWLIST_EMAILS, ` +
        (safe.AUTO_APPROVE_ALLOWLIST ? 'approved automatically on first sign-in' : 'still need admin approval (AUTO_APPROVE_ALLOWLIST=false)'),
    );
    console.log(
      `Everyone else ...... ${safe.ALLOW_PENDING_SIGNUPS ? 'wait as pending for admin approval' : 'refused (ALLOW_PENDING_SIGNUPS=false)'}`,
    );
    return;
  }

  const db = openDatabase(config.DATABASE_PATH);
  try {
    if (command === 'migrate') {
      const applied = [...migrateCore(db, consoleLogger)];
      for (const p of BUILT_IN_PLUGIN_MIGRATIONS) {
        if (config.PLUGINS_ENABLED.length && !config.PLUGINS_ENABLED.includes(p.id)) continue;
        applied.push(...applyMigrations(db, { scope: p.id, dir: p.dir, tablePrefix: pluginTablePrefix(p.id), logger: consoleLogger }));
      }
      console.log(applied.length ? `Applied ${applied.length} migration(s).` : 'Database is up to date.');
    } else if (command === 'status') {
      const rows = [
        ...migrationStatus(db, { scope: 'core', dir: CORE_MIGRATIONS_DIR }),
        ...BUILT_IN_PLUGIN_MIGRATIONS.flatMap((p) => migrationStatus(db, { scope: p.id, dir: p.dir })),
      ];
      for (const r of rows) {
        const state = r.modified ? 'MODIFIED' : r.applied ? 'applied ' : 'pending ';
        const when = r.appliedAt ? new Date(r.appliedAt).toISOString() : '';
        console.log(`${state}  ${r.scope.padEnd(16)} ${r.name.padEnd(28)} ${when}`);
      }
    } else {
      throw new Error(`Unknown command "${command}" (use migrate, status or config)`);
    }
  } finally {
    db.close();
  }
}

try {
  main();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
