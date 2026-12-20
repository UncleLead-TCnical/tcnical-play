#!/usr/bin/env python3
"""
tcnical Play root helper for the Linux host agent. Installed as
/usr/local/libexec/tcnical-agent-helper (root:root 0755). The agent (user bazzite)
may run ONLY this file through sudo (see /etc/sudoers.d/tcnical-agent).

Fixed subcommands, strict argument validation, nothing else:
  create-user <name>             player account (managed), home 0700, Steam library pre-seeded
  switch-session <name> [plasma|gamescope]  make <name> the autologin user in that session
  end-session <name>             end <name>'s session, clean their /tmp files, autologin back to bazzite
  share <name> <relpath>         copy a file from the player's home into the Public share
  poweroff | reboot              systemctl --no-block poweroff|reboot
Output: one JSON object on stdout; exit 0 on success, 1 on refusal/failure.
"""
import glob
import json
import os
import pwd
import re
import secrets
import shutil
import subprocess
import sys
import time

MANAGED_GECOS = "tcnical Play player (managed)"
GROUP = "tcn-players"
SHARED = "/home/tcn-shared"
LIBRARY = SHARED + "/SteamLibrary"
PUBLIC = SHARED + "/Public"
BACKUP_DIR = "/var/lib/tcnical-agent/backup"
HELPER = "/usr/local/libexec/tcnical-agent-helper"
HOST_USER = "bazzite"  # the idle/kiosk account Game Mode returns to
NAME_RE = re.compile(r"^[a-z][a-z0-9]{0,19}$")
RESERVED = {"root", "bazzite", "nobody", "daemon", "sshd", "admin", "tcn-players", "rpm-ostree"}
SUNSHINE_UNIT = "sunshine.service"
# Sunshine binary from the distro package (/usr/bin) or Homebrew (Bazzite 45+ ships no package).
SUNSHINE_CMD_RE = r"^(/usr/bin|/home/linuxbrew/\.linuxbrew/\S*)/sunshine(-[0-9]\S*)?( |$)"


def out(ok, **kw):
    print(json.dumps(dict(ok=ok, **kw)))
    sys.exit(0 if ok else 1)


def run(argv, check=False, **kw):
    return subprocess.run(argv, capture_output=True, text=True, **kw)


def validate_name(name):
    if not NAME_RE.match(name or ""):
        out(False, error="INVALID_USERNAME", message="username must be 1-20 characters: a-z first, then a-z or 0-9.")
    if name in RESERVED:
        out(False, error="RESERVED_USERNAME", message=f"'{name}' is reserved.")
    return name


def managed_user(name):
    """Only accounts this helper created (GECOS marker) may be changed."""
    try:
        p = pwd.getpwnam(name)
    except KeyError:
        return None
    if p.pw_gecos != MANAGED_GECOS:
        out(False, error="USERNAME_TAKEN", message=f"A local account '{name}' exists that the agent did not create.")
    return p


def ensure_shared():
    if run(["getent", "group", GROUP]).returncode != 0:
        run(["groupadd", GROUP], check=True)
    os.makedirs(SHARED, exist_ok=True)
    os.chmod(SHARED, 0o755)
    for d in (LIBRARY, PUBLIC):
        os.makedirs(d, exist_ok=True)
        run(["chgrp", GROUP, d])
    os.chmod(LIBRARY, 0o2775)  # setgid: new files inherit the group
    run(["setfacl", "-d", "-m", f"g:{GROUP}:rwx", LIBRARY])
    run(["setfacl", "-m", f"g:{GROUP}:rwx", LIBRARY])
    os.chmod(PUBLIC, 0o2755)
    run(["setfacl", "-d", "-m", f"g:{GROUP}:r-x", PUBLIC])


def seed_steam(home, uid, gid):
    steam = os.path.join(home, ".local/share/Steam/steamapps")
    os.makedirs(steam, exist_ok=True)
    vdf = os.path.join(steam, "libraryfolders.vdf")
    if not os.path.exists(vdf):
        with open(vdf, "w") as fh:
            fh.write('"libraryfolders"\n{\n\t"0"\n\t{\n\t\t"path"\t\t"%s/.local/share/Steam"\n\t}\n'
                     '\t"1"\n\t{\n\t\t"path"\t\t"%s"\n\t}\n}\n' % (home, LIBRARY))
    # only the directories we seeded: Steam may be writing into its own tree at the same time
    for d in (os.path.join(home, ".local"), os.path.join(home, ".local/share"), os.path.join(home, ".local/share/Steam"),
              os.path.join(home, ".local/share/Steam/steamapps")):
        if os.path.isdir(d):
            os.lchown(d, uid, gid)
    os.lchown(vdf, uid, gid)
    shared_link = os.path.join(home, "Shared")
    if not os.path.lexists(shared_link):
        os.symlink(PUBLIC, shared_link)
        os.lchown(shared_link, uid, gid)


def cmd_create_user(name):
    validate_name(name)
    ensure_shared()
    p = managed_user(name)
    created = False
    if p is None:
        r = run(["useradd", "-m", "-s", "/bin/bash", "-c", MANAGED_GECOS, "-G", GROUP, "-U", name])
        if r.returncode != 0:
            out(False, error="USER_CREATE_FAILED", message=(r.stderr or "useradd failed").strip()[:200])
        run(["chpasswd"], input=f"{name}:{secrets.token_urlsafe(24)}\n")  # random; SDDM autologin needs no password
        created = True
        p = pwd.getpwnam(name)
    run(["usermod", "-a", "-G", GROUP, name])
    os.chmod(p.pw_dir, 0o700)
    seed_steam(p.pw_dir, p.pw_uid, p.pw_gid)
    run(["loginctl", "enable-linger", name])  # user manager (for Sunshine) without a login
    out(True, created=created, username=name, home=p.pw_dir)


def dm_kind():
    if os.path.isdir("/etc/sddm.conf.d") or os.path.exists("/usr/lib/sddm") or shutil.which("sddm"):
        return "sddm"
    if os.path.exists("/etc/gdm") or os.path.exists("/usr/share/gdm"):
        return "gdm"
    if os.path.isdir("/etc/lightdm"):
        return "lightdm"
    return None


SESSION_FILES = {"plasma": "plasma.desktop", "gamescope": "gamescope-session.desktop"}
DEFAULT_KIND = "plasma"

KWIN_SCREEN_OFF = {
    "kscreenlockerrc": "[Daemon]\nAutolock=false\nLockOnResume=false\n",
    # No idleTime key = the action never runs (no DPMS off, no suspend) for AC and battery profiles.
    "powerdevilrc": ("[AC][DPMSControl]\nlockBeforeTurnOff=0\n[AC][SuspendSession]\nsuspendType=0\n"
                     "[Battery][DPMSControl]\nlockBeforeTurnOff=0\n[Battery][SuspendSession]\nsuspendType=0\n"
                     "[LowBattery][DPMSControl]\nlockBeforeTurnOff=0\n[LowBattery][SuspendSession]\nsuspendType=0\n"),
}


def kde_quiet(home, uid, gid):
    """No screen lock, DPMS or suspend while a stream runs (Plasma session)."""
    cfg_dir = os.path.join(home, ".config")
    os.makedirs(cfg_dir, exist_ok=True)
    for fname, body in KWIN_SCREEN_OFF.items():
        path = os.path.join(cfg_dir, fname)
        tmp = path + ".tmp"
        with open(tmp, "w") as fh:
            fh.write(body)
        os.chmod(tmp, 0o644)
        os.chown(tmp, uid, gid)
        os.replace(tmp, path)


def ensure_kms_capture(conf, uid=None, gid=None):
    """Sunshine captures with KMS (the only path that works on this NVIDIA setup)."""
    if not os.path.isfile(conf):
        return
    with open(conf, encoding="utf-8") as fh:
        lines = fh.read().splitlines()
    found = False
    out_lines = []
    for line in lines:
        if re.match(r"^\s*capture\s*=", line):
            out_lines.append("capture = kms")
            found = True
        else:
            out_lines.append(line)
    if not found:
        out_lines.append("capture = kms")
    with open(conf, "w", encoding="utf-8") as fh:
        fh.write("\n".join(out_lines) + "\n")
    if uid is not None:
        os.chown(conf, uid, gid)


def backup_once(path):
    if not os.path.exists(path):
        return
    os.makedirs(BACKUP_DIR, mode=0o700, exist_ok=True)
    dst = os.path.join(BACKUP_DIR, os.path.basename(path) + "." + time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()))
    shutil.copy2(path, dst)


def write_autologin(user, kind=DEFAULT_KIND):
    dm = dm_kind()
    sess = SESSION_FILES[kind]
    if dm == "sddm":
        path = "/etc/sddm.conf.d/zz-tcnical-autologin.conf"
        backup_once("/etc/sddm.conf.d/steamos.conf")
        body = f"[Autologin]\nRelogin=true\nUser={user}\nSession={sess}\n"
    elif dm == "gdm":
        path = "/etc/gdm/custom.conf"
        backup_once(path)
        body = f"[daemon]\nAutomaticLoginEnable=True\nAutomaticLogin={user}\n"
    elif dm == "lightdm":
        path = "/etc/lightdm/lightdm.conf.d/zz-tcnical-autologin.conf"
        body = f"[Seat:*]\nautologin-user={user}\nautologin-session={sess[:-8]}\n"
    else:
        out(False, error="NO_DISPLAY_MANAGER", message="no supported display manager (sddm, gdm, lightdm) found")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        fh.write(body)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)
    return dm


def user_sessions(name):
    res = []
    for line in run(["loginctl", "list-sessions", "--no-legend"]).stdout.splitlines():
        parts = line.split()
        if len(parts) >= 3 and parts[2] == name:
            res.append(parts[0])
    return res


def stop_sunshine(name):
    try:
        uid = pwd.getpwnam(name).pw_uid
    except KeyError:
        return
    run(["runuser", "-u", name, "--", "env", f"XDG_RUNTIME_DIR=/run/user/{uid}",
         "systemctl", "--user", "stop", SUNSHINE_UNIT])


def clear_user(name):
    """Remove everything a player left running: their Sunshine, then their whole user manager (player accounts
    only). The host account keeps its manager (it runs this agent); only its Sunshine is stopped."""
    stop_sunshine(name)
    if name == HOST_USER:
        run(["pkill", "-TERM", "-u", name, "-f", SUNSHINE_CMD_RE])
        time.sleep(2)
        run(["pkill", "-KILL", "-u", name, "-f", SUNSHINE_CMD_RE])
        return
    try:
        uid = pwd.getpwnam(name).pw_uid
    except KeyError:
        return
    run(["loginctl", "terminate-user", name])
    run(["systemctl", "stop", f"user@{uid}.service"])
    run(["pkill", "-KILL", "-u", name])
    clean_tmp(uid)


def clean_tmp(uid):
    """Delete /tmp and /var/tmp items owned by the given user (their leftovers must not stay visible)."""
    for d in ("/tmp", "/var/tmp"):
        for entry in glob.glob(os.path.join(d, "*")) + glob.glob(os.path.join(d, ".*")):
            try:
                if os.lstat(entry).st_uid != uid or entry in (".", ".."):
                    continue
                if os.path.isdir(entry) and not os.path.islink(entry):
                    shutil.rmtree(entry, ignore_errors=True)
                else:
                    os.unlink(entry)
            except OSError:
                pass


def start_sunshine_when_active(name):
    """Transient root unit: wait for the user's session, then start that user's Sunshine (KMS capture needs the active session)."""
    uid = pwd.getpwnam(name).pw_uid
    script = (
        f"for i in $(seq 1 120); do "
        f"loginctl list-sessions --no-legend | awk '$3==\"{name}\" && $0 ~ /seat/' | grep -q . && break; sleep 1; done; "
        f"systemctl start user@{uid}.service; sleep 3; "
        f"runuser -u {name} -- env XDG_RUNTIME_DIR=/run/user/{uid} systemctl --user restart {SUNSHINE_UNIT}"
    )
    unit = f"tcn-sunshine-{name}-{int(time.time())}"
    run(["systemd-run", "--unit", unit, "--collect", "/bin/bash", "-c", script])


def seed_sunshine(name):
    """Give the player's Sunshine the host's web-UI login and certificate identity.

    Copied once per file, never overwritten. Only the login fields of
    sunshine_state.json are copied (username, salt, password), so the host's
    paired clients are not shared with the player. Without the login the
    player's Sunshine answers every API call with a 307 to its setup page.
    """
    src_dir = os.path.expanduser(f"~{HOST_USER}/.config/sunshine")
    p = pwd.getpwnam(name)
    dst_dir = os.path.join(p.pw_dir, ".config/sunshine")
    if not os.path.isdir(src_dir):
        return
    os.makedirs(dst_dir, exist_ok=True)
    cred_src, cred_dst = os.path.join(src_dir, "credentials"), os.path.join(dst_dir, "credentials")
    if os.path.isdir(cred_src) and not os.path.exists(cred_dst):
        shutil.copytree(cred_src, cred_dst)
    conf_src, conf_dst = os.path.join(src_dir, "sunshine.conf"), os.path.join(dst_dir, "sunshine.conf")
    if os.path.isfile(conf_src) and not os.path.exists(conf_dst):
        shutil.copy2(conf_src, conf_dst)
    state_src, state_dst = os.path.join(src_dir, "sunshine_state.json"), os.path.join(dst_dir, "sunshine_state.json")
    if os.path.isfile(state_src) and not os.path.exists(state_dst):
        with open(state_src, encoding="utf-8") as f:
            state = json.load(f)
        login = {k: state[k] for k in ("username", "salt", "password") if k in state}
        if login.get("username") and login.get("password"):
            fd = os.open(state_dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(login, f)
    # The app list follows the host (same entries for every player).
    apps_src, apps_dst = os.path.join(src_dir, "apps.json"), os.path.join(dst_dir, "apps.json")
    if os.path.isfile(apps_src):
        shutil.copy2(apps_src, apps_dst)
    ensure_kms_capture(os.path.join(dst_dir, "sunshine.conf"))
    for root_dir, dirs, files in os.walk(dst_dir):
        os.chown(root_dir, p.pw_uid, p.pw_gid)
        for f in files:
            full = os.path.join(root_dir, f)
            os.chown(full, p.pw_uid, p.pw_gid)
            os.chmod(full, 0o600)

def cmd_switch_session(name, kind=DEFAULT_KIND):
    if kind not in SESSION_FILES:
        out(False, error="INVALID_SESSION", message="session must be plasma or gamescope")
    if name != HOST_USER:
        validate_name(name)
        p = managed_user(name)
        if p is None:
            out(False, error="UNKNOWN_PLAYER", message=f"'{name}' is not a player account; create it first.")
    else:
        p = pwd.getpwnam(name)
    if name != HOST_USER:
        seed_sunshine(name)
    target_home = pwd.getpwnam(name).pw_dir
    kde_quiet(target_home, p.pw_uid, p.pw_gid)
    ensure_kms_capture(os.path.join(target_home, ".config/sunshine/sunshine.conf"), p.pw_uid, p.pw_gid)
    dm = write_autologin(name, kind)
    # Stop whatever is in front of the screen now: anyone else's session goes away,
    # the display manager then logs in the new autologin user.
    others = []
    for s in run(["loginctl", "list-sessions", "--no-legend"]).stdout.splitlines():
        parts = s.split()
        if len(parts) >= 3 and parts[2] != name and parts[2] in pwd_names():
            others.append(parts[2])
    schedule_finish("switch", name)  # runs as a system unit: survives the terminations below
    # everything else is cleared, not only users with a session: stray Sunshine/Steam processes hold ports and screens
    for u in sorted(pwd_names() - {name}):
        clear_user(u)
    out(True, switched=True, username=name, session=kind, displayManager=dm, ended=sorted(set(others)))


def schedule_finish(verb, name):
    unit = f"tcn-finish-{verb}-{name}-{int(time.time())}"
    run(["systemd-run", "--unit", unit, "--collect", HELPER, "_finish", verb, name])


def cmd_finish(verb, name):
    """Runs from a root system unit. SDDM relogins the autologin user on its own; if no seat session
    for <name> appears within 15 s, restart the display manager, then start that user's Sunshine."""
    if verb not in ("switch", "end") or not (name == HOST_USER or NAME_RE.match(name)):
        out(False, error="USAGE", message="bad _finish arguments")
    kind = dm_kind()
    if not wait_seat_session(name, 15):
        dm_unit = {"sddm": "sddm.service", "gdm": "gdm.service", "lightdm": "lightdm.service"}.get(kind)
        if dm_unit:
            run(["systemctl", "restart", dm_unit])
    start_sunshine_when_active(name)
    out(True, finished=verb, username=name)


def wait_seat_session(name, seconds):
    end = time.time() + seconds
    while time.time() < end:
        for line in run(["loginctl", "list-sessions", "--no-legend"]).stdout.splitlines():
            parts = line.split()
            if len(parts) >= 4 and parts[2] == name and parts[3].startswith("seat"):
                return True
        time.sleep(1)
    return False


def pwd_names():
    return {p.pw_name for p in pwd.getpwall() if p.pw_gecos == MANAGED_GECOS or p.pw_name == HOST_USER}


def cmd_end_session(name):
    validate_name(name) if name != HOST_USER else None
    if name == HOST_USER:
        out(False, error="NOT_A_PLAYER", message="the host account is not ended")
    managed_user(name)
    write_autologin(HOST_USER)  # before the terminate, so the DM relogins the host account
    schedule_finish("end", HOST_USER)  # system unit, survives; restarts DM/Sunshine for the host account
    clear_user(name)
    for d in ("/tmp", "/var/tmp"):
        for path in glob.glob(os.path.join(d, "*")) + glob.glob(os.path.join(d, ".*")):
            try:
                if os.lstat(path).st_uid == pwd.getpwnam(name).pw_uid:
                    shutil.rmtree(path) if os.path.isdir(path) and not os.path.islink(path) else os.unlink(path)
            except (OSError, KeyError):
                pass
    out(True, ended=name, autologinUser=HOST_USER)


def cmd_share(name, relpath):
    validate_name(name)
    p = managed_user(name)
    if p is None:
        out(False, error="UNKNOWN_PLAYER", message=f"'{name}' is not a player account.")
    if relpath.startswith("/") or ".." in relpath.split("/") or not re.match(r"^[A-Za-z0-9._ /-]{1,255}$", relpath):
        out(False, error="INVALID_PATH", message="relpath must be a plain relative path inside the player's home.")
    src = os.path.join(p.pw_dir, relpath)
    real = os.path.realpath(src)
    if not real.startswith(p.pw_dir + "/") or not os.path.isfile(real) or os.path.islink(src):
        out(False, error="INVALID_PATH", message="only regular files inside the player's home can be shared.")
    dst_dir = os.path.join(PUBLIC, name)
    os.makedirs(dst_dir, exist_ok=True)
    os.chown(dst_dir, p.pw_uid, p.pw_gid)
    os.chmod(dst_dir, 0o755)
    dst = os.path.join(dst_dir, os.path.basename(real))
    shutil.copy2(real, dst)
    os.chown(dst, p.pw_uid, p.pw_gid)
    os.chmod(dst, 0o644)
    out(True, shared=dst)


def main(argv):
    try:
        _main(argv)
    except SystemExit:
        raise
    except Exception as exc:  # always answer with JSON, never a bare traceback
        out(False, error="HELPER_FAILED", message=f"{type(exc).__name__}: {exc}"[:200])


def _main(argv):
    if os.geteuid() != 0:
        out(False, error="NOT_ROOT", message="run through sudo")
    if not argv:
        out(False, error="USAGE", message="subcommand required")
    cmd, args = argv[0], argv[1:]
    if cmd == "create-user" and len(args) == 1:
        return cmd_create_user(args[0])
    if cmd == "switch-session" and len(args) in (1, 2):
        return cmd_switch_session(args[0], args[1] if len(args) == 2 else DEFAULT_KIND)
    if cmd == "end-session" and len(args) == 1:
        return cmd_end_session(args[0])
    if cmd == "share" and len(args) == 2:
        return cmd_share(args[0], args[1])
    if cmd == "_finish" and len(args) == 2:
        return cmd_finish(args[0], args[1])
    if cmd in ("poweroff", "reboot") and not args:
        r = run(["systemctl", "--no-block", cmd])
        out(r.returncode == 0, action=cmd, message=(r.stderr or "").strip()[:200])
    out(False, error="USAGE", message="unknown subcommand or wrong arguments")


if __name__ == "__main__":
    main(sys.argv[1:])
