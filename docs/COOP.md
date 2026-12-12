# Co-op / shared sessions

A session owner can let another family member join their running session,
to play co-op or to work together on the same PC. It is off by default
(`COOP_ENABLED=false`).

## What a guest gets, and what they share

Sunshine streams **one Windows desktop**. Every Moonlight client paired with
the PC sees the same screen and hears the same audio. Each client also sends
mouse, keyboard and controller input into that same desktop:

- Mouse and keyboard from all clients act on the same cursor and the same
  focused window.
- Each client's controllers show up as separate gamepads (player 2, player 3,
  ...), which is what local co-op games expect.
- **Sunshine has no per-client input permissions.** A "view only" guest cannot
  be enforced, so the portal refuses `scope: "view_only"` with
  `409 COOP_SCOPE_UNSUPPORTED`. It accepts view-only only if a host's agent
  reports the `sunshine-client-permissions` capability; no agent does today.
  Every guest is `view_and_input`, and the UI says so before anyone approves.
- Encoding for a second client costs the GPU extra work. Expect lower
  quality or frame rate on a busy PC.

So the owner's **explicit approval**, the **one-session scope** and
**instant revocation** are the safeguards that matter here.

## Who can do what

| Step | Who |
|------|-----|
| Invite a user (`origin: invite`) | session owner only |
| Accept an invite | the invited user only |
| Ask to join (`origin: request`) | any approved user, on a PC that is `coopReady` |
| Approve a request | **session owner only**: an admin cannot approve on the owner's behalf |
| Decline / cancel a pending one | either side (`declined` or `cancelled`) |
| Remove a guest | owner (`revoked`), admin (`admin`), or the guest themself (`left`) |

Nothing is granted while an invitation or request is `pending`. The guest
cannot see the PC's address, has no firewall entry, and cannot pair.

## Access on approval

Approval runs under the session's lock and grants only this:

1. **Network.** The guest's own persistent WireGuard profile
   ([VPN_PROFILES.md](VPN_PROFILES.md), created on first use) is added to
   **this PC's** firewall alias. The guest can reach only this PC's
   streaming ports, and only while the participation is `approved`.
2. **Moonlight pairing.** The guest pairs from the co-op window. The PIN is
   forwarded to the agent with `peerAddress` set to the guest's own VPN
   address, so it pairs only a Moonlight request from that address. The
   Sunshine client name is `tcnical-s<session>c<participant>`. Max 5 PIN
   attempts.

The guest gets nothing else: no Windows account, no control over the session
(extend, disconnect), and no access to the owner's VPN file. The owner never
sees the guest's address, and nobody else sees e-mail addresses; the invite
list shows display names.

Access is **time-bound** to the owner's session: guests see the session's
time left, and a session that ends takes every guest with it.

## Revocation

These all end a guest's access the same way:

- the owner removes them;
- an admin removes them;
- the guest leaves;
- the owner's session ends (disconnect, expiry, admin);
- the guest's account is disabled;
- the guest's VPN profile is revoked.

The steps, each checkpointed in `session_participants`:

1. remove the guest's address from the PC's alias;
2. kill that address's firewall states, so a running stream drops at once.
   This is skipped if the same address legitimately streams elsewhere;
3. unpair **exactly** the guest's Sunshine client with the agent's
   `/sunshine/unpair` mode `client` (agent 1.3). That mode never sweeps
   other `tcnical-*` clients, so the owner keeps streaming.

The row becomes `ended` once the firewall step has succeeded. A failed step
leaves it `revoking` and the revocation job retries it with back-off.
Sunshine unpairing has **no direct fallback** for guests: the direct path
also closes the running app, which would end the owner's game. When the
owner's session ends, guests are removed **before** the owner's own
revocation runs. The orphan scan treats approved guests' addresses as
allowed.

## Prerequisites per PC

- `COOP_ENABLED=true` and `WG_PERSISTENT_PROFILES=true` on the server
  (config refuses co-op without profiles).
- Agent **1.3+** (capability `coop`, `sunshine.maxClients` in `/health`).
- Sunshine **Maximum Connected Clients** (`channels` in `sunshine.conf`, Web
  UI > Configuration > Network) of **2 or more**. The default is 1. The
  number of guests is `min(COOP_MAX_PARTICIPANTS, channels - 1)`. Sunshine
  reads the setting at start; the agent re-reads the file every 5 minutes.
- The fleet card shows **Ask to join** only on PCs whose last heartbeat
  meets all of this (`coopReady`).

## Safe verification (staging)

1. Back up the DB; deploy with `COOP_ENABLED=false` first. Nothing changes.
2. Swap in agent 1.3 and run `agent.ps1 -Mode SelfTest` plus
   `agent\tests\coop.tests.ps1`. `/health` should show `maxClients: 1` and
   `capabilities` including `coop`.
3. In Sunshine's Web UI set Maximum Connected Clients to 2, then restart
   Sunshine. The PC now reports `maxClients: 2`.
4. Set `COOP_ENABLED=true` and restart the portal.
5. With two test accounts:
   - A starts a session; B sees **Ask to join**.
   - B asks. Check that B gets no alias entry and cannot pair.
   - A approves. B's VPN address appears in the alias; B pairs and streams
     alongside A.
6. A clicks **Remove**. B's stream drops within seconds, the alias holds
   only A's address, Sunshine lists only A's client, and A keeps playing.
7. Repeat with A disconnecting while B is in. Both are removed and the
   alias is empty.
8. Roll back: `COOP_ENABLED=false` (rows stay, nothing new is granted), and
   set Sunshine `channels` back to 1.
