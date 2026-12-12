-- Persistent per-user WireGuard profiles (docs/VPN_PROFILES.md).
-- Additive: with WG_PERSISTENT_PROFILES=false (default) nothing writes here
-- and sessions keep their own per-session peer.

CREATE TABLE vpn_profiles (
  id                     INTEGER PRIMARY KEY,
  user_id                INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- provisioning: address reserved, peer not (yet) on OPNsense
  -- active: peer on OPNsense, config downloadable
  -- revoking: server-side revocation in progress / being retried
  -- revoked: peer deleted, keys wiped (kept for history)
  status                 TEXT    NOT NULL DEFAULT 'provisioning'
                           CHECK (status IN ('provisioning', 'active', 'revoking', 'revoked')),
  peer_ip                TEXT    NOT NULL CHECK (peer_ip GLOB '[0-9]*.[0-9]*.[0-9]*.[0-9]*'),
  peer_name              TEXT,                               -- OPNsense client name, tcnical-u<user>-p<id>
  peer_uuid              TEXT,                               -- OPNsense client uuid
  public_key             TEXT,
  private_key_enc        TEXT,                               -- AES-GCM, wiped on revocation
  psk_enc                TEXT,                               -- AES-GCM, wiped on revocation
  created_at             INTEGER NOT NULL,
  activated_at           INTEGER,
  last_downloaded_at     INTEGER,
  updated_at             INTEGER NOT NULL,
  revoke_reason          TEXT    CHECK (revoke_reason IS NULL OR revoke_reason IN
                           ('user_reset', 'user_disabled', 'admin')),
  revoked_by             INTEGER REFERENCES users (id) ON DELETE SET NULL,
  revoke_requested_at    INTEGER,
  revoked_at             INTEGER,
  revoke_attempts        INTEGER NOT NULL DEFAULT 0,
  revoke_last_error      TEXT,
  revoke_next_attempt_at INTEGER
);

-- At most one live profile per user, and a live address is never shared.
CREATE UNIQUE INDEX vpn_profiles_live_user ON vpn_profiles (user_id) WHERE status <> 'revoked';
CREATE UNIQUE INDEX vpn_profiles_live_ip ON vpn_profiles (peer_ip) WHERE status <> 'revoked';
CREATE INDEX vpn_profiles_retry ON vpn_profiles (revoke_next_attempt_at) WHERE status = 'revoking';

-- Sessions that ran over a persistent profile (NULL = per-session peer).
ALTER TABLE sessions ADD COLUMN vpn_profile_id INTEGER REFERENCES vpn_profiles (id) ON DELETE SET NULL;
