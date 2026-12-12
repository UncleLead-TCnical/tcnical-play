# tcnical Play

Family cloud gaming portal for **https://play.tcnical.com**. Family members
sign in with Google, book one of the household's Windows 11 gaming PCs, get a
temporary WireGuard tunnel (QR code or `tcnical-session-<pc>.conf`) and
stream with Moonlight/Sunshine. When the session ends, the WireGuard peer,
the firewall permission and the Sunshine pairing are revoked automatically.

- Gaming PCs and VPN peers share `10.10.50.0/24` (gateway `10.10.50.1`):
  PCs at `10.10.50.10+`, peers `10.10.50.100–.250` as `/32`.
- A connected device can reach **only** its booked PC, only on streaming ports.
- Features are modules on a plugin registry; Wake-on-LAN/Power and
  Playtime/Quota are the first two.
- No direct access to the router or PCs is ever needed or assumed: OPNsense
  and Windows are configured with the scripts and runbook in this repository.

## Documentation

| Document | Contents |
|----------|----------|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | components, stack, layout, flows, security model, phases |
| [docs/NETWORK.md](docs/NETWORK.md) | how OPNsense runs VLAN 50 and WireGuard in one `/24`; firewall isolation |
| [docs/DATABASE.md](docs/DATABASE.md) | schema, relationships, state machines |
| [docs/PLUGINS.md](docs/PLUGINS.md) | writing a module: hooks, routes, jobs, UI slots |
| [docs/API.md](docs/API.md) | HTTP API (member, admin, modules) and the Windows agent contract |
| [docs/VPN_PROFILES.md](docs/VPN_PROFILES.md) | persistent per-user WireGuard profiles, server-side revocation, switching the tunnel off on Android/iOS |
| [docs/COOP.md](docs/COOP.md) | co-op / shared sessions: owner-approved guests, what they share on one Sunshine stream, revocation, PC prerequisites |
| [docs/PERFORMANCE.md](docs/PERFORMANCE.md) | how the web app is cached and compressed, and how to check for slow proxy responses |
| [docs/AGENT.md](docs/AGENT.md) | Windows host agent: install, HMAC auth, session switching, firewall |
| [docs/RUNBOOK.md](docs/RUNBOOK.md) | step-by-step deployment (OPNsense, Linux portal, Windows PCs) and end-to-end verification |
| `.env.example` | every setting with comments; placeholders only |

## Status

All five phases are done (version 1.0.0):

- **Phase 1:** architecture, plugin/module registry (server + web contract),
  database schema with migrations, `.env` template.
- **Phase 2:** backend API (Fastify), Google OAuth sign-in with allowlist and
  admin approval, booking engine, session provisioning with per-session
  WireGuard config + QR, OPNsense (WireGuard peers, per-PC aliases, state
  kills, Wake-on-LAN) and Sunshine adapters, automatic revocation with
  retries and an orphan scan, the Wake-on-LAN & Power module and the
  Playtime & Quota module.
- **Phase 3:** the web app (React + Vite, dark theme): Google sign-in,
  approval wait screen, first-launch Windows display name, PC Fleet with live
  status pills and Connect now, booking calendar (day view per PC, week view
  per PC, drag to book), My Bookings, the session modal (provisioning
  progress, WireGuard QR + `.conf` download, Moonlight PIN pairing,
  countdown, Disconnect) and the admin console (KPIs, users and allowlist,
  PC manager with live checks and agent token rotation, sessions with
  revocation checkpoints, audit log, modules, jobs and diagnostics). Module
  UIs: Wake PC / Graceful Shutdown buttons and Power Controls tab; Time left
  panel, My playtime and the Playtime & Quotas tab.

- **Phase 4:** the Windows host agent in `agent/` (Windows PowerShell 5.1):
  HMAC-signed listener on TCP 47800 run as SYSTEM by a scheduled task,
  health/heartbeat, first-launch player accounts with the chosen display
  name, console switching via auto-logon with return to the locked `ptadmin`
  session, Sunshine pairing/unpairing/close-app over TLS 1.2/1.3, scheduled
  `Stop-Computer -Force` / restart; `setup-firewall.ps1` and the unattended
  `install-agent.ps1` with a self test. See [docs/AGENT.md](docs/AGENT.md).

- **Phase 5:** [docs/RUNBOOK.md](docs/RUNBOOK.md), the complete install and
  verification sequence (OPNsense VLAN 50, WireGuard, Proxy ARP, rules, API
  user and os-wol; the Linux portal behind Pangolin/Cloudflare; Windows 11
  host provisioning; a 15-step end-to-end checklist), plus
  `scripts/package-release.sh` and the `deploy/` installer, env generator and
  systemd units.

## Deploying

Build a release with `./scripts/package-release.sh` (tests + web build,
writes `dist/tcnical-play-<version>.tar.gz`, the Windows agent zip and
`SHA256SUMS`), then follow [docs/RUNBOOK.md](docs/RUNBOOK.md) from step 0.
On the server, `sudo ./deploy/install-portal.sh` installs or upgrades the
portal from the extracted tarball.

## Quick start (development check)

Requires Node.js 22.12 or newer. The tests use in-memory fakes for
OPNsense, the Windows agent, Sunshine and Google, so they need no access to
your router or PCs. `npm run build` writes the web app to `web/dist`, which
the backend serves (`WEB_DIST_DIR`).

**Linux / macOS**

```bash
cd tcnical-play
npm ci
npm test                                   # 73 server tests + 30 web tests
npm run build                              # web app -> web/dist

# Run the server locally against a throw-away database
cp .env.example .env
sed -i -e 's/^NODE_ENV=production/NODE_ENV=development/' \
       -e 's/^BACKEND_SERVER_IP=.*/BACKEND_SERVER_IP=10.10.10.20/' \
       -e 's#^DATABASE_PATH=.*#DATABASE_PATH=./data/tcnical-play.db#' \
       -e 's#^DATABASE_BACKUP_DIR=.*#DATABASE_BACKUP_DIR=./data/backups#' \
       -e 's#^APP_TIMEZONE=.*#APP_TIMEZONE=Europe/Berlin#' \
       -e 's/^COOKIE_SECURE=.*/COOKIE_SECURE=false/' \
       -e 's#^OPNSENSE_CA_FILE=.*#OPNSENSE_CA_FILE=#' .env
(cd server && TCNICAL_ENV_FILE=../.env node scripts/migrate.js config)
(cd server && TCNICAL_ENV_FILE=../.env node src/server.js) &
sleep 3
curl -s http://127.0.0.1:3000/api/health          # {"ok":true,...,"db":"ok"}
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/auth/google   # 302 to accounts.google.com
curl -s http://127.0.0.1:3000/api/pcs              # {"error":"UNAUTHENTICATED",...}
curl -s http://127.0.0.1:3000/ | grep -o '<title>.*</title>'   # <title>tcnical Play</title>
kill %1

# Optional: live-reloading UI on http://localhost:5173 (proxies /api and /auth to :3000)
npm run dev:web
```

**Windows (PowerShell 5.1+)**

```powershell
Set-Location C:\Projects\tcnical-play
npm ci
npm test
npm run build

Copy-Item .env.example .env
(Get-Content .env) `
  -replace '^NODE_ENV=production', 'NODE_ENV=development' `
  -replace '^BACKEND_SERVER_IP=.*', 'BACKEND_SERVER_IP=10.10.10.20' `
  -replace '^DATABASE_PATH=.*', 'DATABASE_PATH=./data/tcnical-play.db' `
  -replace '^DATABASE_BACKUP_DIR=.*', 'DATABASE_BACKUP_DIR=./data/backups' `
  -replace '^APP_TIMEZONE=.*', 'APP_TIMEZONE=Europe/Berlin' `
  -replace '^COOKIE_SECURE=.*', 'COOKIE_SECURE=false' `
  -replace '^OPNSENSE_CA_FILE=.*', 'OPNSENSE_CA_FILE=' |
  Set-Content .env -Encoding ascii
$env:TCNICAL_ENV_FILE = (Resolve-Path .env).Path
Push-Location server
node scripts/migrate.js config
$server = Start-Process node -ArgumentList 'src/server.js' -PassThru -NoNewWindow
Start-Sleep -Seconds 3
Invoke-RestMethod http://127.0.0.1:3000/api/health
(Invoke-WebRequest http://127.0.0.1:3000/ -UseBasicParsing).Content -match '<title>tcnical Play</title>'   # True
Stop-Process -Id $server.Id
Pop-Location
Remove-Item Env:\TCNICAL_ENV_FILE
```

**Expected:** `/api/health` returns `ok: true` and `/` serves the web app.
Signing in needs a real Google OAuth client, which Phase 5 sets up. With placeholders still in
`.env`, the log shows `wol-power` as `failed` (its OPNsense interface is a
placeholder) while the rest of the app runs; that is the module isolation at
work. With `NODE_ENV=production` the server refuses to start (exit code 78)
and lists every `YOUR_*` value still to replace.

## Security notes

- Never commit `.env`; `.gitignore` excludes it along with databases and
  generated `.conf` files.
- Real secrets live only in `/etc/tcnical-play/tcnical-play.env` (mode 640, root:tcnical)
  on the server and in `C:\ProgramData\TcnicalAgent\agent.config.json`
  (SYSTEM/Administrators only) on each PC.
