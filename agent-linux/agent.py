#!/usr/bin/env python3
"""
tcnical Play Linux host agent (1.6.0-linux.1).

Speaks the same signed HTTP contract as agent/agent.ps1 (Windows, 1.6.0):

    GET  /health
    POST /session/prepare     { sessionId, username, displayName, ... }
    POST /session/teardown    { sessionId, username }
    POST /sunshine/pair       { sessionId, pin, clientName, pairingId?, peerAddress? }
    POST /sunshine/unpair     { sessionId, mode, clientUuid, clientName }
    POST /sunshine/close-app  { sessionId }
    POST /power/shutdown      { delaySeconds, message }
    POST /power/restart       { delaySeconds, message }
    POST /power/cancel        { }

Signing (server/src/core/crypto.js signAgentRequest):
    X-Tcnical-Timestamp: unix seconds
    X-Tcnical-Nonce:     single-use random string
    X-Tcnical-Signature: hex(HMAC-SHA256(secret,
                         METHOD "\n" PATH "\n" TS "\n" NONCE "\n" hex(SHA256(body))))

Python 3 standard library only. Runs as the desktop user (no root needed):
Sunshine is a user service, power uses logind (polkit allows the active
session user), session handling is delegated to a backend (see backends).

Usage:
    agent.py                     run the server (config from the default path)
    agent.py --config PATH       use another config file
    agent.py --selftest          check signing vectors, config, Sunshine, power
"""
import argparse
import base64
import hashlib
import hmac
import http.client
import http.server
import ipaddress
import json
import os
import re
import shutil
import socket
import ssl
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request

AGENT_VERSION = "1.6.0-linux.4"
HELPER = "/usr/local/libexec/tcnical-agent-helper"  # root helper, see sudoers drop-in
SYSTEMCTL = "/usr/bin/systemctl"
DEFAULT_CONFIG = os.path.join(os.path.expanduser("~"), ".config", "tcnical-agent", "config.json")
SUNSHINE_CONF_DEFAULT = os.path.join(os.path.expanduser("~"), ".config", "sunshine", "sunshine.conf")
SUNSHINE_PATHS = ("/usr/bin/sunshine", "/home/linuxbrew/.linuxbrew/bin/sunshine")  # distro package, Homebrew (Bazzite 45+)

# Canonical vectors shared with agent.ps1 $TcnSignatureVectors and crypto.js.
SIGNATURE_VECTORS = [
    {
        "name": "POST with UTF-8 body",
        "secret": "tcnical-test-vector-secret",
        "method": "POST",
        "path": "/session/prepare",
        "timestamp": "1767225600",
        "nonce": "bm9uY2UtdGVzdC0xMjM0",
        "body": '{"sessionId":42,"username":"alex","displayName":"Alex M\u00fcller"}'.encode("utf-8"),
        "expected": "8ca2f7ee28131f38e15027f0397713b253affe6ab7b3014f041347493c058aa3",
    },
    {
        "name": "GET with empty body",
        "secret": "tcnical-test-vector-secret",
        "method": "GET",
        "path": "/health",
        "timestamp": "1767225600",
        "nonce": "bm9uY2UtdGVzdC0xMjM0",
        "body": b"",
        "expected": "71d04313a2b636a7c2dd2a9452375f7b36883433ef9c74993da9de2644be50b7",
    },
]


# ----------------------------------------------------------------------------
# Logging (JSON lines on stderr; systemd/journald collects them)
# ----------------------------------------------------------------------------
def log(level, msg, **fields):
    rec = {"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "level": level, "msg": msg}
    rec.update(fields)
    try:
        sys.stderr.write(json.dumps(rec, ensure_ascii=False) + "\n")
        sys.stderr.flush()
    except Exception:
        pass


class AgentError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


# ----------------------------------------------------------------------------
# Config
# ----------------------------------------------------------------------------
def load_config(path):
    st = os.stat(path)
    if st.st_mode & 0o077:
        raise SystemExit(f"{path} holds the agent secret and must be mode 600 (chmod 600 {path})")
    with open(path, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)
    secret = cfg.get("agentSecret") or ""
    if len(secret) < 24 or "YOUR_" in secret:
        raise SystemExit("agentSecret is missing or a placeholder in " + path)
    sun = cfg.get("sunshine", {})
    cfg.setdefault("listen", {})
    cfg["listen"].setdefault("host", "0.0.0.0")
    cfg["listen"].setdefault("port", 47800)
    cfg.setdefault("allowedRemoteAddresses", [])
    cfg.setdefault("clockSkewSeconds", 60)
    cfg.setdefault("maxBodyBytes", 16384)
    cfg.setdefault("backend", "auto")
    cfg.setdefault("session", "plasma")
    cfg.setdefault("power", {}).setdefault("maxDelaySeconds", 86400)
    cfg["power"].setdefault("showNotice", True)
    cfg["power"].setdefault("method", "helper")
    sun.setdefault("url", "https://localhost:47990")
    sun.setdefault("username", "")
    sun.setdefault("password", "")
    sun.setdefault("certSha256", "")
    sun.setdefault("clientNamePrefix", "tcnical-")
    sun.setdefault("removeStaleClients", True)
    sun.setdefault("configPath", SUNSHINE_CONF_DEFAULT)
    cfg["sunshine"] = sun
    cfg.setdefault("host", "sunshine")  # "sunshine" (desktop seat per player) or "wolf" (Wolf container server)
    w = cfg.setdefault("wolf", {})
    w.setdefault("socket", "/var/run/wolf/wolf.sock")
    w.setdefault("container", "wolf")
    w.setdefault("stateFolderPrefix", "tcn-")  # Wolf app_state_folder per website user: /etc/wolf/tcn-<username>/
    w.setdefault("stateFile", "/var/lib/tcnical-agent/wolf-state.json")
    w.setdefault("removeStaleClients", True)
    w.setdefault("dataRoot", "/etc/wolf")  # Wolf keeps a client's app data in <dataRoot>/<app_state_folder>/<app title>
    # Pre-installed app homes copied into a new user's folder at prepare (scripts/wolf-steam-template.sh),
    # so a first session opens at the Steam login instead of a silent multi-GB client download.
    w.setdefault("seeds", {"Steam": "/etc/wolf/seed/Steam"})
    if cfg["host"] not in ("sunshine", "wolf"):
        raise SystemExit(f"unknown host '{cfg['host']}' (use sunshine or wolf)")
    return cfg


def make_agent(cfg):
    return WolfAgent(cfg) if cfg["host"] == "wolf" else Agent(cfg)


# ----------------------------------------------------------------------------
# Distro detection
# ----------------------------------------------------------------------------
def read_os_release():
    info = {}
    try:
        with open("/etc/os-release", "r", encoding="utf-8") as fh:
            for line in fh:
                if "=" in line and not line.startswith("#"):
                    k, v = line.rstrip("\n").split("=", 1)
                    info[k] = v.strip('"')
    except OSError:
        pass
    return info


def detect_distro():
    osr = read_os_release()
    ids = " ".join([osr.get("ID", ""), osr.get("ID_LIKE", ""), osr.get("VARIANT_ID", ""), osr.get("NAME", "")]).lower()
    return {
        "id": osr.get("ID", "unknown"),
        "name": osr.get("PRETTY_NAME", osr.get("NAME", "unknown")),
        "variant": osr.get("VARIANT_ID", ""),
        "is_bazzite": "bazzite" in ids,
        "is_steamos_like": ("bazzite" in ids) or ("steamos" in ids) or ("deck" in osr.get("VARIANT_ID", "")),
    }


# ----------------------------------------------------------------------------
# Sunshine local API (https://localhost:47990, Basic auth, self-signed cert)
# ----------------------------------------------------------------------------
class Sunshine:
    def __init__(self, cfg):
        self.url = cfg["url"].rstrip("/")
        self.user = cfg["username"]
        self.password = cfg["password"]
        self.pin_sha256 = (cfg.get("certSha256") or "").replace(":", "").lower()
        self.conf_path = os.path.expanduser(cfg.get("configPath") or SUNSHINE_CONF_DEFAULT)
        self._ctx = ssl._create_unverified_context()  # localhost only; certificate is self-signed
        self._version = {"value": None, "at": 0.0}
        self._max_clients = {"value": None, "at": 0.0}

    def _check_pin(self, host, port):
        if not self.pin_sha256:
            return
        der = ssl.get_server_certificate((host, port))
        got = hashlib.sha256(ssl.PEM_cert_to_DER_cert(der)).hexdigest()
        if got != self.pin_sha256:
            raise AgentError(502, "SUNSHINE_CERT_MISMATCH", "Sunshine's certificate does not match sunshine.certSha256")

    def request(self, method, path, body=None, timeout=10.0, csrf=True):
        if not self.user or not self.password or "YOUR_" in self.password:
            raise AgentError(503, "SUNSHINE_NOT_CONFIGURED", "sunshine.username / sunshine.password are not set in config.json.")
        parsed = urllib.parse.urlsplit(self.url)
        self._check_pin(parsed.hostname, parsed.port or 443)
        headers = {"Accept": "application/json"}
        headers["Authorization"] = "Basic " + base64.b64encode(f"{self.user}:{self.password}".encode("utf-8")).decode("ascii")
        data = None
        if method != "GET":
            if csrf:
                tok = self._csrf()
                if tok:
                    headers["X-CSRF-Token"] = tok
            data = json.dumps(body if body is not None else {}).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.url + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout, context=self._ctx) as resp:
                status, text = resp.status, resp.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as exc:
            status, text = exc.code, exc.read().decode("utf-8", "replace")
        except (urllib.error.URLError, OSError, ssl.SSLError) as exc:
            reason = getattr(exc, "reason", exc)
            raise AgentError(502, "SUNSHINE_UNREACHABLE", f"Sunshine at {self.url} did not answer: {reason}")
        if status in (401, 403):
            raise AgentError(502, "SUNSHINE_AUTH_FAILED", "Sunshine rejected the configured username/password.")
        if 300 <= status < 400:
            # Sunshine redirects every API call to its setup page when no web-UI login is set.
            raise AgentError(502, "SUNSHINE_AUTH_FAILED", "Sunshine redirected the request to its setup page (no web-UI login is set for this Sunshine).")
        parsed_body = None
        if text:
            try:
                parsed_body = json.loads(text)
            except ValueError:
                parsed_body = None
        return {"status": status, "data": parsed_body, "text": text}

    def _csrf(self):
        r = self.request("GET", "/api/csrf-token", csrf=False)
        if r["status"] in (404, 405):
            return None  # older Sunshine builds have no CSRF token
        tok = (r["data"] or {}).get("csrf_token") if isinstance(r["data"], dict) else None
        if not tok:
            raise AgentError(502, "SUNSHINE_ERROR", f"GET /api/csrf-token returned HTTP {r['status']} without a token.")
        return tok

    @staticmethod
    def ok_flag(r):
        """Sunshine answers {"status": true|false}; HTTP 2xx and status true = success."""
        return 200 <= r["status"] < 300 and str((r["data"] or {}).get("status")).lower() == "true"

    @staticmethod
    def refused_flag(r):
        if not (200 <= r["status"] < 300):
            return True
        flag = (r["data"] or {}).get("status") if isinstance(r["data"], dict) else None
        return flag is not None and str(flag).lower() == "false"

    def running(self):
        return find_process("sunshine", prefix=True)

    def version(self):
        now = time.time()
        if now - self._version["at"] > 600:
            value = None
            exe = shutil.which("sunshine") or next((p for p in SUNSHINE_PATHS if os.access(p, os.X_OK)), None)
            if exe:
                try:
                    out = subprocess.run([exe, "--version"], capture_output=True, text=True, timeout=5).stdout
                    m = re.search(r"Sunshine version:\s*(\S+)", out or "") or re.search(r"(\d+(?:\.\d+)+[\w.\-]*)", out or "")
                    value = m.group(1) if m else None
                except (OSError, subprocess.SubprocessError, IndexError):
                    value = None
            self._version = {"value": value, "at": now}
        return self._version["value"]

    def max_clients(self):
        now = time.time()
        if now - self._max_clients["at"] < 300:
            return self._max_clients["value"]
        value = 1
        try:
            with open(self.conf_path, "r", encoding="utf-8") as fh:
                for line in fh:
                    m = re.match(r"^\s*channels\s*=\s*(\d+)\s*$", line)
                    if m:
                        value = max(1, int(m.group(1)))
        except OSError as exc:
            log("warn", "could not read Sunshine channels", error=str(exc))
        self._max_clients = {"value": value, "at": now}
        return value

    def pending_pairings(self):
        r = self.request("GET", "/api/pin", csrf=False)
        if r["status"] in (404, 405):
            return None
        if not (200 <= r["status"] < 300):
            raise AgentError(502, "SUNSHINE_ERROR", f"GET /api/pin returned HTTP {r['status']}.")
        out = []
        for p in (r["data"] or {}).get("pairings", []) or []:
            if isinstance(p, dict) and p.get("id"):
                out.append({"id": str(p.get("id")), "name": str(p.get("name", "")), "address": str(p.get("address", ""))})
        return out

    def clients(self):
        r = self.request("GET", "/api/clients/list", csrf=False)
        if not (200 <= r["status"] < 300):
            raise AgentError(502, "SUNSHINE_ERROR", f"GET /api/clients/list returned HTTP {r['status']}.")
        data = r["data"] or {}
        lst = data.get("named_certs")
        if lst is None:
            lst = data.get("clients", [])
        return [{"uuid": str(c.get("uuid", "")), "name": str(c.get("name", ""))} for c in lst or [] if isinstance(c, dict)]


def find_process(name, prefix=False):
    """True when a process named `name` runs (prefix=True: comm starts with it, e.g. sunshine-2025.9)."""
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            with open(f"/proc/{pid}/comm", "r", encoding="utf-8") as fh:
                comm = fh.read().strip()
                if (comm.startswith(name) if prefix else comm == name):
                    return True
        except OSError:
            continue
    return False


# ----------------------------------------------------------------------------
# Session backends. Every root action goes through HELPER (sudo -n, fixed
# subcommands, validated by the helper): create-user, switch-session, end-session.
#   gamescope : Bazzite / SteamOS-like Game Mode (SDDM autologin into gamescope).
#   generic   : KDE / GNOME / others, same helper; DM detected by the helper.
# Each player gets their own Linux account; the autologin user is switched.
# ----------------------------------------------------------------------------
USERNAME_RE = re.compile(r"^[a-z][a-z0-9]{0,19}$")
RESERVED_USERS = {"root", "bazzite", "nobody", "daemon", "sshd", "admin", "tcn-players", "rpm-ostree"}


def helper(*args, timeout=60):
    proc = subprocess.run(["sudo", "-n", HELPER, *args], capture_output=True, text=True, timeout=timeout)
    try:
        data = json.loads((proc.stdout or "{}").strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise AgentError(500, "HELPER_ERROR", f"helper {args[0]} gave no answer: {(proc.stderr or '').strip()[:200]}")
    if not data.get("ok"):
        code = data.get("error", "HELPER_ERROR")
        status = 409 if code in ("USERNAME_TAKEN",) else (400 if code.startswith(("INVALID", "RESERVED", "UNKNOWN", "NOT_A")) else 500)
        raise AgentError(status, code, data.get("message", "helper refused"))
    return data


class SessionBackend:
    name = "base"

    def __init__(self, cfg):
        self.cfg = cfg
        self.host_user = os.environ.get("USER") or subprocess.run(["id", "-un"], capture_output=True, text=True).stdout.strip()

    def prepare(self, username, session_id):
        if username == self.host_user:
            # the host account itself: make sure it is the autologin user
            sw = helper("switch-session", username, self.cfg.get("session", "plasma"))
            return {"created": False, "switched": True, "activeUser": self.host_user, "ended": sw.get("ended", [])}
        created = helper("create-user", username).get("created", False)
        sw = helper("switch-session", username, self.cfg.get("session", "plasma"))
        return {"created": created, "switched": True, "activeUser": username, "ended": sw.get("ended", [])}

    def teardown(self, username, session_id):
        if username == self.host_user:
            return {"loggedOff": False, "note": "host account is not ended"}
        out = helper("end-session", username)
        return {"loggedOff": True, "autologinUser": out.get("autologinUser")}


class GamescopeBackend(SessionBackend):
    name = "gamescope"

    def prepare(self, username, session_id):
        out = super().prepare(username, session_id)
        out["gamescopeRunning"] = find_process("gamescope", prefix=True)
        return out


class GenericBackend(SessionBackend):
    name = "generic"


def make_backend(cfg):
    choice = cfg.get("backend", "auto")
    if choice == "auto":
        choice = "gamescope" if detect_distro()["is_steamos_like"] else "generic"
    if choice == "gamescope":
        return GamescopeBackend(cfg)
    if choice == "generic":
        return GenericBackend(cfg)
    raise SystemExit(f"unknown backend '{choice}' (use auto, gamescope or generic)")


# ----------------------------------------------------------------------------
# Power: scheduled in-process, executed with systemctl (logind polkit)
# ----------------------------------------------------------------------------
class Power:
    def __init__(self, cfg):
        self.max_delay = int(cfg["power"]["maxDelaySeconds"])
        self.show_notice = bool(cfg["power"]["showNotice"])
        self.method = cfg["power"].get("method", "helper")  # "helper" (default) or "direct" (systemctl, needs polkit)
        self.lock = threading.Lock()
        self.pending = None  # {"action", "at", "message"}

    def schedule(self, action, body):
        delay = 60
        raw = body.get("delaySeconds")
        if raw is not None:
            if isinstance(raw, bool) or not isinstance(raw, (int, float)) or int(raw) != raw:
                try:
                    delay = int(str(raw))
                except ValueError:
                    raise AgentError(400, "INVALID_DELAY", "delaySeconds must be a whole number.")
            else:
                delay = int(raw)
        delay = max(0, min(delay, self.max_delay))
        default_msg = f"tcnical Play: this PC will {'restart' if action == 'reboot' else 'shut down'}."
        message = str(body.get("message") or default_msg)[:255]
        at = time.time() + delay
        with self.lock:
            self.pending = {"action": action, "at": at, "message": message}
        self._notice(f"{message} ({action} in about {max(1, -(-delay // 60))} min)", delay)
        log("info", "power scheduled", action=action, at=at)
        return {"ok": True, "scheduledAt": iso(at)}

    def cancel(self):
        with self.lock:
            had = self.pending is not None
            action = self.pending["action"] if had else None
            self.pending = None
        if had:
            log("info", "power cancelled", action=action)
            self._notice("tcnical Play: the scheduled shutdown was cancelled.", 15)
        return {"ok": True, "cancelled": had}

    def status(self):
        with self.lock:
            p = self.pending
        if not p:
            return None
        return {"action": p["action"], "scheduledAt": iso(p["at"])}

    def _notice(self, text, seconds):
        if not self.show_notice or not shutil.which("notify-send"):
            return
        try:
            subprocess.Popen(["notify-send", "-t", str(max(10, min(seconds, 3600)) * 1000), "tcnical Play", text],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError:
            pass

    def run_forever(self):
        while True:
            time.sleep(1)
            fire = None
            with self.lock:
                if self.pending and time.time() >= self.pending["at"]:
                    fire = self.pending["action"]
                    self.pending = None
            if fire:
                cmd = "reboot" if fire == "reboot" else "poweroff"
                log("info", "executing scheduled power action", action=cmd)
                argv = ["sudo", "-n", HELPER, cmd] if self.method == "helper" else ["systemctl", "--no-block", cmd]
                proc = subprocess.run(argv, capture_output=True, text=True)
                if proc.returncode != 0:
                    log("error", "power action failed", action=cmd, stderr=(proc.stderr or "").strip()[:300])


def iso(ts):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


# ----------------------------------------------------------------------------
# Validation helpers (same rules as agent.ps1)
# ----------------------------------------------------------------------------
def check_client_name(value):
    name = str(value or "")
    if not re.match(r"^[A-Za-z0-9._-]{1,64}$", name):
        raise AgentError(400, "INVALID_CLIENT_NAME", "clientName must be 1-64 characters of A-Z, a-z, 0-9, dot, dash or underscore.")
    return name


def check_ipv4(value):
    try:
        return str(ipaddress.IPv4Address(value))
    except ValueError:
        return None


# ----------------------------------------------------------------------------
# Agent: handlers + HTTP plumbing
# ----------------------------------------------------------------------------
class Agent:
    def __init__(self, cfg):
        self.cfg = cfg
        self.secret = cfg["agentSecret"].encode("utf-8")
        self.allowed = {a for a in cfg["allowedRemoteAddresses"] if a and "YOUR_" not in a}
        self.skew = int(cfg["clockSkewSeconds"])
        self.max_body = int(cfg["maxBodyBytes"])
        self.sunshine = Sunshine(cfg["sunshine"])
        self.backend = make_backend(cfg)
        self.power = Power(cfg)
        self.distro = detect_distro()
        self.started = time.time()
        self.nonces = {}
        self.nonce_lock = threading.Lock()
        self.seed_lock = threading.Lock()
        self.seeding = set()
        self.routes = {
            ("GET", "/health"): self.health,
            ("POST", "/session/prepare"): self.session_prepare,
            ("POST", "/session/teardown"): self.session_teardown,
            ("POST", "/sunshine/pair"): self.sunshine_pair,
            ("POST", "/sunshine/unpair"): self.sunshine_unpair,
            ("POST", "/sunshine/close-app"): self.sunshine_close_app,
            ("POST", "/power/shutdown"): lambda b: self.power.schedule("poweroff", b),
            ("POST", "/power/restart"): lambda b: self.power.schedule("reboot", b),
            ("POST", "/power/cancel"): lambda b: self.power.cancel(),
        }

    # --- auth --------------------------------------------------------------
    def authorize(self, method, path, body, headers, remote_ip):
        if not (is_loopback(remote_ip) or remote_ip in self.allowed):
            raise AgentError(403, "FORBIDDEN_SOURCE", f"Requests from {remote_ip} are not allowed.")
        ts = headers.get("X-Tcnical-Timestamp")
        nonce = headers.get("X-Tcnical-Nonce")
        sig = headers.get("X-Tcnical-Signature")
        if not ts or not nonce or not sig:
            raise AgentError(401, "MISSING_SIGNATURE", "X-Tcnical-Timestamp, X-Tcnical-Nonce and X-Tcnical-Signature are required.")
        if not re.match(r"^\d{1,12}$", ts):
            raise AgentError(401, "BAD_TIMESTAMP", "X-Tcnical-Timestamp must be unix seconds.")
        if len(nonce) > 128 or not re.match(r"^[A-Za-z0-9_\-+/=]+$", nonce):
            raise AgentError(401, "BAD_NONCE", "X-Tcnical-Nonce is malformed.")
        now = int(time.time())
        if abs(now - int(ts)) > self.skew:
            raise AgentError(401, "CLOCK_SKEW", f"Timestamp is more than {self.skew} s away from this PC's clock; check time sync.")
        canonical = "\n".join([method.upper(), path, ts, nonce, hashlib.sha256(body).hexdigest()])
        expected = hmac.new(self.secret, canonical.encode("utf-8"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected, sig.lower()):
            raise AgentError(401, "BAD_SIGNATURE", "Signature mismatch (wrong agent secret?).")
        with self.nonce_lock:
            keep = 2 * self.skew + 5
            for k in [k for k, seen in self.nonces.items() if now - seen > keep]:
                del self.nonces[k]
            if nonce in self.nonces:
                raise AgentError(401, "REPLAYED_NONCE", "This nonce was already used.")
            self.nonces[nonce] = now

    # --- handlers ------------------------------------------------------------
    def health(self, _body):
        running = self.sunshine.running()
        return {
            "ok": True,
            "hostname": socket.gethostname(),
            "version": AGENT_VERSION,
            "uptimeSeconds": int(time.time() - self.started),
            "sunshine": {"running": running, "version": self.sunshine.version(), "maxClients": self.sunshine.max_clients()},
            "activeUser": active_user(),
            "idleSeconds": None,
            "pendingShutdown": self.power.status(),
            "capabilities": ["coop"],
            "display": {"hdrCapable": None, "outputs": []},
            "platform": {"os": "linux", "distro": self.distro["id"], "backend": self.backend.name},
        }

    def session_prepare(self, body):
        username = str(body.get("username") or "")
        if not USERNAME_RE.match(username) or username in RESERVED_USERS:
            raise AgentError(400, "INVALID_USERNAME", "username must be 1-20 characters: a-z first, then a-z or 0-9.")
        out = self.backend.prepare(username, body.get("sessionId"))
        out.update({"ok": True, "username": username, "inputProfile": None, "tabletMode": None,
                    "virtualDisplay": None, "colorProfile": None})
        return out

    def session_teardown(self, body):
        username = str(body.get("username") or "")
        if not USERNAME_RE.match(username) or username in RESERVED_USERS:
            raise AgentError(400, "INVALID_USERNAME", "username must be 1-20 characters: a-z first, then a-z or 0-9.")
        out = self.backend.teardown(username, body.get("sessionId"))
        out["ok"] = True
        return out

    def sunshine_pair(self, body):
        pin = str(body.get("pin") or "")
        if not re.match(r"^\d{4}$", pin):
            raise AgentError(400, "INVALID_PIN", "pin must be the 4 digits Moonlight shows.")
        client_name = check_client_name(body.get("clientName"))
        session_id = body.get("sessionId")
        wanted = str(body.get("pairingId") or "")
        if wanted and not re.match(r"^[A-Za-z0-9-]{1,64}$", wanted):
            raise AgentError(400, "INVALID_PAIRING_ID", "pairingId has an unexpected format.")
        peer = str(body.get("peerAddress") or "")
        if peer and not check_ipv4(peer):
            raise AgentError(400, "INVALID_PEER_ADDRESS", "peerAddress must be an IPv4 address.")

        payload = {"pin": pin, "name": client_name}
        pending = self.sunshine.pending_pairings()
        if pending is not None:
            target = None
            for _ in range(10):
                target = select_pending(pending, wanted, peer)
                if target:
                    break
                time.sleep(1)
                pending = self.sunshine.pending_pairings()
            if not target:
                if wanted:
                    raise AgentError(409, "PAIRING_NOT_FOUND", "That pairing request is no longer waiting in Sunshine.")
                raise AgentError(409, "NO_PENDING_PAIRING", "No device of this session is waiting to pair. Select this PC in Moonlight so it shows a PIN, then submit that PIN.")
            log("info", "pairing request", session=session_id, pairing=target["id"], peer=target["address"])
            payload = {"pairing_id": target["id"], "pin": pin, "name": client_name}

        try:
            r = self.sunshine.request("POST", "/api/pin", payload, timeout=30.0)
        except AgentError as exc:
            if exc.code == "SUNSHINE_UNREACHABLE" and "timed out" in exc.message:
                raise AgentError(409, "PAIRING_TIMEOUT", "Moonlight did not finish pairing in time. In Moonlight, cancel, select this PC again and enter the new PIN.")
            raise
        if not Sunshine.ok_flag(r):
            log("info", "Sunshine refused PIN", session=session_id, status=r["status"])
            raise AgentError(400, "PIN_REJECTED", "Sunshine did not accept that PIN. Start pairing again in Moonlight and enter the new PIN.")

        client_uuid = None
        for _ in range(10):
            try:
                match = [c for c in self.sunshine.clients() if c["name"] == client_name and c["uuid"]]
                if match:
                    client_uuid = match[-1]["uuid"]
                    break
            except AgentError:
                pass
            time.sleep(1)
        log("info", "paired Sunshine client", session=session_id, name=client_name, uuid=client_uuid)
        return {"ok": True, "clientUuid": client_uuid}

    def sunshine_unpair(self, body):
        mode = str(body.get("mode") or "session-client")
        if mode not in ("session-client", "all", "client"):
            raise AgentError(400, "INVALID_MODE", 'mode must be "session-client", "all" or "client".')
        client_uuid = str(body.get("clientUuid") or "")
        client_name = str(body.get("clientName") or "")
        session_id = body.get("sessionId")
        if mode == "client" and not client_uuid and not client_name:
            raise AgentError(400, "CLIENT_REQUIRED", 'mode "client" needs clientUuid or clientName.')
        clients = self.sunshine.clients()
        if mode == "all":
            if clients:
                r = self.sunshine.request("POST", "/api/clients/unpair-all", {})
                if Sunshine.refused_flag(r):
                    raise AgentError(502, "SUNSHINE_ERROR", "Sunshine refused unpair-all.")
            log("info", "unpaired all Sunshine clients", session=session_id, count=len(clients))
            return {"ok": True, "removed": len(clients)}
        prefix = self.cfg["sunshine"]["clientNamePrefix"]
        sweep = self.cfg["sunshine"]["removeStaleClients"] and bool(prefix)
        targets = []
        for c in clients:
            if not c["uuid"]:
                continue
            is_session = (client_uuid and c["uuid"] == client_uuid) or (client_name and c["name"] == client_name)
            is_stale = mode != "client" and sweep and c["name"].startswith(prefix)
            if is_session or is_stale:
                targets.append(c)
        removed = 0
        for t in targets:
            r = self.sunshine.request("POST", "/api/clients/unpair", {"uuid": t["uuid"]})
            if Sunshine.refused_flag(r):
                raise AgentError(502, "SUNSHINE_ERROR", f"Sunshine refused to unpair client '{t['name']}'.")
            removed += 1
        log("info", "unpaired Sunshine clients", session=session_id, removed=removed, mode=mode)
        return {"ok": True, "removed": removed}

    def sunshine_close_app(self, body):
        r = self.sunshine.request("POST", "/api/apps/close", {})
        if not (200 <= r["status"] < 300):
            raise AgentError(502, "SUNSHINE_ERROR", f"POST /api/apps/close returned HTTP {r['status']}.")
        return {"ok": True}


# ----------------------------------------------------------------------------
# Wolf host mode ("host": "wolf"): Moonlight server = Wolf (games-on-whales),
# driven through its REST API on a UNIX socket. Runs as root (system service).
# ----------------------------------------------------------------------------
class _UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, path, timeout):
        super().__init__("localhost", timeout=timeout)
        self.unix_path = path

    def connect(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(self.timeout)
        s.connect(self.unix_path)
        self.sock = s


class Wolf:
    def __init__(self, cfg):
        w = cfg["wolf"]
        self.socket_path = w["socket"]
        self.container = w["container"]
        self.folder_prefix = w["stateFolderPrefix"]
        self._version = {"at": 0.0, "value": None}

    def api(self, method, path, body=None, timeout=15.0):
        conn = _UnixHTTPConnection(self.socket_path, timeout)
        try:
            data = json.dumps(body).encode("utf-8") if body is not None else None
            headers = {"Content-Type": "application/json"} if data is not None else {}
            conn.request(method, "/api/v1" + path, body=data, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
        except OSError as exc:
            raise AgentError(503, "WOLF_UNREACHABLE", f"Wolf API ({self.socket_path}) is not reachable: {exc}")
        finally:
            conn.close()
        try:
            out = json.loads(raw.decode("utf-8")) if raw.strip() else {}
        except (ValueError, UnicodeDecodeError):
            raise AgentError(502, "WOLF_ERROR", f"Wolf {method} {path} returned HTTP {resp.status} with no JSON.")
        if resp.status >= 400 or (isinstance(out, dict) and out.get("success") is False):
            raise AgentError(502, "WOLF_ERROR", f"Wolf {method} {path} failed (HTTP {resp.status}).")
        return out

    def running(self):
        try:
            self.api("GET", "/apps", timeout=5.0)
            return True
        except AgentError:
            return False

    def version(self):
        now = time.time()
        if now - self._version["at"] > 600:
            value = None
            try:
                out = subprocess.run(["docker", "inspect", "-f", "{{.Config.Image}}", self.container],
                                     capture_output=True, text=True, timeout=10).stdout.strip()
                value = out.rsplit(":", 1)[-1] if out else None
            except (OSError, subprocess.SubprocessError):
                value = None
            self._version = {"at": now, "value": value}
        return self._version["value"]

    def pending(self):
        return [{"secret": str(p.get("pair_secret") or ""), "ip": normalize_ip(p.get("client_ip"))}
                for p in self.api("GET", "/pair/pending").get("requests", [])]

    def client_ids(self):
        return [str(c.get("client_id")) for c in self.api("GET", "/clients").get("clients", []) if c.get("client_id")]

    def stop_client(self, client_id):
        """Stop the client's stream (Wolf's stream session id is the client id); ignore 'no such session'."""
        try:
            self.api("POST", "/sessions/stop", {"session_id": client_id})
        except AgentError as exc:
            if exc.code == "WOLF_UNREACHABLE":
                raise

    def stop_all(self):
        stopped = 0
        for s in self.api("GET", "/sessions").get("sessions", []):
            if s.get("client_id"):
                self.stop_client(str(s["client_id"]))
                stopped += 1
        for lob in self.api("GET", "/lobbies").get("lobbies", []):
            lid = lob.get("id") or lob.get("lobby_id")
            if lid:
                try:
                    self.api("POST", "/lobbies/stop", {"lobby_id": str(lid)})
                except AgentError as exc:
                    if exc.code == "WOLF_UNREACHABLE":
                        raise
        return stopped


def normalize_ip(value):
    ip = str(value or "")
    if ip.startswith("::ffff:"):
        ip = ip[7:]
    return ip.rsplit(":", 1)[0] if ip.count(":") == 1 else ip


class WolfState:
    """sessionId -> {username, clientId}; survives agent restarts between prepare, pair and unpair."""

    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()

    def _load(self):
        try:
            with open(self.path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _save(self, data):
        os.makedirs(os.path.dirname(self.path), mode=0o700, exist_ok=True)
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
        os.chmod(tmp, 0o600)
        os.replace(tmp, self.path)

    def get(self, sid):
        with self.lock:
            return dict(self._load().get(str(sid), {}))

    def update(self, sid, **fields):
        with self.lock:
            data = self._load()
            entry = data.setdefault(str(sid), {})
            entry.update({k: v for k, v in fields.items() if v is not None})
            entry["at"] = int(time.time())
            self._save(data)

    def drop(self, sid):
        with self.lock:
            data = self._load()
            if data.pop(str(sid), None) is not None:
                self._save(data)

    def clients_except(self, sid):
        with self.lock:
            return {e.get("clientId") for k, e in self._load().items() if k != str(sid) and e.get("clientId")}


class _NamedBackend:
    def __init__(self, name):
        self.name = name


class WolfAgent(Agent):
    """Same signed contract as Agent; Sunshine calls map to Wolf, one data folder per website user."""

    def __init__(self, cfg):  # noqa: super().__init__ would start Sunshine/backends this mode does not use
        self.cfg = cfg
        self.secret = cfg["agentSecret"].encode("utf-8")
        self.allowed = {a for a in cfg["allowedRemoteAddresses"] if a and "YOUR_" not in a}
        self.skew = int(cfg["clockSkewSeconds"])
        self.max_body = int(cfg["maxBodyBytes"])
        self.wolf = Wolf(cfg)
        self.state = WolfState(cfg["wolf"]["stateFile"])
        self.backend = _NamedBackend("wolf")
        self.power = Power(cfg)
        self.distro = detect_distro()
        self.started = time.time()
        self.nonces = {}
        self.nonce_lock = threading.Lock()
        self.seed_lock = threading.Lock()
        self.seeding = set()
        self.routes = {
            ("GET", "/health"): self.health,
            ("POST", "/session/prepare"): self.session_prepare,
            ("POST", "/session/teardown"): self.session_teardown,
            ("POST", "/sunshine/pair"): self.sunshine_pair,
            ("POST", "/sunshine/unpair"): self.sunshine_unpair,
            ("POST", "/sunshine/close-app"): self.sunshine_close_app,
            ("POST", "/power/shutdown"): lambda b: self.power.schedule("poweroff", b),
            ("POST", "/power/restart"): lambda b: self.power.schedule("reboot", b),
            ("POST", "/power/cancel"): lambda b: self.power.cancel(),
        }

    def folder_for(self, username):
        return self.wolf.folder_prefix + username

    def seed_user(self, username):
        """Start copying each seed into the user's folder if that app has no data yet (background)."""
        w = self.cfg["wolf"]
        for app, src in (w.get("seeds") or {}).items():
            if not re.match(r"^[A-Za-z0-9 ._-]{1,64}$", app) or not os.path.isdir(src):
                continue
            dest = os.path.join(w["dataRoot"], self.folder_for(username), app)
            if os.path.lexists(dest):
                continue
            with self.seed_lock:
                if dest in self.seeding:
                    continue
                self.seeding.add(dest)
            threading.Thread(target=self._seed_copy, args=(app, src, dest), daemon=True).start()

    def _seed_copy(self, app, src, dest):
        parent = os.path.dirname(dest)
        tmp = os.path.join(parent, f".seed-{app}-{os.getpid()}-{threading.get_ident()}")
        started = time.time()
        try:
            os.makedirs(parent, mode=0o755, exist_ok=True)
            subprocess.run(["cp", "-a", "--", src, tmp], check=True, timeout=1800,
                           stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            # No-clobber move: if Wolf already created the app folder (user connected first), keep it.
            subprocess.run(["mv", "-n", "-T", "--", tmp, dest], check=True, timeout=60,
                           stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            if os.path.lexists(tmp):
                log("warn", "seed skipped: app folder appeared during copy", app=app, folder=parent)
            else:
                log("info", "seeded app data", app=app, folder=parent, seconds=round(time.time() - started, 1))
        except Exception as exc:  # seeding is an optimisation; the app still installs itself without it
            log("warn", "seed failed", app=app, folder=parent, error=str(exc)[:300])
        finally:
            if os.path.lexists(tmp):
                shutil.rmtree(tmp, ignore_errors=True)
            with self.seed_lock:
                self.seeding.discard(dest)

    @staticmethod
    def _session_id(body):
        sid = body.get("sessionId")
        if sid is None or not re.match(r"^[A-Za-z0-9_-]{1,64}$", str(sid)):
            raise AgentError(400, "INVALID_SESSION_ID", "sessionId is required.")
        return str(sid)

    @staticmethod
    def _username(body):
        username = str(body.get("username") or "")
        if not USERNAME_RE.match(username) or username in RESERVED_USERS:
            raise AgentError(400, "INVALID_USERNAME", "username must be 1-20 characters: a-z first, then a-z or 0-9.")
        return username

    def health(self, _body):
        running = self.wolf.running()
        return {
            "ok": True,
            "hostname": socket.gethostname(),
            "version": AGENT_VERSION,
            "uptimeSeconds": int(time.time() - self.started),
            "sunshine": {"running": running, "version": "wolf-" + (self.wolf.version() or "unknown"), "maxClients": 1},
            "activeUser": None,
            "idleSeconds": None,
            "pendingShutdown": self.power.status(),
            "capabilities": [],
            "display": {"hdrCapable": False, "outputs": []},
            "platform": {"os": "linux", "distro": self.distro["id"], "backend": "wolf"},
        }

    def session_prepare(self, body):
        username = self._username(body)
        sid = self._session_id(body)
        self.state.update(sid, username=username)
        self.seed_user(username)
        log("info", "wolf session prepared", session=sid, folder=self.folder_for(username))
        return {"ok": True, "username": username, "created": False, "switched": False, "activeUser": None,
                "inputProfile": None, "tabletMode": None, "virtualDisplay": None, "colorProfile": None}

    def session_teardown(self, body):
        self._username(body)
        sid = self._session_id(body)
        client_id = self.state.get(sid).get("clientId")
        if client_id:
            self.wolf.stop_client(client_id)
        self.state.drop(sid)
        return {"ok": True, "loggedOff": True}

    def sunshine_pair(self, body):
        pin = str(body.get("pin") or "")
        if not re.match(r"^\d{4}$", pin):
            raise AgentError(400, "INVALID_PIN", "pin must be the 4 digits Moonlight shows.")
        check_client_name(body.get("clientName"))
        sid = self._session_id(body)
        username = self.state.get(sid).get("username")
        if not username:
            raise AgentError(409, "SESSION_NOT_PREPARED", "This session was not prepared on the PC; prepare it before pairing.")
        wanted = str(body.get("pairingId") or "")
        peer = str(body.get("peerAddress") or "")
        if peer and not check_ipv4(peer):
            raise AgentError(400, "INVALID_PEER_ADDRESS", "peerAddress must be an IPv4 address.")

        target = None
        for _ in range(10):
            pending = [{"id": p["secret"], "address": p["ip"]} for p in self.wolf.pending()]
            target = select_pending(pending, wanted, peer)
            if target:
                break
            time.sleep(1)
        if not target:
            if wanted:
                raise AgentError(409, "PAIRING_NOT_FOUND", "That pairing request is no longer waiting on the PC.")
            raise AgentError(409, "NO_PENDING_PAIRING", "No device of this session is waiting to pair. Select this PC in Moonlight so it shows a PIN, then submit that PIN.")

        before = set(self.wolf.client_ids())
        try:
            self.wolf.api("POST", "/pair/client", {"pair_secret": target["id"], "pin": pin}, timeout=30.0)
        except AgentError as exc:
            if exc.code == "WOLF_ERROR":
                raise AgentError(400, "PIN_REJECTED", "The PC did not accept that PIN. Start pairing again in Moonlight and enter the new PIN.")
            raise
        client_id = None
        for _ in range(15):
            new = [c for c in self.wolf.client_ids() if c not in before]
            if new:
                client_id = new[-1]
                break
            time.sleep(1)
        if not client_id:
            raise AgentError(409, "PAIRING_TIMEOUT", "Moonlight did not finish pairing in time. In Moonlight, cancel, select this PC again and enter the new PIN.")
        # Point the device at the player's own data folder before any stream starts.
        self.wolf.api("POST", "/clients/settings", {"client_id": client_id, "app_state_folder": self.folder_for(username), "settings": None})
        self.state.update(sid, clientId=client_id)
        log("info", "paired Wolf client", session=sid, client=client_id, folder=self.folder_for(username), peer=target["address"])
        return {"ok": True, "clientUuid": client_id}

    def sunshine_unpair(self, body):
        mode = str(body.get("mode") or "session-client")
        if mode not in ("session-client", "all", "client"):
            raise AgentError(400, "INVALID_MODE", 'mode must be "session-client", "all" or "client".')
        sid = body.get("sessionId")
        sid = str(sid) if sid is not None else ""
        clients = self.wolf.client_ids()
        if mode == "all":
            targets = clients
        else:
            wanted = {str(body.get("clientUuid") or ""), self.state.get(sid).get("clientId") if sid else None}
            targets = [c for c in clients if c in wanted]
            if mode == "session-client" and self.cfg["wolf"]["removeStaleClients"]:
                keep = self.state.clients_except(sid)
                targets += [c for c in clients if c not in targets and c not in keep]
        for c in targets:
            self.wolf.stop_client(c)
            self.wolf.api("POST", "/unpair/client", {"client_id": c})
        if sid:
            self.state.update(sid, clientId="")
        log("info", "unpaired Wolf clients", session=sid or None, removed=len(targets), mode=mode)
        return {"ok": True, "removed": len(targets)}

    def sunshine_close_app(self, body):
        stopped = self.wolf.stop_all()
        log("info", "closed Wolf streams", session=body.get("sessionId"), stopped=stopped)
        return {"ok": True}


def select_pending(pending, wanted, peer):
    """Same rules as Select-TcnPendingPairing / pickPendingPairing()."""
    if not pending:
        return None
    if wanted:
        return next((p for p in pending if p["id"] == wanted), None)
    if peer:
        matches = [p for p in pending if p["address"] == peer]
        return matches[-1] if matches else None
    if len(pending) == 1:
        return pending[0]
    raise AgentError(409, "MULTIPLE_PENDING_PAIRINGS", f"{len(pending)} devices are waiting to pair; cannot tell which one belongs to this session.")


def active_user():
    """User of the session that is in front of the screen (logind Active=yes), or None."""
    try:
        lines = subprocess.run(["loginctl", "list-sessions", "--no-legend"], capture_output=True, text=True, timeout=5).stdout.splitlines()
        for line in lines:
            parts = line.split()
            if len(parts) < 3:
                continue
            vals = subprocess.run(["loginctl", "show-session", parts[0], "-p", "Active", "-p", "Type", "--value"],
                                  capture_output=True, text=True, timeout=5).stdout.split()
            if "yes" in vals and any(v in ("wayland", "x11", "tty", "mir") for v in vals):
                return parts[2]
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def is_loopback(ip):
    try:
        return ipaddress.ip_address(ip).is_loopback
    except ValueError:
        return False


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "tcnical-agent/" + AGENT_VERSION
    protocol_version = "HTTP/1.1"
    agent = None  # set by serve()

    def log_message(self, fmt, *args):  # route access logs through log()
        pass

    def _send(self, status, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)

    def _handle(self, method):
        started = time.time()
        path = self.path.split("?", 1)[0]
        remote = self.client_address[0]
        if remote.startswith("::ffff:"):
            remote = remote[7:]
        status, code = 200, ""
        try:
            length_hdr = self.headers.get("Content-Length")
            try:
                length = int(length_hdr) if length_hdr else 0
            except ValueError:
                raise AgentError(400, "BAD_LENGTH", "Content-Length is not a number.")
            if length < 0 or length > self.agent.max_body:
                raise AgentError(413, "BODY_TOO_LARGE", "Request body is too large.")
            body = self.rfile.read(length) if length else b""
            self.agent.authorize(method, path, body, self.headers, remote)

            handler = self.agent.routes.get((method, path))
            if handler is None:
                if any(p == path for (_, p) in self.agent.routes):
                    raise AgentError(405, "METHOD_NOT_ALLOWED", f"{method} is not allowed on {path}.")
                raise AgentError(404, "NOT_FOUND", f"No agent endpoint {method} {path}.")
            try:
                parsed = json.loads(body.decode("utf-8")) if body.strip() else {}
            except (ValueError, UnicodeDecodeError):
                raise AgentError(400, "INVALID_JSON", "Request body is not valid JSON.")
            if not isinstance(parsed, dict):
                raise AgentError(400, "INVALID_JSON", "Request body must be a JSON object.")
            result = handler(parsed)
            self._send(200, result if isinstance(result, dict) else {"ok": True})
        except AgentError as exc:
            status, code = exc.status, exc.code
            self._send(exc.status, {"ok": False, "error": exc.code, "message": exc.message})
        except Exception as exc:  # never leak a traceback to the caller
            status, code = 500, "AGENT_ERROR"
            log("error", f"{method} {path} failed", error=str(exc), trace=traceback.format_exc()[-800:])
            try:
                self._send(500, {"ok": False, "error": code, "message": str(exc)[:200]})
            except OSError:
                pass
        ms = int((time.time() - started) * 1000)
        level = "error" if status >= 500 else ("warn" if status >= 400 else "info")
        if path != "/health" or status != 200:
            log(level, "request", method=method, path=path, remote=remote, status=status, code=code or None, ms=ms)

    def do_GET(self):
        self._handle("GET")

    def do_POST(self):
        self._handle("POST")


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def run_selftest(cfg):
    ok = True
    for v in SIGNATURE_VECTORS:
        canonical = "\n".join([v["method"], v["path"], v["timestamp"], v["nonce"], hashlib.sha256(v["body"]).hexdigest()])
        got = hmac.new(v["secret"].encode(), canonical.encode(), hashlib.sha256).hexdigest()
        good = got == v["expected"]
        ok &= good
        print(f"signature vector '{v['name']}': {'OK' if good else 'FAIL'}")
    if cfg["host"] == "wolf":
        agent = WolfAgent(cfg)
        try:
            n = len(agent.wolf.client_ids())
            print(f"wolf api: reachable ({cfg['wolf']['socket']}), image tag {agent.wolf.version()}, paired clients {n}")
        except AgentError as exc:
            ok = False
            print(f"wolf api: FAIL {exc.code}: {exc.message}")
        return 0 if ok else 1
    print(f"config: OK (port {cfg['listen']['port']}, backend {make_backend(cfg).name}, distro {detect_distro()['id']})")
    agent = Agent(cfg)
    print(f"sunshine process: {'running' if agent.sunshine.running() else 'NOT running'}")
    try:
        print(f"sunshine api: reachable, pending pairings: {agent.sunshine.pending_pairings()}")
    except AgentError as exc:
        ok = False
        print(f"sunshine api: FAIL {exc.code}: {exc.message}")
    chk = subprocess.run(["sudo", "-n", "-l", HELPER], capture_output=True, text=True)
    good = chk.returncode == 0
    ok &= good
    print(f"root helper sudo rule: {'OK' if good else 'MISSING (see README: sudoers drop-in)'}")
    print(f"active desktop user: {active_user()}")
    return 0 if ok else 1


def serve(cfg):
    agent = make_agent(cfg)
    Handler.agent = agent
    threading.Thread(target=agent.power.run_forever, daemon=True).start()
    srv = Server((cfg["listen"]["host"], int(cfg["listen"]["port"])), Handler)
    log("info", "agent listening", version=AGENT_VERSION, port=cfg["listen"]["port"],
        backend=agent.backend.name, distro=agent.distro["id"])
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


def main():
    ap = argparse.ArgumentParser(description="tcnical Play Linux host agent")
    ap.add_argument("--config", default=os.environ.get("TCNICAL_AGENT_CONFIG", DEFAULT_CONFIG))
    ap.add_argument("--selftest", action="store_true")
    args = ap.parse_args()
    cfg = load_config(args.config)
    if args.selftest:
        sys.exit(run_selftest(cfg))
    serve(cfg)


if __name__ == "__main__":
    main()
