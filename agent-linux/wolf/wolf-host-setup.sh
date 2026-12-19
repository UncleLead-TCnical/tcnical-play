#!/usr/bin/env bash
# Idempotent Wolf host setup for a Debian 13 VM with NVIDIA passthrough. Run as root (ssh tcn@VM 'sudo bash -s' < this).
# Phase 1: packages + nvidia modeset config. If a reboot is needed it prints REBOOT_NEEDED and exits 3.
# Phase 2 (after reboot): nvidia docker volume, udev rules, Wolf container (pinned v2026.12).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
export DEBIAN_FRONTEND=noninteractive
# :v2026.12 tag is not published on ghcr; pinned to the sha tag of the v2026.12 release commit (1794ab4)
WOLF_IMAGE=ghcr.io/games-on-whales/wolf:sha-1794ab4
GOW_RAW=https://raw.githubusercontent.com/games-on-whales/gow/master/images/nvidia-driver/Dockerfile
STATE=/var/lib/wolf-setup; mkdir -p "$STATE"

# ---- phase 1: packages ----
SRC=/etc/apt/sources.list.d/debian.sources
if [ -f "$SRC" ] && ! grep -q 'non-free-firmware' "$SRC"; then
  sed -i 's/^Components: main.*/Components: main contrib non-free non-free-firmware/' "$SRC"
fi
if ! dpkg -s nvidia-driver docker.io >/dev/null 2>&1; then
  apt-get -qq update
  apt-get -qq install -y linux-headers-amd64 nvidia-driver firmware-misc-nonfree nvidia-smi docker.io curl >/dev/null
fi
cat > /etc/modprobe.d/nvidia-drm-modeset.conf <<'CONF'
options nvidia-drm modeset=1 fbdev=1
CONF
# Docker must not start Wolf before the NVIDIA device nodes exist (/dev/nvidia-uvm, nvidia-caps):
# without this Wolf exits 255 on every boot ("error gathering device information ... /dev/nvidia-uvm").
cat > /etc/systemd/system/nvidia-devnodes.service <<'UNIT'
[Unit]
Description=Create NVIDIA device nodes before Docker (Wolf needs nvidia-uvm and caps)
Before=docker.service
After=systemd-modules-load.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/nvidia-smi -L
ExecStart=/usr/bin/nvidia-modprobe -u -c=0 -m

[Install]
WantedBy=multi-user.target docker.service
UNIT
systemctl daemon-reload
systemctl enable nvidia-devnodes.service >/dev/null 2>&1
systemctl enable --now docker >/dev/null 2>&1 || true

if [ "$(cat /sys/module/nvidia_drm/parameters/modeset 2>/dev/null)" != "Y" ] || ! nvidia-smi >/dev/null 2>&1; then
  update-initramfs -u >/dev/null 2>&1 || true
  if [ ! -f "$STATE/phase1-rebooted" ]; then
    touch "$STATE/phase1-rebooted"; echo "REBOOT_NEEDED"; exit 3
  fi
  echo "ERROR: nvidia not active after reboot"; nvidia-smi 2>&1 | tail -5; exit 1
fi
echo "nvidia ok: $(cat /sys/module/nvidia/version) modeset=$(cat /sys/module/nvidia_drm/parameters/modeset)"

# ---- phase 2: wolf ----
NV_VERSION=$(cat /sys/module/nvidia/version)
if ! docker image inspect gow/nvidia-driver:latest >/dev/null 2>&1 || \
   [ "$(cat $STATE/nv-version 2>/dev/null)" != "$NV_VERSION" ]; then
  ctx=$(mktemp -d); curl -fsSL "$GOW_RAW" | docker build -q -t gow/nvidia-driver:latest -f - --build-arg NV_VERSION="$NV_VERSION" "$ctx" >/dev/null
  rmdir "$ctx"
  docker volume rm nvidia-driver-vol >/dev/null 2>&1 || true
fi
if ! docker volume inspect nvidia-driver-vol >/dev/null 2>&1 || [ "$(cat $STATE/nv-version 2>/dev/null)" != "$NV_VERSION" ]; then
  docker rm -f nv-populate >/dev/null 2>&1 || true
  docker volume rm nvidia-driver-vol >/dev/null 2>&1 || true
  docker volume create nvidia-driver-vol >/dev/null
  # docker create copies the image contents into the volume (no start needed; image has no /bin/sh)
  docker create --name nv-populate --mount source=nvidia-driver-vol,destination=/usr/nvidia gow/nvidia-driver:latest sh >/dev/null
  docker rm -f nv-populate >/dev/null 2>&1 || true
fi
echo "$NV_VERSION" > "$STATE/nv-version"

RULES=/etc/udev/rules.d/85-wolf.rules
tmp=$(mktemp); curl -fsSL https://raw.githubusercontent.com/games-on-whales/wolf/stable/85-wolf.rules -o "$tmp"
if ! cmp -s "$tmp" "$RULES" 2>/dev/null; then install -m 644 "$tmp" "$RULES"; udevadm control --reload-rules; udevadm trigger; fi
rm -f "$tmp"

mkdir -p /etc/wolf
docker pull -q "$WOLF_IMAGE" >/dev/null
mkdir -p /var/run/wolf  # API socket for the tcnical agent on the host (root only)
if ! docker inspect -f '{{.Config.Image}}' wolf 2>/dev/null | grep -qx "$WOLF_IMAGE" || \
   ! docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' wolf 2>/dev/null | grep -qx 'WOLF_SOCKET_PATH=/var/run/wolf/wolf.sock' || \
   ! docker inspect -f '{{.State.Running}}' wolf 2>/dev/null | grep -qx true; then
  docker rm -f wolf >/dev/null 2>&1 || true
  docker run -d --name wolf --restart unless-stopped \
    --network=host \
    -e NVIDIA_DRIVER_VOLUME_NAME=nvidia-driver-vol \
    -e WOLF_VIDEO_PING_PORT=47998 \
    -e WOLF_AUDIO_PING_PORT=48000 \
    -e WOLF_SOCKET_PATH=/var/run/wolf/wolf.sock \
    -v /var/run/wolf:/var/run/wolf:rw \
    -v nvidia-driver-vol:/usr/nvidia:rw \
    -v /etc/wolf:/etc/wolf:rw \
    -v /var/run/docker.sock:/var/run/docker.sock:rw \
    --device /dev/nvidia-uvm --device /dev/nvidia-uvm-tools --device /dev/dri/ \
    --device /dev/nvidia-caps/nvidia-cap1 --device /dev/nvidia-caps/nvidia-cap2 \
    --device /dev/nvidiactl --device /dev/nvidia0 --device /dev/nvidia-modeset \
    --device /dev/uinput --device /dev/uhid \
    -v /dev/:/dev/:rw -v /run/udev:/run/udev:rw \
    --device-cgroup-rule "c 13:* rmw" \
    "$WOLF_IMAGE" >/dev/null
fi
# Moonlight app list for tcnical (Steam only, per-client data): run scripts/wolf-config-tcn.py with Wolf stopped.
echo "wolf running: $(docker inspect -f '{{.State.Running}} {{.Config.Image}}' wolf)"
