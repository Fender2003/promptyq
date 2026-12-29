"""Cross-platform (Windows / macOS / Linux) loopback-only Mini Side Panel companion bridge.

Starts a lightweight stdlib HTTP server bound strictly to ``127.0.0.1`` on an ephemeral port
that proxies the configured HTTPS PromptyQ server (`/mini`, `/static/*`, `/api/*`) onto the
same loopback origin while serving local agent/session discovery and single-session evaluation
directly from `pq_sessions.py`:
  - `GET  /api/v3/me/local-sessions`
  - `POST /api/v3/me/local-evaluate-session` (requires `X-PromptyQ-CSRF: 1` + same-origin check)

This enables the exact same Agent -> Session Side Panel experience on Windows and Linux
(e.g. Edge/Chrome `--app` side window) as native macOS `PromptyQ.app` with zero CSP relaxation
and zero external dependencies.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Optional, Tuple
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

from . import __version__
from .pq_hooks import is_safe_endpoint, resolve_server_url, resolve_token
from .pq_sessions import discover_sessions, evaluate_session_local

_HOP_BY_HOP = frozenset({
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
    "content-encoding",
    "content-length",
})


class _NoRedirectHandler(HTTPRedirectHandler):
    """Never silently follow 3xx redirects with injected Bearer credentials."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        return None


_NO_REDIRECT_OPENER = build_opener(_NoRedirectHandler())


def _sanitize_set_cookie_for_loopback(header_val: str) -> str:
    """Strip the `Secure` attribute ONLY on loopback proxy responses so `http://127.0.0.1` keeps session cookies."""
    parts = [p.strip() for p in header_val.split(";")]
    kept = [p for p in parts if p and p.lower() != "secure" and not p.lower().startswith("domain=")]
    return "; ".join(kept)


class MiniLoopbackBridge:
    """Loopback-only same-origin proxy + local agent/session API for cross-platform Side Panel."""

    def __init__(
        self,
        upstream_url: str,
        *,
        host: str = "127.0.0.1",
        port: int = 0,
        home_dir: Optional[str | Path] = None,
        token: Optional[str] = None,
    ) -> None:
        base = str(upstream_url or "").strip().rstrip("/")
        if not is_safe_endpoint(base):
            raise ValueError(f"Refusing insecure remote upstream URL: {base!r}")
        if host not in ("127.0.0.1", "localhost"):
            raise ValueError(f"MiniLoopbackBridge must bind IPv4 loopback only, got {host!r}")
        self.upstream_url = base
        self.host = host
        self.home_dir = Path(home_dir).expanduser() if home_dir is not None else None
        self.token = token if token is not None else resolve_token()
        self._server = ThreadingHTTPServer((host, port), self._make_handler())
        self._thread: Optional[threading.Thread] = None

    @property
    def port(self) -> int:
        return int(self._server.server_address[1])

    @property
    def base_url(self) -> str:
        return f"http://{self.host}:{self.port}"

    def start(self) -> str:
        if self._thread is None:
            self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
            self._thread.start()
        return self.base_url

    def serve_forever(self) -> None:
        self._server.serve_forever()

    def stop(self) -> None:
        try:
            self._server.shutdown()
            self._server.server_close()
        except Exception:
            pass

    def _make_handler(self) -> type[BaseHTTPRequestHandler]:
        bridge = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def _send_json(self, status: int, payload: Dict[str, Any]) -> None:
                body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _check_host(self) -> bool:
                host_hdr = (self.headers.get("Host") or "").strip().lower()
                if not host_hdr:
                    return True
                hostname = host_hdr.split(":", 1)[0]
                return hostname in ("127.0.0.1", "localhost")

            def _check_csrf(self) -> bool:
                if self.headers.get("X-PromptyQ-CSRF") != "1":
                    return False
                origin = (self.headers.get("Origin") or "").strip().rstrip("/")
                if origin:
                    return origin == bridge.base_url
                referer = (self.headers.get("Referer") or "").strip()
                if referer:
                    rp = urlparse(referer)
                    return f"{rp.scheme}://{rp.netloc}" == bridge.base_url
                return True

            def _handle_local_get(self, parsed_path: str, qs: Dict[str, list[str]]) -> bool:
                if parsed_path != "/api/v3/me/local-sessions":
                    return False
                agent = (qs.get("agent") or [""])[0]
                try:
                    days = int((qs.get("days") or ["30"])[0])
                except ValueError:
                    days = 30
                try:
                    limit = int((qs.get("limit") or ["80"])[0])
                except ValueError:
                    limit = 80
                data = discover_sessions(
                    agent=agent or None,
                    days=days,
                    limit=limit,
                    home_dir=bridge.home_dir,
                )
                self._send_json(200, data)
                return True

            def _handle_local_post(self, parsed_path: str, body_bytes: bytes) -> bool:
                if parsed_path != "/api/v3/me/local-evaluate-session":
                    return False
                if not self._check_csrf():
                    self._send_json(403, {"ok": False, "error": "missing_csrf_header"})
                    return True
                try:
                    req = json.loads(body_bytes.decode("utf-8")) if body_bytes else {}
                except json.JSONDecodeError:
                    self._send_json(400, {"ok": False, "error": "invalid_json"})
                    return True
                if not isinstance(req, dict):
                    self._send_json(400, {"ok": False, "error": "invalid_payload"})
                    return True
                res = evaluate_session_local(
                    agent=str(req.get("agent") or ""),
                    session_id=str(req.get("session_id") or ""),
                    source_path=None,
                    allow_custom_source=False,
                    flush=True,
                    server_url=bridge.upstream_url,
                    home_dir=bridge.home_dir,
                )
                self._send_json(200 if res.get("ok") else 404, res)
                return True

            def _proxy(self, method: str) -> None:
                if not self._check_host():
                    self._send_json(403, {"ok": False, "error": "invalid_host"})
                    return
                if not self.path.startswith("/") or self.path.startswith("//"):
                    self._send_json(400, {"ok": False, "error": "invalid_path"})
                    return
                if method not in ("GET", "HEAD") and not self._check_csrf():
                    self._send_json(403, {"ok": False, "error": "missing_csrf_header"})
                    return
                parsed = urlparse(self.path)
                qs = parse_qs(parsed.query)
                try:
                    content_len = int(self.headers.get("Content-Length") or "0")
                except ValueError:
                    self._send_json(400, {"ok": False, "error": "invalid_content_length"})
                    return
                if content_len < 0:
                    self._send_json(400, {"ok": False, "error": "invalid_content_length"})
                    return
                body = self.rfile.read(min(content_len, 4 * 1024 * 1024)) if content_len > 0 else b""

                if method == "GET" and self._handle_local_get(parsed.path, qs):
                    return
                if method == "POST" and self._handle_local_post(parsed.path, body):
                    return

                target = f"{bridge.upstream_url}{self.path}"
                if parsed.path.rstrip("/") == "/mini" and "client_version=" not in parsed.query:
                    sep = "&" if "?" in target else "?"
                    target = f"{target}{sep}client_version={__version__}"
                fwd_headers: Dict[str, str] = {}
                for k, v in self.headers.items():
                    kl = k.lower()
                    if kl in _HOP_BY_HOP or kl in ("host", "origin", "referer", "accept-encoding"):
                        continue
                    fwd_headers[k] = v
                fwd_headers["Accept-Encoding"] = "identity"
                fwd_headers["Origin"] = bridge.upstream_url
                if bridge.token and "authorization" not in {k.lower() for k in fwd_headers}:
                    fwd_headers["Authorization"] = f"Bearer {bridge.token}"

                req = Request(
                    target,
                    data=body if method in ("POST", "PUT", "PATCH", "DELETE") else None,
                    headers=fwd_headers,
                    method=method,
                )
                try:
                    with _NO_REDIRECT_OPENER.open(req, timeout=20.0) as resp:
                        raw = resp.read()
                        self.send_response(resp.status)
                        for hk, hv in resp.getheaders():
                            hkl = hk.lower()
                            if hkl in _HOP_BY_HOP:
                                continue
                            if hkl == "set-cookie":
                                self.send_header("Set-Cookie", _sanitize_set_cookie_for_loopback(hv))
                            else:
                                self.send_header(hk, hv)
                        self.send_header("Content-Length", str(len(raw)))
                        self.end_headers()
                        self.wfile.write(raw)
                except HTTPError as err:
                    raw = err.read() if err.fp else b""
                    self.send_response(err.code)
                    if err.headers:
                        for hk, hv in err.headers.items():
                            hkl = hk.lower()
                            if hkl in _HOP_BY_HOP:
                                continue
                            if hkl == "set-cookie":
                                self.send_header("Set-Cookie", _sanitize_set_cookie_for_loopback(hv))
                            else:
                                self.send_header(hk, hv)
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                except (URLError, OSError) as exc:
                    self._send_json(502, {"ok": False, "error": f"upstream_unreachable: {exc}"})

            def do_GET(self) -> None:
                self._proxy("GET")

            def do_POST(self) -> None:
                self._proxy("POST")

            def do_PUT(self) -> None:
                self._proxy("PUT")

            def do_DELETE(self) -> None:
                self._proxy("DELETE")

        return Handler


def open_side_panel_window(url: str) -> Tuple[bool, str]:
    """Launch a slim floating browser side window on Windows/Linux/macOS (`--app=`), falling back to browser."""
    browser_candidates = []
    if sys.platform.startswith("win"):
        program_files = [
            os.environ.get("PROGRAMFILES", r"C:\Program Files"),
            os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)"),
            os.environ.get("LOCALAPPDATA", ""),
        ]
        for base in program_files:
            if not base:
                continue
            browser_candidates.extend([
                Path(base) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
                Path(base) / "Google" / "Chrome" / "Application" / "chrome.exe",
            ])
        for name in ("msedge", "chrome", "brave"):
            hit = shutil.which(name)
            if hit:
                browser_candidates.append(Path(hit))
    elif sys.platform == "darwin":
        for app_bin in (
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        ):
            browser_candidates.append(Path(app_bin))
    else:
        for name in ("google-chrome", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"):
            hit = shutil.which(name)
            if hit:
                browser_candidates.append(Path(hit))

    for bpath in browser_candidates:
        if bpath.is_file():
            try:
                subprocess.Popen(
                    [str(bpath), f"--app={url}", "--window-size=360,780"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                return True, f"app_window:{bpath.name}"
            except OSError:
                continue

    try:
        return bool(webbrowser.open(url)), "browser"
    except Exception:
        return False, "none"


def start_mini_bridge(
    upstream_url: Optional[str] = None,
    *,
    port: int = 0,
    home_dir: Optional[str | Path] = None,
) -> MiniLoopbackBridge:
    eff = (upstream_url or resolve_server_url()).strip().rstrip("/")
    bridge = MiniLoopbackBridge(eff, port=port, home_dir=home_dir)
    bridge.start()
    return bridge
