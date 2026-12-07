/**
 * Tiny interval scheduler for core and plugin jobs.
 *
 * Guarantees:
 *  - a job never overlaps itself (a run that is still going skips the next tick)
 *  - each run has a timeout; a timed-out run is reported and the job keeps going
 *  - the first tick is jittered (up to 10% of the interval) so many jobs do
 *    not fire in the same millisecond after a restart
 *  - timers are unref()'d so they never keep the process alive on shutdown
 *
 * Cron expressions are intentionally not supported: every job in this
 * project is "every N seconds" (session sweeps, heartbeats, revocation retry,
 * orphan scans, quota rollups). Add a cron library later as a plugin if needed.
 */

export class Scheduler {
  /**
   * @param {object} opts
   * @param {{info: Function, warn: Function, error: Function, debug?: Function}} opts.logger
   * @param {(event: object) => void} [opts.onRun] called after every run (for metrics / kv bookkeeping)
   */
  constructor({ logger, onRun } = {}) {
    this.logger = logger;
    this.onRun = onRun;
    /** @type {Map<string, {job: object, timer: NodeJS.Timeout|null, running: boolean, stats: object}>} */
    this.jobs = new Map();
    this.started = false;
  }

  /**
   * @param {string} key unique key, e.g. "core:session-sweep" or "playtime-quota:rollup"
   * @param {{intervalMs: number, runOnStart?: boolean, timeoutMs?: number, run: () => Promise<void>}} job
   */
  add(key, job) {
    if (this.jobs.has(key)) throw new Error(`Job "${key}" is already scheduled`);
    const entry = {
      job,
      timer: null,
      running: false,
      stats: { runs: 0, failures: 0, skipped: 0, lastStartedAt: null, lastFinishedAt: null, lastError: null, lastDurationMs: null },
    };
    this.jobs.set(key, entry);
    if (this.started) this.#arm(key, entry, true);
    return this;
  }

  remove(key) {
    const entry = this.jobs.get(key);
    if (!entry) return false;
    if (entry.timer) clearTimeout(entry.timer);
    this.jobs.delete(key);
    return true;
  }

  start() {
    if (this.started) return;
    this.started = true;
    for (const [key, entry] of this.jobs) this.#arm(key, entry, true);
  }

  stop() {
    this.started = false;
    for (const entry of this.jobs.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  /** Run a job immediately (admin "run now" button, tests). Respects the no-overlap rule. */
  async runNow(key) {
    const entry = this.jobs.get(key);
    if (!entry) throw new Error(`Unknown job "${key}"`);
    return this.#execute(key, entry);
  }

  status() {
    return [...this.jobs.entries()].map(([key, e]) => ({
      key,
      intervalMs: e.job.intervalMs,
      running: e.running,
      ...e.stats,
    }));
  }

  #arm(key, entry, first) {
    const { intervalMs, runOnStart } = entry.job;
    let delay = intervalMs;
    if (first) delay = runOnStart ? 0 : Math.floor(intervalMs * (0.9 + Math.random() * 0.1));
    entry.timer = setTimeout(async () => {
      await this.#execute(key, entry);
      if (this.started && this.jobs.get(key) === entry) this.#arm(key, entry, false);
    }, delay);
    entry.timer.unref?.();
  }

  async #execute(key, entry) {
    if (entry.running) {
      entry.stats.skipped += 1;
      this.logger?.debug?.({ job: key }, 'job still running, skipping tick');
      return { skipped: true };
    }
    entry.running = true;
    const started = Date.now();
    entry.stats.lastStartedAt = started;
    let error = null;
    let timer;
    try {
      const timeoutMs = entry.job.timeoutMs ?? entry.job.intervalMs;
      await Promise.race([
        Promise.resolve().then(() => entry.job.run()),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Job "${key}" timed out after ${timeoutMs} ms`)), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch (err) {
      error = err;
      entry.stats.failures += 1;
      entry.stats.lastError = err?.message ?? String(err);
      this.logger?.error?.({ job: key, err }, 'job failed');
    } finally {
      clearTimeout(timer);
      entry.running = false;
      entry.stats.runs += 1;
      entry.stats.lastFinishedAt = Date.now();
      entry.stats.lastDurationMs = entry.stats.lastFinishedAt - started;
      if (!error) entry.stats.lastError = null;
      try {
        this.onRun?.({ key, ok: !error, error: error?.message ?? null, durationMs: entry.stats.lastDurationMs });
      } catch {
        /* bookkeeping must never break the scheduler */
      }
    }
    return { skipped: false, ok: !error, error };
  }
}
