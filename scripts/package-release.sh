#!/usr/bin/env bash
# =============================================================================
# tcnical Play: build a clean release from a working copy.
#
#   ./scripts/package-release.sh            # full: npm ci, tests, web build, package
#   ./scripts/package-release.sh --skip-tests
#
# Output in dist/:
#   tcnical-play-<version>.tar.gz          portal + agent + docs (for the Linux server)
#   tcnical-play-agent-<version>.zip       agent/ + docs/AGENT.md (copy to each gaming PC)
#   SHA256SUMS                             checksums of both
#
# The archives never contain .env files, databases, node_modules, generated
# WireGuard configs, filled-in agent configs, tests or editor files: the file
# list is built from an allowlist and then checked against a denylist.
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
SKIP_TESTS=0
[ "${1:-}" = "--skip-tests" ] && SKIP_TESTS=1

VERSION="$(node -p "require('./package.json').version")"
NAME="tcnical-play-${VERSION}"
OUT="$ROOT/dist"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

echo "==> Building $NAME"
npm ci --no-audit --no-fund --loglevel=error
if [ "$SKIP_TESTS" -ne 1 ]; then npm test; fi
npm run build

echo "==> Staging files"
PKG="$STAGE/$NAME"
mkdir -p "$PKG"
copy() { # copy <path>... preserving relative paths
  for p in "$@"; do
    [ -e "$p" ] || { echo "missing: $p" >&2; exit 1; }
    mkdir -p "$PKG/$(dirname "$p")"
    cp -a "$p" "$PKG/$p"
  done
}
copy package.json package-lock.json .env.example README.md
copy docs
copy server/package.json server/src server/scripts
copy web/package.json web/dist
copy agent/agent.ps1 agent/setup-firewall.ps1 agent/install-agent.ps1 agent/enable-admin-winrm.ps1 agent/install-virtual-display.ps1 agent/agent.config.example.json agent/users.example.json
copy deploy
[ -f CLAUDE.md ] && cp CLAUDE.md "$PKG/" || true
chmod 0755 "$PKG/deploy/"*.sh

echo "==> Checking for files that must never ship"
bad="$(cd "$PKG" && find . \( -name '.env' -o -name '.env.*' ! -name '.env.example' -o -name '*.db' -o -name '*.db-*' -o -name '*.sqlite' \
  -o -name '*.conf' -o -name '*.pem' -o -name '*.key' -o -name 'node_modules' -o -name 'agent.config.json' \
  -o -name 'agent.config.local.json' -o -name 'users.json' -o -name '*.log' -o -name '.DS_Store' \) -print)"
if [ -n "$bad" ]; then echo "refusing to package:"; echo "$bad"; exit 1; fi
if grep -RIl --exclude='*.map' -E '^(SESSION_SECRET|APP_ENCRYPTION_KEY|AGENT_SHARED_SECRET|GOOGLE_CLIENT_SECRET|OPNSENSE_API_SECRET)=[^Y]' "$PKG" >/dev/null 2>&1; then
  echo "refusing to package: a secret-looking assignment without a YOUR_ placeholder was found:"
  grep -RIl --exclude='*.map' -E '^(SESSION_SECRET|APP_ENCRYPTION_KEY|AGENT_SHARED_SECRET|GOOGLE_CLIENT_SECRET|OPNSENSE_API_SECRET)=[^Y]' "$PKG"
  exit 1
fi

echo "==> Writing archives"
mkdir -p "$OUT"
rm -f "$OUT/$NAME.tar.gz" "$OUT/tcnical-play-agent-${VERSION}.zip"
tar --owner=0 --group=0 --numeric-owner -C "$STAGE" -czf "$OUT/$NAME.tar.gz" "$NAME"

AGENT_STAGE="$STAGE/agent-zip/tcnical-agent-${VERSION}"
mkdir -p "$AGENT_STAGE"
cp "$PKG"/agent/* "$AGENT_STAGE/"
cp "$PKG/docs/AGENT.md" "$AGENT_STAGE/"
python3 - "$STAGE/agent-zip" "$OUT/tcnical-play-agent-${VERSION}.zip" <<'PY'
import os, sys, zipfile
base, target = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as z:
    for root, _, files in os.walk(base):
        for f in sorted(files):
            full = os.path.join(root, f)
            z.write(full, os.path.relpath(full, base))
PY

( cd "$OUT" && sha256sum "$NAME.tar.gz" "tcnical-play-agent-${VERSION}.zip" > SHA256SUMS )
echo
echo "Release ready:"
( cd "$OUT" && ls -l "$NAME.tar.gz" "tcnical-play-agent-${VERSION}.zip" && cat SHA256SUMS )
