# Network design: one `10.10.50.0/24` for gaming PCs and WireGuard peers

This document explains, on purpose and in detail, how VLAN 50 gaming PCs and
WireGuard VPN peers share a single `/24` on OPNsense, and which firewall rules
isolate a family member's device so it reaches **only** the PC it booked.
Phase 5 turns every section here into click-by-click OPNsense steps with a
verification check after each one.

## 1. Address plan

| Address(es)               | Role                                                         | Lives on            |
|---------------------------|--------------------------------------------------------------|---------------------|
| `10.10.50.0`              | network                                                      |                     |
| `10.10.50.1`              | OPNsense gateway, DNS/NTP for the PCs                        | VLAN 50 interface   |
| `10.10.50.2 – .9`         | reserved (switch management, future)                         | VLAN 50             |
| `10.10.50.10 – .99`       | static gaming PCs (`.10`, `.11`, …), set with `New-NetIPAddress` | VLAN 50         |
| `10.10.50.100 – .250`     | WireGuard peer pool, one `/32` per live session              | WireGuard tunnel    |
| `10.10.50.251 – .253`     | reserved                                                     |                     |
| `10.10.50.254`            | WireGuard **tunnel address** on OPNsense (`/32`)             | WireGuard interface |
| `10.10.50.255`            | broadcast (WoL target when `WOL_METHOD=udp`)                 |                     |

The portal (Linux server) is **not** in this subnet. It sits on a separate
server/management network (`BACKEND_SERVER_IP`, e.g. `10.10.10.20`), and the
config loader refuses a `BACKEND_SERVER_IP` inside `10.10.50.0/24`.

No DHCP server runs on VLAN 50. If you ever enable one, its pool must stay
inside `.2–.9` or `.251–.253` so it can never hand out a PC or peer address.

## 2. Why sharing one /24 needs care

Normally a VPN gets its own subnet and the router simply routes between two
networks. Here both sides believe they are on the *same* network, which
creates two problems.

**Problem A: duplicate connected routes on OPNsense.** If the WireGuard
instance were given `10.10.50.1/24` (or any `/24` in this range), OPNsense
would hold two connected routes for `10.10.50.0/24` on two interfaces, and
FreeBSD would pick one arbitrarily.

**Problem B: the gaming PC never sends replies to the router.** The PC at
`10.10.50.10/24` considers `10.10.50.105` on-link. To answer it, Windows sends
an ARP request on VLAN 50 asking "who has 10.10.50.105?". The peer is at the
far end of a WireGuard tunnel, not on the Ethernet segment, so nobody answers
and the stream never starts.

## 3. How OPNsense handles it

### 3.1 Tunnel address is a host route, not a subnet

The WireGuard instance (`VPN > WireGuard > Instances`) gets
**Tunnel address `10.10.50.254/32`**, listen port **`51821`**. A `/32` adds no
connected `/24`, so VLAN 50 keeps sole ownership of `10.10.50.0/24`.
`.254` is outside both the PC range and the peer pool, and differs from the
gateway `.1` (OPNsense cannot hold the same address on two interfaces).

### 3.2 Each peer is a /32 route into the tunnel

Every session peer is created through the API with
**Allowed IPs = `10.10.50.1xx/32`**. With *Disable routes* left unchecked,
OPNsense installs a `/32` route per peer via the WireGuard interface.
Longest-prefix match means `10.10.50.105/32 → wg` always beats
`10.10.50.0/24 → VLAN 50`, so OPNsense delivers PC → peer packets into the
tunnel and peer → PC packets onto VLAN 50 with ordinary routing.

### 3.3 Proxy ARP answers for the peer pool (fixes Problem B)

On the VLAN 50 interface, `Interfaces > Virtual IPs` gets **Proxy ARP**
entries covering exactly `.100–.250`. That range is not one CIDR block, so it
is split into the minimal set (computed by `rangeToCidrs()` and printed by
`npm run config:check`):

```
10.10.50.100/30  10.10.50.104/29  10.10.50.112/28  10.10.50.128/26
10.10.50.192/27  10.10.50.224/28  10.10.50.240/29  10.10.50.248/31  10.10.50.250/32
```

Now when the PC ARPs for `10.10.50.105`, OPNsense replies with its own VLAN 50
MAC, receives the frame, and routes it via the peer's `/32` into the tunnel.
Proxy ARP entries for addresses without a live peer are harmless: packets to
them hit OPNsense, find no `/32`, and are dropped by the VLAN 50 rules.

### 3.4 Host routes on each PC (defence in depth)

Phase 4's `setup-firewall.ps1` also adds persistent routes on every gaming PC
for the same nine blocks via `10.10.50.1`, e.g.

```powershell
New-NetRoute -DestinationPrefix 10.10.50.128/26 -InterfaceAlias Ethernet -NextHop 10.10.50.1 -PolicyStore PersistentStore
```

A more specific route beats the on-link `/24`, so the PC sends peer traffic to
the gateway even if Proxy ARP is misconfigured. Either mechanism alone is
enough; together they survive one mistake.

### 3.5 What does NOT need configuring

- **No outbound NAT** between WireGuard and VLAN 50: both sides use their real
  `10.10.50.x` addresses, which is what makes the per-peer firewall rule work.
- **No ICMP redirects**: the inbound (VLAN 50) and outbound (wg) interfaces
  differ, so OPNsense never tells the PC to "go direct".
- **No port forward**: OPNsense terminates WireGuard itself on WAN UDP `51821`.

## 4. Packet walk-through

Alex's laptop gets peer `10.10.50.105` for a session on PC `10.10.50.10`.

1. Laptop → `10.10.50.10:47989` goes into the tunnel. Client `AllowedIPs`
   follows `WG_TUNNEL_MODE`: `full` (default) = `0.0.0.0/0, ::/0`, so all of the
   laptop's traffic uses the tunnel and OPNsense must pass `wg_play` → internet
   (never to private networks); `split` = `10.10.50.1/32, 10.10.50.10/32` only.
   `WG_CLIENT_ALLOWED_IPS` overrides both. In `full` mode the file also sets
   `DNS = 10.10.50.1` (`WG_CLIENT_DNS`): Unbound answers `play.tcnical.com`
   with its LAN address, whereas a public resolver returns the WAN address,
   which a full-tunnel client can only reach if OPNsense has NAT reflection
   for that port forward. The WireGuard rules must then pass peers to the
   gateway on port 53 and to the reverse proxy on 443. Devices with
   "Private DNS" / browser DNS-over-HTTPS ignore the pushed DNS; NAT
   reflection covers them. The client file is named
   `<windows username><session id>.conf` (max 15 characters, no spaces).
   With `WG_PERSISTENT_PROFILES=true` the user instead imports one
   `<windows username>vpn.conf` once: a split tunnel (`WG_SUBNET`) without
   DNS whose peer stays on OPNsense; sessions only open and close the alias
   ([VPN_PROFILES.md](VPN_PROFILES.md)).
2. OPNsense decrypts it on the WireGuard interface. The filter matches
   *source in alias `tcn_pc_pc10`, destination `10.10.50.10`, port in
   `TCN_STREAM_PORTS`* and passes it; the state is created.
3. OPNsense routes it out of VLAN 50 to the PC.
4. The PC replies to `10.10.50.105`, ARP is answered by OPNsense (Proxy ARP)
   or the host route sends it to `.1` directly.
5. OPNsense matches the existing state and routes the reply via the `/32`
   into the tunnel.

## 5. Firewall isolation

### 5.1 Aliases

| Alias               | Type          | Content                                                              | Managed by |
|---------------------|---------------|----------------------------------------------------------------------|------------|
| `TCN_PCS`           | Host(s)       | `10.10.50.10-10.10.50.99`                                            | runbook    |
| `TCN_PEER_POOL`     | Network(s)    | the nine pool blocks above                                           | runbook    |
| `TCN_STREAM_TCP`    | Port(s)       | `47984, 47989, 48010`                                                | runbook    |
| `TCN_STREAM_UDP`    | Port(s)       | `47998-48000, 48002, 48010`                                          | runbook    |
| `TCN_AGENT_PORTS`   | Port(s)       | `47800` (agent), `47990` (Sunshine API)                               | runbook    |
| `TCN_PRIVATE_NETS`  | Network(s)    | `10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16` | runbook |
| `TCN_BACKEND`       | Host(s)       | `BACKEND_SERVER_IP`                                                  | runbook    |
| `tcn_pc_<slug>`     | Host(s)       | peer `/32`s **currently allowed** to reach that PC (usually 0 or 1)   | **portal API** |

One `tcn_pc_<slug>` alias exists per PC (stored in `pcs.firewall_alias`). The
portal adds the session's peer IP to it when a session becomes active and
removes it on revocation through `/api/firewall/alias_util/add|delete`, which
updates the live pf table without a full filter reload. **Port 47990
(Sunshine web UI/API) is deliberately not reachable from peers**: Moonlight
pairing PINs are entered in the portal and forwarded by the agent.

### 5.2 Rules on the WireGuard interface (evaluated top-down, first match wins)

| # | Action | Proto   | Source           | Destination         | Port              | Purpose |
|---|--------|---------|------------------|---------------------|-------------------|---------|
| 1 | Pass   | TCP     | `tcn_pc_pc10`    | `10.10.50.10`       | `TCN_STREAM_TCP`  | stream to booked PC |
| 2 | Pass   | UDP     | `tcn_pc_pc10`    | `10.10.50.10`       | `TCN_STREAM_UDP`  | stream to booked PC |
| 3 | Pass   | ICMP echo | `tcn_pc_pc10`  | `10.10.50.10`       | –                 | "ping my PC" check |
|   | …      |         | *(rules 1-3 repeated per PC with its own alias)* | | | |
| 9 | Block + log | any | `TCN_PEER_POOL` | `TCN_PRIVATE_NETS` | any            | no other PCs, LAN, mgmt, storage, OOB, other peers |
| 10| Block + log | any | `TCN_PEER_POOL` | This Firewall      | any            | no GUI/SSH/DNS on OPNsense |
| 11| Block + log | any | any             | any                 | any            | no internet via tunnel |

A peer can therefore talk to exactly one host, on exactly the streaming
ports, only while its `/32` sits in that PC's alias. Peers cannot reach each
other because peer-to-peer traffic also traverses the WireGuard interface and
hits rule 9.

### 5.3 Rules on VLAN 50

| # | Action | Proto | Source        | Destination        | Port                | Purpose |
|---|--------|-------|---------------|--------------------|---------------------|---------|
| 1 | Pass   | UDP/TCP | `TCN_PCS`   | `10.10.50.1`       | 53, 123             | DNS, NTP |
| 2 | Block + log | any | `TCN_PCS` | This Firewall    | any                 | no GUI/SSH |
| 3 | Block + log | any | `TCN_PCS` | `TCN_PRIVATE_NETS` | any              | PCs cannot reach LAN/mgmt/peers (replies use states) |
| 4 | Pass   | any   | `TCN_PCS`     | any                | any                 | internet (Windows Update, Steam, launchers) |

Replies from a PC to its peer are covered by the state created on the
WireGuard interface, so rule 3 does not break streaming.

### 5.4 Rules on the server/management interface

| Action | Proto | Source        | Destination | Port               | Purpose |
|--------|-------|---------------|-------------|--------------------|---------|
| Pass   | TCP   | `TCN_BACKEND` | `TCN_PCS`   | `TCN_AGENT_PORTS`  | agent + Sunshine API calls |
| Pass   | TCP   | `TCN_BACKEND` | This Firewall | 443              | OPNsense API |

### 5.5 WAN

| Action | Proto | Destination   | Port  | Purpose |
|--------|-------|---------------|-------|---------|
| Pass   | UDP   | WAN address   | 51821 | WireGuard handshakes |

### 5.6 PC-to-PC traffic on the same VLAN

Two PCs on VLAN 50 talk at layer 2 without passing OPNsense, so router rules
cannot separate them. This is closed on the hosts: `setup-firewall.ps1`
allows Sunshine/Moonlight ports only from the peer pool, the agent port only
from `BACKEND_SERVER_IP`, and blocks inbound from `10.10.50.10–.99`
(optional trusted local networks outside VLAN 50, `-LocalClientCidrs`, get
the stream ports too; see docs/AGENT.md). If your
switch supports port isolation / private VLAN edge, enable it on the gaming
PC ports as a second layer.

## 6. Session lifecycle against OPNsense and Sunshine

**Provision** (`provisioning → active`), each step recorded on the session row:

1. Allocate the lowest free IP in `.100–.250` inside a write transaction
   (unique partial index `sessions_live_peer_ip` makes double allocation
   impossible).
2. Generate an X25519 key pair (+ PSK) on the server.
3. `POST /api/wireguard/client/add_client` with name `tcnical-s<id>-<pc>`,
   public key, PSK, tunnel address `/32`, linked to `OPNSENSE_WG_SERVER_UUID`;
   then `POST /api/wireguard/service/reconfigure`.
4. Add the `/32` to `tcn_pc_<slug>` (`firewall_allowed_at`).
5. Ask the agent to prepare the Windows account (display name from
   first-launch setup).
6. Return `tcnical-session-<pc>.conf` + QR (private key decrypted on demand,
   never logged).
7. When the user types the Moonlight PIN in the portal, the agent submits it
   to Sunshine `POST /api/pin` with client name `tcnical-s<id>`; the resulting
   client uuid is stored.

**Revoke** (`active → ending → ended`), each step idempotent:

1. Remove the `/32` from `tcn_pc_<slug>` (traffic stops instantly).
2. Kill pf states for the peer IP (`OPNSENSE_KILL_STATES_ON_REVOKE`).
3. Sunshine: close the running app, then `POST /api/clients/unpair`
   `{ "uuid": … }` (or `unpair-all` when `SUNSHINE_UNPAIR_MODE=all`), via the
   agent, falling back to direct HTTPS from the server.
4. `POST /api/wireguard/client/del_client/<uuid>` + `service/reconfigure`.
5. Agent teardown: log off and lock the session's Windows account.
6. Wipe the stored private key and PSK, mark `ended`, fire `onSessionEnd`
   (WoL/Power may schedule a graceful shutdown).

If any step fails, the session stays `ending` with `revoke_last_error`, and
the revocation job retries with back-off. The IP stays reserved until the
peer is confirmed gone. An orphan scan removes any `tcnical-*` peer or alias
entry that has no live session (for example after a crash mid-provision).
