# Database schema

SQLite (WAL mode) via `better-sqlite3`. One file at `DATABASE_PATH`
(default `/var/lib/tcnical-play/tcnical-play.db`), forward-only SQL
migrations, online backups with `sqlite3 <db> ".backup <file>"`.

- Core schema: `server/src/db/migrations/001_core.sql`, `002_session_end_source.sql` (why a session's end moved: booking/quota/admin; PIN attempts)
- Wake-on-LAN & Power: `server/src/plugins/wol-power/migrations/001_power.sql`
- Playtime & Quota: `server/src/plugins/playtime-quota/migrations/001_playtime.sql`
- Devices Profile: `server/src/plugins/device-profiles/migrations/001_device_profiles.sql`, `002_color_profiles.sql` (HDR/SDR colour profile per device)
- Core `007_session_display.sql`: `sessions.device_profile_id` and `sessions.color_profile` (HDR_COLOR_PROFILES.md)

Conventions: timestamps are UTC unix **milliseconds**; `_enc` columns hold
AES-256-GCM ciphertext (`APP_ENCRYPTION_KEY`, purpose-bound); tables are
`STRICT`; plugin tables carry the plugin's prefix.

## Entity relationships

```mermaid
erDiagram
  users ||--o{ http_sessions : "signs in"
  users ||--o{ bookings : makes
  pcs   ||--o{ bookings : "is booked"
  bookings ||--o| sessions : "starts"
  users ||--o{ sessions : plays
  pcs   ||--o{ sessions : hosts
  users ||--o{ notifications : receives
  sessions ||--o{ notifications : about
  users ||--o{ audit_log : acts
  pcs ||--o{ wol_power_actions : "power history"
  pcs ||--o| wol_power_pc_settings : overrides
  users ||--o| playtime_quota_policies : limits
  users ||--o{ playtime_quota_bonuses : "extra time"
  users ||--o{ playtime_quota_daily : "played"
  sessions ||--o| playtime_quota_session_progress : "counted"
  sessions ||--o{ playtime_quota_warnings : "warned"
```

## Core tables

| Table | Purpose | Key rules |
|-------|---------|-----------|
| `users` | Google accounts, role (`admin`/`member`), status (`pending`/`approved`/`disabled`), first-launch Windows display name and stable local username, `ui_profile` (`auto`/`standard`/`tablet`, [tablet & handheld mode](TABLET_HANDHELD.md)) | e-mail unique (case-insensitive); `google_sub` unique |
| `allowlist` | family e-mails pre-approved with a role | matched on first sign-in |
| `http_sessions` | server-side login sessions (hash of cookie id) + CSRF token | deleting rows signs users out everywhere |
| `oauth_states` | OAuth `state`, `nonce`, PKCE verifier, return path | short-lived, cleaned by a job |
| `pcs` | fleet: specs, static IP, MAC, firewall alias, agent port/token, Sunshine credentials/cert pin, live power/agent/Sunshine state, `host_os` (`windows`; `linux` listed but refuses sessions) | IP, MAC, slug, alias unique; MAC stored upper-case `AA:BB:…` |
| `bookings` | reservations per PC | `ends_at > starts_at`; **triggers abort overlapping `scheduled`/`active` bookings on the same PC** (`BOOKING_OVERLAP`), half-open intervals so back-to-back slots work |
| `sessions` | one per started booking: WireGuard peer (IP, OPNsense uuid, keys), Sunshine client, Windows user, revocation checkpoints and retry state, `input_profile` the client reported (`standard`/`tablet`/NULL) | **unique live session per PC** and **unique live peer IP** (partial indexes over `provisioning`/`active`/`ending`) |
| `vpn_profiles` | persistent per-user WireGuard profiles (`WG_PERSISTENT_PROFILES=true`, [VPN_PROFILES.md](VPN_PROFILES.md)): address, OPNsense peer, encrypted keys, `status` (`provisioning`/`active`/`revoking`/`revoked`), revocation reason and retry state; `sessions.vpn_profile_id` links sessions that used one | **one non-revoked profile per user** and **per address** (partial unique indexes); keys wiped on revocation |
| `session_participants` | co-op guests of a session (`COOP_ENABLED=true`, [COOP.md](COOP.md)): `origin` (`invite`/`request`), `purpose`, `scope`, `status` (`pending`/`approved`/`revoking`/`ended`), `end_reason`, the guest's VPN profile address, their Sunshine client, revocation checkpoints and retry state | **one open row per user and session** (partial unique index); access exists only while `approved` |
| `notifications` | toasts and session warnings, delivered over SSE | |
| `audit_log` | every security-relevant action: logins, approvals, bookings, provisioning, each revocation step, power actions, plugin failures and vetoes | indexed by time, target, action |
| `plugin_state` | per-plugin admin toggle, version, load status, last error | |
| `plugin_kv` | namespaced JSON key/value store for plugins | |
| `agent_nonces` | replay protection for signed agent callbacks | expired rows pruned |
| `schema_migrations` | applied migrations per scope (`core` or plugin id) with checksums | editing an applied file is refused |

Views: `v_pc_live_session` (who is playing where) and `v_pc_next_booking`
(next reservation per PC) feed the fleet grid's "current player" and
"Next available" fields.

## Session state machine

```
            beforeSessionStart guard
 booking ───────────────► provisioning ──(peer + alias + agent ok)──► active
 (scheduled)                    │                                        │
                                │ timeout / error                        │ disconnect, expiry,
                                ▼                                        │ admin revoke, quota
                              failed ◄───(nothing was created)           ▼
                                └──(something was created)──────────► ending ──(all revocation
                                                                         ▲       steps confirmed)──► ended
                                                                         └── retry with back-off
```

`ending` keeps the peer IP and the PC reserved until OPNsense and Sunshine
confirmed removal, so a half-revoked peer can never be reused.

## Booking statuses

`scheduled → active → completed`; `scheduled → cancelled` (owner/admin);
`scheduled → no_show` (nobody connected within `BOOKING_NO_SHOW_GRACE_MINUTES`);
`active → expired` (session ended by time). Only `scheduled` and `active`
occupy the calendar.

## Plugin tables

**wol-power**
- `wol_power_actions`: every wake/shutdown/restart/cancel with trigger
  (`manual`, `booking_upcoming`, `session_start`, `session_end`, `idle`),
  method (`udp`, `opnsense`, `agent`), status, attempts and error.
- `wol_power_pc_settings`: per-PC overrides for auto-wake, auto-shutdown and
  shutdown delay.

**playtime-quota**
- `playtime_quota_policies`: per-user daily/weekly minutes (NULL = unlimited).
- `playtime_quota_bonuses`: one-off extra minutes for a given day.
- `playtime_quota_daily`: seconds played per user/PC/day (midnight-split),
  updated incrementally while a session runs and finalised at session end.
- `playtime_quota_session_progress`: how much of a live session is already
  counted, so the rollup is idempotent across restarts.
- `playtime_quota_warnings`: thresholds already announced per session.

**device-profiles**
- `device_profiles_items`: a user's devices with resolution and refresh rate
  (names unique per user; also the modes of the virtual display with
  `VIRTUAL_DISPLAY=true`), and the HDR/SDR colour profile: `color_mode`,
  `hdr_peak_nits`, `sdr_white_nits`, and what Auto-Detect found
  (`client_hdr`, `client_gamut`, `detected_at`).

## Commands

```bash
# Linux server, from /opt/tcnical-play
sudo -u tcnical TCNICAL_ENV_FILE=/etc/tcnical-play/tcnical-play.env npm run db:migrate
sudo -u tcnical TCNICAL_ENV_FILE=/etc/tcnical-play/tcnical-play.env npm run db:status
sudo -u tcnical sqlite3 /var/lib/tcnical-play/tcnical-play.db ".backup /var/backups/tcnical-play/manual-$(date +%F).db"
```
