-- Co-op / shared sessions (docs/COOP.md). Additive: nothing writes here
-- unless COOP_ENABLED=true.

CREATE TABLE session_participants (
  id                   INTEGER PRIMARY KEY,
  session_id           INTEGER NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  user_id              INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- invite: the owner asked this user; request: this user asked the owner.
  origin               TEXT    NOT NULL CHECK (origin IN ('invite', 'request')),
  created_by           INTEGER REFERENCES users (id) ON DELETE SET NULL,
  purpose              TEXT    NOT NULL DEFAULT 'gaming' CHECK (purpose IN ('gaming', 'work')),
  -- What the participant may do. view_only is accepted only when the host can enforce it.
  scope                TEXT    NOT NULL DEFAULT 'view_and_input' CHECK (scope IN ('view_and_input', 'view_only')),
  message              TEXT    CHECK (message IS NULL OR length(message) <= 200),
  -- pending: waiting for the other side; approved: network access granted;
  -- revoking: access being removed (retried); ended: see end_reason.
  status               TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'revoking', 'ended')),
  end_reason           TEXT    CHECK (end_reason IS NULL OR end_reason IN
                         ('declined', 'cancelled', 'revoked', 'left', 'session_ended', 'user_disabled', 'vpn_revoked', 'admin')),
  ended_by             INTEGER REFERENCES users (id) ON DELETE SET NULL,
  vpn_profile_id       INTEGER REFERENCES vpn_profiles (id) ON DELETE SET NULL,
  peer_ip              TEXT    CHECK (peer_ip IS NULL OR peer_ip GLOB '[0-9]*.[0-9]*.[0-9]*.[0-9]*'),
  sunshine_client_name TEXT,
  sunshine_client_uuid TEXT,
  sunshine_paired_at   INTEGER,
  pair_attempts        INTEGER NOT NULL DEFAULT 0,
  created_at           INTEGER NOT NULL,
  responded_at         INTEGER,
  approved_at          INTEGER,
  ended_at             INTEGER,
  -- revocation checkpoints
  firewall_allowed_at  INTEGER,
  firewall_revoked_at  INTEGER,
  states_killed_at     INTEGER,
  sunshine_revoked_at  INTEGER,
  revoke_attempts      INTEGER NOT NULL DEFAULT 0,
  revoke_last_error    TEXT,
  revoke_next_attempt_at INTEGER,
  updated_at           INTEGER NOT NULL
);

-- One open invite/request/participation per user and session.
CREATE UNIQUE INDEX session_participants_open ON session_participants (session_id, user_id) WHERE status IN ('pending', 'approved', 'revoking');
CREATE INDEX session_participants_user ON session_participants (user_id, status);
CREATE INDEX session_participants_retry ON session_participants (revoke_next_attempt_at) WHERE revoke_next_attempt_at IS NOT NULL;
