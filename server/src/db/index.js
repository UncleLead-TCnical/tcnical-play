/**
 * SQLite connection factory (better-sqlite3).
 *
 * SQLite is the right size for a family portal: one file, no extra service,
 * trivial backups (`sqlite3 db ".backup ..."`), and WAL mode gives concurrent
 * readers with a single writer, which matches the booking engine's
 * "BEGIN IMMEDIATE" write pattern.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { applyMigrations } from './migrate.js';

export const CORE_MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

/**
 * @param {string} file path to the database file, or ":memory:"
 * @param {object} [opts]
 * @param {boolean} [opts.readonly]
 * @returns {import('better-sqlite3').Database}
 */
export function openDatabase(file, { readonly = false } = {}) {
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true, mode: 0o750 });
  }
  const db = new Database(file, { readonly, fileMustExist: readonly });
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  db.pragma('temp_store = MEMORY');
  return db;
}

/** Apply the core schema. Plugin migrations are applied by the PluginRegistry. */
export function migrateCore(db, logger) {
  return applyMigrations(db, { scope: 'core', dir: CORE_MIGRATIONS_DIR, logger });
}

/**
 * Run `fn` inside BEGIN IMMEDIATE so concurrent booking attempts serialize
 * on the write lock instead of racing. Returns fn's result.
 * @template T
 * @param {import('better-sqlite3').Database} db
 * @param {() => T} fn
 * @returns {T}
 */
export function immediate(db, fn) {
  return db.transaction(fn).immediate();
}

/** Online backup to `dest` (safe while the server runs). */
export async function backupDatabase(db, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o750 });
  await db.backup(dest);
  return dest;
}
