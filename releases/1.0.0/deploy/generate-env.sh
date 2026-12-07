#!/usr/bin/env bash
# =============================================================================
# tcnical Play: create the production env file from .env.example.
#
#   sudo ./deploy/generate-env.sh                       # -> /etc/tcnical-play/tcnical-play.env
#   sudo ./deploy/generate-env.sh /path/to/file.env     # other target
#   sudo ./deploy/generate-env.sh --force               # overwrite (old file kept as .bak)
#
# Fills in the three secrets that can be generated locally (SESSION_SECRET,
# APP_ENCRYPTION_KEY, AGENT_SHARED_SECRET) with openssl, sets the file to
# 0640 root:tcnical and lists every YOUR_* placeholder you still have to
# replace by hand. Nothing is sent anywhere and nothing is printed except the
# names of the remaining placeholders.
# =============================================================================
set -euo pipefail

TARGET="/etc/tcnical-play/tcnical-play.env"
FORCE=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) TARGET="$arg" ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE="${HERE}/../.env.example"
[ -f "$TEMPLATE" ] || { echo "error: .env.example not found next to deploy/ ($TEMPLATE)" >&2; exit 1; }
command -v openssl >/dev/null || { echo "error: openssl is required (apt install openssl)" >&2; exit 1; }

if [ -e "$TARGET" ] && [ "$FORCE" -ne 1 ]; then
  echo "$TARGET already exists; leaving it unchanged (use --force to regenerate)."
  echo "Placeholders still to replace in it:"
  grep -oE '^[A-Z0-9_]+=.*YOUR_[A-Z0-9_]+' "$TARGET" | cut -d= -f1 | sed 's/^/  - /' || echo "  (none)"
  exit 0
fi

umask 077
mkdir -p "$(dirname "$TARGET")"
if [ -e "$TARGET" ]; then
  cp -p "$TARGET" "${TARGET}.bak"
  echo "Previous file saved as ${TARGET}.bak"
fi

session_secret="$(openssl rand -base64 48 | tr -d '\n')"
encryption_key="$(openssl rand -base64 32 | tr -d '\n')"
agent_secret="$(openssl rand -hex 32)"

tmp="$(mktemp "${TARGET}.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
# awk -v would interpret backslashes; base64 has none, but pass via ENVIRON to be safe.
SESSION_SECRET_VALUE="$session_secret" APP_KEY_VALUE="$encryption_key" AGENT_SECRET_VALUE="$agent_secret" \
awk '
  /^SESSION_SECRET=YOUR_SESSION_SECRET$/        { print "SESSION_SECRET=" ENVIRON["SESSION_SECRET_VALUE"]; next }
  /^APP_ENCRYPTION_KEY=YOUR_APP_ENCRYPTION_KEY$/ { print "APP_ENCRYPTION_KEY=" ENVIRON["APP_KEY_VALUE"]; next }
  /^AGENT_SHARED_SECRET=YOUR_AGENT_SECRET$/     { print "AGENT_SHARED_SECRET=" ENVIRON["AGENT_SECRET_VALUE"]; next }
  { print }
' "$TEMPLATE" > "$tmp"
mv "$tmp" "$TARGET"
trap - EXIT

if getent group tcnical >/dev/null 2>&1 && [ "$(id -u)" -eq 0 ]; then
  chown root:tcnical "$TARGET"
  chmod 0640 "$TARGET"
else
  chmod 0600 "$TARGET"
  echo "note: group 'tcnical' not found or not root; file left at 0600 for $(id -un)."
fi

echo "Wrote $TARGET with generated SESSION_SECRET, APP_ENCRYPTION_KEY and AGENT_SHARED_SECRET."
echo "Copy AGENT_SHARED_SECRET into each PC's installer prompt (or use per-PC tokens):"
echo "  sudo grep '^AGENT_SHARED_SECRET=' $TARGET"
echo
echo "Replace these placeholders by hand (sudoedit $TARGET):"
grep -oE '^[A-Z0-9_]+=.*YOUR_[A-Z0-9_]+' "$TARGET" | cut -d= -f1 | sed 's/^/  - /' || echo "  (none)"
