#!/usr/bin/env python3
"""End-to-end test of the agent's Wolf mode against a fake Wolf API (no Wolf, no root needed).

    python3 -I test_wolf_agent.py
"""
import hashlib
import hmac
import http.server
import json
import os
import socketserver
import sys
import tempfile
import threading
import time
import urllib.request
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import agent as A  # noqa: E402

SECRET = "test-secret-0123456789abcdef"


class FakeWolf:
    def __init__(self):
        self.pending = []          # {"pair_secret", "client_ip", "pin_expected"}
        self.clients = {}          # client_id -> {"app_state_folder"}
        self.sessions = set()      # client ids streaming
        self.lobbies = set()
        self.calls = []


class UnixHandler(http.server.BaseHTTPRequestHandler):
    wolf = None

    def log_message(self, *a):
        pass

    def address_string(self):
        return "unix"

    def _reply(self, obj, status=200):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        w = self.wolf
        w.calls.append(("GET", self.path, None))
        if self.path == "/api/v1/apps":
            return self._reply({"success": True, "apps": [{"title": "Steam"}]})
        if self.path == "/api/v1/pair/pending":
            return self._reply({"success": True, "requests": [{"pair_secret": p["pair_secret"], "client_ip": p["client_ip"]} for p in w.pending]})
        if self.path == "/api/v1/clients":
            return self._reply({"success": True, "clients": [{"client_id": k, "app_state_folder": v["app_state_folder"], "settings": {}} for k, v in w.clients.items()]})
        if self.path == "/api/v1/sessions":
            return self._reply({"success": True, "sessions": [{"client_id": c} for c in w.sessions]})
        if self.path == "/api/v1/lobbies":
            return self._reply({"success": True, "lobbies": [{"id": l} for l in w.lobbies]})
        self._reply({"success": False}, 404)

    def do_POST(self):
        w = self.wolf
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        w.calls.append(("POST", self.path, body))
        if self.path == "/api/v1/pair/client":
            p = next((p for p in w.pending if p["pair_secret"] == body["pair_secret"]), None)
            if not p or p["pin_expected"] != body["pin"]:
                return self._reply({"success": False})
            w.pending.remove(p)
            cid = str(uuid.uuid4().int)[:18]
            w.clients[cid] = {"app_state_folder": cid}
            return self._reply({"success": True})
        if self.path == "/api/v1/clients/settings":
            assert "settings" in body and "app_state_folder" in body
            w.clients[body["client_id"]]["app_state_folder"] = body["app_state_folder"]
            return self._reply({"success": True})
        if self.path == "/api/v1/unpair/client":
            w.clients.pop(body["client_id"], None)
            return self._reply({"success": True})
        if self.path == "/api/v1/sessions/stop":
            if body["session_id"] not in w.sessions:
                return self._reply({"success": False}, 400)
            w.sessions.discard(body["session_id"])
            return self._reply({"success": True})
        if self.path == "/api/v1/lobbies/stop":
            w.lobbies.discard(body["lobby_id"])
            return self._reply({"success": True})
        self._reply({"success": False}, 404)


class UnixServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


def signed(port, method, path, body=None):
    raw = json.dumps(body).encode() if body is not None else b""
    ts, nonce = str(int(time.time())), uuid.uuid4().hex
    canon = "\n".join([method, path, ts, nonce, hashlib.sha256(raw).hexdigest()])
    sig = hmac.new(SECRET.encode(), canon.encode(), hashlib.sha256).hexdigest()
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=raw if method == "POST" else None, method=method,
                                 headers={"X-Tcnical-Timestamp": ts, "X-Tcnical-Nonce": nonce, "X-Tcnical-Signature": sig,
                                          "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def main():
    tmp = tempfile.mkdtemp()
    sock = os.path.join(tmp, "wolf.sock")
    wolf = FakeWolf()
    UnixHandler.wolf = wolf
    srv = UnixServer(sock, UnixHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    os.makedirs(os.path.join(tmp, "seed", "Steam", ".local", "share", "Steam"))
    with open(os.path.join(tmp, "seed", "Steam", ".local", "share", "Steam", "steam.sh"), "w") as fh:
        fh.write("seed")
    os.makedirs(os.path.join(tmp, "data", "tcn-bob", "Steam"))  # bob already has Steam data
    with open(os.path.join(tmp, "data", "tcn-bob", "Steam", "mine"), "w") as fh:
        fh.write("bob")

    cfg_path = os.path.join(tmp, "config.json")
    with open(cfg_path, "w") as fh:
        json.dump({"host": "wolf", "agentSecret": SECRET, "allowedRemoteAddresses": [],
                   "listen": {"host": "127.0.0.1", "port": 0},
                   "wolf": {"socket": sock, "stateFile": os.path.join(tmp, "state", "wolf-state.json"),
                            "dataRoot": os.path.join(tmp, "data"), "seeds": {"Steam": os.path.join(tmp, "seed", "Steam")}},
                   "power": {"method": "direct", "showNotice": False}}, fh)
    os.chmod(cfg_path, 0o600)
    cfg = A.load_config(cfg_path)
    agent = A.make_agent(cfg)
    A.Handler.agent = agent
    http_srv = A.Server(("127.0.0.1", 0), A.Handler)
    port = http_srv.server_address[1]
    threading.Thread(target=http_srv.serve_forever, daemon=True).start()
    real_sleep = time.sleep
    A.time.sleep = lambda s: None  # make the agent's polling loops instant

    fails = []

    def check(name, cond, detail=""):
        print(("PASS " if cond else "FAIL ") + name + (f" ({detail})" if detail and not cond else ""))
        if not cond:
            fails.append(name)

    st, h = signed(port, "GET", "/health")
    check("health ok and reports Wolf running", st == 200 and h["sunshine"]["running"] and h["platform"]["backend"] == "wolf", h)

    st, r = signed(port, "POST", "/sunshine/pair", {"sessionId": 7, "pin": "1234", "clientName": "tcnical-s7", "peerAddress": "10.10.50.130"})
    check("pair before prepare is refused", st == 409 and r["error"] == "SESSION_NOT_PREPARED", r)

    st, r = signed(port, "POST", "/session/prepare", {"sessionId": 7, "username": "alex", "displayName": "Alex"})
    check("prepare ok", st == 200 and r["ok"], r)
    seeded = os.path.join(tmp, "data", "tcn-alex", "Steam", ".local", "share", "Steam", "steam.sh")
    for _ in range(50):
        if os.path.exists(seeded):
            break
        real_sleep(0.1)
    check("new user's Steam folder is seeded", os.path.exists(seeded), [os.path.join(d, f) for d, _, fs in os.walk(os.path.join(tmp, "data")) for f in fs])
    check("no seed temp folder left", not [n for n in os.listdir(os.path.join(tmp, "data", "tcn-alex")) if n.startswith(".seed")])
    st, r = signed(port, "POST", "/session/prepare", {"sessionId": 9, "username": "bob"})
    real_sleep(0.5)
    check("existing Steam data is not overwritten", st == 200 and os.listdir(os.path.join(tmp, "data", "tcn-bob", "Steam")) == ["mine"])

    st, r = signed(port, "POST", "/sunshine/pair", {"sessionId": 7, "pin": "1234", "clientName": "tcnical-s7", "peerAddress": "10.10.50.130"})
    check("pair without a waiting device -> NO_PENDING_PAIRING", st == 409 and r["error"] == "NO_PENDING_PAIRING", r)

    # a stale client from an earlier session plus another session's device waiting to pair
    wolf.clients["stale1"] = {"app_state_folder": "stale1"}
    wolf.pending += [{"pair_secret": "S-other", "client_ip": "::ffff:10.10.50.131", "pin_expected": "9999"},
                     {"pair_secret": "S-alex", "client_ip": "10.10.50.130", "pin_expected": "1234"}]
    st, r = signed(port, "POST", "/sunshine/pair", {"sessionId": 7, "pin": "4321", "clientName": "tcnical-s7", "peerAddress": "10.10.50.130"})
    check("wrong PIN -> PIN_REJECTED", st == 400 and r["error"] == "PIN_REJECTED", r)
    st, r = signed(port, "POST", "/sunshine/pair", {"sessionId": 7, "pin": "1234", "clientName": "tcnical-s7", "peerAddress": "10.10.50.130"})
    cid = r.get("clientUuid")
    check("pair picks the session's peer and returns the client id", st == 200 and cid in wolf.clients, r)
    check("other device's pairing request is untouched", any(p["pair_secret"] == "S-other" for p in wolf.pending))
    check("client data folder is the user's", cid in wolf.clients and wolf.clients[cid]["app_state_folder"] == "tcn-alex", wolf.clients.get(cid))

    wolf.sessions.add(cid)
    wolf.lobbies.add("lobby-1")
    st, r = signed(port, "POST", "/sunshine/close-app", {"sessionId": 7})
    check("close-app stops the stream and lobbies", st == 200 and not wolf.sessions and not wolf.lobbies, r)

    st, r = signed(port, "POST", "/sunshine/unpair", {"sessionId": 7, "mode": "session-client", "clientUuid": cid, "clientName": "tcnical-s7"})
    check("unpair removes the session client and stale clients", st == 200 and cid not in wolf.clients and "stale1" not in wolf.clients and r["removed"] == 2, r)

    st, r = signed(port, "POST", "/session/teardown", {"sessionId": 7, "username": "alex"})
    check("teardown ok", st == 200 and r["ok"], r)
    state = json.load(open(os.path.join(tmp, "state", "wolf-state.json")))
    check("state entry dropped after teardown", "7" not in state, state)
    check("state file is private", (os.stat(os.path.join(tmp, "state", "wolf-state.json")).st_mode & 0o077) == 0)

    st, r = signed(port, "POST", "/session/prepare", {"sessionId": 8, "username": "Bad User"})
    check("invalid username refused", st == 400 and r["error"] == "INVALID_USERNAME", r)

    os.unlink(sock)
    st, h = signed(port, "GET", "/health")
    check("health reports Wolf down when the socket is gone", st == 200 and h["sunshine"]["running"] is False, h)

    print(f"\n{len(fails)} failed" if fails else "\nall passed")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
