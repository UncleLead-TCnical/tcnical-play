# HTTP API and Windows agent contract

Base URL: `https://play.tcnical.com`. All JSON. Errors always look like
`{ "error": "CODE", "message": "user-facing text", "details"?: {...}, "plugin"?: "id" }`.

## Conventions

- **Auth:** HttpOnly cookie `tcnical_sid` set by the Google callback.
- **CSRF:** every `POST/PUT/PATCH/DELETE` under `/api` (and `/auth/logout`)
  must send `X-CSRF-Token: <csrfToken from GET /api/me>`. A cross-site
  `Origin` header is refused (`403 BAD_ORIGIN`).
- **Times:** UTC epoch milliseconds. Calendar days and quotas use `APP_TIMEZONE`.
- **Roles:** `member` routes need an approved account; `/api/admin/*` needs an approved admin.
- **Rate limits:** `RATE_LIMIT_MAX` per `RATE_LIMIT_WINDOW_SECONDS` per client;
  stricter on sign-in, booking, connect and pairing (`429 RATE_LIMITED`).
- **Realtime:** `GET /api/events` (Server-Sent Events).

## Sign-in

| Method | Path | Notes |
|--------|------|-------|
| GET | `/auth/google?returnTo=/path` | redirects to Google (state + nonce + PKCE) |
| GET | `/auth/google/callback` | Google redirect URI; on success redirects to `returnTo` (approved) or `/pending`; on failure to `/login?error=cancelled\|not_allowed\|state_mismatch\|expired\|login_failed` |
| POST | `/auth/logout` | 204 |

## Member API

| Method | Path | Body / query | Result |
|--------|------|--------------|--------|
| GET | `/api/health` | – (public) | `{ ok, service, version, uptimeSeconds, db }` |
| GET | `/api/me` | – | `{ user, csrfToken, needsDisplayName, pendingApproval, app: { name, url, timezone, booking: {...}, sessionWarningMinutes, tabletHandheld: { mode, hostTouchHelpers }, vpn: { persistentProfiles, fullTunnel }, coop: { enabled, maxParticipants } } }`; `user.uiProfile` is `auto`, `standard` or `tablet` |
| PUT | `/api/me/preferences` | `{ uiProfile?: "auto"\|"standard"\|"tablet", forceTabletMode?: boolean }` (at least one) | `{ user }`: account-wide tablet & handheld preference (a device-local choice in the browser still wins); `forceTabletMode` asks the gaming PC to force Windows tablet mode for the user's next sessions (only acted on when `app.tabletHandheld.hostTabletMode` is true) |
| PUT | `/api/me/display-name` | `{ displayName }` | first-launch Windows display name; allocates `windowsUsername` once (`<name>`, `<name>2`, ...; must match `^[a-z][a-z0-9]{0,19}$`, the agent's rule) |
| GET | `/api/me/vpn` | – | `{ enabled, profile }`: the caller's persistent WireGuard profile (`WG_PERSISTENT_PROFILES=true`, [VPN_PROFILES.md](VPN_PROFILES.md)); `profile: { id, status: provisioning\|active\|revoking\|revoked, peerIp, allowedIps, createdAt, activatedAt, lastDownloadedAt, revokedAt, revokeReason, lastHandshakeAt }` or `null` |
| POST | `/api/me/vpn` | – | one-time setup, idempotent: `{ profile }`; `404 VPN_PROFILES_DISABLED`, `409 VPN_REVOKING`, `503 POOL_EXHAUSTED` |
| GET | `/api/me/vpn/config` | – | `{ fileName, config, qrSvg, peerIp, allowedIps }` (`no-store`); `409 VPN_NOT_SET_UP` |
| GET | `/api/me/vpn/config/download` | – | `<username>vpn.conf` attachment |
| POST | `/api/me/vpn/reset` | – | revoke + new keys: `{ profile }`; `409 VPN_IN_USE` during a session |
| GET | `/api/notifications?unread=1` | – | `{ notifications }` |
| POST | `/api/notifications/read` | `{ ids? }` (omit = all) | `{ updated }` |
| GET | `/api/plugins/manifest` | – | `{ plugins: [{ id, name, apiBase, adminTabs, fleetCardActions, sessionPanels, userMenuItems }] }` |
| GET | `/api/events` | – | SSE: `hello`, `notification`, `pc_status`, `fleet`, `bookings`, `session`, `session_progress`, `plugins`, `coop` (participant DTO, to the guest and the owner); admins also `audit`, `session_admin` |
| GET | `/api/pcs` | – | fleet: `{ id, slug, name, specs, ipAddress, status, powerState, currentSession, nextBooking, nextAvailableAt, coopReady, … }`; `coopReady`: a running session here can take co-op guests |
| GET | `/api/pcs/:id` | – | one PC |
| GET | `/api/bookings` | `from, to, pcId?, mine=1?, include=all?` (≤ 62 days) | `{ from, to, bookings }` (others' bookings show only the player name) |
| POST | `/api/bookings` | `{ pcId, startsAt, endsAt, note? }` | `201 { booking }`; `409 BOOKING_OVERLAP / USER_BUSY / TOO_MANY_BOOKINGS / QUOTA_DAILY / QUOTA_WEEKLY`, `400 UNALIGNED / TOO_SHORT / TOO_LONG / IN_PAST / TOO_FAR` |
| DELETE | `/api/bookings/:id` | – | cancel (owner before start; admin anytime) |
| GET | `/api/sessions/current` | – | `{ sessions }` live sessions of the caller |
| POST | `/api/sessions` | `{ bookingId, clientProfile?, forceTabletMode?, deviceProfileId? }` | `202 { session }` status `provisioning`; progress via SSE. `deviceProfileId`: the Devices Profile entry for this device (HDR_COLOR_PROFILES.md); recorded as `session.deviceProfileId`, the resolved colour mode as `session.colorProfile` `{ mode, effective, reason, warnings[], hostHdr, device?, checkedByHost? }` |
| POST | `/api/sessions/connect-now` | `{ pcId, minutes, clientProfile?, forceTabletMode?, deviceProfileId? }` | `202 { booking, session }` instant booking + session. `clientProfile` (`standard`\|`tablet`) is recorded as `session.inputProfile`; `forceTabletMode` overrides the account preference for this session and is recorded as `session.forceTabletMode` (always `false` unless `HOST_TOUCH_HELPERS=true`) |
| GET | `/api/sessions/:id` | – | `{ session: { status, endsAt, secondsLeft, peerIp, pc, configAvailable, vpnProfile, sunshinePaired, windowsUsername, … } }`; `vpnProfile: true` = the session runs over the user's persistent profile (its config endpoints return that profile's file) |
| GET | `/api/sessions/:id/config` | – | `{ fileName, config, qrSvg, pcIp, peerIp }` (owner, active only, `no-store`) |
| GET | `/api/sessions/:id/config/download` | – | `tcnical-session-<pc>.conf` attachment |
| POST | `/api/sessions/:id/pair` | `{ pin: "1234" }` | forwards the Moonlight PIN to Sunshine; `400 PIN_REJECTED`, max 5 attempts |
| POST | `/api/sessions/:id/extend` | `{ minutes }` (steps of `BOOKING_SLOT_MINUTES`) | adds time to an active session; `409 BOOKING_OVERLAP / TOO_LONG / QUOTA_EXCEEDED / SESSION_NOT_ACTIVE`. `session.maxEndsAt` = latest possible end |
| POST | `/api/sessions/:id/disconnect` | – | ends the session and revokes access; returns the session (`ended`, or `ending` while a retry is pending) |

| GET | `/api/coop` | – | `{ enabled, items }`: the caller's invitations, requests and participations ([COOP.md](COOP.md)); item: `{ id, sessionId, origin: invite\|request, purpose: gaming\|work, scope, message, status: pending\|approved\|revoking\|ended, endReason, owner: { id, name }, guest: { id, name }, pc: { id, name, ipAddress (guest, approved only) }, sessionEndsAt, peerIp (guest only), paired }` |
| GET | `/api/coop/:id` | – | `{ participant }` (guest, owner or admin) |
| POST | `/api/coop/:id/accept` | – | invited user accepts / owner approves a request: `{ participant }` (`approved`); `403`, `409 COOP_NOT_PENDING / COOP_FULL / COOP_HOST_SINGLE_CLIENT / COOP_AGENT_TOO_OLD / SESSION_NOT_ACTIVE` |
| POST | `/api/coop/:id/decline` | – | decline (other side) or cancel (own side) a pending one |
| POST | `/api/coop/:id/revoke` | – | owner/admin removes a guest, or the guest leaves; firewall, states and the guest's Sunshine client go at once (`ended`, or `revoking` while a retry is pending) |
| POST | `/api/coop/:id/pair` | `{ pin }` | guest pairs Moonlight from their own VPN address; max 5 attempts |
| GET | `/api/sessions/:id/coop` | – | owner/admin: `{ available, reason, capacity, viewOnly, maxParticipants, participants }` |
| GET | `/api/sessions/:id/coop/candidates` | – | owner: `{ users: [{ id, name }] }` (display names only) |
| POST | `/api/sessions/:id/coop/invites` | `{ userId, purpose?, scope? }` | owner: `201 { participant }`; `409 COOP_ALREADY_OPEN / COOP_SCOPE_UNSUPPORTED` |
| POST | `/api/sessions/:id/coop/requests` | `{ purpose?, scope?, message? (≤ 200) }` | `201 { participant }`; `400 SELF_REQUEST` |

Session errors: `409 VPN_BUSY / VPN_REVOKING / NEEDS_DISPLAY_NAME / TOO_EARLY / BOOKING_OVER / PC_BUSY / PC_BOOKED_SOON / QUOTA_EXHAUSTED`, `503 POOL_EXHAUSTED`.

## Admin API (`/api/admin`)

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/overview` | KPIs (`activeSessions`, `onlinePcs`, `totalPcs`, `weeklyPlaytimeSeconds`, `pendingUsers`, `upcomingBookings`, `revocationsPending`, `sseConnections`) + fleet |
| GET | `/users?status=` | users, each with `vpn: { status, peerIp, revokedAt }` or `null` |
| POST | `/users/:id/vpn/revoke` | server-side revocation of the user's persistent VPN profile: ends live sessions on it, removes the peer, wipes keys → `{ profile }` (`status: revoking` while a retry is pending) |
| PATCH | `/users/:id` | `{ status?: pending\|approved\|disabled, role?: admin\|member }` (disabling signs the user out) |
| POST | `/users/:id/sign-out` | end all of a user's logins |
| GET/POST | `/allowlist` | list / add `{ email, role, note }`; list rows carry `source`: `admin` (table) or `env` (`ALLOWLIST_EMAILS`, read-only) |
| DELETE | `/allowlist/:email` | remove; `409 ENV_ALLOWLIST` for an address that only comes from `ALLOWLIST_EMAILS` |
| GET | `/pcs` | fleet with network, agent and Sunshine details |
| POST | `/pcs` | Add PC: `{ slug, name, ipAddress (10.10.50.10-.99), macAddress, cpu?, gpu?, ramGb?, notes?, agentPort?, agentToken?, sunshinePort?, sunshineUsername?, sunshinePassword?, sunshineCertSha256?, firewallAlias? }` |
| PATCH | `/pcs/:id` | edit / enable / disable (secrets write-only) |
| DELETE | `/pcs/:id` | remove (refused during a session) |
| POST | `/pcs/:id/rotate-agent-token` | new per-PC agent secret, shown once |
| POST | `/pcs/:id/check` | live agent health + alias existence |
| GET | `/sessions?status=` | sessions incl. revocation checkpoints |
| POST | `/sessions/:id/revoke` | end now (`admin_revoke`) |
| POST | `/sessions/:id/retry-revocation` | run pending revocation steps now |
| POST | `/sessions/:id/shorten` | `{ endsAt }` |
| POST | `/bookings` | book for a user `{ userId, pcId, startsAt, endsAt }` (no min/max/quota) |
| GET | `/audit` | `limit, before, action (prefix), targetType, targetId, severity` |
| GET | `/plugins` · POST `/plugins/:id/enable\|disable` | module states, runtime toggle |
| GET | `/jobs` · POST `/jobs/:key/run` | scheduler status, run now |
| GET | `/diagnostics` | redacted config, OPNsense reachability, migrations |

## Module APIs

**Wake-on-LAN & Power** (`/api/plugins/wol-power`)

| Method | Path | Who |
|--------|------|-----|
| POST | `/pcs/:pcId/wake` | admin; members for a free PC or their booking within the hour |
| POST | `/pcs/:pcId/shutdown` | admin, `{ delaySeconds?, force? }` |
| POST | `/pcs/:pcId/restart` | admin |
| POST | `/pcs/:pcId/cancel-shutdown` | admin |
| GET | `/actions?pcId=` | admin, power history |
| GET/PUT | `/pcs/:pcId/settings` | admin, `{ autoWake, autoShutdown, shutdownDelayMinutes }` (null = default) |

**Playtime & Quota** (`/api/plugins/playtime-quota`)

| Method | Path | Who |
|--------|------|-----|
| GET | `/me` | usage, limits, remaining, last 14 days |
| GET | `/stats?days=7` | admin: per user, per PC, per day |
| GET | `/policies` · PUT/DELETE `/policies/:userId` | admin: `{ enabled, dailyMinutes, weeklyMinutes }` (null = unlimited) |
| GET/POST | `/bonuses` · DELETE `/bonuses/:id` | admin: `{ userId, day?, extraMinutes, reason? }` |
| GET | `/users/:userId/usage` | admin |

**Devices Profile** (`/api/plugins/device-profiles`)

Each approved user sees and changes only their own devices; anyone else's id answers 404.

| Method | Path | Body / result |
|--------|------|---------------|
| GET | `/profiles` | `{ profiles: [{ id, name, width, height, refreshHz, color: { mode, hdrPeakNits, sdrWhiteNits, clientHdr, clientGamut, detectedAt }, updatedAt }] }` |
| POST | `/profiles` | `{ name, width, height, refreshHz, colorMode?, hdrPeakNits?, sdrWhiteNits?, detected? }`: sides 240-15360, 24-540 Hz (fractions allowed), max 20 devices; `colorMode` `auto` (default) \| `hdr` \| `sdr`, `hdrPeakNits` 100-10000 or null, `sdrWhiteNits` 80-480 or null, `detected: { hdr: bool\|null, gamut: 'srgb'\|'p3'\|'rec2020'\|null }` or null (HDR_COLOR_PROFILES.md) |
| PUT · DELETE | `/profiles/:id` | same body (colour fields left out keep their value) · none |

## Windows host agent contract (implemented in Phase 4: agent/agent.ps1)

`http://<pc-ip>:47800`, reachable only from `BACKEND_SERVER_IP`.
Every request carries:

```
X-Tcnical-Timestamp: <unix seconds>
X-Tcnical-Nonce:     <random, single use>
X-Tcnical-Signature: hex(HMAC-SHA256(secret, METHOD \n PATH \n TIMESTAMP \n NONCE \n hex(SHA256(body))))
```

The agent rejects skew beyond `AGENT_CLOCK_SKEW_SECONDS` (60 s) and reused
nonces. `secret` is the PC's own token if one was set in the admin console,
otherwise `AGENT_SHARED_SECRET`.

| Method | Path | Body | Response |
|--------|------|------|----------|
| GET | `/health` | – | `{ ok, hostname, version, uptimeSeconds, sunshine: { running, version, maxClients }, activeUser, idleSeconds, pendingShutdown, capabilities }`; `capabilities` (agent 1.1+) lists optional features, e.g. `"input-profile"`, `"tablet-mode"` (agent 1.2+), `"coop"` (agent 1.3+), `"color-profile"` (agent 1.6+); `maxClients` = Sunshine `channels` (default 1). Agent 1.6 adds `display: { hdrCapable, outputs[], virtualDisplay: { installed, hdr }, error }` from the monitors' EDIDs (HDR_COLOR_PROFILES.md) |
| POST | `/session/prepare` | `{ sessionId, username, displayName, inputProfile?, tabletMode?, virtualDisplay?, colorProfile? }` | `{ ok, username, created, inputProfile, tabletMode }`: `New-LocalUser -FullName displayName`, member of `Users`. `inputProfile` (optional, agent 1.1+, sent only with `HOST_TOUCH_HELPERS=true`): `"tablet"` turns on the touch keyboard helpers for the player, `"standard"` removes them; the response echoes `{ requested, applied, deferred, error }` and never fails the prepare. `tabletMode: true` (optional, agent 1.2+, same switch) forces Windows tablet mode for the session; the response has `{ requested, os, build, applied, deferred, slateMode: { changed, value, error }, warnings[], error }` and never fails the prepare (AGENT.md). `virtualDisplay: { modes: [{ width, height, refreshHz }] }` (optional, agent 1.5+, sent only with `VIRTUAL_DISPLAY=true`) turns on the virtual display; the response has `{ enabled, modes, skipped[], error }` and never fails the prepare (VIRTUAL_DISPLAY.md). `colorProfile: { mode, effective, reason, clientHdr, hdrPeakNits?, sdrWhiteNits? }` (optional, sent only to agents reporting `color-profile`) is checked against the PC's displays; the response has `colorProfile: { mode, effective, reason, warnings[], hostHdr, virtualDisplay, outputs[], hdrPeakNits?, sdrWhiteNits? }`, changes nothing on the PC and never fails the prepare (HDR_COLOR_PROFILES.md) |
| POST | `/session/teardown` | `{ sessionId, username }` | `{ ok, loggedOff, tabletModeReset, virtualDisplayOff }`; `tabletModeReset` (agent 1.2+) says whether forced tablet mode was undone |
| POST | `/sunshine/pair` | `{ sessionId, pin, clientName, peerAddress, pairingId }` | `{ ok, clientUuid }`. `peerAddress` (agent 1.1.1+) is the session's WireGuard address: on Sunshine 2026.x the PIN goes to the pending Moonlight request from that address (`GET /api/pin`, posted with its `pairing_id`); `pairingId` (optional) picks one explicitly. Errors: HTTP 400 `PIN_REJECTED` (wrong/expired PIN), 409 `NO_PENDING_PAIRING`, `PAIRING_NOT_FOUND`, `MULTIPLE_PENDING_PAIRINGS`, `PAIRING_TIMEOUT` (Sunshine took the PIN but Moonlight did not finish the handshake within 30 s) |
| POST | `/sunshine/unpair` | `{ sessionId, mode: "session-client"\|"all"\|"client", clientUuid, clientName }` (`client`, agent 1.3: only that client, no stale sweep; needs uuid or name) | `{ ok, removed }` |
| POST | `/sunshine/close-app` | `{ sessionId }` | `{ ok }` |
| POST | `/power/shutdown` | `{ delaySeconds, message }` | `{ ok, scheduledAt }` graceful `Stop-Computer` after a visible notice |
| POST | `/power/restart` | `{ delaySeconds, message }` | `{ ok, scheduledAt }` |
| POST | `/power/cancel` | `{}` | `{ ok, cancelled }` |

Errors: HTTP 4xx/5xx with `{ ok: false, error, message }`.

Notes on the Phase 4 implementation (details in [AGENT.md](AGENT.md)):

- Requests are also refused unless they come from `BACKEND_SERVER_IP` (or
  loopback): 403 `FORBIDDEN_SOURCE`. Signing failures are 401
  (`MISSING_SIGNATURE`, `BAD_TIMESTAMP`, `BAD_NONCE`, `CLOCK_SKEW`,
  `BAD_SIGNATURE`, `REPLAYED_NONCE`). There is no bearer-token mode.
- `pendingShutdown` is `{ action: "shutdown"|"restart", scheduledAt }` or `null`;
  `idleSeconds` is `null` when Windows does not report console input time.
- `/session/prepare` may add `switched` (player's console session already up)
  and `activeUser`; refusals are 409 `CONSOLE_BUSY`, `CONSOLE_NOT_READY`,
  `USERNAME_TAKEN`, `USER_IS_ADMIN`, 503 `ADMIN_NOT_CONFIGURED`.
- `/session/teardown` answers `{ ok: true, loggedOff: false, managed: false }`
  for accounts the agent did not create.
- Sunshine problems are 502 `SUNSHINE_UNREACHABLE`, `SUNSHINE_AUTH_FAILED` or
  `SUNSHINE_ERROR`; only `PIN_REJECTED` stops the portal's direct fallback.
