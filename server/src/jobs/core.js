/**
 * Core background jobs (scheduled on the shared Scheduler next to plugin jobs).
 *
 *   core:session-sweep       upcoming-booking hooks, no-shows, warnings, expiry, stale provisioning
 *   core:revocation-retry    finish pending revocations with back-off
 *   core:orphan-scan         remove tcnical-* peers / alias entries without a live session
 *   core:agent-heartbeat     poll every PC agent, update power/Sunshine state
 *   core:housekeeping        expired logins, OAuth states, nonces, audit retention, nightly DB backup
 */
import fs from 'node:fs';
import path from 'node:path';
import { backupDatabase } from '../db/index.js';

async function mapLimit(items, limit, fn) {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift());
  });
  await Promise.all(workers);
}

export function registerCoreJobs(scheduler, { config, db, logger, services }) {
  const { bookings, sessions, pcs, agent, sessionStore, audit } = services;

  scheduler.add('core:session-sweep', {
    intervalMs: config.SESSION_SWEEP_INTERVAL_SECONDS * 1000,
    runOnStart: true,
    timeoutMs: 5 * 60_000,
    run: async () => {
      await bookings.fireUpcoming();
      await bookings.markNoShows();
      await sessions.sweep();
    },
  });

  scheduler.add('core:revocation-retry', {
    intervalMs: config.REVOCATION_RETRY_INTERVAL_SECONDS * 1000,
    runOnStart: true,
    timeoutMs: 10 * 60_000,
    run: async () => {
      await sessions.retryDue();
      await services.vpnProfiles?.retryDue();
      await services.coop?.retryDue();
    },
  });

  scheduler.add('core:orphan-scan', {
    intervalMs: config.ORPHAN_PEER_SCAN_INTERVAL_SECONDS * 1000,
    timeoutMs: 5 * 60_000,
    run: async () => {
      const removed = await sessions.orphanScan();
      if (removed.peers || removed.aliasEntries) logger.warn(removed, 'orphan scan removed stale access');
    },
  });

  scheduler.add('core:agent-heartbeat', {
    intervalMs: config.AGENT_HEARTBEAT_INTERVAL_SECONDS * 1000,
    runOnStart: true,
    timeoutMs: 2 * 60_000,
    run: async () => {
      const list = pcs.all().filter((pc) => pc.enabled === 1);
      await mapLimit(list, 4, async (pc) => {
        try {
          const health = await agent.health(pc);
          await pcs.recordHeartbeat(pc.id, health);
        } catch {
          await pcs.recordUnreachable(pc.id);
        }
      });
    },
  });

  scheduler.add('core:housekeeping', {
    intervalMs: 60 * 60_000,
    runOnStart: true,
    timeoutMs: 10 * 60_000,
    run: async () => {
      const now = Date.now();
      const logins = sessionStore.pruneExpired();
      const states = db.prepare('DELETE FROM oauth_states WHERE expires_at <= ?').run(now).changes;
      const nonces = db.prepare('DELETE FROM agent_nonces WHERE expires_at <= ?').run(now).changes;
      const audits = audit.prune(config.AUDIT_RETENTION_DAYS);
      let backup = null;
      if (config.DATABASE_PATH !== ':memory:' && config.DATABASE_BACKUP_DIR) {
        const file = path.join(config.DATABASE_BACKUP_DIR, `tcnical-play-${new Date(now).toISOString().slice(0, 10)}.db`);
        if (!fs.existsSync(file)) {
          try {
            backup = await backupDatabase(db, file);
            // keep 14 daily backups
            const old = fs
              .readdirSync(config.DATABASE_BACKUP_DIR)
              .filter((f) => /^tcnical-play-\d{4}-\d{2}-\d{2}\.db$/.test(f))
              .sort()
              .slice(0, -14);
            for (const f of old) fs.unlinkSync(path.join(config.DATABASE_BACKUP_DIR, f));
          } catch (err) {
            logger.error({ err: err.message }, 'database backup failed');
          }
        }
      }
      logger.info({ logins, states, nonces, audits, backup }, 'housekeeping done');
    },
  });
}
