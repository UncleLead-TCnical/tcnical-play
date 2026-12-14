import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, migrateCore } from '../src/db/index.js';
import { applyMigrations } from '../src/db/migrate.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_MIGRATIONS = {
  'wol-power': path.resolve(here, '../src/plugins/wol-power/migrations'),
  'playtime-quota': path.resolve(here, '../src/plugins/playtime-quota/migrations'),
  'device-profiles': path.resolve(here, '../src/plugins/device-profiles/migrations'),
};

/** Fresh in-memory database with the full Phase 1 schema. */
export function freshDb({ plugins = true } = {}) {
  const db = openDatabase(':memory:');
  migrateCore(db);
  if (plugins) {
    applyMigrations(db, { scope: 'wol-power', dir: PLUGIN_MIGRATIONS['wol-power'], tablePrefix: 'wol_power_' });
    applyMigrations(db, { scope: 'playtime-quota', dir: PLUGIN_MIGRATIONS['playtime-quota'], tablePrefix: 'playtime_quota_' });
    applyMigrations(db, { scope: 'device-profiles', dir: PLUGIN_MIGRATIONS['device-profiles'], tablePrefix: 'device_profiles_' });
  }
  return db;
}

/** Environment that passes validation (placeholders allowed outside production). */
export function validEnv(overrides = {}) {
  return {
    NODE_ENV: 'test',
    SESSION_SECRET: 'x'.repeat(48),
    APP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    GOOGLE_CLIENT_ID: 'YOUR_GOOGLE_CLIENT_ID',
    GOOGLE_CLIENT_SECRET: 'YOUR_GOOGLE_CLIENT_SECRET',
    OPNSENSE_URL: 'https://YOUR_OPNSENSE_IP',
    OPNSENSE_API_KEY: 'YOUR_OPNSENSE_API_KEY',
    OPNSENSE_API_SECRET: 'YOUR_OPNSENSE_API_SECRET',
    OPNSENSE_WG_SERVER_UUID: 'YOUR_OPNSENSE_WG_SERVER_UUID',
    WG_ENDPOINT_HOST: 'YOUR_WG_PUBLIC_ENDPOINT',
    WG_SERVER_PUBLIC_KEY: 'YOUR_WG_SERVER_PUBLIC_KEY',
    BACKEND_SERVER_IP: '10.10.10.20',
    AGENT_SHARED_SECRET: 'YOUR_AGENT_SECRET',
    SUNSHINE_DEFAULT_USERNAME: 'YOUR_SUNSHINE_USERNAME',
    SUNSHINE_DEFAULT_PASSWORD: 'YOUR_SUNSHINE_PASSWORD',
    BOOTSTRAP_ADMIN_EMAILS: 'admin@example.com',
    ...overrides,
  };
}

export function insertUser(db, { email = 'kid@example.com', role = 'member', status = 'approved' } = {}) {
  const now = Date.now();
  return db
    .prepare('INSERT INTO users (email, name, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(email, email.split('@')[0], role, status, now, now).lastInsertRowid;
}

export function insertPc(db, { slug = 'pc10', ip = '10.10.50.10', mac = 'AA:BB:CC:DD:EE:10' } = {}) {
  const now = Date.now();
  return db
    .prepare(
      `INSERT INTO pcs (slug, name, ip_address, mac_address, firewall_alias, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(slug, slug.toUpperCase(), ip, mac, `tcn_pc_${slug}`, now, now).lastInsertRowid;
}
