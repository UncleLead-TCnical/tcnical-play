#!/usr/bin/env bash
# =============================================================================
# tcnical Play: install or upgrade the portal on a Debian/Ubuntu server.
#
# Run as root from an extracted release (scripts/package-release.sh output):
#
#   tar -xzf tcnical-play-<version>.tar.gz
#   cd tcnical-play-<version>
#   sudo ./deploy/install-portal.sh
#
# What it does (idempotent; safe to re-run for upgrades):
#   1. checks Node.js >= 22.12 and npm
#   2. creates the system user/group 'tcnical' and the directories
#        /opt/tcnical-play/releases/<version>   code (root-owned, read-only for the app)
#        /opt/tcnical-play/current              symlink to the active release
#        /etc/tcnical-play                      env file + OPNsense CA (0750 root:tcnical)
#        /var/lib/tcnical-play                  SQLite database (systemd StateDirectory)
#        /var/backups/tcnical-play              nightly database backups
#   3. copies the release, runs npm ci --omit=dev for the server workspace
#   4. creates /etc/tcnical-play/tcnical-play.env from .env.example if missing
#   5. validates the config; stops (without switching releases) while YOUR_*
#      placeholders remain
#   6. switches 'current', runs database migrations, installs and restarts the
#      systemd unit, and checks GET /api/health on 127.0.0.1
#
# Rollback: sudo ln -sfn /opt/tcnical-play/releases/<old> /opt/tcnical-play/current
#           sudo systemctl restart tcnical-play
# =============================================================================
set -euo pipefail

APP_USER="tcnical"
BASE="/opt/tcnical-play"
ETC="/etc/tcnical-play"
ENV_FILE="${ETC}/tcnical-play.env"
BACKUPS="/var/backups/tcnical-play"
UNIT="/etc/systemd/system/tcnical-play.service"

say()  { printf '\n==> %s\n' "$*"; }
ok()   { printf '    OK  %s\n' "$*"; }
die()  { printf '\nerror: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root (sudo $0)"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -f "$SRC/package.json" ] && [ -d "$SRC/server/src" ] || die "run from an extracted release (server/src not found in $SRC)"
[ -f "$SRC/web/dist/index.html" ] || die "web/dist is missing: use a release built by scripts/package-release.sh"

VERSION="$(node -p "require('$SRC/package.json').version" 2>/dev/null || true)"

say "1. Checking Node.js"
command -v node >/dev/null || die "Node.js is not installed (see RUNBOOK part 2.2)"
command -v npm  >/dev/null || die "npm is not installed"
node -e '
  const [a, b] = process.versions.node.split(".").map(Number);
  if (a < 22 || (a === 22 && b < 12)) { console.error("Node " + process.versions.node + " found; need >= 22.12"); process.exit(1); }
' || die "upgrade Node.js to 22.12 or newer"
[ -n "$VERSION" ] || die "could not read the release version"
ok "node $(node -v), npm $(npm -v), release $VERSION"

say "2. User and directories"
if ! getent group "$APP_USER" >/dev/null; then groupadd --system "$APP_USER"; fi
if ! id -u "$APP_USER" >/dev/null 2>&1; then
  useradd --system --gid "$APP_USER" --home-dir /var/lib/tcnical-play --no-create-home --shell /usr/sbin/nologin "$APP_USER"
fi
install -d -m 0755 -o root -g root "$BASE" "$BASE/releases"
install -d -m 0750 -o root -g "$APP_USER" "$ETC"
install -d -m 0750 -o "$APP_USER" -g "$APP_USER" /var/lib/tcnical-play "$BACKUPS"
ok "user $APP_USER, $BASE, $ETC, /var/lib/tcnical-play, $BACKUPS"

say "3. Installing release $VERSION"
DEST="$BASE/releases/$VERSION"
if [ "$SRC" != "$DEST" ]; then
  rm -rf "$DEST.tmp"
  mkdir -p "$DEST.tmp"
  # Allow-list (same as scripts/package-release.sh): never copy .git, .env,
  # node_modules, releases/, current or backups from a working checkout.
  for p in package.json package-lock.json .env.example README.md docs \
           server/package.json server/src server/scripts web/package.json web/dist agent deploy; do
    [ -e "$SRC/$p" ] || die "missing $p in $SRC"
    mkdir -p "$DEST.tmp/$(dirname "$p")"
    cp -a "$SRC/$p" "$DEST.tmp/$p"
  done
  [ -f "$SRC/CLAUDE.md" ] && cp -a "$SRC/CLAUDE.md" "$DEST.tmp/"
  find "$DEST.tmp" \( -name '*.bak' -o -name '*.bak.*' -o -name '*.orig' -o -name '*.save' \) -delete
  ( cd "$DEST.tmp" && npm ci --omit=dev --workspace server --no-audit --no-fund --loglevel=error )
  chown -R root:root "$DEST.tmp"
  chmod -R go-w "$DEST.tmp"
  rm -rf "$DEST"
  mv "$DEST.tmp" "$DEST"
fi
ok "$DEST (server dependencies installed)"

say "4. Environment file"
if [ ! -f "$ENV_FILE" ]; then
  "$DEST/deploy/generate-env.sh" "$ENV_FILE"
else
  chown root:"$APP_USER" "$ENV_FILE"; chmod 0640 "$ENV_FILE"
  ok "$ENV_FILE exists (kept)"
fi
if [ -f "$ETC/opnsense-ca.pem" ]; then chown root:"$APP_USER" "$ETC/opnsense-ca.pem"; chmod 0640 "$ETC/opnsense-ca.pem"; fi

say "5. Validating configuration"
if grep -qE '^[A-Z0-9_]+=.*YOUR_[A-Z0-9_]+' "$ENV_FILE"; then
  echo "    Placeholders left in $ENV_FILE:"
  grep -oE '^[A-Z0-9_]+=.*YOUR_[A-Z0-9_]+' "$ENV_FILE" | cut -d= -f1 | sed 's/^/      - /'
  echo
  echo "    Edit with: sudoedit $ENV_FILE   then re-run: sudo $DEST/deploy/install-portal.sh"
  echo "    (the running release, if any, was not touched)"
  exit 2
fi
( cd "$DEST/server" && runuser -u "$APP_USER" -- env TCNICAL_ENV_FILE="$ENV_FILE" node scripts/migrate.js config ) \
  || die "configuration check failed (see above); fix $ENV_FILE and re-run"

say "6. Activating"
PREVIOUS="$(readlink -f "$BASE/current" 2>/dev/null || true)"
ln -sfn "$DEST" "$BASE/current"
( cd "$BASE/current/server" && runuser -u "$APP_USER" -- env TCNICAL_ENV_FILE="$ENV_FILE" node scripts/migrate.js migrate )
install -m 0644 "$BASE/current/deploy/systemd/tcnical-play.service" "$UNIT"
systemctl daemon-reload
systemctl enable tcnical-play >/dev/null 2>&1
systemctl restart tcnical-play

PORT="$(grep -E '^PORT=' "$ENV_FILE" | tail -n1 | cut -d= -f2)"
PORT="${PORT:-3000}"
healthy=0
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then healthy=1; break; fi
  sleep 1
done
if [ "$healthy" -ne 1 ]; then
  journalctl -u tcnical-play -n 40 --no-pager || true
  if [ -n "$PREVIOUS" ] && [ "$PREVIOUS" != "$DEST" ]; then
    echo "    Rolling back to $PREVIOUS"
    ln -sfn "$PREVIOUS" "$BASE/current"
    systemctl restart tcnical-play || true
  fi
  die "the portal did not answer on 127.0.0.1:${PORT}/api/health"
fi
ok "tcnical-play active: $(curl -fsS "http://127.0.0.1:${PORT}/api/health")"

# Keep the five newest releases.
ls -1dt "$BASE"/releases/*/ 2>/dev/null | tail -n +6 | while read -r old; do
  [ "$(readlink -f "$old")" = "$(readlink -f "$BASE/current")" ] || rm -rf "$old"
done

echo
echo "Done. Next: RUNBOOK part 2.6 (Pangolin/Newt + Cloudflare) and part 4 (verification)."
