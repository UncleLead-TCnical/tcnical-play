#!/bin/bash
# Build the Steam seed template on the Wolf host from one user's finished Steam install.
# The agent copies it into a new user's /etc/wolf/tcn-<user>/Steam at session prepare, so a
# first session starts at the Steam login screen instead of a silent multi-GB download.
# Login, config, games, logs and caches are left out. Close that user's Steam first.
# Usage (root, on the Wolf host): wolf-steam-template.sh <website-username>   -> /etc/wolf/seed/Steam
set -euo pipefail
U="${1:?usage: $0 <website-username>}"
[[ "$U" =~ ^[a-z][a-z0-9]{0,19}$ ]] || { echo "bad username"; exit 1; }
SRC=/etc/wolf/tcn-$U/Steam
DST=/etc/wolf/seed/Steam
[ -d "$SRC/.local/share/Steam/ubuntu12_32" ] || { echo "no finished Steam install in $SRC"; exit 1; }
[ -e "$DST" ] && { echo "$DST exists; move it aside first"; exit 1; }
mkdir -p /etc/wolf/seed
TMP=$(mktemp -d /etc/wolf/seed/.build.XXXXXX)
tar -C "$SRC" -cf - --anchored --no-wildcards-match-slash \
  --exclude='.cache' --exclude='.config' --exclude='.dbus' --exclude='.pki' \
  --exclude='homebrew' --exclude='udev' --exclude='core.*' \
  --exclude='.steam/registry.vdf' --exclude='.steam/steam.pid' --exclude='.steam/steam.pipe' --exclude='.steam/steam.token' --exclude='.steam/exportedsettings.json' \
  --exclude='.local/share/Steam/config' --exclude='.local/share/Steam/userdata' \
  --exclude='.local/share/Steam/steamapps' --exclude='.local/share/Steam/logs' \
  --exclude='.local/share/Steam/appcache' --exclude='.local/share/Steam/depotcache' \
  --exclude='.local/share/Steam/.crash' --exclude='.local/share/Steam/dumps' \
  --exclude='.local/share/Steam/*.vdf' \
  .local .steam .steampath .steampid | tar -C "$TMP" -xpf -
chown -R 1000:1000 "$TMP"
mv -T "$TMP" "$DST"
du -sh "$DST"
grep -rlsE 'AccountName|ConnectCache|AutoLoginUser' "$DST" --include='*.vdf' | head -3 || true
