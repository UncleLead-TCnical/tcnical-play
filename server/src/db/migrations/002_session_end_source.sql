-- Phase 2: remember WHY a session's scheduled end moved, so expiry can be
-- reported as 'quota' or 'expired' correctly, and track PIN attempts.

ALTER TABLE sessions ADD COLUMN ends_at_source TEXT NOT NULL DEFAULT 'booking'
  CHECK (ends_at_source IN ('booking', 'quota', 'admin'));

ALTER TABLE sessions ADD COLUMN pair_attempts INTEGER NOT NULL DEFAULT 0;

-- Fast lookup of the peer by name during orphan scans.
CREATE INDEX sessions_peer_name ON sessions (wg_peer_name) WHERE wg_peer_name IS NOT NULL;
