/**
 * Forward-only SQL migrations for the core and for each plugin.
 *
 * - Files are named NNN_description.sql and applied in lexical order.
 * - Each file runs inside its own transaction; a failure rolls that file back
 *   and stops the run.
 * - Applied files are recorded in `schema_migrations` with a SHA-256
 *   checksum. Editing an applied file is refused: add a new file instead.
 * - Every plugin has its own scope (its id), so plugins can ship migrations
 *   independently. Plugin migrations may only create tables, indexes, views
 *   and triggers whose names start with the plugin's table prefix
 *   (e.g. "playtime_quota_"), which keeps the core schema untouchable.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const FILE_RE = /^(\d{3,})_[a-z0-9_]+\.sql$/;

export class MigrationError extends Error {
  constructor(message, { scope, file } = {}) {
    super(message);
    this.name = 'MigrationError';
    this.scope = scope;
    this.file = file;
  }
}

/** Create the bookkeeping table (the only table not created by a migration file). */
export function ensureMigrationsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      scope       TEXT    NOT NULL,
      name        TEXT    NOT NULL,
      checksum    TEXT    NOT NULL,
      applied_at  INTEGER NOT NULL,
      PRIMARY KEY (scope, name)
    ) STRICT;
  `);
}

/** @returns {{name: string, file: string, sql: string, checksum: string}[]} */
export function readMigrationDir(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => FILE_RE.test(f))
    .sort()
    .map((name) => {
      const file = path.join(dir, name);
      const sql = fs.readFileSync(file, 'utf8');
      const checksum = crypto.createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
      return { name, file, sql, checksum };
    });
}

const OBJECT_RE = /\bCREATE\s+(?:UNIQUE\s+)?(?:TEMP(?:ORARY)?\s+)?(TABLE|INDEX|VIEW|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([A-Za-z0-9_]+)["`\]]?/gi;
const FORBIDDEN_RE = /\b(?:DROP|ALTER)\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`[]?([A-Za-z0-9_]+)/gi;

/** Strip -- and block comments so names in comments don't trip the checks. */
function stripComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

/**
 * Enforce the plugin naming rule on a migration's SQL.
 * @returns {string[]} problems
 */
export function checkPluginSql(sql, tablePrefix) {
  const problems = [];
  const clean = stripComments(sql);
  for (const m of clean.matchAll(OBJECT_RE)) {
    if (!m[2].startsWith(tablePrefix)) problems.push(`${m[1].toUpperCase()} "${m[2]}" must start with "${tablePrefix}"`);
  }
  for (const m of clean.matchAll(FORBIDDEN_RE)) {
    if (!m[1].startsWith(tablePrefix)) problems.push(`may not DROP/ALTER core table "${m[1]}"`);
  }
  return problems;
}

/**
 * Apply pending migrations for one scope.
 * @param {import('better-sqlite3').Database} db
 * @param {object} opts
 * @param {string} opts.scope       "core" or a plugin id
 * @param {string} opts.dir         directory containing NNN_*.sql
 * @param {string} [opts.tablePrefix] required for plugin scopes
 * @param {{info: Function}} [opts.logger]
 * @returns {string[]} names of migrations applied in this run
 */
export function applyMigrations(db, { scope, dir, tablePrefix, logger }) {
  ensureMigrationsTable(db);
  const files = readMigrationDir(dir);
  const applied = new Map(
    db
      .prepare('SELECT name, checksum FROM schema_migrations WHERE scope = ?')
      .all(scope)
      .map((r) => [r.name, r.checksum]),
  );

  for (const [name, checksum] of applied) {
    const file = files.find((f) => f.name === name);
    if (file && file.checksum !== checksum) {
      throw new MigrationError(
        `Migration ${scope}/${name} was modified after it was applied (checksum mismatch). Add a new migration instead.`,
        { scope, file: name },
      );
    }
  }

  const record = db.prepare('INSERT INTO schema_migrations (scope, name, checksum, applied_at) VALUES (?, ?, ?, ?)');
  const done = [];
  for (const m of files) {
    if (applied.has(m.name)) continue;
    if (scope !== 'core') {
      if (!tablePrefix) throw new MigrationError(`Plugin scope "${scope}" needs a tablePrefix`, { scope, file: m.name });
      const problems = checkPluginSql(m.sql, tablePrefix);
      if (problems.length) {
        throw new MigrationError(`Plugin migration ${scope}/${m.name} rejected: ${problems.join('; ')}`, { scope, file: m.name });
      }
    }
    const run = db.transaction(() => {
      db.exec(m.sql);
      record.run(scope, m.name, m.checksum, Date.now());
    });
    try {
      run();
    } catch (err) {
      throw new MigrationError(`Migration ${scope}/${m.name} failed: ${err.message}`, { scope, file: m.name });
    }
    logger?.info?.({ scope, migration: m.name }, 'migration applied');
    done.push(m.name);
  }
  return done;
}

/** Migration status for diagnostics / the `db:status` script. */
export function migrationStatus(db, { scope, dir }) {
  ensureMigrationsTable(db);
  const files = readMigrationDir(dir);
  const applied = new Map(
    db
      .prepare('SELECT name, checksum, applied_at FROM schema_migrations WHERE scope = ?')
      .all(scope)
      .map((r) => [r.name, r]),
  );
  return files.map((f) => ({
    scope,
    name: f.name,
    applied: applied.has(f.name),
    appliedAt: applied.get(f.name)?.applied_at ?? null,
    modified: applied.has(f.name) && applied.get(f.name).checksum !== f.checksum,
  }));
}
