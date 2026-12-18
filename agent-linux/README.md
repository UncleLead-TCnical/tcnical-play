# tcnical Play Linux host agent (1.6.0-linux.1)

Linux counterpart of `agent/agent.ps1` (Windows 1.6.0). Same signed HTTP API on port 47800.

## Files
- `agent.py` – the agent (Python 3 stdlib only). Runs as the host user `bazzite` (systemd user unit). `--selftest` checks it.
- `tcnical-agent-helper.py` – root helper, installed as `/usr/local/libexec/tcnical-agent-helper` (root:root 0755). The only root entry point.
- `config.example.json` – copy to `~/.config/tcnical-agent/config.json` (mode 600).
- `tcnical-agent.service` – systemd user unit. `install.sh` / `uninstall.sh` – user-level install.

## Endpoints
| Method | Path | Notes |
|---|---|---|
| GET | /health | `{ok, hostname, version, uptimeSeconds, sunshine:{running,version,maxClients}, activeUser, idleSeconds(null), pendingShutdown, capabilities:["coop"], display, platform}`; `activeUser` = the user in front of the screen |
| POST | /session/prepare | `{sessionId, username, …}`: create the player account if needed, then make it the autologin/Game Mode user |
| POST | /session/teardown | `{sessionId, username}`: end the player's session, clean their processes and /tmp, autologin back to `bazzite` |
| POST | /sunshine/pair | PIN via Sunshine `/api/pin` (pairing_id from `GET /api/pin` when that endpoint exists) |
| POST | /sunshine/unpair | modes `session-client`, `all`, `client` |
| POST | /sunshine/close-app | Sunshine `/api/apps/close` |
| POST | /power/shutdown, /power/restart | `{delaySeconds, message}`; scheduled in-process, executed by `helper poweroff|reboot` |
| POST | /power/cancel | cancels a pending power action |

Auth: `X-Tcnical-Timestamp` (±clockSkewSeconds), `X-Tcnical-Nonce` (single use), `X-Tcnical-Signature`
= HMAC-SHA256 hex over `METHOD\nPATH\nTS\nNONCE\nsha256hex(body)`. Source must be loopback or in `allowedRemoteAddresses`.

## Player accounts (matches agent.ps1 semantics where Linux allows)
- Username: `^[a-z][a-z0-9]{0,19}$`, reserved names refused (root, bazzite, nobody, …). Same rule as agent.ps1.
- One Linux account per website user, GECOS `tcnical Play player (managed)`, home `0700`, own primary group,
  supplementary group `tcn-players`. Random password (SDDM autologin needs none). The helper never changes an
  account without that GECOS marker (`USERNAME_TAKEN`).
- `loginctl enable-linger <player>` so the player's user manager (Sunshine) exists without a login.
- Steam: `~/.local/share/Steam/steamapps/libraryfolders.vdf` is pre-seeded with the shared library; `~/Shared` links to Public.
- Teardown: player's Sunshine stopped, sessions terminated, their user manager stopped, their processes and their
  `/tmp`/`/var/tmp` items removed. The account and home are kept (delete by hand if needed).

## Sharing
- `/home/tcn-shared/SteamLibrary` – group `tcn-players`, setgid 2775, default ACL group rwx: every player's Steam uses it.
- `/home/tcn-shared/Public` – group `tcn-players`, default ACL group r-x. Private files stay in each home (0700).
  Players share a file with `helper share <player> <relpath>`; the copy is owned by the player and readable by the group.

## Session switch (Bazzite / SDDM)
- `switch-session` writes `/etc/sddm.conf.d/zz-tcnical-autologin.conf` (`User=<player>`, `Relogin=true`), backs up
  `steamos.conf` to `/var/lib/tcnical-agent/backup/` first, clears every other managed user and the host's Sunshine,
  then a root system unit waits up to 15 s for a seat session and restarts the display manager if none appeared.
- The player's Sunshine is started by a root transient unit once the player's session exists (KMS capture needs the active session).
- Other display managers: gdm (`/etc/gdm/custom.conf`) and lightdm (`/etc/lightdm/lightdm.conf.d/`) are written by the same helper.
  Only SDDM was tested here.

## Privilege
`/etc/sudoers.d/tcnical-agent`: `bazzite ALL=(root) NOPASSWD: /usr/local/libexec/tcnical-agent-helper` (and nothing else).
The helper validates every argument and only runs fixed subcommands: `create-user`, `switch-session`, `end-session`,
`share`, `poweroff`, `reboot`, plus internal `_finish` (called by the helper itself).
Backups of the previous sudoers file are kept under `/var/lib/tcnical-agent/backup/`.

## Backends (`"backend"` in config)
- `gamescope` (Bazzite / SteamOS-like; `auto` picks it): Game Mode, SDDM autologin into gamescope-session.
- `generic` (KDE / GNOME and others): same helper and account model; the display manager is detected.

## Not implemented (vs. Windows agent)
Virtual display, tablet/input profiles, tablet mode, HDR/colour profile, idle time (`idleSeconds` null), Steam login per player
(each player signs in to Steam on first use).

## Install
```
# host user, first install (needs a config file or the TCN_* variables; see install.sh)
./install.sh --no-firewall
sudo install -o root -g root -m 0755 tcnical-agent-helper.py /usr/local/libexec/tcnical-agent-helper
printf 'bazzite ALL=(root) NOPASSWD: /usr/local/libexec/tcnical-agent-helper\n' | sudo tee /etc/sudoers.d/tcnical-agent
sudo visudo -c && sudo chmod 0440 /etc/sudoers.d/tcnical-agent
loginctl enable-linger $USER
```
Adding a distro: check `dm_kind()` / autologin writers in the helper and test `agent.py --selftest`.

## Sunshine from Homebrew (Bazzite 45+)
Bazzite 45 ships no Sunshine package. Install it with `brew install lizardbyte/homebrew/sunshine` (trust the tap first), then as root:
- copy `sunshine.service` to `/etc/systemd/user/sunshine.service`
- `setcap cap_sys_admin,cap_sys_nice+p $(readlink -f /home/linuxbrew/.linuxbrew/bin/sunshine)` (KMS capture; redo after every brew upgrade)
- copy `$(brew --prefix sunshine)/lib/udev/rules.d/60-sunshine.rules` to `/etc/udev/rules.d/` and reload udev. Without these rules the virtual gamepad's hidraw node is root-only and only the guide button reaches Steam.
