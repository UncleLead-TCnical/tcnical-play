#!/usr/bin/env bash
# Installs the tcnical agent on a Wolf host (Debian etc., Wolf container from scripts/wolf-host-setup.sh).
# Run as root from the agent folder. First install needs /etc/tcnical-agent/config.json (mode 600) with
# "host": "wolf", agentSecret and allowedRemoteAddresses (see config.example.json), or set TCN_SECRET and
# TCN_ALLOWED (comma list) to have it written.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
SRC="$(cd "$(dirname "$0")" && pwd)"
install -d -m 0755 /opt/tcnical-agent
install -m 0644 "$SRC/agent.py" /opt/tcnical-agent/agent.py
install -m 0644 "$SRC/README.md" /opt/tcnical-agent/README.md
python3 -I -m py_compile /opt/tcnical-agent/agent.py
install -d -m 0700 /etc/tcnical-agent
CONF=/etc/tcnical-agent/config.json
if [ ! -f "$CONF" ]; then
  : "${TCN_SECRET:?first install needs TCN_SECRET (or create $CONF)}"
  : "${TCN_ALLOWED:?first install needs TCN_ALLOWED (e.g. 10.0.40.25)}"
  umask 077
  python3 -I - "$CONF" <<'PY'
import json, os, sys
cfg = {"host": "wolf", "agentSecret": os.environ["TCN_SECRET"],
       "allowedRemoteAddresses": [a.strip() for a in os.environ["TCN_ALLOWED"].split(",") if a.strip()],
       "power": {"method": "direct", "showNotice": False}}
with open(sys.argv[1], "w") as fh:
    json.dump(cfg, fh, indent=2); fh.write("\n")
PY
  echo "wrote $CONF (mode 600)"
fi
chmod 600 "$CONF"
install -m 0644 "$SRC/tcnical-agent-wolf.service" /etc/systemd/system/tcnical-agent-wolf.service
systemctl daemon-reload
systemctl enable tcnical-agent-wolf.service >/dev/null
systemctl restart tcnical-agent-wolf.service
sleep 2
systemctl --no-pager --lines=0 status tcnical-agent-wolf.service | head -3
python3 -I /opt/tcnical-agent/agent.py --config "$CONF" --selftest
