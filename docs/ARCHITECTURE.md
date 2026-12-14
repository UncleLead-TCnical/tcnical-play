# tcnical Play architecture

**tcnical Play** (`https://play.tcnical.com`) lets close family members book
one of the household's Windows gaming PCs, connect over a temporary WireGuard tunnel
and stream with Moonlight/Sunshine. Access is created per session and torn
down automatically: when a session ends, the WireGuard peer, the firewall
permission and the Sunshine pairing are all revoked.

Hard constraint: the project never touches the router or the PCs directly.
Everything that must happen on OPNsense or Windows is delivered as Linux
commands, PowerShell scripts and a runbook that the owner runs by hand.

## 1. System context

```mermaid
flowchart LR
  subgraph Internet
    U[Family member<br/>browser + Moonlight + WireGuard app]
  end
  subgraph Home["Home network"]
    subgraph MGMT["Server / management network"]
      RP[Newt connector<br/>to Pangolin + Cloudflare<br/>HTTPS play.tcnical.com] --> APP[tcnical Play server<br/>Node.js + Fastify + SQLite]
    end
    OPN[OPNsense<br/>WireGuard UDP 51821<br/>VLAN 50 gateway 10.10.50.1<br/>API + aliases]
    subgraph V50["VLAN 50 · 10.10.50.0/24"]
      PC1[Gaming PC 10.10.50.10<br/>Sunshine :47990<br/>Tcnical Agent :47800]
      PC2[Gaming PC 10.10.50.11]
    end
  end
  G[Google OAuth 2.0]

  U -- HTTPS --> RP
  U -- WireGuard peer 10.10.50.1xx/32 --> OPN
  OPN -- only booked PC, stream ports --> PC1
  APP -- OIDC --> G
  APP -- REST API key/secret --> OPN
  APP -- HMAC-signed HTTP --> PC1
  APP -- HTTPS basic auth fallback --> PC1
```

The portal never sits in the gaming subnet. It talks to OPNsense's API (peers,
aliases, state kills, optional Wake-on-LAN) and to each PC's agent; family
devices reach PCs only through WireGuard and only while a session is live.
See [NETWORK.md](NETWORK.md) for the shared `/24` design and firewall rules.

## 2. Technology choices

| Concern | Choice | Why |
|---------|--------|-----|
| Runtime | Node.js ≥ 22 LTS, ES modules, JSDoc types | one language for server and web, no build step for the server |
| HTTP | Fastify 5 | encapsulated plugin scopes map 1:1 onto the module registry; schema validation; fast |
| Validation | zod 4 | env config, request bodies, plugin config schemas |
| Database | SQLite via better-sqlite3 (WAL) | one file, no extra service, synchronous transactions make the booking lock simple |
| Auth | Google OAuth 2.0 / OIDC (authorization code + PKCE), server-side sessions | admin approval / allowlist gate on top |
| Web app (Phase 3) | React + Vite, plain CSS variables for the dark theme | small, fast, builds to static files served by the backend |
| Realtime | Server-Sent Events | countdowns, status pills, toasts; one-way is enough |
| WireGuard keys | Node `crypto` X25519 | no `wg` binary needed on the server |
| QR codes | `qrcode` (Phase 2) | config rendered server-side, never cached |
| Reverse proxy | Cloudflare (proxied DNS) to Pangolin, Newt site connector on the portal host to `127.0.0.1:3000` | no inbound port at home for HTTPS; runbook part 2 |
| Host agent (Phase 4) | PowerShell 5.1 `HttpListener` service as SYSTEM | ships with Windows 11, no extra runtime |

## 3. Repository layout

Files marked ✅ exist (Phases 1-2). The rest arrive in the phase shown.

```
tcnical-play/
├── CLAUDE.md                          project rules
├── README.md                          ✅ overview + Phase 1 quick start
├── .env.example                       ✅ every setting, placeholders only
├── .gitignore  .editorconfig          ✅
├── package.json  package-lock.json    ✅ npm workspaces root
├── docs/
│   ├── ARCHITECTURE.md                ✅ this file
│   ├── NETWORK.md                     ✅ shared 10.10.50.0/24 + firewall design
│   ├── DATABASE.md                    ✅ schema, state machines
│   ├── PLUGINS.md                     ✅ module authoring guide
│   ├── API.md                         ✅ HTTP API + Windows agent contract
│   ├── AGENT.md                       ✅ Windows agent, session switching, firewall
│   └── RUNBOOK.md                     ✅ deployment + end-to-end verification runbook
├── server/
│   ├── package.json                   ✅
│   ├── scripts/migrate.js             ✅ db:migrate, db:status, config:check
│   ├── src/
│   │   ├── core/
│   │   │   ├── config.js              ✅ env loading + network layout validation
│   │   │   ├── crypto.js              ✅ AES-GCM, WireGuard keys, agent HMAC
│   │   │   ├── net.js                 ✅ IPv4/CIDR/MAC helpers
│   │   │   └── plugins/
│   │   │       ├── hooks.js           ✅ hook catalogue + veto/timeout errors
│   │   │       ├── definePlugin.js    ✅ plugin contract + validation
│   │   │       ├── registry.js        ✅ PluginRegistry
│   │   │       └── scheduler.js       ✅ interval jobs
│   │   ├── db/
│   │   │   ├── index.js               ✅ connection, core migrate, IMMEDIATE tx
│   │   │   ├── migrate.js             ✅ migration runner (core + plugin scopes)
│   │   │   └── migrations/001_core.sql ✅
│   │   ├── server.js  app.js          ✅ bootstrap, security headers, static web, error mapping
│   │   ├── auth/                      ✅ Google OAuth (PKCE), server-side sessions, CSRF, routes
│   │   ├── routes/                    ✅ health, me, pcs, bookings, sessions, admin, events (SSE), plugins manifest
│   │   ├── services/                  ✅ users, pcs, bookings, sessions (provision/revoke), audit, notify
│   │   ├── adapters/                  ✅ opnsense (wireguard, alias, states, wol), sunshine, agent, wireguardConfig
│   │   ├── jobs/core.js               ✅ session sweep, revocation retry, orphan scan, heartbeat, housekeeping
│   │   ├── lib/                       ✅ errors, http (TLS policies), time zones, validation, mutex
│   │   └── plugins/
│   │       ├── index.js               ✅ built-in module list
│   │       ├── wol-power/             ✅ Wake-on-LAN & Power module
│   │       ├── playtime-quota/        ✅ Playtime & Quota module
│   │       └── device-profiles/       ✅ Devices Profile module
│   └── test/                          ✅ registry, schema, config, crypto, net, adapters, API flows, modules, web + agent contracts
├── web/                               ✅ React 19 + Vite app, built to web/dist and served by the backend
│   ├── index.html  vite.config.js     ✅ entry, dev proxy (/api, /auth -> :3000), test config
│   ├── src/
│   │   ├── core/pluginRegistry.js     ✅ web-side slot registry
│   │   ├── App.jsx  main.jsx          ✅ routing: /login, approval wait, first-launch setup, app shell
│   │   ├── AppContext.jsx             ✅ /api/me, CSRF token, SSE hub, plugin manifest, toasts
│   │   ├── SessionContext.jsx         ✅ live sessions + provisioning progress from SSE
│   │   ├── lib/                       ✅ API client, SSE hub, router, time zones, booking rules, statuses
│   │   ├── components/                ✅ app shell, icons, buttons, pills, modals, toasts
│   │   ├── views/                     ✅ fleet, booking calendar, my bookings, session modal, sign-in screens
│   │   ├── views/admin/               ✅ overview, users & allowlist, PCs, sessions, audit, modules, system
│   │   ├── plugins/                   ✅ web halves: wol-power (wake/shutdown, power tab), playtime-quota
│   │   └── styles/theme.css           ✅ dark theme (#090D16 / #111827), cyan to violet brand
│   └── test/                          ✅ lib, views, plugin-slot contract (Vitest + Testing Library)
├── agent/                             ✅ Windows host agent (PowerShell 5.1)
│   ├── agent.ps1                      ✅ HMAC listener :47800, accounts, console switching, Sunshine, power
│   ├── agent.config.example.json      ✅ placeholders; installed copy is DPAPI encrypted
│   ├── users.example.json             ✅ shape of the agent-managed users.json
│   ├── setup-firewall.ps1             ✅ Defender Firewall lock-down + peer-pool routes
│   └── install-agent.ps1              ✅ unattended install, self test, uninstall
├── deploy/                            ✅ portal deployment
│   ├── install-portal.sh              ✅ install/upgrade from a release tarball, health check, rollback
│   ├── generate-env.sh                ✅ env file from .env.example with generated secrets
│   ├── systemd/tcnical-play.service   ✅ hardened systemd unit
│   └── newt.service                   ✅ Pangolin site connector unit
└── scripts/package-release.sh         ✅ tested release tarball + agent zip + SHA256SUMS
```

## 4. Core domain

| Concept | Description |
|---------|-------------|
| **User** | Google account. `pending` until an admin approves it or its e-mail is on the allowlist. Roles: `admin`, `member`. On first launch the user picks the display name used for their Windows account. |
| **PC** | A Windows 11 host on VLAN 50 with a static IP `10.10.50.10+`, MAC for WoL, agent endpoint and Sunshine credentials. Derived status: `available`, `booked`, `in_session`, `sleeping`, `offline`, `disabled`. |
| **Booking** | A time slot on one PC (`30m`, `1h`, `2h`, custom, snapped to `BOOKING_SLOT_MINUTES`). "Connect now" creates an `instant` booking from now to the requested end, if the slot is free. |
| **Session** | The live, network-enabled part of a booking: WireGuard peer, firewall permission, Sunshine pairing, Windows account. Exactly one per booking. |
| **Module** | A plugin that reacts to hooks, adds routes, jobs and UI slots. |

### PC status derivation (evaluated in this order)

1. `enabled = 0` → **disabled**
2. a live session → **in_session** (cyan)
3. agent heartbeat older than `AGENT_OFFLINE_AFTER_SECONDS` and `power_state = sleeping` → **sleeping / WoL ready** (indigo)
4. heartbeat stale otherwise → **offline** (slate/rose)
5. a booking starts within `BOOKING_SLOT_MINUTES` → **booked** (amber)
6. otherwise → **available** (emerald)

## 5. Key flows

### 5.1 Sign-in and approval

1. `GET /auth/google` creates `oauth_states` (state, nonce, PKCE) and redirects to Google.
2. `GET /auth/google/callback` exchanges the code, verifies the ID token (issuer, audience, nonce, `email_verified`, optional `hd`).
3. User row is created or updated. E-mail in `BOOTSTRAP_ADMIN_EMAILS` → approved admin; in allowlist → approved with the listed role (`AUTO_APPROVE_ALLOWLIST`); otherwise `pending` (or rejected if `ALLOW_PENDING_SIGNUPS=false`). The `user.created` / `user.auto_approved` audit entry records `approvedVia` (`bootstrap_admin`, `env_allowlist`, `admin_allowlist`). An empty or unset allowlist approves nobody.
4. A random session id goes into an `HttpOnly; Secure; SameSite=Lax` cookie; its SHA-256 hash and a CSRF token are stored in `http_sessions`.
5. Pending users see a "waiting for approval" screen; admins get a notification.

### 5.2 Booking

1. Client posts `{ pcId, startsAt, endsAt }`.
2. Server validates slot alignment, min/max duration, advance window, per-user active limit, PC enabled.
3. `registry.guard('beforeBookingCreate')` (Playtime & Quota can veto).
4. Inside `BEGIN IMMEDIATE`: overlap check, insert. The DB trigger is the final guarantee.
5. `onBookingCreated`; SSE pushes the updated calendar to everyone.

### 5.3 Connect (session provisioning)

```mermaid
sequenceDiagram
  participant B as Browser
  participant S as tcnical server
  participant O as OPNsense API
  participant A as Agent (PC)
  participant Su as Sunshine (PC)
  B->>S: POST /api/sessions {bookingId}
  S->>S: guard beforeSessionStart (quota)
  S->>S: allocate 10.10.50.1xx, X25519 keys + PSK
  S->>O: add_client (peer /32) + service/reconfigure
  S->>O: alias_util/add tcn_pc_<slug> 10.10.50.1xx
  S->>A: POST /session/prepare {windowsUsername, displayName}
  A-->>S: ok (New-LocalUser on first use)
  S-->>B: session + conf + QR (tcnical-session-<pc>.conf)
  B->>S: POST /api/sessions/:id/pair {pin}
  S->>A: POST /sunshine/pair {pin, name: tcnical-s<id>}
  A->>Su: POST /api/pin (TLS 1.2/1.3, self-signed pinned)
  A-->>S: client uuid
  S->>S: emit onSessionStart (WoL module, quota tracking)
```

If the PC is asleep, the WoL module has already woken it at
`onBookingUpcoming`; for instant sessions the server sends the magic packet
first and waits for the agent heartbeat (up to `WAKE_TIMEOUT_SECONDS`).

### 5.4 Disconnect and automatic revocation

Triggered by the user's **Disconnect & Revoke Access** button, by expiry
(session sweep job), by an admin, or by the quota module. Steps and retry
behaviour are listed in [NETWORK.md §6](NETWORK.md#6-session-lifecycle-against-opnsense-and-sunshine).
`onSessionExpire` fires before revocation (for expiry/quota), `onSessionEnd`
after it, with a per-step result object.

## 6. Background jobs (core, Phase 2)

| Job | Interval | Work |
|-----|----------|------|
| `session-sweep` | `SESSION_SWEEP_INTERVAL_SECONDS` | warnings, expiry, no-shows, `onBookingUpcoming`, provisioning timeouts |
| `revocation-retry` | `REVOCATION_RETRY_INTERVAL_SECONDS` | finish `ending` sessions with back-off |
| `orphan-scan` | `ORPHAN_PEER_SCAN_INTERVAL_SECONDS` | remove `tcnical-*` peers and alias entries without a live session |
| `agent-heartbeat` | `AGENT_HEARTBEAT_INTERVAL_SECONDS` | poll each agent `/health`, update power/Sunshine state, fire `onPcStatusChange` |
| `housekeeping` | hourly | expired `http_sessions`, `oauth_states`, `agent_nonces`; audit retention; nightly DB backup |

Module jobs run on the same scheduler (`wol-power:shutdown-queue`,
`playtime-quota:rollup`, …).

## 7. Plugin / module registry

Summary (full guide: [PLUGINS.md](PLUGINS.md)):

- `definePlugin()` validates a module: id, version, `dependsOn`, zod config
  from `PLUGIN_<ID>_*`, prefixed SQL migrations, hooks, Fastify routes at
  `/api/plugins/<id>`, interval jobs, UI slot metadata.
- `PluginRegistry.init()` orders modules topologically (then by priority),
  parses config, applies migrations, calls `onRegister`. A broken module is
  marked `failed` and audited; the app and other modules keep running.
- `emit()` runs notify hooks concurrently with timeouts and isolation;
  `guard()` runs guard hooks sequentially and stops at the first veto.
- Services are injected both ways: the core provides adapters
  (`wireguard`, `firewall`, `sunshine`, `agent`, …), modules can provide their
  own (`quota`).
- Admins can disable a module at runtime; dependents go inactive with it.
- The web registry renders a slot only when the server manifest declares it
  and the web bundle implements it.

Built-in modules (Phase 2/3):

| Module | Hooks | Routes | Jobs | UI |
|--------|-------|--------|------|----|
| **wol-power** | `onBookingUpcoming` (wake early), `onSessionStart` (wake if needed), `onSessionEnd` (schedule graceful shutdown unless another booking is near), `onBookingCreated` (cancel pending shutdown), `onPcStatusChange` | `POST /pcs/:id/wake`, `POST /pcs/:id/shutdown`, `POST /pcs/:id/cancel-shutdown`, `GET /actions` | `shutdown-queue` | admin tab *Power Controls*, fleet action *Wake PC* |
| **playtime-quota** | `beforeBookingCreate`, `beforeSessionStart` (veto when exhausted), `onSessionStart` (cut `ends_at` to remaining quota), `onSessionEnd` (finalise), `onSessionWarning` | `GET /me`, `GET /stats`, `PUT /policies/:userId`, `POST /bonuses` | `rollup`, `enforce` | admin tab *Playtime & Quotas*, session panel *Time left today* |
| **device-profiles** | none | `GET/POST /profiles`, `PUT/DELETE /profiles/:id` | none | user menu *Devices Profile*, session panel *Display & performance* (thresholds in `web/src/plugins/device-profiles/displayLoad.js`) |

## 8. Security model

| Threat | Control |
|--------|---------|
| Stranger signs in | Google OIDC + allowlist/approval gate; `disabled` users' sessions deleted immediately |
| Session theft / CSRF | `HttpOnly`, `Secure`, `SameSite=Lax` cookie; per-session CSRF token on every state-changing request; strict `Origin` check against `APP_URL` |
| VPN peer roams the LAN | per-PC alias rule, block to all private nets and the firewall, `/32` peers; internet via tunnel only in `WG_TUNNEL_MODE=full` (rule `wg_play` → `!PrivateNetworks`), `split` keeps the client config to gateway + PC |
| Access outlives the booking | sweep job + idempotent revocation with retries; IP stays reserved until confirmed; orphan scan |
| Leaked `.conf` after session | peer deleted at revocation; private key wiped from DB; PSK per session |
| Lateral movement between PCs | Windows Firewall rules from `setup-firewall.ps1`; optional switch port isolation |
| Forged agent commands | HMAC-SHA256 over method, path, timestamp, nonce, body hash; ±60 s skew; nonce replay cache; agent port open only to `BACKEND_SERVER_IP` |
| Secrets at rest | env file mode 640 root:tcnical; agent secrets DPAPI-encrypted on the PCs; per-PC tokens, Sunshine passwords and WG private keys encrypted with AES-256-GCM |
| Sunshine API exposure | port 47990 never allowed from peers; agent talks to it locally with TLS 1.2/1.3 |
| Abuse / brute force | rate limiting, audit log of every action, admin log viewer |
| Supply chain | ten well-known server dependencies (Fastify and its official plugins, zod, better-sqlite3, jose, qrcode, undici) and two in the browser (React, React DOM); Vite and Vitest only at build/test time; lock file, `npm ci` |

## 9. Delivery phases

| Phase | Scope | Status |
|-------|-------|--------|
| 1 | Architecture, plugin registry, schema, `.env` template | ✅ done |
| 2 | Backend API, Google OAuth + allowlist, booking engine, OPNsense/WireGuard and Sunshine adapters, WoL/Power and Playtime/Quota modules | ✅ done |
| 3 | Web GUI: tcnical branding, dark theme, sign-in, PC fleet, booking calendar, session QR/config modal, first-launch name setup, admin console | ✅ done |
| 4 | Windows agent and firewall scripts (`agent.ps1`, `agent.config.json`, `setup-firewall.ps1`, `install-agent.ps1`) | ✅ done |
| 5 | Runbook: Google Cloud OAuth, OPNsense VLAN 50 + WireGuard + rules, Linux deployment + HTTPS, Windows 11 host reset + agent, end-to-end verification | ✅ done |
