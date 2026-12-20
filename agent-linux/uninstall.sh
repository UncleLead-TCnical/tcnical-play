#!/usr/bin/env bash
# Removes the tcnical Linux host agent (keeps the config unless --purge).
set -uo pipefail
SHARE="$HOME/.local/share/tcnical-agent"
CONF_DIR="$HOME/.config/tcnical-agent"
systemctl --user disable --now tcnical-agent.service 2>/dev/null
rm -f "$HOME/.config/systemd/user/tcnical-agent.service"
systemctl --user daemon-reload 2>/dev/null
rm -rf "$SHARE"
if [ "${1:-}" = "--purge" ]; then rm -rf "$CONF_DIR"; echo "config removed"; else echo "config kept in $CONF_DIR"; fi
echo "firewalld rule (if any) left in place; remove with: sudo firewall-cmd --permanent --remove-rich-rule=..."
echo "uninstalled"
