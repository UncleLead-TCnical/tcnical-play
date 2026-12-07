-- tcnical Play core schema (SQLite >= 3.37, STRICT tables)
--
-- Conventions
--   * All timestamps are INTEGER unix epoch milliseconds (UTC).
--   * Columns ending in _enc hold AES-256-GCM ciphertext from core/crypto.js
--     (bound to the "<table>.<column>" purpose string). Never plaintext.
--   * Booleans are INTEGER 0/1 with CHECK constraints.
--   * IP addresses are TEXT dotted quads; range rules (PCs .10-.99, peers
--     .100-.250 inside 10.10.50.0/24) are configurable and enforced by the
--     application, so the schema only checks the shape.
--   * Plugin tables live in plugin migrations and are prefixed with the
--     plugin id (e.g. playtime_quota_*). They may reference core tables.

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- Users & access
-- ---------------------------------------------------------------------------

CREATE TABLE users (
  id                    INTEGER PRIMARY KEY,
  google_sub            TEXT    UNIQUE,                       -- Google "sub" claim; NULL until first sign-in
  email                 TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  email_verified        INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  name                  TEXT    NOT NULL DEFAULT '',
  avatar_url            TEXT,
  role                  TEXT    NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  status                TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'disabled')),
  -- First-launch setup: the name shown on the Windows account the agent creates.
  windows_display_name  TEXT    CHECK (windows_display_name IS NULL OR length(windows_display_name) BETWEEN 1 AND 64),
  -- Local account name derived once (e.g. "tcn-alex"), stable across PCs.
  windows_username      TEXT    UNIQUE CHECK (windows_username IS NULL OR windows_username GLOB '[a-z]*' AND length(windows_username) BETWEEN 3 AND 20),
  approved_by           INTEGER REFERENCES users (id) ON DELETE SET NULL,
  approved_at           INTEGER,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  last_login_at         INTEGER
) STRICT;

CREATE INDEX users_status ON users (status);

-- Pre-approved family e-mail addresses. A matching Google sign-in is approved
-- automatically (AUTO_APPROVE_ALLOWLIST=true) with the listed role. Anyone
-- else becomes a 'pending' user an admin must approve.
CREATE TABLE allowlist (
  email       TEXT    PRIMARY KEY COLLATE NOCASE,
  role        TEXT    NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  note        TEXT,
  added_by    INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL
) STRICT;

-- Server-side login sessions, so disabling a user or "sign out everywhere"
-- takes effect immediately. The cookie holds only the random id; the table
-- stores its SHA-256 hash.
CREATE TABLE http_sessions (
  id_hash       TEXT    PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  csrf_token    TEXT    NOT NULL,
  ip            TEXT,
  user_agent    TEXT,
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL
) STRICT;

CREATE INDEX http_sessions_user ON http_sessions (user_id);
CREATE INDEX http_sessions_expires ON http_sessions (expires_at);

-- Short-lived OAuth state/nonce/PKCE verifier rows (cleaned by a core job).
CREATE TABLE oauth_states (
  state          TEXT    PRIMARY KEY,
  nonce          TEXT    NOT NULL,
  code_verifier  TEXT    NOT NULL,
  return_to      TEXT,
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL
) STRICT;

-- ---------------------------------------------------------------------------
-- PC fleet
-- ---------------------------------------------------------------------------

CREATE TABLE pcs (
  id                      INTEGER PRIMARY KEY,
  slug                    TEXT    NOT NULL UNIQUE CHECK (slug GLOB '[a-z0-9]*' AND slug NOT GLOB '*[^a-z0-9-]*' AND length(slug) BETWEEN 2 AND 16),
  name                    TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  enabled                 INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  sort_order              INTEGER NOT NULL DEFAULT 100,

  -- Specs badge
  cpu                     TEXT,
  gpu                     TEXT,
  ram_gb                  INTEGER CHECK (ram_gb IS NULL OR ram_gb > 0),
  notes                   TEXT,
  image_url               TEXT,

  -- Network (static host on VLAN 50)
  ip_address              TEXT    NOT NULL UNIQUE CHECK (ip_address GLOB '[0-9]*.[0-9]*.[0-9]*.[0-9]*'),
  mac_address             TEXT    NOT NULL UNIQUE CHECK (mac_address GLOB '[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]:[0-9A-F][0-9A-F]'),
  -- OPNsense host alias holding the peer /32s currently allowed to reach this PC.
  firewall_alias          TEXT    NOT NULL UNIQUE CHECK (length(firewall_alias) BETWEEN 2 AND 32 AND firewall_alias NOT GLOB '*[^A-Za-z0-9_]*'),

  -- Windows host agent
  agent_port              INTEGER NOT NULL DEFAULT 47800 CHECK (agent_port BETWEEN 1 AND 65535),
  agent_token_enc         TEXT,                               -- per-PC HMAC secret; NULL = use AGENT_SHARED_SECRET
  agent_version           TEXT,

  -- Sunshine
  sunshine_port           INTEGER NOT NULL DEFAULT 47990 CHECK (sunshine_port BETWEEN 1 AND 65535),
  sunshine_username       TEXT,                               -- NULL = SUNSHINE_DEFAULT_USERNAME
  sunshine_password_enc   TEXT,                               -- NULL = SUNSHINE_DEFAULT_PASSWORD
  sunshine_cert_sha256    TEXT,                               -- optional pin of Sunshine's self-signed cert

  -- Live state (written by heartbeat / power actions)
  power_state             TEXT    NOT NULL DEFAULT 'unknown' CHECK (power_state IN ('unknown', 'online', 'sleeping', 'offline')),
  agent_status            TEXT    NOT NULL DEFAULT 'unknown' CHECK (agent_status IN ('unknown', 'healthy', 'degraded', 'unreachable')),
  sunshine_status         TEXT    NOT NULL DEFAULT 'unknown' CHECK (sunshine_status IN ('unknown', 'running', 'stopped', 'unreachable')),
  last_seen_at            INTEGER,
  last_heartbeat          TEXT    CHECK (last_heartbeat IS NULL OR json_valid(last_heartbeat)),

  created_by              INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL
) STRICT;

-- ---------------------------------------------------------------------------
-- Bookings
-- ---------------------------------------------------------------------------

CREATE TABLE bookings (
  id             INTEGER PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  pc_id          INTEGER NOT NULL REFERENCES pcs (id) ON DELETE CASCADE,
  starts_at      INTEGER NOT NULL,
  ends_at        INTEGER NOT NULL,
  status         TEXT    NOT NULL DEFAULT 'scheduled'
                   CHECK (status IN ('scheduled', 'active', 'completed', 'cancelled', 'expired', 'no_show')),
  source         TEXT    NOT NULL DEFAULT 'scheduled' CHECK (source IN ('scheduled', 'instant', 'admin')),
  note           TEXT,
  upcoming_notified_at INTEGER,                               -- onBookingUpcoming fired
  created_by     INTEGER REFERENCES users (id) ON DELETE SET NULL,
  cancelled_by   INTEGER REFERENCES users (id) ON DELETE SET NULL,
  cancel_reason  TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  CHECK (ends_at > starts_at)
) STRICT;

CREATE INDEX bookings_pc_time ON bookings (pc_id, starts_at, ends_at) WHERE status IN ('scheduled', 'active');
CREATE INDEX bookings_user_time ON bookings (user_id, starts_at);
CREATE INDEX bookings_status_start ON bookings (status, starts_at);

-- Last line of defence against double-booking: even if two requests race
-- past the application check, the second write aborts with BOOKING_OVERLAP.
-- Intervals are half-open [starts_at, ends_at), so back-to-back slots are fine.
CREATE TRIGGER bookings_no_overlap_insert
BEFORE INSERT ON bookings
WHEN NEW.status IN ('scheduled', 'active')
BEGIN
  SELECT RAISE(ABORT, 'BOOKING_OVERLAP')
  WHERE EXISTS (
    SELECT 1 FROM bookings b
    WHERE b.pc_id = NEW.pc_id
      AND b.status IN ('scheduled', 'active')
      AND b.starts_at < NEW.ends_at
      AND NEW.starts_at < b.ends_at
  );
END;

CREATE TRIGGER bookings_no_overlap_update
BEFORE UPDATE OF pc_id, starts_at, ends_at, status ON bookings
WHEN NEW.status IN ('scheduled', 'active')
BEGIN
  SELECT RAISE(ABORT, 'BOOKING_OVERLAP')
  WHERE EXISTS (
    SELECT 1 FROM bookings b
    WHERE b.pc_id = NEW.pc_id
      AND b.id <> NEW.id
      AND b.status IN ('scheduled', 'active')
      AND b.starts_at < NEW.ends_at
      AND NEW.starts_at < b.ends_at
  );
END;

-- ---------------------------------------------------------------------------
-- Sessions (one per started booking) and their revocation trail
-- ---------------------------------------------------------------------------

CREATE TABLE sessions (
  id                      INTEGER PRIMARY KEY,
  booking_id              INTEGER NOT NULL UNIQUE REFERENCES bookings (id) ON DELETE CASCADE,
  user_id                 INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  pc_id                   INTEGER NOT NULL REFERENCES pcs (id) ON DELETE CASCADE,
  status                  TEXT    NOT NULL DEFAULT 'provisioning'
                            CHECK (status IN ('provisioning', 'active', 'ending', 'ended', 'failed')),
  started_at              INTEGER,                            -- set when status becomes active
  ends_at                 INTEGER NOT NULL,                   -- scheduled end (booking end, may be cut by quota)
  ended_at                INTEGER,
  end_reason              TEXT    CHECK (end_reason IS NULL OR end_reason IN
                            ('user_disconnect', 'expired', 'admin_revoke', 'quota', 'pc_offline', 'provision_failed', 'error')),
  ended_by                INTEGER REFERENCES users (id) ON DELETE SET NULL,

  -- WireGuard (OPNsense peer)
  wg_peer_ip              TEXT    CHECK (wg_peer_ip IS NULL OR wg_peer_ip GLOB '[0-9]*.[0-9]*.[0-9]*.[0-9]*'),
  wg_peer_uuid            TEXT,                               -- OPNsense client uuid
  wg_peer_name            TEXT,                               -- "tcnical-s<id>-<pc>" (orphan scan key)
  wg_public_key           TEXT,
  wg_private_key_enc      TEXT,                               -- wiped (NULL) once the session ends
  wg_psk_enc              TEXT,                               -- wiped (NULL) once the session ends
  config_downloaded_at    INTEGER,

  -- Sunshine pairing
  sunshine_client_name    TEXT,                               -- "tcnical-s<id>"
  sunshine_client_uuid    TEXT,
  sunshine_paired_at      INTEGER,

  -- Windows account prepared by the agent
  windows_username        TEXT,

  -- Revocation checkpoints (each step idempotent; reconciler retries until all set)
  firewall_allowed_at     INTEGER,
  firewall_revoked_at     INTEGER,
  states_killed_at        INTEGER,
  sunshine_revoked_at     INTEGER,
  wg_revoked_at           INTEGER,
  agent_teardown_at       INTEGER,
  revoke_attempts         INTEGER NOT NULL DEFAULT 0,
  revoke_last_error       TEXT,
  revoke_next_attempt_at  INTEGER,

  last_warning_minutes    INTEGER,                            -- smallest SESSION_WARNING_MINUTES already sent
  created_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL
) STRICT;

-- One live session per PC and per peer IP. 'ending' keeps the IP reserved
-- until OPNsense confirmed the peer is gone, so an address is never handed
-- to a new session while the old peer may still exist.
CREATE UNIQUE INDEX sessions_live_pc ON sessions (pc_id) WHERE status IN ('provisioning', 'active', 'ending');
CREATE UNIQUE INDEX sessions_live_peer_ip ON sessions (wg_peer_ip) WHERE wg_peer_ip IS NOT NULL AND status IN ('provisioning', 'active', 'ending');
CREATE INDEX sessions_user ON sessions (user_id, started_at);
CREATE INDEX sessions_status_ends ON sessions (status, ends_at);
CREATE INDEX sessions_revoke_queue ON sessions (revoke_next_attempt_at) WHERE status = 'ending';

-- Per-session Windows display-name prompt answers and pairing PIN attempts
-- are not stored; the PIN is forwarded to the agent and discarded.

-- ---------------------------------------------------------------------------
-- Notifications (toasts / session warnings delivered over SSE)
-- ---------------------------------------------------------------------------

CREATE TABLE notifications (
  id          INTEGER PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind        TEXT    NOT NULL CHECK (kind IN ('info', 'success', 'warning', 'error')),
  title       TEXT    NOT NULL,
  body        TEXT,
  session_id  INTEGER REFERENCES sessions (id) ON DELETE CASCADE,
  source      TEXT    NOT NULL DEFAULT 'core',                -- 'core' or plugin id
  created_at  INTEGER NOT NULL,
  read_at     INTEGER
) STRICT;

CREATE INDEX notifications_user_unread ON notifications (user_id, created_at) WHERE read_at IS NULL;

-- ---------------------------------------------------------------------------
-- Audit / revocation log
-- ---------------------------------------------------------------------------

CREATE TABLE audit_log (
  id             INTEGER PRIMARY KEY,
  ts             INTEGER NOT NULL,
  actor_type     TEXT    NOT NULL CHECK (actor_type IN ('user', 'system', 'plugin', 'agent')),
  actor_user_id  INTEGER REFERENCES users (id) ON DELETE SET NULL,
  source         TEXT    NOT NULL DEFAULT 'core',             -- 'core' or plugin id
  action         TEXT    NOT NULL,                            -- e.g. session.revoke.wireguard, booking.created
  target_type    TEXT,                                        -- user | pc | booking | session | plugin
  target_id      TEXT,
  severity       TEXT    NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warn', 'error')),
  details        TEXT    CHECK (details IS NULL OR json_valid(details)),
  ip             TEXT
) STRICT;

CREATE INDEX audit_log_ts ON audit_log (ts);
CREATE INDEX audit_log_target ON audit_log (target_type, target_id, ts);
CREATE INDEX audit_log_action ON audit_log (action, ts);

-- ---------------------------------------------------------------------------
-- Plugin bookkeeping
-- ---------------------------------------------------------------------------

CREATE TABLE plugin_state (
  plugin_id     TEXT    PRIMARY KEY,
  enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),   -- admin toggle
  version       TEXT    NOT NULL,
  status        TEXT    NOT NULL CHECK (status IN ('not-loaded', 'failed', 'disabled', 'active')),
  last_error    TEXT,
  installed_at  INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
) STRICT;

-- Namespaced key/value store for small plugin state (JSON values).
CREATE TABLE plugin_kv (
  plugin_id   TEXT    NOT NULL,
  key         TEXT    NOT NULL,
  value       TEXT    NOT NULL CHECK (json_valid(value)),
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, key)
) STRICT;

-- Replay protection for signed agent callbacks (nonce seen within skew window).
CREATE TABLE agent_nonces (
  nonce       TEXT    PRIMARY KEY,
  pc_id       INTEGER REFERENCES pcs (id) ON DELETE CASCADE,
  expires_at  INTEGER NOT NULL
) STRICT;

CREATE INDEX agent_nonces_expires ON agent_nonces (expires_at);

-- ---------------------------------------------------------------------------
-- Views used by the fleet grid and booking calendar
-- ---------------------------------------------------------------------------

-- Live session (if any) per PC with the player's name.
CREATE VIEW v_pc_live_session AS
SELECT s.pc_id,
       s.id         AS session_id,
       s.status     AS session_status,
       s.started_at,
       s.ends_at,
       s.wg_peer_ip,
       u.id         AS user_id,
       COALESCE(u.windows_display_name, u.name) AS player_name
FROM sessions s
JOIN users u ON u.id = s.user_id
WHERE s.status IN ('provisioning', 'active', 'ending');

-- Next scheduled booking per PC (application filters starts_at > now).
CREATE VIEW v_pc_next_booking AS
SELECT b.pc_id,
       b.id AS booking_id,
       b.user_id,
       b.starts_at,
       b.ends_at
FROM bookings b
WHERE b.status = 'scheduled'
  AND b.starts_at = (
    SELECT MIN(b2.starts_at) FROM bookings b2
    WHERE b2.pc_id = b.pc_id AND b2.status = 'scheduled'
  );
