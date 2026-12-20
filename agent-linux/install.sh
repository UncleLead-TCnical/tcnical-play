#!/usr/bin/env bash
# Installs the tcnical Linux host agent for the current (desktop) user.
# Usage: install.sh [--no-firewall] [--no-start]
# First install needs a config: set TCN_SECRET, TCN_SUNSHINE_USER,
# TCN_SUNSHINE_PASSWORD, TCN_ALLOWED (comma list) or copy config.example.json
# to ~/.config/tcnical-agent/config.json (chmod 600) yourself.
# Sudo is used only for the firewalld rule, and only on Bazzite.
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
SHARE="$HOME/.local/share/tcnical-agent"
CONF_DIR="$HOME/.config/tcnical-agent"
CONF="$CONF_DIR/config.json"
UNIT_DIR="$HOME/.config/systemd/user"
PORT=47800
DO_FIREWALL=1; DO_START=1
for arg in "$@"; do
  case "$arg" in
    --no-firewall) DO_FIREWALL=0 ;;
    --no-start) DO_START=0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

# Distro: Bazzite gets the firewall step; other distros are detected by the agent.
. /etc/os-release
VARIANT="${VARIANT_ID:-}"
IS_BAZZITE=0
case "${ID:-}${ID_LIKE:-}${VARIANT}" in *bazzite*) IS_BAZZITE=1 ;; esac
echo "distro: ${PRETTY_NAME:-unknown} (bazzite=$IS_BAZZITE)"

command -v python3 >/dev/null || { echo "python3 is required" >&2; exit 1; }

mkdir -p "$SHARE" "$CONF_DIR" "$UNIT_DIR"
install -m 0644 "$SRC/agent.py" "$SHARE/agent.py"
install -m 0644 "$SRC/README.md" "$SHARE/README.md"
install -m 0644 "$SRC/uninstall.sh" "$SHARE/uninstall.sh"
install -m 0644 "$SRC/tcnical-agent.service" "$UNIT_DIR/tcnical-agent.service"
python3 -I -m py_compile "$SHARE/agent.py"

if [ ! -f "$CONF" ]; then
  : "${TCN_SECRET:?first install needs TCN_SECRET (or create $CONF)}"
  : "${TCN_SUNSHINE_USER:?first install needs TCN_SUNSHINE_USER}"
  : "${TCN_SUNSHINE_PASSWORD:?first install needs TCN_SUNSHINE_PASSWORD}"
  : "${TCN_ALLOWED:?first install needs TCN_ALLOWED (e.g. 10.0.40.25)}"
  umask 077
  python3 -I - "$CONF" "$SRC/config.example.json" <<'PY'
import json, os, sys
conf, example = sys.argv[1], sys.argv[2]
cfg = json.load(open(example))
cfg["agentSecret"] = os.environ["TCN_SECRET"]
cfg["allowedRemoteAddresses"] = [a.strip() for a in os.environ["TCN_ALLOWED"].split(",") if a.strip()]
cfg["sunshine"]["username"] = os.environ["TCN_SUNSHINE_USER"]
cfg["sunshine"]["password"] = os.environ["TCN_SUNSHINE_PASSWORD"]
with open(conf, "w") as fh:
    json.dump(cfg, fh, indent=2); fh.write("\n")
PY
  echo "wrote $CONF (mode 600)"
fi
chmod 600 "$CONF"

# Firewall (Bazzite only): allow the agent port from the allowed backend addresses only.
if [ "$DO_FIREWALL" = 1 ] && [ "$IS_BAZZITE" = 1 ] && systemctl is-active --quiet firewalld; then
  ALLOWED="$(python3 -I -c 'import json,sys;print(" ".join(json.load(open(sys.argv[1]))["allowedRemoteAddresses"]))' "$CONF")"
  SUDO="sudo"; [ -n "${SUDO_ASKPASS:-}" ] && SUDO="sudo -A"
  for ip in $ALLOWED; do
    $SUDO firewall-cmd --permanent --quiet \
      --add-rich-rule="rule family=ipv4 source address=$ip port port=$PORT protocol=tcp accept" || true
  done
  $SUDO firewall-cmd --reload --quiet
  echo "firewalld: tcp/$PORT open for: $ALLOWED"
else
  echo "firewalld step skipped (bazzite=$IS_BAZZITE, firewalld=$(systemctl is-active firewalld 2>/dev/null || true))"
fi

systemctl --user daemon-reload
systemctl --user enable tcnical-agent.service >/dev/null
if [ "$DO_START" = 1 ]; then
  systemctl --user restart tcnical-agent.service
  sleep 2
  systemctl --user --no-pager --lines=0 status tcnical-agent.service | head -3
fi
loginctl show-user "$USER" -p Linger 2>/dev/null | grep -q yes || echo "note: enable linger so the agent runs without a login: loginctl enable-linger $USER"
echo "installed tcnical-agent into $SHARE"
