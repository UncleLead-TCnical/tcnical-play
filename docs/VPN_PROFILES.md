# Persistent VPN profiles

By default (`WG_PERSISTENT_PROFILES=false`) every session creates a new
WireGuard peer and file, and deletes the peer when the session ends. Users
re-import a file each time. With the default full tunnel
(`WG_TUNNEL_MODE=full`), a tunnel left switched on after the session routes all
traffic into a peer that no longer exists, so the device loses its internet
until the tunnel is switched off.

With `WG_PERSISTENT_PROFILES=true` each user has **one** profile:

- They set it up once: *VPN* in the user menu, or automatically at their
  first session. They import the QR code or `.conf` once.
- The profile keeps its key, its `/32` from the peer pool and one OPNsense peer
  (`tcnical-u<userId>-p<profileId>`) until it is **revoked server-side**.
- A session only adds the `/32` to the booked PC's alias (`tcn_pc_<slug>`) and
  removes it at the end, then kills its states. Between sessions the
  tunnel can stay up but reaches nothing, because the firewall rules in
  [NETWORK.md](NETWORK.md#52-rules-on-the-wireguard-interface-evaluated-top-down-first-match-wins)
  still block the pool.
- The file is a **split tunnel**: `AllowedIPs = WG_PROFILE_ALLOWED_IPS`, which is
  `WG_SUBNET` (`10.10.50.0/24`) by default. It has **no `DNS` line**. A tunnel left
  on, or revoked, therefore never touches the device's normal internet or name
  resolution. The config refuses `0.0.0.0/0` and `::/0` for profiles.

| Setting | Default | Meaning |
|---------|---------|---------|
| `WG_PERSISTENT_PROFILES` | `false` | `true`: one persistent profile per user, as above |
| `WG_PROFILE_ALLOWED_IPS` | `WG_SUBNET` | profile `AllowedIPs` (comma-separated CIDRs); never `/0` |

`WG_TUNNEL_MODE`, `WG_CLIENT_ALLOWED_IPS` and `WG_CLIENT_DNS` still apply to
per-session files only.

## Lifecycle

| Event | What happens |
|-------|--------------|
| Setup (`POST /api/me/vpn`, or the first session) | reserve a free pool address, generate keys + PSK (stored AES-GCM encrypted), add the OPNsense peer, reconfigure. Idempotent: a crash part-way through is picked up again by the next call |
| Session start | the session uses the profile address (`sessions.vpn_profile_id`); no keys or peer per session. Then the alias, the agent and the rest of the flow as before |
| Session end (any reason) | alias entry removed, states killed, Sunshine + agent teardown. **Peer kept**. One live session per profile: while the previous one is still closing (`ending`, retry pending) a new start gets `409 VPN_BUSY` |
| Download (`GET /api/me/vpn/config`) | same file every time; `vpn.config_issued` is audited on the first download |
| Reset (`POST /api/me/vpn/reset`, "Lost a device?") | refused while a session is live (`409 VPN_IN_USE`); revokes the old profile (`user_reset`), then sets up a new one with new keys |
| Account disabled (`PATCH /api/admin/users/:id {status: disabled}`) | profile revoked (`user_disabled`) |
| Admin revoke (`POST /api/admin/users/:id/vpn/revoke`) | profile revoked (`admin`) |

**Server-side revocation** (`services/vpnProfiles.js`):

1. Mark the profile `revoking`.
2. End the user's live sessions on it (`end_reason = admin_revoke`).
3. Remove the `/32` from every PC alias.
4. Kill its pf states.
5. Delete the peer and reconfigure.
6. Wipe the keys and mark the profile `revoked`.
7. Notify the user (except on their own reset).

If an OPNsense step fails, the profile stays `revoking` with back-off. The
`core:revocation-retry` job finishes it, and admins are notified after
`REVOCATION_MAX_ATTEMPTS`. No new profile can be created while one is
`revoking`.

`core:orphan-scan` keeps the peers of `provisioning`, `active` and `revoking`
profiles. It deletes `tcnical-u*` peers that no profile owns, as it already
does for stale `tcnical-s*` peers.

**Pool sizing.** A profile keeps its address while it is not revoked. The pool
(`WG_PEER_POOL_START`–`END`, 151 addresses by default) must therefore cover the
number of users with a profile plus the concurrent per-session peers.

## Switching the tunnel on and off

A web page has no VPN API. Here is what the site does on each platform
(`web/src/lib/vpnClient.js`):

| Platform | Switch on / off from the site | How |
|----------|-------------------------------|-----|
| iPhone, iPad | **one tap, after a one-time setup** | The user creates two Shortcuts with the built-in **Set VPN** action (*Connect* / *Disconnect*, the tcnical tunnel), named `tcnical VPN On` / `tcnical VPN Off`, then ticks *Use my Shortcuts on this device* (stored per browser). The site opens `shortcuts://run-shortcut?name=…`. iOS asks the first time and Safari can refuse a navigation that is not a direct tap, so a button always stays visible. The WireGuard iOS app has no documented URL to toggle a tunnel |
| Android | **opens the WireGuard app** (one more tap there) | WireGuard's `SET_TUNNEL_UP/DOWN` intents are broadcasts that only installed apps holding its `CONTROL_TUNNELS` permission may send (e.g. Tasker, after *Allow remote control apps* in WireGuard). A browser cannot send broadcasts. The site uses an `intent://` link that opens the app, or its Play Store page if Chrome refuses |
| Windows, macOS, Linux | instructions | no link into the desktop clients |

**On disconnect** (session window → *Disconnect*):

- The site runs the *Off* shortcut where that is set up.
- A banner then appears on every page with the right action for the device.
- The banner also appears when a session ends any other way while the site is
  open: expiry, quota, admin, or a revocation pushed over SSE.

How urgent the banner is depends on the mode:

- **Per-session file in full-tunnel mode:** *"Turn off the VPN to restore
  normal internet"* (amber, `role=alert`).
- **Persistent profile:** a calm hint, because the split tunnel never blocks
  the internet.
- **Per-session split tunnel:** an informational note.

The *VPN* page shows whether the tunnel is connected from the peer's latest
handshake on OPNsense (cached 15 s). With `PersistentKeepalive = 25` a live
tunnel handshakes at least every 2 minutes, so "connected" means a handshake
within the last 3 minutes. Switching off is therefore only visible after a
few minutes.

## Verifying (staging)

Nothing changes until the flag is set: the migration only adds a table and a
column.

1. Deploy the release. Check that `/api/me` returns
   `app.vpn.persistentProfiles: false`, and that a session works exactly as
   before: a `tcnical-s<id>-<pc>` peer is created and deleted.
2. Set `WG_PERSISTENT_PROFILES=true` in `/etc/tcnical-play/tcnical-play.env`
   and restart the service.
3. User menu → *VPN* → *Set up my VPN*. In OPNsense (*VPN → WireGuard →
   Peers*) one peer `tcnical-u<id>-p<id>` appears. The file has
   `AllowedIPs = 10.10.50.0/24` and no `DNS`. Import it.
4. Start a session. The alias `tcn_pc_pc1` contains the profile address, and
   Moonlight streams.
5. Disconnect. The alias is empty and the peer still exists. With the tunnel
   still on, browse any website: the internet works. Start another session
   without re-importing anything.
6. *Admin → Users*: revoke the VPN (`POST /api/admin/users/:id/vpn/revoke`).
   The peer is gone, the *VPN* page says *revoked*, and the user gets a
   notification.

**Rollback:** set the flag back to `false`. New sessions use per-session
peers again. Existing profile peers stay; they reach nothing and keep their
pool addresses. Revoke them first from the admin API if you want them gone.
