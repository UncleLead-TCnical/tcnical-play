-- Playtime & Quota module (plugin id: playtime-quota)
-- Owns every table prefixed playtime_quota_.
-- Days are calendar days in APP_TIMEZONE, stored as 'YYYY-MM-DD'.

-- Per-user limits. Missing row = module defaults
-- (PLUGIN_PLAYTIME_QUOTA_DEFAULT_DAILY_MINUTES / _DEFAULT_WEEKLY_MINUTES).
-- NULL in a column = unlimited for that period.
CREATE TABLE playtime_quota_policies (
  user_id          INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  enabled          INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  daily_minutes    INTEGER CHECK (daily_minutes IS NULL OR daily_minutes BETWEEN 0 AND 1440),
  weekly_minutes   INTEGER CHECK (weekly_minutes IS NULL OR weekly_minutes BETWEEN 0 AND 10080),
  updated_by       INTEGER REFERENCES users (id) ON DELETE SET NULL,
  updated_at       INTEGER NOT NULL
) STRICT;

-- One-off extra minutes for a specific day ("birthday bonus").
CREATE TABLE playtime_quota_bonuses (
  id             INTEGER PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  day            TEXT    NOT NULL CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  extra_minutes  INTEGER NOT NULL CHECK (extra_minutes BETWEEN 1 AND 1440),
  reason         TEXT,
  granted_by     INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at     INTEGER NOT NULL
) STRICT;

CREATE INDEX playtime_quota_bonuses_user_day ON playtime_quota_bonuses (user_id, day);

-- Seconds played per user, PC and day. Sessions crossing midnight are split.
-- Written incrementally by the module's rollup job while a session is live
-- and finalised in onSessionEnd, so stats never need to rescan sessions.
CREATE TABLE playtime_quota_daily (
  user_id     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  pc_id       INTEGER NOT NULL REFERENCES pcs (id) ON DELETE CASCADE,
  day         TEXT    NOT NULL CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  seconds     INTEGER NOT NULL DEFAULT 0 CHECK (seconds >= 0),
  sessions    INTEGER NOT NULL DEFAULT 0 CHECK (sessions >= 0),
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, pc_id, day)
) STRICT;

CREATE INDEX playtime_quota_daily_day ON playtime_quota_daily (day);

-- How much of each live session has already been added to playtime_quota_daily
-- (makes the rollup idempotent across restarts).
CREATE TABLE playtime_quota_session_progress (
  session_id        INTEGER PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE,
  counted_until     INTEGER NOT NULL,                         -- unix ms already credited
  finalized         INTEGER NOT NULL DEFAULT 0 CHECK (finalized IN (0, 1)),
  updated_at        INTEGER NOT NULL
) STRICT;

-- Quota warnings already sent per session, so each threshold fires once.
CREATE TABLE playtime_quota_warnings (
  session_id      INTEGER NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  minutes_left    INTEGER NOT NULL,
  sent_at         INTEGER NOT NULL,
  PRIMARY KEY (session_id, minutes_left)
) STRICT;
