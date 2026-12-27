#!/usr/bin/env python3
"""net-merge live dashboard.

A tiny local web app (Python standard library only) that shows what net-merge
is doing and lets you control it: start / pause / resume / quit, speed limits
per adapter, start at sign-in, and the raw `status` / `list` output.

    python dashboard.py            # serve on 127.0.0.1:8737 and open the browser
    python dashboard.py --no-open  # just serve

It is a normal-user companion to net-merge, not part of the elevated tray
process: it reads the status files net-merge writes (read-only) and asks the
net-merge command line to do things. It never needs admin rights itself.

Environment overrides:
    NETMERGE_EXE        path to net-merge(.exe)
    NETMERGE_TRAY       path to net-merge-tray(.exe)
    NETMERGE_STATE_DIR  net-merge state directory (default: the per-OS cache dir)
    NETMERGE_DASH_PORT  port to listen on (default: 8737)
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
UI_FILE = APP_DIR / "dashboard.html"

HOST = "127.0.0.1"
PORT = int(os.environ.get("NETMERGE_DASH_PORT", "8737"))
CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0


def _default_state_dir() -> Path:
    override = os.environ.get("NETMERGE_STATE_DIR")
    if override:
        return Path(override)
    if os.name == "nt":
        base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
        return base / "net-merge"
    if sys.platform == "darwin":
        return Path("/var/run/net-merge")
    base = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
    return base / "net-merge"


def _limits_dir(state_dir: Path) -> Path:
    # Mirrors internal/state/limits.go: on macOS /var/run is emptied at boot,
    # so limits.json and settings.json live in Application Support instead.
    if sys.platform == "darwin" and state_dir == Path("/var/run/net-merge"):
        return Path("/Library/Application Support/net-merge")
    return state_dir


def _find_exe() -> Path:
    override = os.environ.get("NETMERGE_EXE")
    if override:
        return Path(override)
    names = ("net-merge.exe", "net-merge") if os.name == "nt" else ("net-merge",)
    for folder in (APP_DIR / "portable", APP_DIR):
        for name in names:
            p = folder / name
            if p.exists():
                return p
    on_path = shutil.which("net-merge")
    if on_path:
        return Path(on_path)
    if os.name == "nt":
        local = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
        for base in (os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"), str(local / "Programs")):
            if base:
                p = Path(base) / "net-merge" / "net-merge.exe"
                if p.exists():
                    return p
    return Path(names[0])  # missing: run_exe reports it clearly


def _find_tray(exe: Path) -> Path:
    override = os.environ.get("NETMERGE_TRAY")
    if override:
        return Path(override)
    name = "net-merge-tray.exe" if os.name == "nt" else "net-merge-tray"
    for folder in (exe.parent, APP_DIR / "portable", APP_DIR):
        p = folder / name
        if p.exists():
            return p
    on_path = shutil.which("net-merge-tray")
    if on_path:
        return Path(on_path)
    return exe.parent / name


STATE_DIR = _default_state_dir()
LIMITS_DIR = _limits_dir(STATE_DIR)
EXE = _find_exe()
TRAY = _find_tray(EXE)

# Small caches so polling once a second does not spawn processes every tick.
_cache_lock = threading.Lock()
_cache: dict[str, tuple[float, object]] = {}


def cached(key: str, ttl: float, fn):
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and now - hit[0] < ttl:
            return hit[1]
    value = fn()
    with _cache_lock:
        _cache[key] = (now, value)
    return value


def run_exe(args: list[str], timeout: float = 25.0) -> tuple[int, str]:
    """Run the net-merge command line with args and return (exit code, combined output)."""
    if not EXE.exists():
        return 127, f"net-merge not found (looked at {EXE})"
    cwd = str(EXE.parent) if EXE.parent.is_dir() else None
    try:
        p = subprocess.run(
            [str(EXE), *args],
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=timeout,
            creationflags=CREATE_NO_WINDOW,
        )
        out = ((p.stdout or "") + (p.stderr or "")).strip()
        return p.returncode, out
    except subprocess.TimeoutExpired:
        return 124, f"timed out after {timeout:g}s"
    except OSError as e:
        return 126, str(e)


def instance_running() -> bool:
    """Same check as net-merge's own InstanceRunning(): the Global\\net-merge mutex."""
    if os.name != "nt":
        return False
    try:
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.OpenMutexW.restype = ctypes.c_void_p
        k32.OpenMutexW.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_wchar_p]
        k32.CloseHandle.argtypes = [ctypes.c_void_p]
        handle = k32.OpenMutexW(0x00100000, 0, "Global\\net-merge")  # SYNCHRONIZE
        if handle:
            k32.CloseHandle(handle)
            return True
        return ctypes.get_last_error() == 5  # ERROR_ACCESS_DENIED => it exists
    except Exception:
        return False


def _parse_time(value: str | None) -> datetime | None:
    """Parse Go's RFC3339 timestamps (nanosecond fractions included)."""
    if not value:
        return None
    m = re.match(
        r"^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)?$", value
    )
    if not m:
        return None
    base, frac, tz = m.groups()
    text = base
    if frac:
        text += "." + (frac + "000000")[:6]
    if tz == "Z":
        tz = "+00:00"
    if tz:
        text += tz
    try:
        return datetime.fromisoformat(text)
    except ValueError:
        return None


def _epoch(dt: datetime | None) -> float | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.timestamp()
    return dt.astimezone(timezone.utc).timestamp()


def load_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None


def autostart_enabled() -> bool:
    def probe() -> bool:
        rc, out = run_exe(["autostart", "status"], timeout=6)
        return rc == 0 and "autostart is ON" in out

    return bool(cached("autostart", 8.0, probe))


def mbps(bytes_per_s) -> float:
    try:
        return round(float(bytes_per_s or 0) * 8 / 1e6, 3)
    except (TypeError, ValueError):
        return 0.0


_LIST_LINE = re.compile(r"^USE\s{2,}(?P<rest>.+?)\s+\(index\s+(?P<index>\d+)\)\s*$")


def parse_adapter_list(out: str, aliases: dict[str, str] | None = None) -> list[dict]:
    """Parse the `USE` lines of `net-merge list` (shown while merging is off)."""
    adapters = []
    for line in out.splitlines():
        m = _LIST_LINE.match(line.strip())
        if not m:
            continue
        rest = m.group("rest")
        ips: dict[str, str] = {}
        for fam in ("v4", "v6"):
            hit = re.search(rf"\s{fam}\s+(\S+)", rest)
            if hit:
                ips[fam] = hit.group(1)
                rest = (rest[: hit.start()] + rest[hit.end() :]).rstrip()
        phone = "(phone hotspot)" in rest
        label = rest.replace("(phone hotspot)", "").strip()
        # `net-merge list` prints an adapter as "alias (Real Name)" when it has an alias.
        # Match against the saved aliases so adapter names that contain parentheses are kept whole.
        name, alias = label, ""
        if aliases:
            for real, al in aliases.items():
                if al and al != real and label == f"{al} ({real})":
                    name, alias = real, al
                    break
        if not name:
            continue
        adapters.append(
            {
                "name": name,
                "alias": alias,
                "ip": ips.get("v4", ""),
                "ip6": ips.get("v6", ""),
                "phone": phone,
            }
        )
    return adapters


def listed_adapters() -> list[dict]:
    """Adapters net-merge would use right now, from `net-merge list`."""

    def probe() -> list[dict]:
        rc, out = run_exe(["list"], timeout=15)
        if rc != 0:
            return []
        prefs = load_json(STATE_DIR / "tray-preferences.json")
        aliases = prefs.get("aliases") if isinstance(prefs, dict) else None
        return parse_adapter_list(out, aliases if isinstance(aliases, dict) else {})

    return list(cached("list_adapters", 5.0, probe))


def api_state() -> dict:
    now = time.time()
    status = load_json(STATE_DIR / "status.json")
    status = status if isinstance(status, dict) else {}

    updated = _parse_time(status.get("Updated"))
    updated_epoch = _epoch(updated)
    age = (now - updated_epoch) if updated_epoch is not None else None
    on = age is not None and 0 <= age <= 3.0

    since_epoch = _epoch(_parse_time(status.get("Since")))
    uptime = (now - since_epoch) if (on and since_epoch is not None) else None

    limits_doc = load_json(LIMITS_DIR / "limits.json")
    limits = {}
    if isinstance(limits_doc, dict) and isinstance(limits_doc.get("limits"), dict):
        limits = {
            k: v
            for k, v in limits_doc["limits"].items()
            if isinstance(k, str) and isinstance(v, (int, float))
        }

    prefs = load_json(STATE_DIR / "tray-preferences.json")
    aliases = {}
    if isinstance(prefs, dict) and isinstance(prefs.get("aliases"), dict):
        aliases = {k: v for k, v in prefs["aliases"].items() if isinstance(v, str)}

    settings = load_json(LIMITS_DIR / "settings.json")
    settings = settings if isinstance(settings, dict) else {}

    nics = []
    if on:
        raw_nics = status.get("NICs")
        if not isinstance(raw_nics, list):
            raw_nics = []
        for n in raw_nics:
            if not isinstance(n, dict):
                continue
            name = str(n.get("Name", ""))
            limit_live = n.get("LimitMbps") or 0
            via_down = mbps(n.get("RateIn"))
            via_up = mbps(n.get("RateOut"))
            nics.append(
                {
                    "name": name,
                    "alias": aliases.get(name, ""),
                    "ip": str(n.get("IP", "") or ""),
                    "ip6": str(n.get("IP6", "") or ""),
                    "state": str(n.get("State", "-") or "-"),
                    "state6": str(n.get("State6", "-") or "-"),
                    "weight": float(n.get("Weight", 0) or 0),
                    "weight6": float(n.get("Weight6", 0) or 0),
                    "present": bool(n.get("Present")),
                    "active": int(n.get("Active", 0) or 0),
                    "total": int(n.get("Total", 0) or 0),
                    "failed": int(n.get("Failed", 0) or 0),
                    "bytesIn": int(n.get("BytesIn", 0) or 0),
                    "bytesOut": int(n.get("BytesOut", 0) or 0),
                    "linkDown": mbps(n.get("LinkIn")),
                    "linkUp": mbps(n.get("LinkOut")),
                    "viaDown": via_down,
                    "viaUp": via_up,
                    "via": round(via_down + via_up, 3),
                    "limit": float(limit_live or limits.get(name, 0) or 0),
                    "limitLive": float(limit_live or 0),
                    "phone": bool(n.get("Phone")),
                    "cool": float(n.get("CoolMbps", 0) or 0),
                    "peak": float(n.get("Peak", 0) or 0),
                    "peak6": float(n.get("Peak6", 0) or 0),
                    "live": True,
                }
            )
    else:
        # Merging is off, so there is no status.json with live numbers. Ask the command line
        # which adapters net-merge detects right now, so the page still mirrors the machine.
        for a in listed_adapters():
            name = a["name"]
            nics.append(
                {
                    "name": name,
                    "alias": aliases.get(name, "") or a.get("alias", ""),
                    "ip": a.get("ip", ""),
                    "ip6": a.get("ip6", ""),
                    "state": "",
                    "state6": "",
                    "weight": 0.0,
                    "weight6": 0.0,
                    "present": True,
                    "active": 0,
                    "total": 0,
                    "failed": 0,
                    "bytesIn": 0,
                    "bytesOut": 0,
                    "linkDown": 0.0,
                    "linkUp": 0.0,
                    "viaDown": 0.0,
                    "viaUp": 0.0,
                    "via": 0.0,
                    "limit": float(limits.get(name, 0) or 0),
                    "limitLive": 0.0,
                    "phone": bool(a.get("phone")),
                    "cool": 0.0,
                    "peak": 0.0,
                    "peak6": 0.0,
                    "live": False,
                }
            )

    totals = {
        "linkDown": round(sum(x["linkDown"] for x in nics), 2),
        "linkUp": round(sum(x["linkUp"] for x in nics), 2),
        "viaDown": round(sum(x["viaDown"] for x in nics), 2),
        "viaUp": round(sum(x["viaUp"] for x in nics), 2),
        "via": round(sum(x["via"] for x in nics), 2),
        "active": sum(x["active"] for x in nics),
        "total": sum(x["total"] for x in nics),
        "failed": sum(x["failed"] for x in nics),
        "adapters": len(nics),
        "phoneAdapters": sum(1 for x in nics if x["phone"]),
    }

    return {
        "time": now,
        "on": on,
        "running": instance_running(),
        "pid": status.get("PID") if on else None,
        "mode": str(status.get("Mode", "") or "") if on else "",
        "v6": str(status.get("V6", "") or "") if on else "",
        "uptime_s": round(uptime, 1) if uptime is not None else None,
        "updated_age_s": round(age, 1) if age is not None else None,
        "nics": nics,
        "totals": totals,
        "autostart": autostart_enabled(),
        "settings": {
            "game_mode": bool(settings.get("game_mode")),
            "phone_cooling": bool(settings.get("phone_cooling")),
            "internet_check": str(settings.get("internet_check", "") or ""),
        },
        "limits": limits,
        "paths": {
            "exe": str(EXE),
            "tray": str(TRAY),
            "state_dir": str(STATE_DIR),
        },
    }


def launch_tray() -> tuple[int, str]:
    if os.name != "nt":
        return 126, "launching the tray from the dashboard is only wired up on Windows; start net-merge from your menu or terminal."
    if not TRAY.exists():
        return 127, f"net-merge-tray not found (looked at {TRAY})"
    try:
        shell32 = ctypes.windll.shell32
        shell32.ShellExecuteW.restype = ctypes.c_void_p
        shell32.ShellExecuteW.argtypes = [
            ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_wchar_p,
            ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_int,
        ]
        # ShellExecute "runas" shows the usual UAC prompt, without needing PowerShell.
        result = shell32.ShellExecuteW(None, "runas", str(TRAY), "", str(TRAY.parent), 1)
        if result and int(result) > 32:
            return 0, "net-merge tray launched (approve the admin prompt if shown)."
        return 126, "could not launch the tray (UAC prompt cancelled or blocked)."
    except Exception as e:
        return 126, str(e)


def api_action(payload: dict) -> dict:
    action = str(payload.get("action", "")).strip().lower()

    if action in ("on", "off", "quit"):
        rc, out = run_exe([action], timeout=25)
        return {"ok": rc == 0, "code": rc, "output": out, "action": action}

    if action in ("start", "tray"):
        rc, out = launch_tray()
        if rc == 0:
            threading.Thread(target=_wait_then_refresh, daemon=True).start()
        return {"ok": rc == 0, "code": rc, "output": out, "action": action}

    if action == "restart":
        rc1, out1 = run_exe(["quit"], timeout=25)
        time.sleep(0.6)
        rc2, out2 = launch_tray()
        out = "\n".join(x for x in (out1, out2) if x)
        return {"ok": rc2 == 0, "code": rc2, "output": out, "action": action}

    if action in ("autostart_on", "autostart_off"):
        want = "on" if action.endswith("on") else "off"
        rc, out = run_exe(["autostart", want], timeout=90)
        with _cache_lock:
            _cache.pop("autostart", None)
        return {"ok": rc == 0, "code": rc, "output": out, "action": action}

    if action == "limit":
        adapter = str(payload.get("adapter", "")).strip()
        raw = payload.get("mbps", 0)
        if not adapter or len(adapter) > 256 or any(ord(c) < 32 for c in adapter):
            return {"ok": False, "code": 2, "output": "invalid adapter name", "action": action}
        try:
            value = float(raw if not isinstance(raw, str) or raw.strip() else 0)
        except (TypeError, ValueError):
            return {"ok": False, "code": 2, "output": "speed limit must be a number", "action": action}
        if value < 0 or value > 100000:
            return {"ok": False, "code": 2, "output": "speed limit must be between 0 and 100000", "action": action}
        arg = "off" if value == 0 else f"{value:g}"
        rc, out = run_exe(["limit", adapter, arg], timeout=15)
        return {"ok": rc == 0, "code": rc, "output": out, "action": action}

    if action in ("list", "status"):
        args = [action]
        rc, out = run_exe(args, timeout=20)
        return {"ok": rc == 0, "code": rc, "output": out, "action": action}

    return {"ok": False, "code": 2, "output": f"unknown action: {action!r}", "action": action}


def _wait_then_refresh() -> None:
    """After launching the tray, drop the cached autostart value so the UI updates."""
    time.sleep(1.5)
    with _cache_lock:
        _cache.pop("autostart", None)


class Handler(BaseHTTPRequestHandler):
    server_version = "net-merge-dashboard"

    def log_message(self, fmt, *args):  # keep the console quiet
        pass

    def _host_ok(self) -> bool:
        host = (self.headers.get("Host") or "").lower()
        return host in {
            f"127.0.0.1:{self.server.server_port}",
            f"localhost:{self.server.server_port}",
            f"[::1]:{self.server.server_port}",
        }

    def _origins(self) -> set[str]:
        port = self.server.server_port
        return {f"http://127.0.0.1:{port}", f"http://localhost:{port}", f"http://[::1]:{port}"}

    def _send(self, code: int, body: bytes, ctype: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        # The page only loads its own files and calls its own /api endpoints; scripts are never inline.
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            "img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; "
            "frame-ancestors 'none'; form-action 'none'",
        )
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_json(self, code: int, data: dict) -> None:
        self._send(code, json.dumps(data).encode("utf-8"), "application/json; charset=utf-8")

    def _send_file(self, path: Path, ctype: str) -> None:
        try:
            data = path.read_bytes()
        except OSError:
            self._send(404, b"not found", "text/plain")
            return
        self._send(200, data, ctype)

    def do_GET(self):
        if not self._host_ok():
            self._send(403, b"forbidden host", "text/plain")
            return
        path = self.path.split("?", 1)[0]
        if path in ("/", "/index.html"):
            self._send_file(UI_FILE, "text/html; charset=utf-8")
            return
        if path == "/dashboard.js":
            self._send_file(APP_DIR / "dashboard.js", "application/javascript; charset=utf-8")
            return
        if path == "/api/state":
            try:
                self._send_json(200, api_state())
            except Exception as e:  # keep the dashboard alive even if a file is odd
                self._send_json(500, {"error": str(e)})
            return
        self._send(404, b"not found", "text/plain")

    def do_POST(self):
        if not self._host_ok():
            self._send(403, b"forbidden host", "text/plain")
            return
        origin = self.headers.get("Origin")
        if origin is not None and origin not in self._origins():
            self._send(403, b"forbidden origin", "text/plain")
            return
        ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if ctype != "application/json":
            self._send(415, b"expected application/json", "text/plain")
            return
        if self.path.split("?", 1)[0] != "/api/action":
            self._send(404, b"not found", "text/plain")
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > 64 * 1024:
            self._send_json(400, {"ok": False, "output": "bad request body", "code": 400})
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("expected an object")
        except Exception:
            self._send_json(400, {"ok": False, "output": "invalid JSON", "code": 400})
            return
        try:
            result = api_action(payload)
        except Exception as e:
            result = {"ok": False, "code": 500, "output": str(e), "action": payload.get("action")}
        self._send_json(200, result)


class DashboardServer(ThreadingHTTPServer):
    daemon_threads = True
    # On Windows SO_REUSEADDR lets a second process bind the same port, which would
    # break the "one dashboard, reopen the tab" behaviour. Keep the bind exclusive.
    allow_reuse_address = os.name != "nt"


def port_in_use(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.3)
        return s.connect_ex((host, port)) == 0


def main() -> int:
    ap = argparse.ArgumentParser(description="net-merge live dashboard")
    ap.add_argument("--port", type=int, default=PORT)
    ap.add_argument("--no-open", action="store_true", help="do not open the browser")
    args = ap.parse_args()

    url = f"http://{HOST}:{args.port}/"
    if port_in_use(HOST, args.port):
        print(f"dashboard already running at {url}")
        if not args.no_open:
            webbrowser.open(url)
        return 0

    try:
        srv = DashboardServer((HOST, args.port), Handler)
    except OSError as e:
        print(f"could not listen on {HOST}:{args.port}: {e}", file=sys.stderr)
        return 1

    if not args.no_open:
        threading.Timer(0.35, lambda: webbrowser.open(url)).start()
    print(f"net-merge dashboard: {url}   (Ctrl+C to stop)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
