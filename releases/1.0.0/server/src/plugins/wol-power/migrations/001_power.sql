-- Wake-on-LAN & Power Control module (plugin id: wol-power)
-- Owns every table prefixed wol_power_.

-- Every wake / shutdown request and its outcome (shown in the admin Power tab
-- and the audit viewer).
CREATE TABLE wol_power_actions (
  id            INTEGER PRIMARY KEY,
  pc_id         INTEGER NOT NULL REFERENCES pcs (id) ON DELETE CASCADE,
  action        TEXT    NOT NULL CHECK (action IN ('wake', 'shutdown', 'restart', 'cancel_shutdown')),
  trigger_source TEXT   NOT NULL CHECK (trigger_source IN ('manual', 'booking_upcoming', 'session_start', 'session_end', 'idle')),
  method        TEXT    CHECK (method IS NULL OR method IN ('udp', 'opnsense', 'agent')),
  session_id    INTEGER REFERENCES sessions (id) ON DELETE SET NULL,
  requested_by  INTEGER REFERENCES users (id) ON DELETE SET NULL,
  status        TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'succeeded', 'failed', 'cancelled')),
  scheduled_for INTEGER,                                      -- delayed shutdowns
  attempts      INTEGER NOT NULL DEFAULT 0,
  error         TEXT,
  created_at    INTEGER NOT NULL,
  completed_at  INTEGER
) STRICT;

CREATE INDEX wol_power_actions_pc_time ON wol_power_actions (pc_id, created_at);
CREATE INDEX wol_power_actions_pending ON wol_power_actions (scheduled_for) WHERE status = 'pending';

-- Per-PC overrides of the module's env defaults. Missing row = use defaults.
CREATE TABLE wol_power_pc_settings (
  pc_id                     INTEGER PRIMARY KEY REFERENCES pcs (id) ON DELETE CASCADE,
  auto_wake                 INTEGER CHECK (auto_wake IS NULL OR auto_wake IN (0, 1)),
  auto_shutdown             INTEGER CHECK (auto_shutdown IS NULL OR auto_shutdown IN (0, 1)),
  shutdown_delay_minutes    INTEGER CHECK (shutdown_delay_minutes IS NULL OR shutdown_delay_minutes BETWEEN 0 AND 1440),
  updated_by                INTEGER REFERENCES users (id) ON DELETE SET NULL,
  updated_at                INTEGER NOT NULL
) STRICT;
