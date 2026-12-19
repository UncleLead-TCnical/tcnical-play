#!/usr/bin/env python3
"""Make Wolf's Moonlight app list tcnical-ready: Steam only, run per paired client.

Wolf stores a direct Moonlight app's data under /etc/wolf/<client app_state_folder>/<app title>,
and the tcnical agent points each client's app_state_folder at its website user (tcn-<username>),
so every player gets a private, persistent Steam home. Apps started through Wolf UI use
/etc/wolf/profile-data/<profile>/ instead, which every client of that profile shares, so Wolf UI
(and the Test ball demo) are removed from the default Moonlight profile.

Copies the Steam app block from Wolf's stock "user" profile. Idempotent. Usage (as root, Wolf stopped):
    wolf-config-tcn.py [/etc/wolf/cfg/config.toml]
"""
import re
import shutil
import sys
import time

path = sys.argv[1] if len(sys.argv) > 1 else "/etc/wolf/cfg/config.toml"
text = open(path, encoding="utf-8").read()

profiles = re.split(r"(?m)^(?=\[\[profiles\]\]\s*$)", text)
head, blocks = profiles[0], profiles[1:]


def pid(block):
    m = re.search(r"(?m)^id = '([^']*)'", block)
    return m.group(1) if m else None


def apps(block):
    parts = re.split(r"(?m)^(?=    \[\[profiles\.apps\]\]\s*$)", block)
    return parts[0], parts[1:]


def title(app):
    m = re.search(r"(?m)^    title = '([^']*)'", app)
    return m.group(1) if m else None


default = next((b for b in blocks if pid(b) == "moonlight-profile-id"), None)
if default is None:
    sys.exit("moonlight-profile-id profile not found")
d_head, d_apps = apps(default)
if [title(a) for a in d_apps] == ["Steam"] and "'RUN_SWAY=" not in d_apps[0]:
    print("already configured")
    sys.exit(0)

steam = None
for b in blocks:
    for a in apps(b)[1]:
        if title(a) == "Steam":
            steam = a
            break
    if steam:
        break
if steam is None:
    sys.exit("no Steam app found to copy")
# Nested sway (wlroots wayland backend) aborts on a direct Moonlight launch:
# legacy_drm_handle_device assertion. Gamescope's own nested backend works.
steam = re.sub(r"'RUN_SWAY=[^']*'", "'RUN_GAMESCOPE=true', 'STEAM_STARTUP_FLAGS=-bigpicture -cef-disable-gpu-compositing'", steam)  # CEF GPU compositing garbles Big Picture on NVIDIA
if not steam.endswith("\n\n"):
    steam = steam.rstrip("\n") + "\n\n"

new_default = d_head + steam
backup = f"{path}.bak-tcn-{time.strftime('%Y%m%dT%H%M%S')}"
shutil.copy2(path, backup)
out = head + "".join(new_default if b is default else b for b in blocks)
with open(path, "w", encoding="utf-8") as fh:
    fh.write(out)
print(f"default Moonlight apps: {[title(a) for a in d_apps]} -> ['Steam'] (backup {backup})")
