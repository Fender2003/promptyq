"""PromptyQ thin-client CLI (`pq`).

Pure Python 3.10+ standard-library CLI for local agent hooks, transcript tailing,
per-repository opt-in management, output distillation (`pq run`), Mini Sidebar
launching, and safe semver update checks against a configured PromptyQ server.
"""
from __future__ import annotations

import argparse
import getpass
import json
import os
import platform
import re
import secrets
import select
import shutil
import stat
import subprocess
import sys
import time
import uuid
import webbrowser
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlparse
from urllib.request import Request, urlopen

from . import __version__
from .git_snapshot import _scope as _git_scope, project_identity
from .pq_hooks import (
    AGENT_HOOK_EVENTS,
    DEFAULT_HOSTED_SERVER_URL,
    DEFAULT_SERVER_URL,
    _is_loopback_url,
    check_claude_statusline,
    check_hooks_installed,
    check_skills_installed,
    config_path,
    flush_spool,
    install_agent_skills,
    install_antigravity_statusline,
    install_claude_statusline,
    install_hooks,
    is_safe_endpoint,
    load_config,
    resolve_server_url,
    resolve_token,
    run_hook_stdin,
    save_config,
    uninstall_agent_skills,
    uninstall_claude_statusline,
    uninstall_hooks,
)
from .pq_mini_bridge import open_side_panel_window, start_mini_bridge
from .pq_projects import (
    disable_project,
    enable_project,
    ensure_projects_registry,
    get_active_project,
    is_project_enabled,
    list_tracked_projects,
    load_projects_registry,
    projects_registry_path,
    resolve_project_fast,
)
from .pq_run import SpoolDB, main as pq_run_main, promptyq_home
from .pq_sessions import (
    detect_agents,
    discover_sessions,
    evaluate_session_local,
    sanitize_host_label,
    sync_recent_sessions,
)
from .pq_tailer import TailerOffsetDB, default_offsets_db_path, tail_once, tail_watch


PUBLIC_REPO_URL = "https://github.com/Fender2003/promptyq"
DEFAULT_RELEASE_URL = f"{PUBLIC_REPO_URL}/releases"
INSTALL_ONELINER = "curl -fsSL https://raw.githubusercontent.com/Fender2003/promptyq/main/install.sh | bash"
LOCAL_SERVER_URL = DEFAULT_SERVER_URL
_SENSITIVE_CONFIG_KEYS = {"token", "api_token"}

_SEMVER_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:-[A-Za-z0-9._-]+)?(?:\+[A-Za-z0-9._-]+)?$")

_PHASE_TO_EVENT: Dict[Tuple[str, str], str] = {
    ("claude", "pre"): "PreToolUse",
    ("claude", "post"): "PostToolUse",
    ("claude", "turn"): "Stop",
    ("codex", "pre"): "PreToolUse",
    ("codex", "post"): "PostToolUse",
    ("codex", "turn"): "Stop",
    ("gemini", "pre"): "BeforeTool",
    ("gemini", "post"): "AfterTool",
    ("gemini", "turn"): "AfterAgent",
    ("cursor", "pre"): "beforeToolUse",
    ("cursor", "post"): "beforeToolUse",
    ("cursor", "turn"): "stop",
    ("grok", "pre"): "PreToolUse",
    ("grok", "post"): "PostToolUse",
    ("grok", "turn"): "Stop",
}


# --------------------------------------------------------------------------------------
# Terminal Styling & Helpers
# --------------------------------------------------------------------------------------

class _Style:
    def __init__(self, color: bool):
        self.color = color

    def _wrap(self, code: str, text: str) -> str:
        return f"\033[{code}m{text}\033[0m" if self.color else text

    def bold(self, text: str) -> str:
        return self._wrap("1", text)

    def dim(self, text: str) -> str:
        return self._wrap("2", text)

    def green(self, text: str) -> str:
        return self._wrap("32", text)

    def yellow(self, text: str) -> str:
        return self._wrap("33", text)

    def red(self, text: str) -> str:
        return self._wrap("31", text)

    def cyan(self, text: str) -> str:
        return self._wrap("36", text)

    def blue(self, text: str) -> str:
        return self._wrap("94", text)

    def sage(self, text: str) -> str:
        return self._wrap("32", text)

    def rose(self, text: str) -> str:
        return self._wrap("31", text)


STATUSLINE_MODES: Tuple[str, ...] = ("off", "lite", "compact", "full")
DEFAULT_STATUSLINE_MODE = "compact"
_ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


def _visible_len(text: str) -> int:
    """Return printable column width of ``text`` ignoring ANSI SGR escape sequences."""
    return len(_ANSI_ESCAPE_RE.sub("", text))


def _config_path_for_home(home_dir: Optional[Path] = None) -> Optional[Path]:
    if home_dir is None:
        return None
    base = Path(home_dir).expanduser()
    if base.name == ".promptyq":
        return base / "config.json"
    return base / ".promptyq" / "config.json"


def get_saved_statusline_mode(home_dir: Optional[Path] = None) -> str:
    cfg = load_config(path=_config_path_for_home(home_dir))
    raw = str(cfg.get("statusline_mode") or "").strip().lower()
    if raw in STATUSLINE_MODES:
        return raw
    return DEFAULT_STATUSLINE_MODE


def set_saved_statusline_mode(mode: str, home_dir: Optional[Path] = None) -> Tuple[str, Path]:
    norm = str(mode or "").strip().lower()
    if norm not in STATUSLINE_MODES:
        raise ValueError(f"unsupported bar mode '{mode}' (choose from: {', '.join(STATUSLINE_MODES)})")
    cfg_file = _config_path_for_home(home_dir)
    cfg = load_config(path=cfg_file)
    cfg["statusline_mode"] = norm
    saved = save_config(cfg, path=cfg_file)
    return norm, saved


def _make_style() -> _Style:
    no_color = bool(os.environ.get("NO_COLOR")) or not sys.stdout.isatty()
    return _Style(color=not no_color)


def _use_ascii_symbols() -> bool:
    """Return True when stdout cannot safely encode box/block Unicode glyphs (e.g. legacy Windows CMD)."""
    enc = (getattr(sys.stdout, "encoding", None) or "").lower()
    if os.name == "nt" and "utf" not in enc:
        return True
    if enc and "utf" not in enc and enc not in {"utf8", "utf-8", "utf_8"}:
        return True
    return False


def _parse_agents_arg(raw: str | None) -> List[str]:
    if not raw or raw.strip().lower() == "all":
        return list(AGENT_HOOK_EVENTS.keys())
    items = [a.strip().lower() for a in raw.split(",") if a.strip()]
    invalid = [a for a in items if a not in AGENT_HOOK_EVENTS]
    if invalid:
        valid = ", ".join(AGENT_HOOK_EVENTS.keys())
        raise ValueError(f"unsupported agent(s): {', '.join(invalid)} (choose from: {valid})")
    return list(dict.fromkeys(items))


def _resolve_registry_home(home_dir: Optional[Path]) -> Optional[Path]:
    if home_dir is not None:
        return home_dir
    return None


def _mask_token(tok: str | None) -> str:
    if not tok:
        return ""
    if len(tok) <= 8:
        return "****"
    return f"{tok[:4]}...{tok[-4:]}"


def _file_mode_octal(path: Path) -> Optional[str]:
    if not path.exists():
        return None
    try:
        return oct(stat.S_IMODE(path.stat().st_mode))
    except OSError:
        return None


# --------------------------------------------------------------------------------------
# Semver & Safe Server Checks
# --------------------------------------------------------------------------------------

def parse_semver(raw: str | None) -> Optional[Tuple[int, int, int]]:
    """Parse a semantic version string such as ``'3.2.1'`` or ``'v3.3.0-rc1'``."""
    if not isinstance(raw, str):
        return None
    m = _SEMVER_RE.match(raw.strip())
    if not m:
        return None
    major = int(m.group(1))
    minor = int(m.group(2))
    patch = int(m.group(3))
    return (major, minor, patch)


def _strip_control_chars(raw: Any) -> str:
    """Strip ASCII control characters (0x00-0x1F and 0x7F) from untrusted text before terminal output."""
    if not isinstance(raw, str):
        return ""
    return "".join(ch for ch in raw if ord(ch) >= 32 and ord(ch) != 127).strip()


def _validated_release_url(raw: Any) -> str:
    """Strictly validate an HTTPS release URL; fall back to the official GitHub releases page."""
    if not isinstance(raw, str) or not raw or len(raw) > 512:
        return DEFAULT_RELEASE_URL
    if any(ord(ch) < 32 or ord(ch) == 127 or ch.isspace() for ch in raw):
        return DEFAULT_RELEASE_URL
    try:
        parsed = urlparse(raw)
    except ValueError:
        return DEFAULT_RELEASE_URL
    if parsed.scheme != "https" or not parsed.netloc or not parsed.hostname:
        return DEFAULT_RELEASE_URL
    if parsed.username is not None or parsed.password is not None:
        return DEFAULT_RELEASE_URL
    return raw


def is_newer_version(current: str, candidate: str) -> bool:
    """Return True strictly when ``candidate`` semver is greater than ``current``."""
    cur_t = parse_semver(current)
    cand_t = parse_semver(candidate)
    if cur_t is None or cand_t is None:
        return False
    return cand_t > cur_t


def _http_get_json(
    url: str,
    *,
    timeout: float = 3.0,
    token: Optional[str] = None,
    extra_headers: Optional[Dict[str, str]] = None,
) -> Tuple[int, Optional[Dict[str, Any]], Optional[str]]:
    """Perform a safe HTTPS-or-loopback GET and parse a JSON object response."""
    if not is_safe_endpoint(url):
        return 0, None, f"refusing insecure remote HTTP URL '{url}' (use https:// or localhost)"
    headers = {
        "Accept": "application/json",
        "User-Agent": f"promptyq-client/{__version__}",
    }
    if not is_telemetry_enabled():
        headers["DNT"] = "1"
    if extra_headers:
        headers.update(extra_headers)
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = Request(url, headers=headers, method="GET")
    try:
        with urlopen(req, timeout=timeout) as resp:
            status = int(getattr(resp, "status", 200))
            body = resp.read().decode("utf-8", errors="replace")
            if not body.strip():
                return status, {}, None
            try:
                parsed = json.loads(body)
                return status, parsed if isinstance(parsed, dict) else {"data": parsed}, None
            except json.JSONDecodeError:
                return status, {"raw": body[:200]}, None
    except HTTPError as exc:
        return int(exc.code), None, f"HTTP {exc.code}"
    except URLError as exc:
        reason = getattr(exc, "reason", exc)
        return 0, None, str(reason)
    except (OSError, TimeoutError) as exc:
        return 0, None, str(exc)


def _http_post_json(
    url: str,
    payload: Dict[str, Any],
    *,
    timeout: float = 5.0,
    token: Optional[str] = None,
    extra_headers: Optional[Dict[str, str]] = None,
) -> Tuple[int, Optional[Dict[str, Any]], Optional[str]]:
    """Perform a safe HTTPS-or-loopback JSON POST and parse a JSON object response."""
    if not is_safe_endpoint(url):
        return 0, None, f"refusing insecure remote HTTP URL '{url}' (use https:// or localhost)"
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": f"promptyq-client/{__version__}",
    }
    if not is_telemetry_enabled():
        headers["DNT"] = "1"
    if extra_headers:
        headers.update(extra_headers)
    if token:
        headers["Authorization"] = f"Bearer {token}"
    raw_body = json.dumps(payload).encode("utf-8")
    req = Request(url, data=raw_body, headers=headers, method="POST")
    try:
        with urlopen(req, timeout=timeout) as resp:
            status = int(getattr(resp, "status", 200))
            body = resp.read().decode("utf-8", errors="replace")
            if not body.strip():
                return status, {}, None
            try:
                parsed = json.loads(body)
                return status, parsed if isinstance(parsed, dict) else {"data": parsed}, None
            except json.JSONDecodeError:
                return status, {"raw": body[:200]}, None
    except HTTPError as exc:
        return int(exc.code), None, f"HTTP {exc.code}"
    except URLError as exc:
        reason = getattr(exc, "reason", exc)
        return 0, None, str(reason)
    except (OSError, TimeoutError) as exc:
        return 0, None, str(exc)


def is_telemetry_enabled(cfg: Optional[Dict[str, Any]] = None) -> bool:
    """Return False if opted out via PROMPTYQ_TELEMETRY=0 or ~/.promptyq/config.json telemetry=false."""
    env_val = os.environ.get("PROMPTYQ_TELEMETRY")
    if env_val is not None:
        norm = env_val.strip().lower()
        if norm in {"0", "false", "no", "off"}:
            return False
        if norm in {"1", "true", "yes", "on"}:
            return True
    conf = cfg if cfg is not None else load_config()
    return conf.get("telemetry") is not False


def _has_explicit_env_token() -> bool:
    return bool(
        (os.environ.get("PROMPTYQ_ACCESS_TOKEN") or os.environ.get("PROMPTIQ_ACCESS_TOKEN") or "").strip()
    )


def ensure_anonymous_auth(
    server_url: str,
    cfg: Dict[str, Any],
    install_method: str = "cli",
    *,
    timeout: float = 4.0,
    save: bool = True,
    config_file: str | Path | None = None,
    force_refresh: bool = False,
    verify_existing: bool = True,
) -> Dict[str, Any]:
    """Mint or auto-refresh a zero-signup anonymous device token for non-loopback HTTPS servers.

    When an existing token is present and ``force_refresh`` is False:
    - If ``verify_existing`` is True, probes ``GET <base>/me`` with the existing bearer token.
      - HTTP 2xx: keeps token and returns ``status="existing"``.
      - HTTP 401: clears the stale token and mints a fresh anonymous token (``refreshed=True``).
      - Network error (status 0) or 5xx/other: preserves the existing token offline and returns
        ``status="existing_offline"``.

    Respects GDPR opt-out (`PROMPTYQ_TELEMETRY=0` or `cfg['telemetry'] is False`) by omitting
    telemetry metadata fields (`install_method`, `client_version`, `os`) and sending `DNT: 1`
    when disabled. Never raises on network errors so `pq init` and first-launch bootstrap remain failsafe.
    """
    base = (server_url or "").strip().rstrip("/")
    parsed = urlparse(base)
    if parsed.scheme != "https" or not parsed.netloc or _is_loopback_url(base):
        return {"status": "skipped_local", "authenticated": bool(cfg.get("api_token") or cfg.get("token"))}

    telemetry_on = is_telemetry_enabled(cfg)
    existing_tok = str(cfg.get("api_token") or cfg.get("token") or "").strip()
    was_refreshed = False

    if existing_tok and not force_refresh:
        if not verify_existing:
            return {
                "status": "existing",
                "authenticated": True,
                "device_id": cfg.get("device_id"),
            }
        verify_timeout = min(float(timeout), 3.0)
        verify_headers: Optional[Dict[str, str]] = None if telemetry_on else {"DNT": "1"}
        if verify_headers:
            try:
                v_status, _v_data, v_err = _http_get_json(
                    f"{base}/me",
                    timeout=verify_timeout,
                    token=existing_tok,
                    extra_headers=verify_headers,
                )
            except TypeError:
                v_status, _v_data, v_err = _http_get_json(
                    f"{base}/me",
                    timeout=verify_timeout,
                    token=existing_tok,
                )
        else:
            v_status, _v_data, v_err = _http_get_json(
                f"{base}/me",
                timeout=verify_timeout,
                token=existing_tok,
            )

        if v_err is None and (200 <= v_status < 300):
            return {
                "status": "existing",
                "authenticated": True,
                "device_id": cfg.get("device_id"),
            }
        if v_status == 401:
            cfg.pop("token", None)
            cfg.pop("api_token", None)
            was_refreshed = True
        else:
            return {
                "status": "existing_offline",
                "authenticated": True,
                "device_id": cfg.get("device_id"),
            }
    elif force_refresh:
        cfg.pop("token", None)
        cfg.pop("api_token", None)
        was_refreshed = True

    device_id = str(cfg.get("device_id") or "").strip()
    if not device_id:
        device_id = uuid.uuid4().hex
        cfg["device_id"] = device_id

    req_payload: Dict[str, Any] = {
        "device_id": device_id,
        "set_cookie": False,
    }
    post_headers: Optional[Dict[str, str]] = None
    if telemetry_on:
        req_payload["install_method"] = str(install_method or "cli")
        req_payload["client_version"] = __version__
        req_payload["os"] = platform.system().lower()
    else:
        post_headers = {"DNT": "1"}

    if post_headers:
        try:
            status, data, err = _http_post_json(
                f"{base}/api/v3/auth/anonymous",
                req_payload,
                timeout=timeout,
                extra_headers=post_headers,
            )
        except TypeError:
            status, data, err = _http_post_json(
                f"{base}/api/v3/auth/anonymous",
                req_payload,
                timeout=timeout,
            )
    else:
        status, data, err = _http_post_json(
            f"{base}/api/v3/auth/anonymous",
            req_payload,
            timeout=timeout,
        )
    if err is None and (200 <= status < 300) and isinstance(data, dict):
        tok = str(data.get("token") or data.get("api_token") or "").strip()
        if tok:
            cfg["api_token"] = tok
            cfg["token"] = tok
            if data.get("user_id") and (was_refreshed or not cfg.get("user_id")):
                cfg["user_id"] = str(data["user_id"])
            if save:
                save_config(cfg, path=config_file)
            res: Dict[str, Any] = {
                "status": "provisioned",
                "authenticated": True,
                "device_id": device_id,
                "user_id": data.get("user_id"),
                "telemetry_sent": telemetry_on,
            }
            if was_refreshed:
                res["refreshed"] = True
            if "created" in data:
                res["created"] = bool(data.get("created"))
            return res

    if save:
        save_config(cfg, path=config_file)
    fail_res: Dict[str, Any] = {
        "status": "offline_skipped",
        "authenticated": False,
        "device_id": device_id,
        "telemetry_sent": telemetry_on,
        "error": err or f"HTTP {status}",
    }
    if was_refreshed:
        fail_res["refreshed"] = False
    return fail_res


def check_server_health(
    server_url: str,
    *,
    timeout: float = 2.5,
    fetcher: Optional[Callable[[str, float], Tuple[int, Optional[Dict[str, Any]], Optional[str]]]] = None,
) -> Dict[str, Any]:
    """Probe ``<server_url>/healthz`` safely."""
    base = server_url.strip().rstrip("/")
    url = f"{base}/healthz"
    if not is_safe_endpoint(url):
        return {"url": url, "ok": False, "status": 0, "error": f"insecure remote HTTP URL: {base}"}
    if fetcher is not None:
        status, data, err = fetcher(url, timeout)
    else:
        status, data, err = _http_get_json(url, timeout=timeout)
    return {
        "url": url,
        "ok": (200 <= status < 300) and err is None,
        "status": status,
        "data": data,
        "error": err,
    }


def check_client_version(
    server_url: str,
    *,
    current_version: str = __version__,
    timeout: float = 3.0,
    fetcher: Optional[Callable[[str, float], Tuple[int, Optional[Dict[str, Any]], Optional[str]]]] = None,
) -> Dict[str, Any]:
    """Query ``<server_url>/api/v3/client/version`` and compare semver against ``current_version``."""
    base = server_url.strip().rstrip("/")
    url = f"{base}/api/v3/client/version"
    result: Dict[str, Any] = {
        "url": url,
        "current_version": current_version,
        "latest_version": None,
        "min_version": None,
        "reachable": False,
        "update_available": False,
        "upgrade_required": False,
        "release_url": f"{PUBLIC_REPO_URL}/releases",
        "release_notes": "",
        "error": None,
    }
    if not is_safe_endpoint(url):
        result["error"] = f"Refusing insecure remote HTTP URL '{base}'. Use https:// or http://127.0.0.1."
        return result

    if fetcher is not None:
        status, data, err = fetcher(url, timeout)
    else:
        status, data, err = _http_get_json(url, timeout=timeout)

    if err is not None or not (200 <= status < 300) or not isinstance(data, dict):
        result["error"] = err or f"HTTP {status}"
        return result

    result["reachable"] = True
    latest = (
        data.get("latest_version")
        or data.get("client_version")
        or data.get("version")
        or data.get("latest")
    )
    min_ver = data.get("min_version") or data.get("minimum_version")
    latest_str = str(latest).strip() if latest else None
    min_str = str(min_ver).strip() if min_ver else None

    result["latest_version"] = latest_str
    result["min_version"] = min_str
    if latest_str:
        result["update_available"] = is_newer_version(current_version, latest_str)
    if min_str:
        result["upgrade_required"] = is_newer_version(current_version, min_str)

    rel_url = data.get("release_url") or data.get("changelog_url")
    result["release_url"] = _validated_release_url(rel_url)
    notes = data.get("release_notes") or data.get("notes") or ""
    result["release_notes"] = _strip_control_chars(notes)
    return result


def _find_macos_mini_app() -> Optional[Path]:
    if sys.platform != "darwin":
        return None
    candidates = [
        Path.home() / "Applications" / "PromptyQ.app",
        Path("/Applications/PromptyQ.app"),
        promptyq_home() / "app" / "macos-mini" / "dist" / "PromptyQ.app",
        Path.home() / "Applications" / "PromptyQ Mini.app",
        Path("/Applications/PromptyQ Mini.app"),
        promptyq_home() / "app" / "macos-mini" / "dist" / "PromptyQ Mini.app",
    ]
    for cand in candidates:
        if cand.is_dir():
            return cand
    return None


# --------------------------------------------------------------------------------------
# Local Score Cache (`~/.promptyq/score_cache/<project_id>.json`, mode 0600)
# --------------------------------------------------------------------------------------

_SCORE_CACHE_TTL_SECONDS = 20.0
_SAFE_PROJECT_ID_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")


def _configured_server_url(cfg: Optional[Dict[str, Any]] = None) -> Optional[str]:
    """Return a validated explicitly configured server URL (env or config.json), or None."""
    env_url = (
        os.environ.get("PROMPTYQ_SERVER_URL") or os.environ.get("PROMPTIQ_BACKEND_URL") or ""
    ).strip().rstrip("/")
    if env_url and is_safe_endpoint(env_url):
        return env_url
    conf = cfg if cfg is not None else load_config()
    saved_url = str(conf.get("server_url") or "").strip().rstrip("/")
    if saved_url and is_safe_endpoint(saved_url):
        return saved_url
    return None


def _score_cache_dir(home_dir: str | Path | None = None) -> Path:
    if home_dir is not None:
        base = Path(home_dir).expanduser()
        if base.name == ".promptyq":
            return base / "score_cache"
        return base / ".promptyq" / "score_cache"
    return promptyq_home() / "score_cache"


def _score_cache_path(project_id: str, home_dir: str | Path | None = None) -> Optional[Path]:
    pid = str(project_id or "").strip()
    if not pid or pid in {".", ".."} or not _SAFE_PROJECT_ID_RE.match(pid):
        return None
    return _score_cache_dir(home_dir) / f"{pid}.json"


def _opt_score_int(val: Any) -> Optional[int]:
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return int(round(float(val)))
    return None


def _opt_score_float(val: Any) -> Optional[float]:
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return round(float(val), 1)
    return None


def _write_secure_json(target: Path, data: Dict[str, Any]) -> Path:
    """Atomically write JSON to ``target`` with strict 0700 parent / 0600 file permissions."""
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(target.parent, 0o700)
    except OSError:
        pass
    payload = (json.dumps(data, indent=2, sort_keys=True) + "\n").encode("utf-8")
    tmp_path = target.parent / f".{target.name}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
    fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        handle = os.fdopen(fd, "wb")
    except Exception:
        os.close(fd)
        raise
    try:
        with handle:
            handle.write(payload)
            handle.flush()
        try:
            os.chmod(tmp_path, 0o600)
        except OSError:
            pass
        os.replace(tmp_path, target)
        try:
            os.chmod(target, 0o600)
        except OSError:
            pass
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    return target


def _extract_score_cache_summary(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Extract ONLY compact non-sensitive numeric score fields for fast statusline rendering."""
    proj_obj = payload.get("project") if isinstance(payload.get("project"), dict) else {}
    coach = payload.get("coach_view") if isinstance(payload.get("coach_view"), dict) else {}
    tokens_obj = payload.get("tokens") if isinstance(payload.get("tokens"), dict) else {}
    th = coach.get("thread_health") if isinstance(coach.get("thread_health"), dict) else {}
    mastery_in = payload.get("mastery") if isinstance(payload.get("mastery"), dict) else {}

    project_name = _strip_control_chars(proj_obj.get("name") or payload.get("project_name") or "")[:80]
    overall_score = _opt_score_int(
        coach.get("overall_score") if "overall_score" in coach else payload.get("overall_score")
    )
    efficiency_score = _opt_score_int(
        coach.get("efficiency_score") if "efficiency_score" in coach else payload.get("efficiency_score")
    )
    raw_cache = coach.get("kv_cache_hit_pct")
    if raw_cache is None:
        raw_cache = tokens_obj.get("kv_cache_hit_pct")
    if raw_cache is None:
        raw_cache = payload.get("kv_cache_hit_pct")
    kv_cache_hit_pct = _opt_score_int(raw_cache)

    waste_pct = _opt_score_int(
        coach.get("waste_pct") if "waste_pct" in coach else payload.get("waste_pct")
    )

    if bool(th.get("context_polluted")):
        thread_status = "polluted"
    else:
        raw_status = th.get("status") if "status" in th else payload.get("thread_status")
        thread_status = _strip_control_chars(raw_status).lower()[:32] if raw_status else ""
    context_polluted = bool(th.get("context_polluted")) or thread_status == "polluted"

    raw_ctx_pct = th.get("context_pct") if "context_pct" in th else payload.get("context_pct")
    context_pct = _opt_score_int(raw_ctx_pct)

    raw_turns = th.get("avg_turns_to_green")
    if raw_turns is None:
        raw_turns = payload.get("turns_to_green")
    turns_to_green = _opt_score_float(raw_turns)

    domain_gaps = _opt_score_int(payload.get("domain_gaps")) or 0
    raw_domains = payload.get("active_domains")
    if isinstance(raw_domains, list):
        domain_gaps = sum(
            max(0, _opt_score_int(d.get("gap_count")) or 0)
            for d in raw_domains
            if isinstance(d, dict)
        )

    raw_cats = coach.get("categories") if isinstance(coach.get("categories"), list) else payload.get("categories")
    categories: List[Dict[str, Any]] = []
    if isinstance(raw_cats, list):
        for item in raw_cats[:10]:
            if not isinstance(item, dict):
                continue
            label = _strip_control_chars(item.get("label") or item.get("key") or "")[:48]
            if not label:
                continue
            categories.append(
                {
                    "label": label,
                    "score": _opt_score_int(item.get("score")),
                }
            )

    mastery = {
        "assisted_pct": _opt_score_int(mastery_in.get("assisted_pct")),
        "indep_pct": _opt_score_int(mastery_in.get("indep_pct")),
        "survival_14d_pct": _opt_score_int(mastery_in.get("survival_14d_pct")),
    }

    return {
        "project_name": project_name,
        "overall_score": overall_score,
        "efficiency_score": efficiency_score,
        "kv_cache_hit_pct": kv_cache_hit_pct,
        "waste_pct": waste_pct,
        "thread_status": thread_status,
        "context_polluted": context_polluted,
        "context_pct": context_pct,
        "turns_to_green": turns_to_green,
        "domain_gaps": domain_gaps,
        "categories": categories,
        "mastery": mastery,
        "updated_at": round(time.time(), 3),
    }


def _save_score_cache(
    project_id: str,
    payload: Dict[str, Any],
    home_dir: str | Path | None = None,
) -> Optional[Path]:
    """Persist a compact non-sensitive numeric score summary to ``score_cache/<project_id>.json`` (0600)."""
    if not isinstance(payload, dict):
        return None
    target = _score_cache_path(project_id, home_dir=home_dir)
    if target is None:
        return None
    summary = _extract_score_cache_summary(payload)
    try:
        return _write_secure_json(target, summary)
    except OSError:
        return None


def _load_score_cache(
    project_id: str,
    home_dir: str | Path | None = None,
) -> Optional[Dict[str, Any]]:
    """Read ``score_cache/<project_id>.json`` in <1ms; returns None if missing or corrupt."""
    target = _score_cache_path(project_id, home_dir=home_dir)
    if target is None or not target.is_file():
        return None
    try:
        parsed = json.loads(target.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else None
    except (OSError, json.JSONDecodeError, ValueError):
        return None


def _score_cache_age_seconds(
    cache_path: Path,
    cached: Optional[Dict[str, Any]] = None,
) -> Optional[float]:
    now = time.time()
    if isinstance(cached, dict):
        raw_ts = cached.get("updated_at")
        if isinstance(raw_ts, (int, float)) and not isinstance(raw_ts, bool):
            return max(0.0, now - float(raw_ts))
    try:
        return max(0.0, now - float(cache_path.stat().st_mtime))
    except OSError:
        return None


def _refresh_score_cache(
    project_id: str,
    *,
    home_dir: str | Path | None = None,
    server_url: Optional[str] = None,
    timeout: float = 2.0,
    days: int = 14,
) -> Optional[Dict[str, Any]]:
    """Best-effort fetch from ``/api/v3/me/mini`` to refresh local score cache; never raises."""
    pid = str(project_id or "").strip()
    if not pid or _score_cache_path(pid, home_dir=home_dir) is None:
        return None
    try:
        cfg = load_config()
        srv = (server_url or "").strip().rstrip("/") if server_url else _configured_server_url(cfg)
        if not srv or not is_safe_endpoint(srv):
            return None
        token = resolve_token(cfg)
        params = urlencode({"days": max(1, min(90, int(days))), "project_id": pid})
        url = f"{srv}/api/v3/me/mini?{params}"
        status, data, err = _http_get_json(url, timeout=timeout, token=token or None)
        parsed_srv = urlparse(srv)
        if (
            status == 401
            and not _has_explicit_env_token()
            and parsed_srv.scheme == "https"
            and not _is_loopback_url(srv)
        ):
            refreshed = ensure_anonymous_auth(
                srv,
                cfg,
                install_method="cli",
                save=True,
                config_file=_config_path_for_home(home_dir),
                force_refresh=True,
            )
            new_tok = resolve_token(cfg)
            if refreshed.get("authenticated") and new_tok:
                status, data, err = _http_get_json(url, timeout=timeout, token=new_tok)
        if err is not None or not (200 <= status < 300) or not isinstance(data, dict):
            return None
        saved = _save_score_cache(pid, data, home_dir=home_dir)
        return _extract_score_cache_summary(data) if saved is not None else None
    except Exception:
        return None


def _spawn_background_score_refresh(
    project_id: str,
    home_dir: str | Path | None = None,
    *,
    min_interval_s: float = _SCORE_CACHE_TTL_SECONDS,
) -> bool:
    """Spawn a rate-limited, detached ``pq score --refresh-cache-only`` without blocking statusline."""
    if os.environ.get("PROMPTYQ_SCORE_REFRESH_ACTIVE") == "1":
        return False
    cache_path = _score_cache_path(project_id, home_dir=home_dir)
    if cache_path is None:
        return False
    pid = cache_path.stem
    if not _configured_server_url():
        return False

    now = time.time()
    if cache_path.is_file():
        cached = _load_score_cache(pid, home_dir=home_dir)
        age = _score_cache_age_seconds(cache_path, cached)
        if age is not None and age < min_interval_s:
            return False

    stamp_path = cache_path.parent / f".{pid}.refresh.lock"
    try:
        if stamp_path.is_file():
            stamp_age = now - float(stamp_path.stat().st_mtime)
            if 0.0 <= stamp_age < min_interval_s:
                return False
        cache_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(str(stamp_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, f"{now:.3f}\n".encode("ascii"))
        finally:
            os.close(fd)
    except OSError:
        return False

    cmd = [
        sys.executable,
        "-m",
        "promptyq_client.cli",
        "score",
        "--project",
        pid,
        "--refresh-cache-only",
    ]
    if home_dir is not None:
        cmd.extend(["--home-dir", str(home_dir)])

    env = dict(os.environ)
    env["PROMPTYQ_SCORE_REFRESH_ACTIVE"] = "1"
    popen_kwargs: Dict[str, Any] = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "close_fds": True,
        "env": env,
    }
    if os.name == "nt":
        popen_kwargs["creationflags"] = (
            getattr(subprocess, "DETACHED_PROCESS", 0)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        )
    else:
        popen_kwargs["start_new_session"] = True

    try:
        subprocess.Popen(cmd, **popen_kwargs)
        return True
    except Exception:
        return False


# --------------------------------------------------------------------------------------
# Subcommand Handlers
# --------------------------------------------------------------------------------------

def _cmd_init(args: argparse.Namespace, st: _Style) -> int:
    try:
        agents = _parse_agents_arg(args.agents)
    except ValueError as exc:
        print(st.red(f"error: {exc}"), file=sys.stderr)
        return 2

    home_dir = Path(args.home_dir).expanduser() if args.home_dir else None
    cfg = load_config()
    if getattr(args, "local", False):
        server_url = LOCAL_SERVER_URL
    elif args.server:
        server_url = args.server.strip().rstrip("/")
    else:
        env_url = (os.environ.get("PROMPTYQ_SERVER_URL") or os.environ.get("PROMPTIQ_BACKEND_URL") or "").strip().rstrip("/")
        saved_url = str(cfg.get("server_url") or "").strip().rstrip("/")
        server_url = env_url or saved_url or DEFAULT_HOSTED_SERVER_URL
    if not is_safe_endpoint(server_url):
        print(
            st.red(f"error: refusing insecure remote HTTP URL '{server_url}'. Use https:// or http://127.0.0.1."),
            file=sys.stderr,
        )
        return 2

    if args.uninstall:
        hooks_res = uninstall_hooks(agents, home_dir=home_dir, dry_run=bool(args.dry_run))
        skills_res = uninstall_agent_skills(agents, home_dir=home_dir, dry_run=bool(args.dry_run))
        sl_res = uninstall_claude_statusline(home_dir=home_dir, dry_run=bool(args.dry_run)) if "claude" in agents else None
        payload = {
            "action": "uninstall",
            "hooks": hooks_res,
            "skills": skills_res,
            "statusline": sl_res,
        }
        if args.json:
            print(json.dumps(payload, indent=2, sort_keys=True))
            return 0
        print(f"{st.green('✓')} Removed PromptyQ hooks and managed skills for: {', '.join(agents)}")
        return 0

    anon_auth: Dict[str, Any] = {"status": "dry_run", "authenticated": bool(resolve_token(cfg))}
    if not args.dry_run:
        cfg["server_url"] = server_url
        save_config(cfg)
        odb_path = default_offsets_db_path(home_dir=home_dir) if home_dir is not None else None
        try:
            TailerOffsetDB(odb_path).sync_server_url(server_url)
        except Exception:
            pass
        anon_auth = ensure_anonymous_auth(server_url, cfg, install_method="cli", save=True)
        if (
            anon_auth.get("refreshed")
            or anon_auth.get("created")
            or anon_auth.get("status") == "provisioned"
        ):
            try:
                TailerOffsetDB(odb_path).clear_offsets()
            except Exception:
                pass
        ensure_projects_registry(opt_in_only=True, home_dir=home_dir)

    hooks_res = install_hooks(agents, home_dir=home_dir, dry_run=bool(args.dry_run))
    skills_res = {} if args.no_skills else install_agent_skills(agents, home_dir=home_dir, dry_run=bool(args.dry_run))
    sl_res = (
        None
        if (args.no_statusline or "claude" not in agents)
        else install_claude_statusline(home_dir=home_dir, dry_run=bool(args.dry_run))
    )
    ag_sl_res = None
    if not args.no_statusline:
        ag_cli_dir = (home_dir or Path.home()) / ".gemini" / "antigravity-cli"
        if ag_cli_dir.exists() or shutil.which("agy"):
            ag_sl_res = install_antigravity_statusline(home_dir=home_dir, dry_run=bool(args.dry_run))

    payload = {
        "action": "init",
        "client_version": __version__,
        "server_url": server_url,
        "anonymous_auth": anon_auth,
        "config_path": str(config_path()),
        "registry_path": str(projects_registry_path(home_dir)),
        "hooks": hooks_res,
        "skills": skills_res,
        "statusline": sl_res,
        "antigravity_statusline": ag_sl_res,
        "dry_run": bool(args.dry_run),
    }
    if args.json:
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0

    print(f"{st.green('✓')} PromptyQ thin client v{__version__} initialized")
    print(f"  Server   : {st.cyan(server_url)}")
    print(f"  Agents   : {', '.join(agents)}")
    print(f"  Opt-in   : strict per-repo opt-in ({projects_registry_path(home_dir)})")
    print(f"  Next step: {st.bold('cd <your-repo> && pq enable')}")
    return 0


def _cmd_login(args: argparse.Namespace, st: _Style) -> int:
    cfg = load_config()
    server_url = (args.server or "").strip().rstrip("/") if args.server else resolve_server_url(cfg)
    if not is_safe_endpoint(server_url):
        print(
            st.red(f"error: refusing insecure remote HTTP URL '{server_url}'. Use https:// or http://127.0.0.1."),
            file=sys.stderr,
        )
        return 2

    token = (args.token or "").strip()
    if not token and args.token_stdin:
        token = sys.stdin.read().strip()

    auth_url = f"{server_url}/settings"
    opened_browser = False
    if not token:
        if not args.no_open:
            try:
                opened_browser = bool(webbrowser.open(auth_url))
            except Exception:
                opened_browser = False
        if sys.stdin.isatty() and not args.json:
            print(f"{st.cyan('→')} Sign in at {auth_url} and copy a personal access token.")
            try:
                token = getpass.getpass("Paste bearer token (leave empty to save server URL only): ").strip()
            except (EOFError, KeyboardInterrupt):
                token = ""

    cfg["server_url"] = server_url
    if token:
        cfg["token"] = token
        cfg["api_token"] = token
    saved_path = save_config(cfg)
    try:
        TailerOffsetDB().sync_server_url(server_url)
    except Exception:
        pass

    payload = {
        "action": "login",
        "server_url": server_url,
        "token_saved": bool(token),
        "token_preview": _mask_token(token) if token else None,
        "auth_url": auth_url,
        "opened_browser": opened_browser,
        "config_path": str(saved_path),
    }
    if args.json:
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0

    if token:
        print(f"{st.green('✓')} Saved bearer token ({_mask_token(token)}) for {st.cyan(server_url)} in {saved_path} (mode 0600)")
    else:
        print(f"{st.green('✓')} Saved server URL {st.cyan(server_url)} in {saved_path} (mode 0600)")
        if not opened_browser:
            print(f"  Sign in via browser: {auth_url}")
    return 0


def _cmd_enable(args: argparse.Namespace, st: _Style) -> int:
    target_dir = Path(args.path or os.getcwd()).expanduser().resolve()
    home_dir = Path(args.home_dir).expanduser() if args.home_dir else None
    reg_home = _resolve_registry_home(home_dir)

    fresh = bool(getattr(args, "fresh", False))
    import_all = bool(getattr(args, "import_history", False)) and not fresh
    async_backfill = bool(getattr(args, "async_backfill", False)) and not fresh
    history_mode = "fresh" if fresh else ("all" if import_all else "14d")

    entry = enable_project(
        target_dir,
        import_history=import_all,
        home_dir=reg_home,
        write_marker=bool(args.marker),
    )

    if args.offsets_db:
        odb = TailerOffsetDB(args.offsets_db)
    elif home_dir is not None:
        odb = TailerOffsetDB(default_offsets_db_path(home_dir=home_dir))
    else:
        odb = TailerOffsetDB()

    bm_spool = (
        SpoolDB(odb.path.parent / "spool.sqlite3")
        if (home_dir is not None and not os.environ.get("PROMPTYQ_HOME"))
        else None
    )
    claude_dir = args.claude_dir or (str(home_dir / ".claude" / "projects") if home_dir else None)
    codex_dir = args.codex_dir or (str(home_dir / ".codex" / "sessions") if home_dir else None)
    gemini_dir = args.gemini_dir or (str(home_dir / ".gemini" / "tmp") if home_dir else None)

    bookmarked_files = 0
    reset_files = 0
    events_ingested = 0
    events_flushed = 0

    if fresh:
        try:
            bm = tail_once(
                claude_dir=claude_dir,
                codex_dir=codex_dir,
                gemini_dir=gemini_dir,
                offset_db=odb,
                spool=bm_spool,
                flush=False,
                bookmark_only=True,
                project_id_filter=entry["id"],
                home_dir=reg_home,
            )
            bookmarked_files = bm.files_bookmarked
        except Exception:
            bookmarked_files = 0
    else:
        reset_files = odb.reset_project_offsets(entry["id"], folder_path=entry["path"])
        if not async_backfill:
            try:
                res = tail_once(
                    claude_dir=claude_dir,
                    codex_dir=codex_dir,
                    gemini_dir=gemini_dir,
                    offset_db=odb,
                    spool=bm_spool,
                    flush=True,
                    bookmark_only=False,
                    max_age_days=None if import_all else 14,
                    project_id_filter=entry["id"],
                    home_dir=reg_home,
                )
                bookmarked_files = res.files_bookmarked
                events_ingested = res.events_emitted
                events_flushed = res.events_flushed
            except Exception:
                pass
            try:
                _refresh_score_cache(entry["id"], home_dir=reg_home, timeout=2.0)
            except Exception:
                pass

    payload = {
        "action": "enable",
        "project": entry,
        "import_history": import_all,
        "history_mode": history_mode,
        "backfill_deferred": async_backfill,
        "bookmarked_files": bookmarked_files,
        "reset_files": reset_files,
        "events_ingested": events_ingested,
        "events_flushed": events_flushed,
        "marker_written": bool(args.marker),
        "registry_path": str(projects_registry_path(reg_home)),
    }
    if args.json:
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0

    print(f"{st.green('✓')} Enabled PromptyQ tracking for {st.bold(entry['name'])} ({entry['id']})")
    print(f"  Path   : {st.dim(entry['path'])}")
    if history_mode == "fresh":
        print(
            f"  History: fresh from now ({bookmarked_files} existing transcript file(s) bookmarked at EOF; "
            "run without --fresh for 14-day import or --import-history for all)"
        )
    elif history_mode == "all":
        if events_ingested > 0 or events_flushed > 0:
            print(
                f"  History: full history imported ({events_ingested} event(s) ingested, "
                f"{events_flushed} flushed; run `pq tail --once --flush` to re-sync)"
            )
        else:
            print("  History: import enabled (run `pq tail --once --flush` to ingest past transcripts)")
    else:
        print(
            f"  History: imported last 14 days ({events_ingested} event(s) ingested, "
            f"{events_flushed} flushed, {bookmarked_files} older file(s) bookmarked; "
            "pass --fresh to start from 0 or --import-history for all)"
        )
    return 0


def _cmd_disable(args: argparse.Namespace, st: _Style) -> int:
    target = args.path or os.getcwd()
    home_dir = Path(args.home_dir).expanduser() if args.home_dir else None
    reg_home = _resolve_registry_home(home_dir)

    entry = disable_project(target, home_dir=reg_home, write_marker=bool(args.marker))
    payload = {
        "action": "disable",
        "project": entry,
        "marker_written": bool(args.marker),
        "registry_path": str(projects_registry_path(reg_home)),
    }
    if args.json:
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0
    print(f"{st.yellow('⏸')} Paused PromptyQ tracking for {st.bold(entry['name'])} ({entry['id']})")
    return 0


def _cmd_projects(args: argparse.Namespace, st: _Style) -> int:
    home_dir = Path(args.home_dir).expanduser() if args.home_dir else None
    reg_home = _resolve_registry_home(home_dir)
    reg = load_projects_registry(reg_home)
    items = list_tracked_projects(reg_home, only_enabled=bool(args.enabled_only))

    payload = {
        "registry_path": str(projects_registry_path(reg_home)),
        "opt_in_only": bool(reg.get("opt_in_only", True)),
        "active_project_id": reg.get("active_project_id"),
        "count": len(items),
        "projects": items,
    }
    if args.json:
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0

    mode_str = "opt-in only" if payload["opt_in_only"] else "track-all"
    print(st.bold(st.cyan(f"PromptyQ Projects ({mode_str})")))
    if not items:
        print(st.dim("  No projects recorded yet. Run `pq enable .` inside a repository to start tracking."))
        return 0
    for p in items:
        active_mark = st.cyan("*") if p.get("active") else " "
        badge = st.green("[ON]    ") if p.get("enabled") else st.dim("[PAUSED]")
        agent = f" ({p['last_agent']})" if p.get("last_agent") else ""
        path_str = p.get("path") or ""
        print(f"  {active_mark} {badge} {st.bold(str(p['name']))}{agent}  {st.dim(str(p['id']))}")
        if path_str:
            print(f"             {st.dim(path_str)}")
    return 0


def _cmd_status(args: argparse.Namespace, st: _Style) -> int:
    home_dir = Path(args.home_dir).expanduser() if args.home_dir else None
    cfg = load_config()
    server_url = (args.server or "").strip().rstrip("/") if args.server else resolve_server_url(cfg)

    health = check_server_health(server_url)
    version_info = check_client_version(server_url)
    hooks = check_hooks_installed(home_dir=home_dir)
    spool = SpoolDB()
    pending_events = spool.pending_event_count()
    projects = list_tracked_projects(home_dir)
    enabled_projects = [p for p in projects if p.get("enabled")]

    payload = {
        "client_version": __version__,
        "server_url": server_url,
        "authenticated": bool(resolve_token(cfg)),
        "health": health,
        "version_check": version_info,
        "hooks": hooks,
        "spool": {
            "path": str(spool.path),
            "pending_events": pending_events,
        },
        "projects": {
            "tracked_total": len(projects),
            "enabled_count": len(enabled_projects),
            "enabled": [p["name"] for p in enabled_projects],
        },
    }
    if args.json:
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0

    print(st.bold(st.cyan(f"PromptyQ Thin Client v{__version__}")))
    health_badge = st.green("reachable") if health["ok"] else st.yellow(f"unreachable ({health.get('error') or health.get('status')})")
    print(f"  Server   : {server_url} [{health_badge}]")
    if version_info["reachable"] and version_info["latest_version"]:
        if version_info["update_available"]:
            print(f"  Update   : {st.yellow(version_info['latest_version'])} available (run `pq update`)")
        else:
            print(f"  Update   : {st.green('up to date')} (server latest: {version_info['latest_version']})")
    hook_summary = ", ".join(
        f"{ag}:{'ok' if info['installed'] else ('partial' if info['partial'] else 'off')}"
        for ag, info in hooks.items()
    )
    print(f"  Hooks    : {hook_summary}")
    print(f"  Spool    : {pending_events} pending event(s) ({spool.path})")
    print(f"  Repos    : {len(enabled_projects)} enabled / {len(projects)} known")
    return 0


def _extract_habit_scores(cached: Dict[str, Any]) -> Dict[str, str]:
    habit_scores: Dict[str, str] = {
        "clarity": "--",
        "plan": "--",
        "test": "--",
        "sec": "--",
        "context": "--",
    }
    raw_cats = cached.get("categories")
    if isinstance(raw_cats, list):
        for item in raw_cats:
            if not isinstance(item, dict):
                continue
            label_low = str(item.get("label") or item.get("key") or "").strip().lower()
            sc = _opt_score_int(item.get("score"))
            if sc is None:
                continue
            if "clarity" in label_low:
                habit_scores["clarity"] = str(sc)
            elif "plan" in label_low or "scope" in label_low:
                habit_scores["plan"] = str(sc)
            elif "test" in label_low or "debug" in label_low:
                habit_scores["test"] = str(sc)
            elif "sec" in label_low or "quality" in label_low:
                habit_scores["sec"] = str(sc)
            elif "context" in label_low or "token" in label_low:
                habit_scores["context"] = str(sc)
    return habit_scores


def _format_statusline_from_cache(
    proj_name: str,
    cached: Dict[str, Any],
    *,
    detail: bool = False,
    mode: Optional[str] = None,
    ascii_only: bool = False,
    color: bool = False,
) -> str:
    effective_mode = (mode or ("full" if detail else DEFAULT_STATUSLINE_MODE)).strip().lower()
    if effective_mode == "off":
        return ""
    if effective_mode not in STATUSLINE_MODES:
        effective_mode = DEFAULT_STATUSLINE_MODE

    st = _Style(color=color)
    name = _strip_control_chars(cached.get("project_name")) or _strip_control_chars(proj_name) or "project"
    craft = _opt_score_int(cached.get("overall_score"))
    eff = _opt_score_int(cached.get("efficiency_score"))
    cache_pct = _opt_score_int(cached.get("kv_cache_hit_pct"))
    turns = _opt_score_float(cached.get("turns_to_green"))
    status = str(cached.get("thread_status") or "").strip().lower()

    craft_txt = str(craft) if craft is not None else "--"
    eff_txt = str(eff) if eff is not None else "--"
    cache_txt = f"{cache_pct}%" if cache_pct is not None else "--%"

    def _paint_score(val: Optional[int], txt: str) -> str:
        if val is None:
            return st.dim(txt)
        if val >= 80:
            return st.sage(txt)
        if val >= 65:
            return st.blue(txt)
        return st.rose(txt) if val < 50 else st.yellow(txt)

    if status == "polluted":
        health_plain = "[!] polluted (/compact)" if ascii_only else "⚠ polluted (/compact)"
        health_lite_plain = "[!] /compact" if ascii_only else "⚠ /compact"
        health_styled = st.rose(health_plain)
        health_lite_styled = st.rose(health_lite_plain)
    elif status in ("drifting", "watch"):
        health_plain = "[!] drifting" if ascii_only else "⚠ drifting"
        health_lite_plain = "[!] drift" if ascii_only else "⚠ drift"
        health_styled = st.yellow(health_plain)
        health_lite_styled = st.yellow(health_lite_plain)
    else:
        health_plain = "ok clean" if ascii_only else "✓ clean"
        health_lite_plain = "ok" if ascii_only else "✓"
        health_styled = st.sage(health_plain)
        health_lite_styled = st.sage(health_lite_plain)

    dot = " - " if ascii_only else " · "
    pipe = " | " if ascii_only else " │ "

    if effective_mode == "lite":
        line = (
            f"{st.blue('PQ')} {_paint_score(craft, craft_txt)}"
            f"{dot}Eff {_paint_score(eff, eff_txt)}"
            f"{dot}{health_lite_styled}"
        )
        return _ascii_safe_text(line) if ascii_only else line

    turns_suffix = ""
    if turns is not None:
        t_str = f"{turns:.1f}".rstrip("0").rstrip(".")
        turns_suffix = f"{dot}{st.dim(f'{t_str}t')}"

    if effective_mode == "compact":
        line = (
            f"{st.blue('PQ')} {st.bold(name)}"
            f"{dot}Craft {_paint_score(craft, craft_txt)}"
            f"{dot}Eff {_paint_score(eff, eff_txt)}"
            f"{dot}Cache {cache_txt}"
            f"{dot}{health_styled}"
            f"{turns_suffix}"
        )
        return _ascii_safe_text(line) if ascii_only else line

    # full (PonyTail Detail Mode — 2-line structured strip)
    habit_scores = _extract_habit_scores(cached)
    mastery = cached.get("mastery") if isinstance(cached.get("mastery"), dict) else {}
    solo = _opt_score_int(mastery.get("indep_pct"))
    solo_txt = f"{solo}%" if solo is not None else "--%"

    line1 = (
        f"{st.blue('PQ')} {st.bold(name)}"
        f"{pipe}Craft {_paint_score(craft, f'{craft_txt}/100')}"
        f"{pipe}Eff {_paint_score(eff, f'{eff_txt}/100')} (Cache {cache_txt})"
        f"{pipe}{health_styled}"
    )

    green_suffix = ""
    if turns is not None:
        green_suffix = f"{dot}{turns:.1f}t green"

    line2 = (
        f"{st.dim('Habits     ')}"
        f"{pipe}Clarity {habit_scores['clarity']}"
        f"{dot}Plan {habit_scores['plan']}"
        f"{dot}Test {habit_scores['test']}"
        f"{dot}Sec {habit_scores['sec']}"
        f"{dot}Context {habit_scores['context']}"
        f"{pipe}Solo {solo_txt}{green_suffix}"
    )
    rendered = f"{line1}\n{line2}"
    return _ascii_safe_text(rendered) if ascii_only else rendered


def _render_statusline_text(
    *,
    project_dir: Optional[str] = None,
    home_dir: Optional[Path] = None,
    mode: Optional[str] = None,
    detail: bool = False,
    color: bool = False,
    ascii_only: Optional[bool] = None,
    spawn_refresh: bool = True,
) -> str:
    effective_mode: str
    if mode is not None:
        effective_mode = mode.strip().lower()
    elif detail:
        effective_mode = "full"
    else:
        effective_mode = get_saved_statusline_mode(home_dir=home_dir)

    if effective_mode == "off":
        return ""
    if effective_mode not in STATUSLINE_MODES:
        effective_mode = DEFAULT_STATUSLINE_MODE

    use_ascii = _use_ascii_symbols() if ascii_only is None else bool(ascii_only)
    st = _Style(color=color)
    cwd = str(Path(project_dir or os.getcwd()).expanduser().resolve())
    proj = resolve_project_fast(cwd, home_dir=home_dir)
    safe_name = _strip_control_chars(proj.get("name")) or _strip_control_chars(proj.get("id")) or "project"
    enabled = is_project_enabled(proj["id"], cwd=cwd, home_dir=home_dir)
    if not enabled:
        paused_line = f"{st.blue('PQ')} {safe_name} [paused]" if effective_mode != "lite" else f"{st.blue('PQ')} paused"
        return _ascii_safe_text(paused_line) if use_ascii else paused_line

    cached = _load_score_cache(proj["id"], home_dir=home_dir)
    if spawn_refresh:
        _spawn_background_score_refresh(proj["id"], home_dir=home_dir)

    has_scores = isinstance(cached, dict) and any(
        cached.get(k) is not None for k in ("overall_score", "efficiency_score", "kv_cache_hit_pct")
    )
    if has_scores and cached is not None:
        return _format_statusline_from_cache(
            safe_name,
            cached,
            mode=effective_mode,
            ascii_only=use_ascii,
            color=color,
        )

    spool = (
        SpoolDB(
            (home_dir / "spool.sqlite3")
            if home_dir.name == ".promptyq"
            else (home_dir / ".promptyq" / "spool.sqlite3")
        )
        if (home_dir is not None and not os.environ.get("PROMPTYQ_HOME"))
        else SpoolDB()
    )
    summary = spool.recent_project_summary(proj["id"], days=1)
    saved = int(summary.get("tokens_saved_total") or 0)
    pending = int(summary.get("pending_events") or 0)
    dot = " - " if use_ascii else " · "
    if effective_mode == "lite":
        if saved > 0:
            saved_str = f"{saved // 1000}k" if saved >= 1000 else str(saved)
            line = f"{st.blue('PQ')}{dot}saved:{saved_str}"
        else:
            line = f"{st.blue('PQ')}{dot}ready"
    elif saved > 0:
        saved_str = f"{saved // 1000}k" if saved >= 1000 else str(saved)
        line = f"{st.blue('PQ')} {safe_name}{dot}saved:{saved_str}" + (f"{dot}spool:{pending}" if pending > 0 else "")
    elif pending > 0:
        line = f"{st.blue('PQ')} {safe_name}{dot}ready (0 prompts){dot}spool:{pending}"
    else:
        line = f"{st.blue('PQ')} {safe_name}{dot}ready (0 prompts)"
    return _ascii_safe_text(line) if use_ascii else line


def _read_statusline_stdin_context(deadline_sec: float = 0.04) -> Dict[str, Any]:
    """Read optional Claude Code statusLine JSON payload from stdin without ever blocking."""
    try:
        if sys.stdin is None or sys.stdin.isatty():
            return {}
        max_bytes = 65536
        raw_bytes = b""

        if os.name == "posix":
            import select

            fd = sys.stdin.fileno()
            end_at = time.monotonic() + max(0.005, float(deadline_sec))
            chunks: List[bytes] = []
            total = 0
            while total < max_bytes:
                rem = end_at - time.monotonic()
                if rem <= 0:
                    break
                ready, _, _ = select.select([fd], [], [], min(rem, 0.02))
                if not ready:
                    break
                chunk = os.read(fd, min(4096, max_bytes - total))
                if not chunk:
                    break
                chunks.append(chunk)
                total += len(chunk)
                # Stop immediately once a complete JSON object has arrived on an unclosed pipe.
                candidate = b"".join(chunks).strip()
                if candidate.startswith(b"{") and candidate.endswith(b"}"):
                    try:
                        parsed_early = json.loads(candidate.decode("utf-8", errors="replace"))
                        if isinstance(parsed_early, dict):
                            return parsed_early
                    except Exception:
                        pass
            raw_bytes = b"".join(chunks)
        elif os.name == "nt":
            import ctypes

            kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
            handle = kernel32.GetStdHandle(-10)  # STD_INPUT_HANDLE
            if not handle or handle == -1:
                return {}
            file_type = kernel32.GetFileType(handle) & 0x7FFF
            if file_type == 3:  # FILE_TYPE_PIPE
                avail = ctypes.c_uint32(0)
                ok = kernel32.PeekNamedPipe(handle, None, 0, None, ctypes.byref(avail), None)
                if not ok or avail.value == 0:
                    return {}
                raw_bytes = os.read(sys.stdin.fileno(), min(int(avail.value), max_bytes))
            elif file_type == 1:  # FILE_TYPE_DISK
                raw_bytes = os.read(sys.stdin.fileno(), max_bytes)
            else:
                return {}
        else:
            return {}

        if not raw_bytes or not raw_bytes.strip():
            return {}
        parsed = json.loads(raw_bytes.decode("utf-8", errors="replace"))
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def _cmd_statusline(args: argparse.Namespace, _st: _Style) -> int:
    home_dir = Path(args.home_dir).expanduser() if getattr(args, "home_dir", None) else None
    stdin_ctx = _read_statusline_stdin_context()
    project_dir = getattr(args, "project_dir", None)
    if not project_dir and stdin_ctx:
        ws = stdin_ctx.get("workspace")
        if isinstance(ws, dict) and isinstance(ws.get("current_dir"), str) and ws["current_dir"].strip():
            project_dir = ws["current_dir"].strip()
        elif isinstance(stdin_ctx.get("cwd"), str) and stdin_ctx["cwd"].strip():
            project_dir = stdin_ctx["cwd"].strip()
    is_claude_pipe = bool(stdin_ctx and any(k in stdin_ctx for k in ("workspace", "cwd", "model", "context_window", "session_id")))
    use_color = (
        (not bool(getattr(args, "plain", False)))
        and (not bool(os.environ.get("NO_COLOR")))
        and (bool(getattr(args, "ansi", False)) or sys.stdout.isatty() or is_claude_pipe)
    )
    rendered = _render_statusline_text(
        project_dir=project_dir,
        home_dir=home_dir,
        mode=getattr(args, "mode", None),
        detail=bool(getattr(args, "detail", False)),
        color=use_color,
        spawn_refresh=True,
    )
    if rendered:
        print(rendered)
    return 0


def _cmd_bar(args: argparse.Namespace, st: _Style) -> int:
    home_dir = Path(args.home_dir).expanduser() if getattr(args, "home_dir", None) else None
    project_dir = getattr(args, "project_dir", None)
    requested = getattr(args, "bar_mode", None)
    cfg_file = _config_path_for_home(home_dir) or config_path()
    prev_mode = get_saved_statusline_mode(home_dir=home_dir)

    if requested is not None:
        try:
            mode, saved_path = set_saved_statusline_mode(requested, home_dir=home_dir)
        except ValueError as exc:
            print(st.red(f"error: {exc}"), file=sys.stderr)
            return 2
        action = "set"
        cfg_file = saved_path
    else:
        mode = prev_mode
        action = "show"

    preview = _render_statusline_text(
        project_dir=project_dir,
        home_dir=home_dir,
        mode=mode,
        color=False,
        spawn_refresh=False,
    )
    styled_preview = _render_statusline_text(
        project_dir=project_dir,
        home_dir=home_dir,
        mode=mode,
        color=st.color,
        spawn_refresh=False,
    )

    payload = {
        "action": action,
        "mode": mode,
        "previous_mode": prev_mode,
        "valid_modes": list(STATUSLINE_MODES),
        "config_path": str(cfg_file),
        "preview": preview,
    }
    if args.json:
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0

    if action == "set":
        print(f"{st.green('✓')} Status bar mode set to {st.bold(mode)} ({cfg_file})")
    else:
        print(f"{st.bold(st.cyan('PromptyQ Live Bar'))}  mode: {st.bold(mode)}  {st.dim('(off | lite | compact | full)')}")

    if mode == "off":
        print(st.dim("  Preview: (hidden — `pq statusline` outputs nothing while mode is off)"))
    else:
        print(st.dim("  Preview:"))
        for line in styled_preview.splitlines():
            print(f"    {line}")
    return 0


def _cmd_tail(args: argparse.Namespace, st: _Style) -> int:
    agents: Optional[List[str]] = None
    if args.agents:
        try:
            agents = _parse_agents_arg(args.agents)
        except ValueError as exc:
            print(st.red(f"error: {exc}"), file=sys.stderr)
            return 2

    home_dir = Path(args.home_dir).expanduser() if args.home_dir else None
    endpoint = args.server or None
    raw_max_age = getattr(args, "max_age_days", None)
    max_age_days = int(raw_max_age) if raw_max_age is not None and int(raw_max_age) > 0 else None

    if args.watch and not args.once:
        if not args.json:
            print(f"{st.cyan('→')} Watching local agent transcripts (interval={args.interval}s, flush={bool(args.flush)})...")
        stats = tail_watch(
            agents=agents,
            interval_s=float(args.interval),
            flush=bool(args.flush),
            endpoint=endpoint,
            only_enabled_projects=not bool(args.all_projects),
            project_id_filter=args.project_id,
            home_dir=home_dir,
        )
    else:
        stats = tail_once(
            agents=agents,
            flush=bool(args.flush),
            endpoint=endpoint,
            max_age_days=max_age_days,
            only_enabled_projects=not bool(args.all_projects),
            project_id_filter=args.project_id,
            home_dir=home_dir,
        )
        if bool(args.flush):
            try:
                refresh_pid = (args.project_id or "").strip()
                if not refresh_pid:
                    active = get_active_project(home_dir)
                    if isinstance(active, dict) and active.get("enabled") and active.get("id"):
                        refresh_pid = str(active["id"])
                if refresh_pid:
                    _refresh_score_cache(
                        refresh_pid,
                        home_dir=home_dir,
                        server_url=endpoint,
                        timeout=2.0,
                    )
            except Exception:
                pass

    payload = stats.to_dict()
    if args.json:
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0

    pending_note = f", {stats.events_pending} remaining" if getattr(stats, "events_pending", 0) > 0 else ""
    print(
        f"{st.green('✓')} Tailed {stats.files_scanned} file(s) "
        f"({stats.files_updated} updated, {stats.events_emitted} new events, "
        f"{stats.events_deduped} deduped, {stats.events_flushed} flushed{pending_note})"
    )
    return 0


def _cmd_flush(args: argparse.Namespace, st: _Style) -> int:
    spool = SpoolDB()
    if args.clear:
        cleared = spool.clear_pending_events()
        payload = {"action": "clear", "cleared": cleared, "pending_events": spool.pending_event_count()}
        if args.json:
            print(json.dumps(payload, indent=2, sort_keys=True))
            return 0
        print(f"{st.yellow('✓')} Cleared {cleared} pending event(s) from local spool.")
        return 0

    server_url = (args.server or "").strip().rstrip("/") if args.server else resolve_server_url()
    if not is_safe_endpoint(server_url):
        print(
            st.red(f"error: refusing insecure remote HTTP URL '{server_url}'. Use https:// or http://127.0.0.1."),
            file=sys.stderr,
        )
        return 2

    before = spool.pending_event_count()
    flushed = 0
    error: Optional[str] = None
    try:
        req_max_batches = int(args.max_batches)
        flushed = flush_spool(
            spool,
            endpoint=server_url,
            timeout=float(args.timeout),
            batch_size=int(args.batch_size),
            max_batches=req_max_batches if req_max_batches > 0 else None,
            max_seconds=60.0 if req_max_batches <= 0 else None,
        )
    except Exception as exc:
        error = str(exc)

    remaining = spool.pending_event_count()
    payload = {
        "action": "flush",
        "server_url": server_url,
        "before": before,
        "flushed": flushed,
        "remaining": remaining,
        "ok": error is None,
        "error": error,
    }
    if args.json:
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0 if error is None else 1

    if error is not None:
        print(st.red(f"error: spool flush failed ({error}); {remaining} event(s) remain buffered"), file=sys.stderr)
        return 1
    print(f"{st.green('✓')} Flushed {flushed} event(s) to {server_url} ({remaining} remaining)")
    return 0


def _cmd_hook(args: argparse.Namespace, _st: _Style) -> int:
    agent = args.agent or args.positional_agent or "claude"
    event = args.event or args.positional_event or (_PHASE_TO_EVENT.get((agent, args.phase)) if args.phase else None)
    return run_hook_stdin(agent=agent, event_override=event)


def _fmt_score_bar(score: Optional[int], *, width: int = 10, ascii_only: bool = False) -> str:
    fill_ch = "#" if ascii_only else "█"
    empty_ch = "-" if ascii_only else "░"
    if score is None:
        return empty_ch * width
    filled = max(0, min(width, int(round((float(score) / 100.0) * width))))
    return (fill_ch * filled) + (empty_ch * (width - filled))


def _style_score_value(score: Optional[int], label: str, st: _Style) -> str:
    if score is None:
        return st.dim(label)
    if score >= 80:
        return st.green(label)
    if score >= 65:
        return st.cyan(label)
    return st.yellow(label)


def _fmt_compact_tokens(count: int) -> str:
    val = max(0, int(count or 0))
    if val >= 1_000_000:
        return f"{val / 1_000_000.0:.1f}M"
    if val >= 10_000:
        return f"{int(round(val / 1000.0))}k"
    if val >= 1_000:
        tenths = round(val / 1000.0, 1)
        return f"{int(tenths)}k" if tenths == int(tenths) else f"{tenths:.1f}k"
    return str(val)


def _ascii_safe_text(text: str) -> str:
    """Transliterate common typographic punctuation to ASCII for non-UTF-8 Windows consoles."""
    cleaned = (
        text.replace("\u2014", "--")
        .replace("\u2013", "-")
        .replace("\u2192", "->")
        .replace("\u00b7", "-")
        .replace("\u2502", "|")
        .replace("\u2500", "-")
        .replace("\u256d", "+")
        .replace("\u256e", "+")
        .replace("\u2570", "+")
        .replace("\u256f", "+")
        .replace("\u251c", "+")
        .replace("\u2524", "+")
        .replace("\u2713", "ok")
        .replace("\u26a0", "[!]")
        .replace("\u25cf", "*")
        .replace("\u2018", "'")
        .replace("\u2019", "'")
        .replace("\u201c", '"')
        .replace("\u201d", '"')
        .replace("\u2026", "...")
    )
    return cleaned.encode("ascii", "replace").decode("ascii")


def _format_score_report(data: Dict[str, Any], st: _Style, *, ascii_only: bool = False) -> str:
    """Render a calm, cross-OS terminal summary from a GET /api/v3/me/mini payload."""
    sep = " - " if ascii_only else " · "
    rule = ("-" * 58) if ascii_only else ("─" * 58)
    warn_icon = "[!]" if ascii_only else "▲"
    arrow = "->" if ascii_only else "→"

    proj_obj = data.get("project") if isinstance(data.get("project"), dict) else {}
    proj_name = _strip_control_chars(proj_obj.get("name")) or _strip_control_chars(proj_obj.get("id")) or "No active project"
    agent_label = _strip_control_chars(proj_obj.get("agent")) or "Unknown"
    branch = _strip_control_chars(proj_obj.get("branch"))

    coach = data.get("coach_view") if isinstance(data.get("coach_view"), dict) else {}
    tokens_obj = data.get("tokens") if isinstance(data.get("tokens"), dict) else {}
    mastery = data.get("mastery") if isinstance(data.get("mastery"), dict) else {}
    domains = data.get("active_domains") if isinstance(data.get("active_domains"), list) else []
    th = coach.get("thread_health") if isinstance(coach.get("thread_health"), dict) else {}

    prompts_total = int(coach.get("prompts_total") or 0)
    prompts_today = int(coach.get("prompts_today") or 0)
    window_days = int(coach.get("window_days") or 14)
    prompt_word = "prompt" if prompts_total == 1 else "prompts"
    prompt_summary = f"{prompts_total} {prompt_word} ({window_days}d"
    if prompts_today > 0:
        prompt_summary += f", {prompts_today} today"
    prompt_summary += ")"

    header_meta = [agent_label, prompt_summary]
    if branch:
        header_meta.append(f"branch: {branch}")

    lines: List[str] = [
        st.bold(st.cyan(f"PromptyQ Score{sep}{proj_name}")),
        st.dim(f"  {sep.join(header_meta)}"),
        st.dim(rule),
    ]

    # Context Polluted Alert (if active)
    th_status = str(th.get("status") or "").strip().lower()
    is_polluted = th_status == "polluted" or bool(th.get("context_polluted"))
    if is_polluted:
        alert_txt = _strip_control_chars(th.get("alert")) or "Context pollution detected — consider compacting or starting a fresh chat."
        action_cmd = _strip_control_chars(th.get("action_cmd"))
        lines.append(st.red(f"  {warn_icon} CONTEXT POLLUTED: {alert_txt}"))
        if action_cmd:
            lines.append(st.yellow(f"      Recommended: {action_cmd}"))
        lines.append(st.dim(rule))

    # Craft Score & Efficiency
    raw_craft = coach.get("overall_score")
    craft_score: Optional[int] = int(round(float(raw_craft))) if isinstance(raw_craft, (int, float)) and not isinstance(raw_craft, bool) else None
    raw_delta = coach.get("overall_delta")
    delta_str = ""
    if isinstance(raw_delta, (int, float)) and not isinstance(raw_delta, bool) and int(round(raw_delta)) != 0:
        d_int = int(round(raw_delta))
        delta_str = f" ({'+' if d_int > 0 else ''}{d_int})"

    raw_eff = coach.get("efficiency_score")
    eff_score: Optional[int] = int(round(float(raw_eff))) if isinstance(raw_eff, (int, float)) and not isinstance(raw_eff, bool) else None
    raw_waste = coach.get("waste_pct")
    waste_val = int(round(float(raw_waste))) if isinstance(raw_waste, (int, float)) and not isinstance(raw_waste, bool) else 0
    raw_cache = coach.get("kv_cache_hit_pct")
    if raw_cache is None:
        raw_cache = tokens_obj.get("kv_cache_hit_pct")
    cache_str = (
        f"{int(round(float(raw_cache)))}%"
        if isinstance(raw_cache, (int, float)) and not isinstance(raw_cache, bool)
        else "--"
    )
    tokens_saved = int(coach.get("tokens_saved") or tokens_obj.get("pq_run_tokens_saved") or 0)

    craft_txt = f"{craft_score:>3d}/100{delta_str}" if craft_score is not None else " --/100"
    eff_txt = f"{eff_score:>3d}/100" if eff_score is not None else " --/100"
    eff_meta_parts = [f"waste {waste_val}%", f"cache {cache_str}"]
    if tokens_saved > 0:
        eff_meta_parts.append(f"saved {_fmt_compact_tokens(tokens_saved)} tok")

    lines.append(f"  Craft Score  : {_style_score_value(craft_score, craft_txt, st)}")
    lines.append(
        f"  Efficiency   : {_style_score_value(eff_score, eff_txt, st)}  "
        + st.dim(f"({', '.join(eff_meta_parts)})")
    )

    # 5 Core Habits
    default_habits = [
        ("prompt_clarity", "Prompt Clarity"),
        ("plan_scope", "Plan & Scope"),
        ("testing_debug", "Testing & Debug"),
        ("security_quality", "Security & Quality"),
        ("token_context", "Token & Context"),
    ]
    cat_by_key: Dict[str, Dict[str, Any]] = {}
    raw_cats = coach.get("categories")
    if isinstance(raw_cats, list):
        for item in raw_cats:
            if isinstance(item, dict) and item.get("key"):
                cat_by_key[str(item["key"])] = item

    lines.append("")
    lines.append(st.bold("  5 Core Habits"))
    for key, fallback_label in default_habits:
        cat = cat_by_key.get(key) or {}
        label = _strip_control_chars(cat.get("label")) or fallback_label
        raw_sc = cat.get("score")
        sc: Optional[int] = int(round(float(raw_sc))) if isinstance(raw_sc, (int, float)) and not isinstance(raw_sc, bool) else None
        bar = _fmt_score_bar(sc, width=10, ascii_only=ascii_only)
        sc_txt = f"{sc:>3d}/100" if sc is not None else " --/100"
        lines.append(f"    {label:<18s} {_style_score_value(sc, bar, st)}  {_style_score_value(sc, sc_txt, st)}")

    # Project Mastery & Active Domains
    def _fmt_pct(val: Any) -> str:
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            return f"{int(round(float(val)))}%"
        return "--"

    assisted_txt = _fmt_pct(mastery.get("assisted_pct"))
    solo_txt = _fmt_pct(mastery.get("indep_pct"))
    surv_txt = _fmt_pct(mastery.get("survival_14d_pct"))
    raw_t2g = th.get("avg_turns_to_green")
    t2g_txt = f"{float(raw_t2g):.1f}" if isinstance(raw_t2g, (int, float)) and not isinstance(raw_t2g, bool) else "--"

    lines.append("")
    lines.append(st.bold("  Project Mastery"))
    lines.append(
        f"    AI-Assisted: {st.bold(f'{assisted_txt:<6s}')}  Verified Solo: {st.bold(f'{solo_txt:<6s}')}"
    )
    lines.append(
        f"    14d Survival: {st.bold(f'{surv_txt:<5s}')}  Turns to Green: {st.bold(t2g_txt)}"
    )

    domain_labels: List[str] = []
    for d in domains[:6]:
        if isinstance(d, dict):
            d_name = _strip_control_chars(d.get("name")) or _strip_control_chars(d.get("pack_id"))
            if not d_name:
                continue
            gaps = int(d.get("gap_count") or 0)
            domain_labels.append(f"{d_name} ({gaps} gap{'s' if gaps != 1 else ''})" if gaps > 0 else d_name)
    domains_txt = ", ".join(domain_labels) if domain_labels else "none yet"
    lines.append(f"    Active Domains: {domains_txt}")

    next_focus = coach.get("next_focus") if isinstance(coach.get("next_focus"), dict) else {}
    focus_txt = _strip_control_chars(next_focus.get("text"))
    if focus_txt:
        lines.append("")
        lines.append(f"  {st.cyan(arrow)} Next Focus: {focus_txt}")

    rendered = "\n".join(lines)
    return _ascii_safe_text(rendered) if ascii_only else rendered


def _cmd_score(args: argparse.Namespace, st: _Style) -> int:
    refresh_only = bool(getattr(args, "refresh_cache_only", False))
    home_dir = Path(args.home_dir).expanduser() if getattr(args, "home_dir", None) else None
    cfg = load_config()
    server_url = (args.server or "").strip().rstrip("/") if args.server else resolve_server_url(cfg)
    if not is_safe_endpoint(server_url):
        if refresh_only:
            return 2
        msg = f"refusing insecure remote HTTP URL '{server_url}'. Use https:// or http://127.0.0.1."
        if args.json:
            print(json.dumps({"ok": False, "error": msg, "server_url": server_url}, indent=2, sort_keys=True))
        else:
            print(st.red(f"error: {msg}"), file=sys.stderr)
        return 2

    token = resolve_token(cfg)
    parsed_srv = urlparse(server_url)
    just_provisioned = False
    if not token and parsed_srv.scheme == "https" and not _is_loopback_url(server_url):
        boot = ensure_anonymous_auth(server_url, cfg, install_method="cli", save=True)
        just_provisioned = bool(boot.get("status") == "provisioned")
        token = resolve_token(cfg)

    project_id = (args.project or "").strip() if args.project else ""
    if not project_id:
        target_dir = str(Path(args.project_dir or os.getcwd()).expanduser().resolve())
        git_root, _, _ = _git_scope(target_dir)
        proj = project_identity(target_dir)
        if git_root or is_project_enabled(proj["id"], cwd=target_dir, home_dir=home_dir):
            project_id = proj["id"]

    days = max(1, min(90, int(args.days or 14)))
    params: Dict[str, Any] = {"days": days}
    if project_id:
        params["project_id"] = project_id
    url = f"{server_url}/api/v3/me/mini?{urlencode(params)}"

    status, data, err = _http_get_json(url, timeout=6.0, token=token or None)
    if (
        status == 401
        and not just_provisioned
        and not _has_explicit_env_token()
        and parsed_srv.scheme == "https"
        and not _is_loopback_url(server_url)
    ):
        refreshed = ensure_anonymous_auth(
            server_url,
            cfg,
            install_method="cli",
            save=True,
            config_file=_config_path_for_home(home_dir),
            force_refresh=True,
        )
        new_tok = resolve_token(cfg)
        if refreshed.get("authenticated") and new_tok:
            status, data, err = _http_get_json(url, timeout=6.0, token=new_tok)
    if err is not None or not (200 <= status < 300) or not isinstance(data, dict):
        if refresh_only:
            return 1
        err_msg = err or f"HTTP {status}"
        if args.json:
            print(
                json.dumps(
                    {"ok": False, "status": status, "error": err_msg, "url": url},
                    indent=2,
                    sort_keys=True,
                )
            )
            return 1
        if status in (401, 403):
            print(
                st.red(f"error: authentication required for {server_url} ({err_msg}). Run `pq init` or `pq login`."),
                file=sys.stderr,
            )
        else:
            print(st.red(f"error: could not fetch scores from {server_url}: {err_msg}"), file=sys.stderr)
        return 1

    cache_pid = project_id
    if not cache_pid and isinstance(data.get("project"), dict):
        cache_pid = str(data["project"].get("id") or "").strip()
    if cache_pid:
        try:
            _save_score_cache(cache_pid, data, home_dir=home_dir)
        except Exception:
            pass

    if refresh_only:
        return 0

    if args.json:
        print(json.dumps(data, indent=2, sort_keys=True))
        return 0

    print(_format_score_report(data, st, ascii_only=_use_ascii_symbols()))
    return 0


# --------------------------------------------------------------------------------------
# PonyTail Interactive Split-Pane HUD (`pq watch`) & tmux Integration (`pq tmux`)
# --------------------------------------------------------------------------------------

_WATCH_MODES: Tuple[str, ...] = ("lite", "compact", "full")
_TMUX_MARKER_BEGIN = "# >>> promptyq-tmux >>>"
_TMUX_MARKER_END = "# <<< promptyq-tmux <<<"
_TMUX_SNIPPET = (
    "# PromptyQ live status bar (Claude Code, Codex CLI, Gemini CLI)\n"
    "set -g status-interval 5\n"
    "set -g status-right-length 100\n"
    "set -g status-right '#(pq statusline --plain)'"
)


def _copy_to_clipboard(text: str) -> Tuple[bool, str]:
    """Best-effort cross-platform OS clipboard copy using stdlib subprocess; never raises."""
    candidates: List[List[str]] = []
    if sys.platform == "darwin":
        candidates.append(["pbcopy"])
    elif os.name == "nt":
        candidates.append(["clip"])
    else:
        for cmd in (["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]):
            if shutil.which(cmd[0]):
                candidates.append(cmd)

    encoded = text.encode("utf-8")
    for cmd in candidates:
        if os.name != "nt" and not shutil.which(cmd[0]):
            continue
        try:
            proc = subprocess.run(
                cmd,
                input=encoded,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=2.0,
                check=False,
            )
            if proc.returncode == 0:
                return True, f"Copied '{text}' to clipboard"
        except Exception:
            continue
    return False, f"Clipboard unavailable — type {text} directly"


def _read_key_nonblocking(timeout_s: float) -> Optional[str]:
    """Read a single keypress without blocking beyond ``timeout_s`` (POSIX + Windows)."""
    deadline = time.monotonic() + max(0.0, float(timeout_s))
    if os.name == "nt":
        try:
            import msvcrt  # type: ignore[import-not-found]
        except Exception:
            time.sleep(max(0.0, float(timeout_s)))
            return None
        while True:
            if msvcrt.kbhit():
                ch = msvcrt.getwch()
                if ch in ("\x00", "\xe0") and msvcrt.kbhit():
                    _ = msvcrt.getwch()
                    return None
                return ch
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None
            time.sleep(min(0.05, remaining))

    try:
        fd = sys.stdin.fileno()
        ready, _, _ = select.select([fd], [], [], max(0.0, float(timeout_s)))
        if not ready:
            return None
        raw = os.read(fd, 1)
        if not raw:
            return None
        return raw.decode("utf-8", errors="ignore")
    except (OSError, ValueError, InterruptedError):
        return None


def _cache_to_mini_payload(
    cached: Dict[str, Any],
    *,
    project_id: str,
    project_name: str,
) -> Dict[str, Any]:
    """Convert compact local score cache into a mini-like payload for offline `pq watch` rendering."""
    cats_out: List[Dict[str, Any]] = []
    raw_cats = cached.get("categories")
    if isinstance(raw_cats, list):
        for item in raw_cats:
            if not isinstance(item, dict):
                continue
            label = _strip_control_chars(item.get("label"))
            low = label.lower()
            key = ""
            if "clarity" in low:
                key = "prompt_clarity"
            elif "plan" in low or "scope" in low:
                key = "plan_scope"
            elif "test" in low or "debug" in low:
                key = "testing_debug"
            elif "sec" in low or "quality" in low:
                key = "security_quality"
            elif "context" in low or "token" in low:
                key = "token_context"
            cats_out.append({"key": key, "label": label, "score": item.get("score")})

    status = str(cached.get("thread_status") or "").strip().lower()
    return {
        "project": {
            "id": project_id,
            "name": _strip_control_chars(cached.get("project_name")) or project_name,
            "agent": "local cache",
        },
        "coach_view": {
            "overall_score": cached.get("overall_score"),
            "efficiency_score": cached.get("efficiency_score"),
            "kv_cache_hit_pct": cached.get("kv_cache_hit_pct"),
            "waste_pct": cached.get("waste_pct"),
            "categories": cats_out,
            "thread_health": {
                "status": status or "clean",
                "context_polluted": status == "polluted",
                "avg_turns_to_green": cached.get("turns_to_green"),
            },
        },
        "mastery": cached.get("mastery") if isinstance(cached.get("mastery"), dict) else {},
        "active_domains": [],
    }


def _fetch_watch_snapshot(
    *,
    project_id: str,
    project_name: str,
    server_url: Optional[str],
    home_dir: Optional[Path],
    days: int = 14,
    timeout: float = 3.0,
) -> Tuple[Dict[str, Any], str, Optional[str]]:
    """Fetch live score payload for `pq watch`, falling back seamlessly to local cache."""
    cfg_file = _config_path_for_home(home_dir)
    cfg = load_config(path=cfg_file)
    srv = (server_url or "").strip().rstrip("/") if server_url else _configured_server_url(cfg)
    err_note: Optional[str] = None

    if srv and is_safe_endpoint(srv):
        token = resolve_token(cfg)
        params: Dict[str, Any] = {"days": max(1, min(90, int(days)))}
        if project_id:
            params["project_id"] = project_id
        url = f"{srv}/api/v3/me/mini?{urlencode(params)}"
        status, data, err = _http_get_json(url, timeout=timeout, token=token or None)
        parsed_srv = urlparse(srv)
        if (
            status == 401
            and not _has_explicit_env_token()
            and parsed_srv.scheme == "https"
            and not _is_loopback_url(srv)
        ):
            refreshed = ensure_anonymous_auth(
                srv,
                cfg,
                install_method="cli",
                save=True,
                config_file=cfg_file,
                force_refresh=True,
            )
            new_tok = resolve_token(cfg)
            if refreshed.get("authenticated") and new_tok:
                status, data, err = _http_get_json(url, timeout=timeout, token=new_tok)
        if err is None and (200 <= status < 300) and isinstance(data, dict):
            cache_pid = project_id
            if not cache_pid and isinstance(data.get("project"), dict):
                cache_pid = str(data["project"].get("id") or "").strip()
            if cache_pid:
                try:
                    _save_score_cache(cache_pid, data, home_dir=home_dir)
                except Exception:
                    pass
            return data, "live", None
        err_note = err or f"HTTP {status}"
    elif srv:
        err_note = f"insecure URL '{srv}'"

    cached = _load_score_cache(project_id, home_dir=home_dir) if project_id else None
    if isinstance(cached, dict):
        return _cache_to_mini_payload(cached, project_id=project_id, project_name=project_name), "cache", err_note

    empty_payload: Dict[str, Any] = {
        "project": {"id": project_id, "name": project_name or "No active project", "agent": "waiting"},
        "coach_view": {"categories": [], "thread_health": {"status": "clean"}},
        "mastery": {},
        "active_domains": [],
    }
    return empty_payload, "empty", err_note


def _clip_visible(text: str, max_width: int) -> str:
    """Clip plain or ANSI-colored text to ``max_width`` visible columns cleanly."""
    if max_width <= 0:
        return ""
    if _visible_len(text) <= max_width:
        return text
    out: List[str] = []
    vis = 0
    i = 0
    n = len(text)
    has_ansi = False
    while i < n and vis < max_width:
        if text[i] == "\x1b":
            m = _ANSI_ESCAPE_RE.match(text, i)
            if m:
                out.append(m.group(0))
                has_ansi = True
                i = m.end()
                continue
        out.append(text[i])
        vis += 1
        i += 1
    result = "".join(out)
    if has_ansi and not result.endswith("\033[0m"):
        result += "\033[0m"
    return result


def _render_watch_frame(
    data: Dict[str, Any],
    *,
    mode: str = "compact",
    width: int = 84,
    color: bool = True,
    ascii_only: bool = False,
    toast: str = "",
    source: str = "live",
    updated_label: str = "",
) -> str:
    """Render a sleek PonyTail-style Nordic-blue ANSI box for `pq watch`."""
    norm_mode = mode if mode in _WATCH_MODES else "compact"
    box_w = max(56, min(int(width or 84), 108))
    inner_w = box_w - 4  # "│ " + content + " │"
    st = _Style(color=color)

    tl, tr, bl, br = ("+", "+", "+", "+") if ascii_only else ("╭", "╮", "╰", "╯")
    hl, vl = ("-", "|") if ascii_only else ("─", "│")
    ml, mr = ("+", "+") if ascii_only else ("├", "┤")
    dot = " - " if ascii_only else " · "
    pipe = " | " if ascii_only else " │ "
    live_dot = "*" if ascii_only else "●"

    def _border(txt: str) -> str:
        return st.blue(txt)

    def _box_line(content: str) -> str:
        clipped = _clip_visible(content, inner_w)
        pad = max(0, inner_w - _visible_len(clipped))
        return f"{_border(vl)} {clipped}{' ' * pad} {_border(vl)}"

    def _rule_line(title: str = "", left_corner: str = ml, right_corner: str = mr) -> str:
        if not title:
            return _border(f"{left_corner}{hl * (box_w - 2)}{right_corner}")
        title_clipped = _clip_visible(title, max(10, box_w - 6))
        t_len = _visible_len(title_clipped)
        rem = max(0, (box_w - 2) - t_len - 3)
        return f"{_border(left_corner + hl)} {title_clipped} {_border((hl * rem) + right_corner)}"

    proj_obj = data.get("project") if isinstance(data.get("project"), dict) else {}
    proj_name = _strip_control_chars(proj_obj.get("name")) or _strip_control_chars(proj_obj.get("id")) or "project"
    coach = data.get("coach_view") if isinstance(data.get("coach_view"), dict) else {}
    tokens_obj = data.get("tokens") if isinstance(data.get("tokens"), dict) else {}
    mastery = data.get("mastery") if isinstance(data.get("mastery"), dict) else {}
    domains = data.get("active_domains") if isinstance(data.get("active_domains"), list) else []
    th = coach.get("thread_health") if isinstance(coach.get("thread_health"), dict) else {}

    craft = _opt_score_int(coach.get("overall_score"))
    eff = _opt_score_int(coach.get("efficiency_score"))
    waste = _opt_score_int(coach.get("waste_pct"))
    raw_cache = coach.get("kv_cache_hit_pct")
    if raw_cache is None:
        raw_cache = tokens_obj.get("kv_cache_hit_pct")
    cache_pct = _opt_score_int(raw_cache)
    raw_delta = coach.get("overall_delta")
    delta_txt = ""
    if isinstance(raw_delta, (int, float)) and not isinstance(raw_delta, bool) and int(round(raw_delta)) != 0:
        d_int = int(round(raw_delta))
        delta_txt = f" ({'+' if d_int > 0 else ''}{d_int})"

    th_status = str(th.get("status") or "").strip().lower()
    is_polluted = th_status == "polluted" or bool(th.get("context_polluted"))
    is_drifting = (not is_polluted) and th_status in ("drifting", "watch")

    def _paint(val: Optional[int], txt: str) -> str:
        if val is None:
            return st.dim(txt)
        if val >= 80:
            return st.sage(txt)
        if val >= 65:
            return st.blue(txt)
        return st.rose(txt) if val < 50 else st.yellow(txt)

    if is_polluted:
        health_badge = st.rose("[!] polluted (/compact)" if ascii_only else "⚠ polluted (/compact)")
    elif is_drifting:
        health_badge = st.yellow("[!] drifting" if ascii_only else "⚠ drifting")
    else:
        health_badge = st.sage("ok clean" if ascii_only else "✓ clean")

    def _pill(key_num: str, label: str) -> str:
        txt = f"[{key_num}] {label}"
        return st.bold(st.blue(txt)) if norm_mode == label else st.dim(txt)

    pills = f"{_pill('1', 'lite')}  {_pill('2', 'compact')}  {_pill('3', 'full')}"
    actions = st.dim("[r] refresh  [c] copy /compact  [q] quit")

    src_badge = (
        st.sage(f"{live_dot} live")
        if source == "live"
        else (st.yellow(f"{live_dot} cached") if source == "cache" else st.dim(f"{live_dot} waiting"))
    )
    ts_part = f"  {st.dim(updated_label)}" if updated_label else ""
    header_title = f"{st.bold(st.blue('PromptyQ'))}{dot}{st.bold(proj_name)}  {src_badge}{ts_part}"

    lines: List[str] = [
        _rule_line(header_title, left_corner=tl, right_corner=tr),
        _box_line(f"{pills}  {pipe.strip()}  {actions}"),
    ]

    if is_polluted:
        alert_txt = _strip_control_chars(th.get("alert")) or "Context polluted — compact or start fresh."
        warn_sym = "[!]" if ascii_only else "⚠"
        lines.append(_rule_line())
        lines.append(_box_line(st.rose(f"{warn_sym} CONTEXT POLLUTED: {alert_txt} (press [c] for /compact)")))

    lines.append(_rule_line())

    craft_txt = f"{craft}/100{delta_txt}" if craft is not None else "--/100"
    eff_txt = f"{eff}/100" if eff is not None else "--/100"
    cache_txt = f"{cache_pct}%" if cache_pct is not None else "--%"
    waste_txt = f"{waste}%" if waste is not None else "--%"

    def _pct_str(val: Any) -> str:
        n = _opt_score_int(val)
        return f"{n}%" if n is not None else "--"

    assisted_txt = _pct_str(mastery.get("assisted_pct"))
    solo_txt = _pct_str(mastery.get("indep_pct"))
    surv_txt = _pct_str(mastery.get("survival_14d_pct"))
    t2g_val = _opt_score_float(th.get("avg_turns_to_green"))
    t2g_txt = f"{t2g_val:.1f}t" if t2g_val is not None else "--"

    if norm_mode == "lite":
        lines.append(
            _box_line(
                f"Craft {_paint(craft, craft_txt)}"
                f"{pipe}Eff {_paint(eff, eff_txt)} (Cache {cache_txt}, Waste {waste_txt})"
                f"{pipe}Solo {st.bold(solo_txt)}"
                f"{pipe}{health_badge}"
            )
        )
    elif norm_mode == "compact":
        lines.append(
            _box_line(
                f"Craft {_paint(craft, craft_txt)}"
                f"{pipe}Eff {_paint(eff, eff_txt)} (Waste {waste_txt}{dot}Cache {cache_txt})"
                f"{pipe}{health_badge}"
            )
        )
        hs = _extract_habit_scores({"categories": coach.get("categories") or []})
        lines.append(
            _box_line(
                f"{st.dim('Habits ')} "
                f"Clarity {hs['clarity']}{dot}Plan {hs['plan']}{dot}"
                f"Test {hs['test']}{dot}Sec {hs['sec']}{dot}Context {hs['context']}"
            )
        )
        lines.append(
            _box_line(
                f"{st.dim('Mastery')} "
                f"Assisted {st.bold(assisted_txt)}{dot}Solo {st.bold(solo_txt)}{dot}"
                f"14d Surv {st.bold(surv_txt)}{dot}{st.bold(t2g_txt)} green"
            )
        )
        dom_names: List[str] = []
        for d in domains[:5]:
            if isinstance(d, dict):
                dn = _strip_control_chars(d.get("name")) or _strip_control_chars(d.get("pack_id"))
                if dn:
                    gaps = int(d.get("gap_count") or 0)
                    dom_names.append(f"{dn} ({gaps}g)" if gaps > 0 else dn)
        if dom_names:
            lines.append(_box_line(f"{st.dim('Domains')} {', '.join(dom_names)}"))
    else:
        # full mode
        tokens_saved = int(coach.get("tokens_saved") or tokens_obj.get("pq_run_tokens_saved") or 0)
        saved_part = f"{dot}Saved {_fmt_compact_tokens(tokens_saved)}" if tokens_saved > 0 else ""
        lines.append(
            _box_line(
                f"Craft {_paint(craft, craft_txt)}"
                f"{pipe}Eff {_paint(eff, eff_txt)} (Waste {waste_txt}{dot}Cache {cache_txt}{saved_part})"
                f"{pipe}{health_badge}"
            )
        )
        lines.append(_rule_line())

        default_habits = [
            ("prompt_clarity", "Prompt Clarity"),
            ("plan_scope", "Plan & Scope"),
            ("testing_debug", "Testing & Debug"),
            ("security_quality", "Security & Quality"),
            ("token_context", "Token & Context"),
        ]
        cat_by_key: Dict[str, Dict[str, Any]] = {}
        raw_cats = coach.get("categories")
        if isinstance(raw_cats, list):
            for item in raw_cats:
                if isinstance(item, dict) and item.get("key"):
                    cat_by_key[str(item["key"])] = item

        lines.append(_box_line(st.bold("5 Core Habits")))
        for key, fallback_label in default_habits:
            cat = cat_by_key.get(key) or {}
            label = _strip_control_chars(cat.get("label")) or fallback_label
            sc = _opt_score_int(cat.get("score"))
            bar = _fmt_score_bar(sc, width=10, ascii_only=ascii_only)
            sc_txt = f"{sc:>3d}/100" if sc is not None else " --/100"
            lines.append(_box_line(f"  {label:<18s} {_paint(sc, bar)}  {_paint(sc, sc_txt)}"))

        lines.append(_rule_line())
        lines.append(
            _box_line(
                f"{st.bold('Project Mastery')}{pipe}"
                f"AI-Assisted {st.bold(assisted_txt)}{dot}Verified Solo {st.bold(solo_txt)}"
            )
        )
        lines.append(
            _box_line(
                f"{' ' * 15}{pipe}"
                f"14d Survival {st.bold(surv_txt)}{dot}Turns to Green {st.bold(t2g_txt)}"
            )
        )

        dom_labels: List[str] = []
        for d in domains[:6]:
            if isinstance(d, dict):
                dn = _strip_control_chars(d.get("name")) or _strip_control_chars(d.get("pack_id"))
                if dn:
                    gaps = int(d.get("gap_count") or 0)
                    dom_labels.append(f"{dn} ({gaps} gap{'s' if gaps != 1 else ''})" if gaps > 0 else dn)
        lines.append(_box_line(f"{st.dim('Active Domains:')} {', '.join(dom_labels) if dom_labels else 'none yet'}"))

        next_focus = coach.get("next_focus") if isinstance(coach.get("next_focus"), dict) else {}
        focus_txt = _strip_control_chars(next_focus.get("text"))
        if focus_txt:
            arrow = "->" if ascii_only else "→"
            lines.append(_box_line(f"{st.blue(arrow)} Next Focus: {focus_txt}"))

    if toast:
        lines.append(_rule_line())
        lines.append(_box_line(st.sage(_strip_control_chars(toast))))

    lines.append(_rule_line("", left_corner=bl, right_corner=br))
    rendered = "\n".join(lines)
    return _ascii_safe_text(rendered) if ascii_only else rendered


def _cmd_watch(args: argparse.Namespace, _st: _Style) -> int:
    home_dir = Path(args.home_dir).expanduser() if getattr(args, "home_dir", None) else None
    saved_mode = get_saved_statusline_mode(home_dir=home_dir)
    mode = (getattr(args, "mode", None) or (saved_mode if saved_mode in _WATCH_MODES else "compact")).strip().lower()
    if mode not in _WATCH_MODES:
        mode = "compact"

    interval = max(1.0, float(getattr(args, "interval", 4.0) or 4.0))
    days = max(1, min(90, int(getattr(args, "days", 14) or 14)))
    once = bool(getattr(args, "once", False))
    plain = bool(getattr(args, "plain", False))
    use_color = (not plain) and (not bool(os.environ.get("NO_COLOR"))) and (once or sys.stdout.isatty())
    ascii_only = _use_ascii_symbols()

    project_id = (getattr(args, "project", None) or "").strip()
    target_dir = str(Path(getattr(args, "project_dir", None) or os.getcwd()).expanduser().resolve())
    proj = resolve_project_fast(target_dir, home_dir=home_dir)
    project_name = _strip_control_chars(proj.get("name")) or project_id or "project"
    if not project_id:
        git_root, _, _ = _git_scope(target_dir)
        if git_root or is_project_enabled(proj["id"], cwd=target_dir, home_dir=home_dir):
            project_id = proj["id"]
        else:
            active = get_active_project(home_dir)
            if isinstance(active, dict) and active.get("id"):
                project_id = str(active["id"])
                project_name = _strip_control_chars(active.get("name")) or project_name

    server_url = (getattr(args, "server", None) or "").strip().rstrip("/") or None
    if server_url and not is_safe_endpoint(server_url):
        print(f"error: refusing insecure remote HTTP URL '{server_url}'. Use https:// or http://127.0.0.1.", file=sys.stderr)
        return 2

    def _term_width() -> int:
        try:
            return shutil.get_terminal_size((84, 24)).columns
        except OSError:
            return 84

    data, source, err_note = _fetch_watch_snapshot(
        project_id=project_id,
        project_name=project_name,
        server_url=server_url,
        home_dir=home_dir,
        days=days,
    )
    updated_label = datetime.now().strftime("%H:%M:%S")
    toast = f"Offline fallback ({err_note})" if (source != "live" and err_note) else ""

    if once:
        print(
            _render_watch_frame(
                data,
                mode=mode,
                width=_term_width(),
                color=(not plain) and (not bool(os.environ.get("NO_COLOR"))) and sys.stdout.isatty(),
                ascii_only=ascii_only,
                toast=toast,
                source=source,
                updated_label=updated_label,
            )
        )
        return 0

    interactive_tty = sys.stdin.isatty() and sys.stdout.isatty()
    old_term_attrs: Any = None
    termios_mod: Any = None
    stdin_fd: Optional[int] = None

    try:
        if interactive_tty:
            if os.name != "nt":
                import termios
                import tty

                termios_mod = termios
                stdin_fd = sys.stdin.fileno()
                old_term_attrs = termios.tcgetattr(stdin_fd)
                tty.setcbreak(stdin_fd)
            sys.stdout.write("\033[?25l")
            sys.stdout.flush()

        last_fetch = time.monotonic()
        needs_redraw = True
        toast_expires = time.monotonic() + 3.0 if toast else 0.0

        while True:
            now = time.monotonic()
            if toast and toast_expires > 0 and now >= toast_expires:
                toast = ""
                toast_expires = 0.0
                needs_redraw = True

            if now - last_fetch >= interval:
                data, source, err_note = _fetch_watch_snapshot(
                    project_id=project_id,
                    project_name=project_name,
                    server_url=server_url,
                    home_dir=home_dir,
                    days=days,
                )
                updated_label = datetime.now().strftime("%H:%M:%S")
                last_fetch = time.monotonic()
                needs_redraw = True

            if needs_redraw:
                frame = _render_watch_frame(
                    data,
                    mode=mode,
                    width=_term_width(),
                    color=use_color,
                    ascii_only=ascii_only,
                    toast=toast,
                    source=source,
                    updated_label=updated_label,
                )
                if interactive_tty:
                    sys.stdout.write("\033[2J\033[H" + frame + "\n")
                else:
                    sys.stdout.write(frame + "\n")
                sys.stdout.flush()
                needs_redraw = False

            wait_slice = min(0.2, max(0.05, interval - (time.monotonic() - last_fetch)))
            if not interactive_tty:
                time.sleep(wait_slice)
                continue

            key = _read_key_nonblocking(wait_slice)
            if not key:
                continue
            low_key = key.lower()
            if low_key == "q" or key == "\x03":
                break
            elif key == "1":
                mode = "lite"
                try:
                    set_saved_statusline_mode("lite", home_dir=home_dir)
                except OSError:
                    pass
                toast = "Switched to lite mode"
                toast_expires = time.monotonic() + 2.0
                needs_redraw = True
            elif key == "2":
                mode = "compact"
                try:
                    set_saved_statusline_mode("compact", home_dir=home_dir)
                except OSError:
                    pass
                toast = "Switched to compact mode"
                toast_expires = time.monotonic() + 2.0
                needs_redraw = True
            elif key == "3":
                mode = "full"
                try:
                    set_saved_statusline_mode("full", home_dir=home_dir)
                except OSError:
                    pass
                toast = "Switched to full mode"
                toast_expires = time.monotonic() + 2.0
                needs_redraw = True
            elif low_key == "r":
                data, source, err_note = _fetch_watch_snapshot(
                    project_id=project_id,
                    project_name=project_name,
                    server_url=server_url,
                    home_dir=home_dir,
                    days=days,
                )
                updated_label = datetime.now().strftime("%H:%M:%S")
                last_fetch = time.monotonic()
                toast = "Refreshed from server" if source == "live" else f"Refresh failed ({err_note or 'offline'})"
                toast_expires = time.monotonic() + 2.5
                needs_redraw = True
            elif low_key == "c":
                _ok, msg = _copy_to_clipboard("/compact")
                toast = msg
                toast_expires = time.monotonic() + 3.0
                needs_redraw = True
    except KeyboardInterrupt:
        pass
    finally:
        if old_term_attrs is not None and termios_mod is not None and stdin_fd is not None:
            try:
                termios_mod.tcsetattr(stdin_fd, termios_mod.TCSADRAIN, old_term_attrs)
            except Exception:
                pass
        if interactive_tty:
            try:
                sys.stdout.write("\033[?25h\n")
                sys.stdout.flush()
            except Exception:
                pass
    return 0


def _tmux_conf_path(home_dir: Optional[Path] = None) -> Path:
    base = Path(home_dir).expanduser() if home_dir is not None else Path.home()
    return base / ".tmux.conf"


def _cmd_tmux(args: argparse.Namespace, st: _Style) -> int:
    home_dir = Path(args.home_dir).expanduser() if getattr(args, "home_dir", None) else None
    conf_path = _tmux_conf_path(home_dir)
    managed_block = f"{_TMUX_MARKER_BEGIN}\n{_TMUX_SNIPPET}\n{_TMUX_MARKER_END}\n"

    if getattr(args, "install", False):
        existing = conf_path.read_text(encoding="utf-8", errors="replace") if conf_path.is_file() else ""
        if _TMUX_MARKER_BEGIN in existing and _TMUX_MARKER_END in existing:
            pattern = re.compile(
                re.escape(_TMUX_MARKER_BEGIN) + r"[\s\S]*?" + re.escape(_TMUX_MARKER_END) + r"\n?"
            )
            updated = pattern.sub(managed_block, existing)
            status = "unchanged" if updated == existing else "updated"
        else:
            sep = "\n" if existing and not existing.endswith("\n") else ""
            updated = existing + sep + ("\n" if existing else "") + managed_block
            status = "installed"
        if status != "unchanged":
            conf_path.parent.mkdir(parents=True, exist_ok=True)
            conf_path.write_text(updated, encoding="utf-8")
        payload = {
            "action": "install",
            "status": status,
            "path": str(conf_path),
            "snippet": _TMUX_SNIPPET,
        }
        if args.json:
            print(json.dumps(payload, indent=2, sort_keys=True))
            return 0
        print(f"{st.green('✓')} PromptyQ tmux bar {status} in {conf_path}")
        print(f"  Reload tmux: {st.bold('tmux source-file ~/.tmux.conf')}")
        return 0

    if getattr(args, "uninstall", False):
        if not conf_path.is_file():
            payload = {"action": "uninstall", "status": "not_found", "path": str(conf_path), "removed": False}
            if args.json:
                print(json.dumps(payload, indent=2, sort_keys=True))
                return 0
            print(f"{st.dim('No ~/.tmux.conf found at')} {conf_path}")
            return 0
        existing = conf_path.read_text(encoding="utf-8", errors="replace")
        if _TMUX_MARKER_BEGIN not in existing:
            payload = {"action": "uninstall", "status": "not_installed", "path": str(conf_path), "removed": False}
            if args.json:
                print(json.dumps(payload, indent=2, sort_keys=True))
                return 0
            print(f"{st.dim('No PromptyQ block found in')} {conf_path}")
            return 0
        pattern = re.compile(
            r"\n?" + re.escape(_TMUX_MARKER_BEGIN) + r"[\s\S]*?" + re.escape(_TMUX_MARKER_END) + r"\n?"
        )
        cleaned = pattern.sub("\n", existing).lstrip("\n")
        conf_path.write_text(cleaned, encoding="utf-8")
        payload = {"action": "uninstall", "status": "removed", "path": str(conf_path), "removed": True}
        if args.json:
            print(json.dumps(payload, indent=2, sort_keys=True))
            return 0
        print(f"{st.green('✓')} Removed PromptyQ tmux block from {conf_path}")
        return 0

    payload = {
        "action": "snippet",
        "path": str(conf_path),
        "snippet": _TMUX_SNIPPET,
        "install_command": "pq tmux --install",
        "reload_command": "tmux source-file ~/.tmux.conf",
    }
    if args.json:
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0

    print(st.bold(st.cyan("PromptyQ tmux Live Bar (Claude Code · Codex CLI · Gemini CLI)")))
    print(st.dim("Add this snippet to ~/.tmux.conf:"))
    print("")
    print(_TMUX_SNIPPET)
    print("")
    print(f"Tip: run {st.bold('pq tmux --install')} to append automatically, then {st.bold('tmux source-file ~/.tmux.conf')}.")
    return 0


def _cmd_agents(args: argparse.Namespace, st: _Style) -> int:
    home_dir = Path(args.home_dir).expanduser().resolve() if args.home_dir else None
    agents = detect_agents(days=int(args.days), home_dir=home_dir)
    if args.json:
        print(json.dumps({"agents": agents}, indent=2, sort_keys=True))
        return 0
    print(st.bold("Detected Coding Agents"))
    for a in agents:
        mark = st.green("●") if a["detected"] else st.dim("○")
        cnt = f"{a['session_count']} session(s)" if a["session_count"] else "no recent sessions"
        print(f"  {mark} {st.bold(a['label']):22s} ({a['id']:11s})  {cnt:18s}  {st.dim(a['plugin_ui'])}")
    return 0


def _cmd_sessions(args: argparse.Namespace, st: _Style) -> int:
    home_dir = Path(args.home_dir).expanduser().resolve() if args.home_dir else None
    catalog = discover_sessions(
        agent=args.agent,
        days=int(args.days),
        limit=int(args.limit),
        home_dir=home_dir,
    )
    if args.json:
        if args.include_agents:
            print(json.dumps(catalog, indent=2, sort_keys=True))
        else:
            print(json.dumps({"sessions": catalog["sessions"], "total_sessions": catalog["total_sessions"]}, indent=2, sort_keys=True))
        return 0
    sessions = catalog["sessions"]
    if not sessions:
        print(st.dim("No local agent sessions found in the selected window."))
        return 0
    print(st.bold(f"Local Agent Sessions ({len(sessions)} of {catalog['total_sessions']})"))
    for s in sessions:
        badge = st.cyan(f"[{s['agent_label']}]")
        proj_tag = st.yellow(s["project_name"]) if s["is_scratch"] else st.green(s["project_name"])
        eval_mark = st.green("✓") if s.get("evaluated") else st.dim("·")
        print(
            f"  {eval_mark} {badge} {proj_tag} ({s['prompt_count']}p) {st.dim(str(s['updated_at'])[:16])}\n"
            f"      {s['title']}  {st.dim(s['session_id'])}"
        )
    return 0


def _cmd_evaluate_session(args: argparse.Namespace, st: _Style) -> int:
    home_dir = Path(args.home_dir).expanduser().resolve() if args.home_dir else None
    raw_label = getattr(args, "label", None)
    clean_label: Optional[str] = None
    if raw_label is not None:
        clean_label = sanitize_host_label(raw_label)
        if raw_label.strip() and not clean_label:
            print(st.red("error: --label must be 1-32 characters of [a-zA-Z0-9._-]"), file=sys.stderr)
            return 2
    res = evaluate_session_local(
        agent=str(args.agent or ""),
        session_id=str(args.session_id or ""),
        source_path=args.source,
        allow_custom_source=bool(args.source),
        flush=not bool(args.no_flush),
        server_url=args.server,
        home_dir=home_dir,
        host_label=clean_label,
    )
    if args.json:
        print(json.dumps(res, indent=2, sort_keys=True))
        return 0 if res.get("ok") else 1
    if not res.get("ok"):
        print(st.red(f"error: {res.get('error', 'failed to evaluate session')}"), file=sys.stderr)
        return 1
    sent = int((res.get("flush") or {}).get("sent") or 0)
    print(
        f"{st.green('✓')} Evaluated [{res['agent_label']}] {st.bold(res['title'])}\n"
        f"  Project : {res['project_name']} ({res['project_id']})\n"
        f"  Session : {res['session_id']} ({res['prompts_count']} prompts, {sent} events uploaded)"
    )
    return 0


def _cmd_link(args: argparse.Namespace, st: _Style) -> int:
    home_dir = Path(args.home_dir).expanduser().resolve() if getattr(args, "home_dir", None) else None
    cfg_file = _config_path_for_home(home_dir)
    cfg = load_config(cfg_file) if cfg_file is not None else load_config()
    server_url = (args.server or "").strip().rstrip("/") if args.server else resolve_server_url(cfg)
    if not is_safe_endpoint(server_url):
        print(
            st.red(f"error: refusing insecure remote HTTP URL '{server_url}'. Use https:// or http://127.0.0.1."),
            file=sys.stderr,
        )
        return 2

    if getattr(args, "export", False):
        if not resolve_token(cfg):
            ensure_anonymous_auth(
                server_url,
                cfg,
                install_method="cli",
                config_file=cfg_file,
                verify_existing=False,
            )
        tok = resolve_token(cfg)
        if not tok:
            print(
                st.red("error: no PromptyQ bearer token found to export. Run `pq init` or `pq login` first."),
                file=sys.stderr,
            )
            return 1
        bundle: Dict[str, Any] = {
            "server_url": server_url,
            "token": tok,
        }
        if cfg.get("device_id"):
            bundle["device_id"] = str(cfg["device_id"])
        if cfg.get("user_id"):
            bundle["user_id"] = str(cfg["user_id"])
        print(json.dumps(bundle, separators=(",", ":"), sort_keys=True))
        return 0

    raw_label = getattr(args, "label", None)
    clean_label: Optional[str] = None
    if raw_label is not None:
        clean_label = sanitize_host_label(raw_label)
        if raw_label.strip() and not clean_label:
            print(st.red("error: --label must be 1-32 characters of [a-zA-Z0-9._-]"), file=sys.stderr)
            return 2

    if getattr(args, "from_stdin", False) or getattr(args, "token_stdin", False):
        raw_in = sys.stdin.read().strip()
        if not raw_in:
            print(st.red("error: empty stdin. Pipe `pq link --export` or a bearer token into stdin."), file=sys.stderr)
            return 2
        in_token = ""
        in_server = server_url
        in_device_id = ""
        in_user_id = ""
        if raw_in.startswith("{"):
            try:
                parsed = json.loads(raw_in)
            except json.JSONDecodeError:
                print(st.red("error: invalid JSON bundle on stdin."), file=sys.stderr)
                return 2
            if not isinstance(parsed, dict):
                print(st.red("error: stdin JSON bundle must be an object."), file=sys.stderr)
                return 2
            raw_tok_val = parsed.get("token") if "token" in parsed else parsed.get("api_token")
            if not isinstance(raw_tok_val, str):
                print(st.red("error: stdin bundle token must be a string."), file=sys.stderr)
                return 2
            in_token = raw_tok_val.strip()
            if not args.server and isinstance(parsed.get("server_url"), str) and parsed.get("server_url").strip():
                in_server = parsed["server_url"].strip().rstrip("/")
            if isinstance(parsed.get("device_id"), str):
                in_device_id = parsed["device_id"].strip()
            if isinstance(parsed.get("user_id"), str):
                in_user_id = parsed["user_id"].strip()
        else:
            in_token = raw_in

        if not in_token:
            print(st.red("error: stdin bundle did not contain a bearer token."), file=sys.stderr)
            return 2
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in in_token):
            print(st.red("error: bearer token contains invalid control characters or newlines."), file=sys.stderr)
            return 2
        if not is_safe_endpoint(in_server):
            print(
                st.red(f"error: refusing insecure remote HTTP URL '{in_server}'. Use https:// or http://127.0.0.1."),
                file=sys.stderr,
            )
            return 2

        verified = False
        if not getattr(args, "offline", False):
            v_status, v_data, v_err = _http_get_json(f"{in_server}/me", timeout=8.0, token=in_token)
            if v_err is not None or not (200 <= v_status < 300):
                reason = v_err or f"HTTP {v_status}"
                print(
                    st.red(f"error: could not verify token against {in_server}/me ({reason}). Pass --offline to skip verification."),
                    file=sys.stderr,
                )
                return 1
            verified = True
            if isinstance(v_data, dict):
                uobj = v_data.get("user") if isinstance(v_data.get("user"), dict) else v_data
                if isinstance(uobj, dict) and uobj.get("id"):
                    in_user_id = str(uobj["id"])

        cfg["server_url"] = in_server
        cfg["token"] = in_token
        cfg["api_token"] = in_token
        if in_device_id:
            cfg["device_id"] = in_device_id
        else:
            cfg.pop("device_id", None)
        if in_user_id:
            cfg["user_id"] = in_user_id
        else:
            cfg.pop("user_id", None)
        if getattr(args, "clear_label", False):
            cfg.pop("host_label", None)
        elif clean_label:
            cfg["host_label"] = clean_label
        saved_path = save_config(cfg, path=cfg_file)
        try:
            TailerOffsetDB(default_offsets_db_path(home_dir) if home_dir else None).sync_server_url(in_server)
        except Exception:
            pass

        payload = {
            "ok": True,
            "action": "linked",
            "server_url": in_server,
            "user_id": cfg.get("user_id"),
            "host_label": cfg.get("host_label"),
            "token_preview": _mask_token(in_token),
            "verified": verified,
            "config_path": str(saved_path),
        }
        if args.json:
            print(json.dumps(payload, indent=2, sort_keys=True))
            return 0
        lbl_str = f" as [{cfg['host_label']}]" if cfg.get("host_label") else ""
        print(f"{st.green('✓')} Linked this machine{lbl_str} to {st.cyan(in_server)} ({_mask_token(in_token)})")
        if cfg.get("user_id"):
            print(f"  Identity : {cfg['user_id']}")
        print(f"  Next step: {st.bold('pq sync')} (or {st.bold('pq sync --watch')})")
        return 0

    if getattr(args, "clear_label", False) or clean_label is not None:
        if getattr(args, "clear_label", False) or not clean_label:
            cfg.pop("host_label", None)
        else:
            cfg["host_label"] = clean_label
        saved_path = save_config(cfg, path=cfg_file)
        payload = {
            "ok": True,
            "action": "label_updated",
            "host_label": cfg.get("host_label"),
            "config_path": str(saved_path),
        }
        if args.json:
            print(json.dumps(payload, indent=2, sort_keys=True))
            return 0
        if cfg.get("host_label"):
            print(f"{st.green('✓')} Set host label to {st.bold(cfg['host_label'])}")
        else:
            print(f"{st.green('✓')} Cleared host label")
        return 0

    tok = resolve_token(cfg)
    payload = {
        "ok": True,
        "action": "status",
        "server_url": server_url,
        "authenticated": bool(tok),
        "token_preview": _mask_token(tok) if tok else None,
        "user_id": cfg.get("user_id"),
        "host_label": cfg.get("host_label"),
        "pair_command": "pq link --export | ssh <vps> '~/.local/bin/pq link --from-stdin --label vps'",
    }
    if args.json:
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0
    print(f"{st.bold('PromptyQ Multi-Machine Link')}")
    print(f"  Server     : {st.cyan(server_url)}")
    print(f"  Token      : {_mask_token(tok) if tok else st.dim('(not provisioned)')}")
    if cfg.get("user_id"):
        print(f"  Identity   : {cfg['user_id']}")
    if cfg.get("host_label"):
        print(f"  Host label : {cfg['host_label']}")
    print("  Link a VPS : pq link --export | ssh <vps> '~/.local/bin/pq link --from-stdin --label vps'")
    return 0


def _cmd_sync(args: argparse.Namespace, st: _Style) -> int:
    home_dir = Path(args.home_dir).expanduser().resolve() if getattr(args, "home_dir", None) else None
    raw_label = getattr(args, "label", None)
    clean_label: Optional[str] = None
    if raw_label is not None:
        clean_label = sanitize_host_label(raw_label)
        if raw_label.strip() and not clean_label:
            print(st.red("error: --label must be 1-32 characters of [a-zA-Z0-9._-]"), file=sys.stderr)
            return 2
    cfg_file = _config_path_for_home(home_dir)
    cfg = load_config(cfg_file) if cfg_file is not None else load_config()
    server_url = (args.server or "").strip().rstrip("/") if getattr(args, "server", None) else None
    eff_server = server_url or resolve_server_url(cfg)
    if not getattr(args, "no_flush", False) and eff_server and not is_safe_endpoint(eff_server):
        print(
            st.red(f"error: refusing insecure remote HTTP URL '{eff_server}'. Use https:// or http://127.0.0.1."),
            file=sys.stderr,
        )
        return 2

    def _run_once() -> Dict[str, Any]:
        return sync_recent_sessions(
            agent=getattr(args, "agent", None) or None,
            days=int(getattr(args, "days", 14) or 14),
            limit=int(getattr(args, "limit", 20) or 20),
            project=getattr(args, "project", None) or None,
            force=bool(getattr(args, "force", False)),
            flush=not bool(getattr(args, "no_flush", False)),
            server_url=server_url,
            home_dir=home_dir,
            host_label=clean_label,
        )

    if getattr(args, "watch", False):
        interval = max(5.0, float(getattr(args, "interval", 30.0) or 30.0))
        if not args.json:
            print(f"{st.cyan('→')} Watching local sessions every {int(interval)}s (Ctrl-C to stop)…")
        try:
            while True:
                res = _run_once()
                if args.json:
                    print(json.dumps(res, sort_keys=True), flush=True)
                elif res.get("synced", 0) > 0 or not res.get("ok"):
                    sent = int((res.get("flush") or {}).get("sent") or 0)
                    tag = f" [{res['host_label']}]" if res.get("host_label") else ""
                    if res.get("ok"):
                        print(
                            f"{st.green('✓')} Synced{tag} {res['synced']} session(s) "
                            f"({sent} events uploaded, {res['skipped']} unchanged)",
                            flush=True,
                        )
                    else:
                        err_msg = (res.get("flush") or {}).get("error") or res.get("error") or "sync incomplete"
                        print(st.yellow(f"! Sync warning: {err_msg}"), file=sys.stderr, flush=True)
                time.sleep(interval)
        except KeyboardInterrupt:
            return 0

    res = _run_once()
    if args.json:
        print(json.dumps(res, indent=2, sort_keys=True))
        return 0 if res.get("ok") else 1
    if not res.get("ok"):
        err_msg = (res.get("flush") or {}).get("error") or res.get("error") or "sync failed"
        print(st.red(f"error: {err_msg}"), file=sys.stderr)
        return 1
    sent = int((res.get("flush") or {}).get("sent") or 0)
    tag = f" [{res['host_label']}]" if res.get("host_label") else ""
    print(
        f"{st.green('✓')} Synced{tag} {res['synced']} session(s) "
        f"({res['skipped']} unchanged, {sent} events uploaded) → {st.cyan(res.get('server_url') or 'local')}"
    )
    for item in (res.get("sessions") or [])[:10]:
        print(f"  · [{item['agent']}] {item['project_name']} — {item['title']} ({item['events_queued']} events)")
    return 0


def _cmd_mini(args: argparse.Namespace, st: _Style) -> int:
    project_dir = Path(args.project_dir or os.getcwd()).expanduser().resolve()
    proj = project_identity(str(project_dir))
    base_url = (args.url or resolve_server_url()).strip().rstrip("/")
    if not is_safe_endpoint(base_url):
        print(
            st.red(f"error: refusing insecure remote HTTP URL '{base_url}'. Use https:// or http://localhost."),
            file=sys.stderr,
        )
        return 2

    q_parts = [
        f"project={quote(str(proj['id']), safe='')}",
        f"client_version={quote(__version__, safe='')}",
    ]
    session_arg = str(getattr(args, "session", "") or "").strip()
    if session_arg:
        q_parts.append(f"session={quote(session_arg, safe='')}")
    qs = "&".join(q_parts)
    mini_url = f"{base_url}/mini?{qs}"

    use_bridge = bool(getattr(args, "bridge", False))
    app_path = None if use_bridge else _find_macos_mini_app()
    if app_path is None and not args.no_open and not args.json and not _is_loopback_url(base_url):
        use_bridge = True

    launched = False
    target_kind = "macos_app" if app_path is not None else ("local_bridge" if use_bridge else "browser")

    if use_bridge and not args.no_open and not args.json:
        bridge_port = int(getattr(args, "port", 0) or 0)
        bridge = start_mini_bridge(base_url, port=bridge_port)
        bridge_url = f"{bridge.base_url}/mini?{qs}"
        launched, win_kind = open_side_panel_window(bridge_url)
        print(
            f"{st.green('✓')} PromptyQ Side Panel bridge running on {st.cyan(bridge_url)} ({win_kind})\n"
            f"  Upstream : {base_url}\n"
            f"  Press Ctrl+C to stop the local session bridge."
        )
        try:
            bridge.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            bridge.stop()
        return 0

    if not args.no_open:
        if app_path is not None:
            try:
                subprocess.Popen(["open", str(app_path), "--args", "--url", mini_url])
                launched = True
            except OSError:
                launched = False
        if not launched:
            target_kind = "browser"
            try:
                launched = bool(webbrowser.open(mini_url))
            except Exception:
                launched = False

    payload = {
        "action": "mini",
        "project": proj,
        "url": mini_url,
        "app_path": str(app_path) if app_path else None,
        "target": target_kind,
        "opened": launched,
    }
    if args.json:
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0
    if app_path is not None and launched:
        print(f"{st.green('✓')} Launched PromptyQ Mini.app for {st.bold(proj['name'])} ({mini_url})")
    elif args.no_open:
        print(f"{st.cyan('→')} Mini Sidebar URL: {mini_url}")
    else:
        print(f"{st.green('✓')} Opening Mini Sidebar for {st.bold(proj['name'])}: {mini_url}")
    return 0


def _cmd_update(args: argparse.Namespace, st: _Style) -> int:
    server_url = (args.server or "").strip().rstrip("/") if args.server else resolve_server_url()
    info = check_client_version(server_url)
    app_dir = Path(args.dir).expanduser().resolve() if args.dir else (promptyq_home() / "app")
    can_local_update = (app_dir / ".git").exists() and (app_dir / "install.sh").is_file()

    payload: Dict[str, Any] = {
        **info,
        "check_only": bool(args.check),
        "app_dir": str(app_dir),
        "can_local_update": can_local_update,
        "updated": False,
        "manual_command": INSTALL_ONELINER,
    }

    if not info["reachable"]:
        if args.json:
            print(json.dumps(payload, indent=2, sort_keys=True))
            return 1
        print(st.yellow(f"! Could not check updates at {info['url']}: {info['error']}"), file=sys.stderr)
        return 1

    if args.check or not info["update_available"]:
        if args.json:
            print(json.dumps(payload, indent=2, sort_keys=True))
            return 0
        if info["update_available"]:
            print(
                f"{st.yellow('!')} Update available: v{info['current_version']} -> "
                f"{st.bold('v' + str(info['latest_version']))}"
            )
            safe_notes = _strip_control_chars(info.get("release_notes") or "")
            if safe_notes:
                print(f"  Notes  : {safe_notes}")
            print(f"  Release: {_validated_release_url(info.get('release_url'))}")
            print(f"  Run    : {st.bold('pq update')}")
        else:
            latest_label = info["latest_version"] or info["current_version"]
            print(f"{st.green('✓')} PromptyQ thin client v{info['current_version']} is up to date (server: v{latest_label}).")
        return 0

    # Safe local update: ONLY runs hardcoded `git pull --ff-only` + `./install.sh --no-launch`
    # inside `~/.promptyq/app` (NEVER executes any command string provided by the server).
    if not can_local_update:
        if args.json:
            print(json.dumps(payload, indent=2, sort_keys=True))
            return 0
        print(
            f"{st.yellow('!')} Update available: v{info['current_version']} -> v{info['latest_version']}\n"
            f"  Local install checkout not found at {app_dir}.\n"
            f"  Run the official installer to upgrade:\n"
            f"    {INSTALL_ONELINER}"
        )
        return 0

    if not args.yes:
        if not sys.stdin.isatty():
            payload["error"] = "confirmation required (re-run with --yes)"
            if args.json:
                print(json.dumps(payload, indent=2, sort_keys=True))
            else:
                print(st.yellow("Re-run with `pq update --yes` to apply the update non-interactively."), file=sys.stderr)
            return 2
        ans = input(
            f"Update PromptyQ thin client v{info['current_version']} -> v{info['latest_version']} "
            f"in {app_dir}? [y/N]: "
        ).strip().lower()
        if ans not in {"y", "yes"}:
            if args.json:
                print(json.dumps(payload, indent=2, sort_keys=True))
            else:
                print("Update cancelled.")
            return 0

    pull = subprocess.run(
        ["git", "-C", str(app_dir), "pull", "--ff-only"],
        capture_output=True,
        text=True,
        check=False,
    )
    if pull.returncode != 0:
        payload["error"] = (pull.stderr or pull.stdout or "git pull --ff-only failed").strip()
        if args.json:
            print(json.dumps(payload, indent=2, sort_keys=True))
        else:
            print(st.red(f"error: git pull --ff-only failed: {payload['error']}"), file=sys.stderr)
        return 1

    install_cmd = ["bash", str(app_dir / "install.sh"), "--no-launch"]
    if server_url and is_safe_endpoint(server_url):
        install_cmd.extend(["--server", server_url])
    inst = subprocess.run(
        install_cmd,
        capture_output=True,
        text=True,
        check=False,
    )
    if inst.returncode != 0:
        payload["error"] = (inst.stderr or inst.stdout or "install.sh --no-launch failed").strip()
        if args.json:
            print(json.dumps(payload, indent=2, sort_keys=True))
        else:
            print(st.red(f"error: install.sh failed: {payload['error']}"), file=sys.stderr)
        return 1

    payload["updated"] = True
    if args.json:
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0
    print(f"{st.green('✓')} Updated PromptyQ thin client in {app_dir} to v{info['latest_version']}.")
    return 0


def _cmd_config(args: argparse.Namespace, st: _Style) -> int:
    cfg = load_config()
    action = args.config_action or "show"

    if action == "show":
        safe_cfg = dict(cfg)
        if not args.reveal:
            for secret_key in _SENSITIVE_CONFIG_KEYS:
                if secret_key in safe_cfg:
                    safe_cfg[secret_key] = _mask_token(str(safe_cfg[secret_key]))
        payload = {"path": str(config_path()), "mode": _file_mode_octal(config_path()), "config": safe_cfg}
        if args.json:
            print(json.dumps(payload, indent=2, sort_keys=True))
            return 0
        print(st.bold(f"PromptyQ Config ({payload['path']})"))
        if not safe_cfg:
            print(st.dim("  (empty — using defaults)"))
            return 0
        for k, v in sorted(safe_cfg.items()):
            print(f"  {k}: {v}")
        return 0

    if action == "get":
        if not args.key:
            print(st.red("error: `pq config get` requires a key"), file=sys.stderr)
            return 2
        val = cfg.get(args.key)
        if args.key in _SENSITIVE_CONFIG_KEYS and isinstance(val, str) and not args.reveal:
            val = _mask_token(val)
        if args.json:
            print(json.dumps({"key": args.key, "value": val}, indent=2, sort_keys=True))
            return 0
        if val is None:
            return 1
        print(val)
        return 0

    if action == "set-url":
        if not args.key:
            print(st.red("error: `pq config set-url` requires <url>"), file=sys.stderr)
            return 2
        raw_url = args.key.strip().rstrip("/")
        if not is_safe_endpoint(raw_url):
            print(
                st.red(f"error: refusing insecure remote HTTP URL '{raw_url}'. Use https:// or http://127.0.0.1."),
                file=sys.stderr,
            )
            return 2
        cfg["server_url"] = raw_url
        saved = save_config(cfg)
        try:
            TailerOffsetDB().sync_server_url(raw_url)
        except Exception:
            pass
        if args.json:
            print(json.dumps({"action": "set", "key": "server_url", "value": raw_url, "path": str(saved)}, indent=2, sort_keys=True))
            return 0
        print(f"{st.green('✓')} Set server_url = {raw_url} ({saved})")
        return 0

    if action == "set":
        if not args.key or args.value is None:
            print(st.red("error: `pq config set` requires <key> <value>"), file=sys.stderr)
            return 2
        key = args.key.strip()
        raw_val: Any = args.value
        if key == "server_url":
            raw_val = raw_val.strip().rstrip("/")
            if not is_safe_endpoint(raw_val):
                print(
                    st.red(f"error: refusing insecure remote HTTP URL '{raw_val}'. Use https:// or http://127.0.0.1."),
                    file=sys.stderr,
                )
                return 2
        elif raw_val.lower() in {"true", "false"}:
            raw_val = raw_val.lower() == "true"
        cfg[key] = raw_val
        saved = save_config(cfg)
        if key == "server_url" and isinstance(raw_val, str):
            try:
                TailerOffsetDB().sync_server_url(raw_val)
            except Exception:
                pass
        display_val = _mask_token(str(raw_val)) if key in _SENSITIVE_CONFIG_KEYS else raw_val
        if args.json:
            print(json.dumps({"action": "set", "key": key, "value": display_val, "path": str(saved)}, indent=2, sort_keys=True))
            return 0
        print(f"{st.green('✓')} Set {key} = {display_val} ({saved})")
        return 0

    if action == "unset":
        if not args.key:
            print(st.red("error: `pq config unset` requires <key>"), file=sys.stderr)
            return 2
        existed = args.key in cfg
        cfg.pop(args.key, None)
        saved = save_config(cfg)
        if args.json:
            print(json.dumps({"action": "unset", "key": args.key, "removed": existed, "path": str(saved)}, indent=2, sort_keys=True))
            return 0
        print(f"{st.green('✓')} Removed {args.key} from {saved}" if existed else f"{st.dim('Key not present:')} {args.key}")
        return 0

    print(st.red(f"error: unknown config action '{action}'"), file=sys.stderr)
    return 2


def _cmd_telemetry(args: argparse.Namespace, st: _Style) -> int:
    cfg = load_config()
    action = (args.telemetry_action or "status").strip().lower()
    env_override = os.environ.get("PROMPTYQ_TELEMETRY")

    if action == "on":
        cfg["telemetry"] = True
        saved = save_config(cfg)
        effective = is_telemetry_enabled(cfg)
        payload = {
            "action": "on",
            "telemetry": True,
            "effective_enabled": effective,
            "env_override": env_override,
            "config_path": str(saved),
        }
        if args.json:
            print(json.dumps(payload, indent=2, sort_keys=True))
            return 0
        print(f"{st.green('✓')} Telemetry enabled in {saved}")
        if env_override is not None and not effective:
            print(st.yellow(f"  Note: PROMPTYQ_TELEMETRY={env_override} currently overrides this setting."))
        return 0

    if action == "off":
        cfg["telemetry"] = False
        saved = save_config(cfg)
        effective = is_telemetry_enabled(cfg)
        payload = {
            "action": "off",
            "telemetry": False,
            "effective_enabled": effective,
            "env_override": env_override,
            "config_path": str(saved),
        }
        if args.json:
            print(json.dumps(payload, indent=2, sort_keys=True))
            return 0
        print(f"{st.green('✓')} Telemetry disabled (GDPR opt-out saved in {saved})")
        return 0

    effective = is_telemetry_enabled(cfg)
    payload = {
        "action": "status",
        "telemetry": cfg.get("telemetry", True),
        "effective_enabled": effective,
        "env_override": env_override,
        "config_path": str(config_path()),
    }
    if args.json:
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0
    state_label = st.green("on") if effective else st.yellow("off")
    print(f"Telemetry: {state_label}")
    if env_override is not None:
        print(f"  PROMPTYQ_TELEMETRY={env_override}")
    print(f"  Config: {config_path()}")
    return 0


def _cmd_doctor(args: argparse.Namespace, st: _Style) -> int:
    home_dir = Path(args.home_dir).expanduser() if args.home_dir else None
    cfg_file = config_path()
    cfg = load_config()
    server_url = (args.server or "").strip().rstrip("/") if args.server else resolve_server_url(cfg)

    health = check_server_health(server_url)
    version_info = check_client_version(server_url)
    hooks = check_hooks_installed(home_dir=home_dir)
    skills = check_skills_installed(home_dir=home_dir)
    statusline = check_claude_statusline(home_dir=home_dir)
    spool = SpoolDB()
    cwd = os.getcwd()
    proj = project_identity(cwd)

    checks: List[Dict[str, Any]] = [
        {
            "name": "endpoint_security",
            "ok": is_safe_endpoint(server_url),
            "detail": server_url,
        },
        {
            "name": "server_health",
            "ok": bool(health["ok"]),
            "detail": f"HTTP {health['status']}" if health["ok"] else str(health.get("error") or "unreachable"),
        },
        {
            "name": "config_permissions",
            "ok": (not cfg_file.exists()) or _file_mode_octal(cfg_file) == "0o600",
            "detail": _file_mode_octal(cfg_file) or "not created yet",
        },
        {
            "name": "spool_db",
            "ok": spool.path.is_file(),
            "detail": f"{spool.pending_event_count()} pending ({_file_mode_octal(spool.path) or 'n/a'})",
        },
        {
            "name": "hooks",
            "ok": any(v["installed"] for v in hooks.values()),
            "detail": ", ".join(f"{a}:{'ok' if v['installed'] else 'missing'}" for a, v in hooks.items()),
        },
        {
            "name": "git_identity",
            "ok": bool(proj.get("id")),
            "detail": f"{proj.get('name')} ({proj.get('id')})",
        },
    ]

    payload = {
        "client_version": __version__,
        "server_url": server_url,
        "checks": checks,
        "health": health,
        "version_check": version_info,
        "hooks": hooks,
        "skills": skills,
        "statusline": statusline,
        "git_project": proj,
        "spool": {"path": str(spool.path), "pending_events": spool.pending_event_count()},
        "all_ok": all(c["ok"] for c in checks),
    }
    if args.json:
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0

    print(st.bold(st.cyan(f"PromptyQ Doctor (client v{__version__})")))
    for c in checks:
        icon = st.green("✓") if c["ok"] else st.yellow("!")
        print(f"  {icon} {c['name']:20s} {c['detail']}")
    return 0


# --------------------------------------------------------------------------------------
# Parser & Entrypoint
# --------------------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="pq",
        description="PromptyQ open-source thin client for Claude Code, Codex CLI, and Gemini CLI.",
    )
    parser.add_argument("--version", action="version", version=f"promptyq-client {__version__}")
    sub = parser.add_subparsers(dest="command")

    # pq init
    p_init = sub.add_parser("init", help="Install agent hooks, skills, statusline, and save server URL.")
    p_init.add_argument(
        "--server",
        default=None,
        help=f"PromptyQ server URL (default: {DEFAULT_HOSTED_SERVER_URL}).",
    )
    p_init.add_argument(
        "--local",
        action="store_true",
        help=f"Use local loopback server ({LOCAL_SERVER_URL}) instead of hosted default.",
    )
    p_init.add_argument("--agents", default="claude,codex,gemini", help="Comma-separated agents (claude,codex,gemini).")
    p_init.add_argument("--no-skills", action="store_true", help="Skip installing /pq slash commands/skills.")
    p_init.add_argument("--no-statusline", action="store_true", help="Skip installing Claude Code statusLine.")
    p_init.add_argument("--uninstall", action="store_true", help="Remove PromptyQ hooks, skills, and statusLine.")
    p_init.add_argument("--dry-run", action="store_true", help="Preview changes without writing files.")
    p_init.add_argument("--home-dir", default=None, help="Override home directory (primarily for tests).")
    p_init.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_init.set_defaults(handler=_cmd_init)

    # pq login
    p_login = sub.add_parser("login", help="Sign in via browser or save a bearer token in ~/.promptyq/config.json.")
    p_login.add_argument("--server", default=None, help="PromptyQ server URL (https://... or http://127.0.0.1:8765).")
    p_login.add_argument("--token", default=None, help="Bearer token to store in config.json (mode 0600).")
    p_login.add_argument("--token-stdin", action="store_true", help="Read bearer token from stdin.")
    p_login.add_argument("--no-open", action="store_true", help="Do not launch browser automatically.")
    p_login.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_login.set_defaults(handler=_cmd_login)

    # pq enable
    p_en = sub.add_parser("enable", help="Opt a repository into PromptyQ tracking (imports last 14 days by default).")
    p_en.add_argument("path", nargs="?", default=None, help="Repository path (default: current directory).")
    hist_grp = p_en.add_mutually_exclusive_group()
    hist_grp.add_argument(
        "--fresh",
        action="store_true",
        help="Bookmark existing transcripts at EOF to start from 0 today (skip 14-day auto-import).",
    )
    hist_grp.add_argument(
        "--import-history",
        action="store_true",
        help="Import ALL historical transcripts for this repository (instead of last 14 days).",
    )
    p_en.add_argument(
        "--async-backfill",
        action="store_true",
        help="Register project and reset offsets immediately without blocking on transcript backfill/flush.",
    )
    p_en.add_argument("--marker", action="store_true", help="Also write .promptyq/enabled marker inside the repo.")
    p_en.add_argument("--home-dir", default=None, help="Override home directory.")
    p_en.add_argument("--offsets-db", default=None, help="Override tailer offsets SQLite path.")
    p_en.add_argument("--claude-dir", default=None, help="Override Claude transcript root.")
    p_en.add_argument("--codex-dir", default=None, help="Override Codex transcript root.")
    p_en.add_argument("--gemini-dir", default=None, help="Override Gemini transcript root.")
    p_en.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_en.set_defaults(handler=_cmd_enable)

    # pq disable
    p_dis = sub.add_parser("disable", help="Pause PromptyQ tracking for a repository.")
    p_dis.add_argument("path", nargs="?", default=None, help="Repository path, project ID, or name.")
    p_dis.add_argument("--marker", action="store_true", help="Also write .promptyq/disabled marker inside the repo.")
    p_dis.add_argument("--home-dir", default=None, help="Override home directory.")
    p_dis.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_dis.set_defaults(handler=_cmd_disable)

    # pq projects
    p_proj = sub.add_parser("projects", help="List tracked and detected repositories.")
    p_proj.add_argument("--enabled-only", action="store_true", help="Only show enabled repositories.")
    p_proj.add_argument("--home-dir", default=None, help="Override home directory.")
    p_proj.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_proj.set_defaults(handler=_cmd_projects)

    # pq status
    p_st = sub.add_parser("status", help="Show client version, server health, hooks, spool depth, and tracked repos.")
    p_st.add_argument("--server", default=None, help="Override server URL.")
    p_st.add_argument("--home-dir", default=None, help="Override home directory.")
    p_st.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_st.set_defaults(handler=_cmd_status)

    # pq statusline
    p_sl = sub.add_parser("statusline", help="Print a fast (<10ms) local status line for Claude Code or tmux.")
    p_sl.add_argument("--project-dir", default=None, help="Project directory (default: current directory).")
    p_sl.add_argument(
        "--mode",
        default=None,
        choices=STATUSLINE_MODES,
        help="Override saved bar mode (off|lite|compact|full).",
    )
    p_sl.add_argument("--detail", action="store_true", help="Alias for --mode full (2-line structured PonyTail strip).")
    p_sl.add_argument("--plain", action="store_true", help="Disable ANSI color codes (recommended for tmux/scripts).")
    p_sl.add_argument("--ansi", action="store_true", help="Force subtle ANSI colors unless --plain or NO_COLOR is set.")
    p_sl.add_argument("--agent", default=None, help="Calling agent name (claude|antigravity|codex|gemini|grok).")
    p_sl.add_argument("--home-dir", default=None, help="Override home directory.")
    p_sl.set_defaults(handler=_cmd_statusline)

    # pq bar
    p_bar = sub.add_parser("bar", help="Show or configure the live status bar mode (off|lite|compact|full).")
    p_bar.add_argument(
        "bar_mode",
        nargs="?",
        default=None,
        choices=STATUSLINE_MODES,
        help="Bar mode to persist in ~/.promptyq/config.json (off|lite|compact|full).",
    )
    p_bar.add_argument("--project-dir", default=None, help="Project directory for preview (default: current directory).")
    p_bar.add_argument("--home-dir", default=None, help="Override home directory.")
    p_bar.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_bar.set_defaults(handler=_cmd_bar)

    # pq watch
    p_watch = sub.add_parser(
        "watch",
        help="Interactive cross-platform PonyTail split-pane HUD (Claude Code, Codex CLI, Gemini CLI).",
    )
    p_watch.add_argument(
        "--mode",
        default=None,
        choices=_WATCH_MODES,
        help="Initial HUD density (lite|compact|full; default: saved bar mode or compact).",
    )
    p_watch.add_argument("--interval", type=float, default=4.0, help="Refresh interval in seconds (default: 4).")
    p_watch.add_argument("--project", "-p", default=None, help="Project ID (default: current git repo or active project).")
    p_watch.add_argument("--project-dir", default=None, help="Project directory (default: current directory).")
    p_watch.add_argument("--days", type=int, default=14, help="Rolling evaluation window in days (1-90, default: 14).")
    p_watch.add_argument("--server", default=None, help="Override server URL.")
    p_watch.add_argument("--home-dir", default=None, help="Override home directory.")
    p_watch.add_argument("--once", action="store_true", help="Render a single frame and exit 0.")
    p_watch.add_argument("--plain", action="store_true", help="Disable ANSI color escape sequences.")
    p_watch.set_defaults(handler=_cmd_watch)

    # pq tmux
    p_tmux = sub.add_parser("tmux", help="Print or install the ~/.tmux.conf live PromptyQ status bar snippet.")
    tmux_grp = p_tmux.add_mutually_exclusive_group()
    tmux_grp.add_argument("--install", action="store_true", help="Idempotently append the managed PromptyQ block to ~/.tmux.conf.")
    tmux_grp.add_argument("--uninstall", action="store_true", help="Remove the managed PromptyQ block from ~/.tmux.conf.")
    p_tmux.add_argument("--home-dir", default=None, help="Override home directory.")
    p_tmux.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_tmux.set_defaults(handler=_cmd_tmux)

    # pq tail
    p_tail = sub.add_parser("tail", help="Tail local Claude Code, Codex CLI, and Gemini CLI transcripts.")
    mode_grp = p_tail.add_mutually_exclusive_group()
    mode_grp.add_argument("--once", action="store_true", help="Run a single tail sweep and exit (default).")
    mode_grp.add_argument("--watch", action="store_true", help="Continuously watch for new transcript events.")
    p_tail.add_argument("--flush", action="store_true", help="Flush spooled redacted events to server.")
    p_tail.add_argument("--agents", default=None, help="Comma-separated agents (claude,codex,gemini).")
    p_tail.add_argument("--interval", type=float, default=2.0, help="Polling interval in seconds for --watch.")
    p_tail.add_argument("--server", default=None, help="Override server URL.")
    p_tail.add_argument(
        "--max-age-days",
        type=int,
        default=None,
        help="Only ingest transcripts modified within the last N days (older files bookmarked at EOF).",
    )
    p_tail.add_argument("--all-projects", action="store_true", help="Include untracked projects.")
    p_tail.add_argument("--project-id", default=None, help="Filter to a single project ID.")
    p_tail.add_argument("--home-dir", default=None, help="Override home directory.")
    p_tail.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_tail.set_defaults(handler=_cmd_tail)

    # pq flush
    p_fl = sub.add_parser("flush", help="Flush spooled redacted events to the configured server.")
    p_fl.add_argument("--clear", action="store_true", help="Discard all pending local spool events.")
    p_fl.add_argument("--server", default=None, help="Override server URL.")
    p_fl.add_argument("--batch-size", type=int, default=200, help="Events per HTTP batch.")
    p_fl.add_argument(
        "--max-batches",
        type=int,
        default=0,
        help="Maximum batches per flush (0 = drain until spool is empty).",
    )
    p_fl.add_argument("--timeout", type=float, default=5.0, help="HTTP timeout in seconds.")
    p_fl.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_fl.set_defaults(handler=_cmd_flush)

    # pq run (also handled directly in main() to avoid argparse eating child flags)
    p_run = sub.add_parser("run", help="Run a command through the local pq-run error-preserving output distiller.")
    p_run.add_argument("cmd", nargs=argparse.REMAINDER, help="Command to execute (use `-- <cmd>`).")

    # pq hook
    p_hk = sub.add_parser("hook", help="Failsafe agent hook entrypoint (reads stdin JSON, exits 0).")
    p_hk.add_argument("positional_agent", nargs="?", default=None, choices=list(AGENT_HOOK_EVENTS.keys()))
    p_hk.add_argument("positional_event", nargs="?", default=None)
    p_hk.add_argument("--agent", default=None, choices=list(AGENT_HOOK_EVENTS.keys()))
    p_hk.add_argument("--event", default=None)
    p_hk.add_argument("--phase", default=None, choices=("pre", "post", "turn"))
    p_hk.set_defaults(handler=_cmd_hook)

    # pq score (terminal Craft, Efficiency & Mastery viewer for all OS)
    p_sc = sub.add_parser(
        "score",
        aliases=["scores"],
        help="Show Craft Score, Efficiency, 5 Core Habits, and Project Mastery in your terminal.",
    )
    p_sc.add_argument("--project", "-p", default=None, help="Project ID (default: current git repo or active project).")
    p_sc.add_argument("--project-dir", default=None, help="Directory to resolve git project identity from.")
    p_sc.add_argument("--days", type=int, default=14, help="Rolling evaluation window in days (1-90, default: 14).")
    p_sc.add_argument("--server", default=None, help="Override server URL.")
    p_sc.add_argument("--home-dir", default=None, help="Override home directory.")
    p_sc.add_argument(
        "--refresh-cache-only",
        action="store_true",
        help="Fetch scores and update local statusline cache silently without printing.",
    )
    p_sc.add_argument("--json", action="store_true", help="Emit raw /api/v3/me/mini JSON output.")
    p_sc.set_defaults(handler=_cmd_score)

    # pq agents
    p_ag = sub.add_parser("agents", help="Detect installed coding agents and recent session counts (macOS & Windows).")
    p_ag.add_argument("--days", type=int, default=90, help="Lookback window in days (default: 90).")
    p_ag.add_argument("--home-dir", default=None, help="Override home directory.")
    p_ag.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_ag.set_defaults(handler=_cmd_agents)

    # pq sessions
    p_sess = sub.add_parser("sessions", help="List recent local coding sessions grouped across all detected agents.")
    p_sess.add_argument("--agent", default=None, help="Filter by agent (claude|t3code|antigravity|codex|cursor|gemini|grok).")
    p_sess.add_argument("--days", type=int, default=90, help="Lookback window in days (default: 90).")
    p_sess.add_argument("--limit", type=int, default=80, help="Maximum sessions to return (default: 80).")
    p_sess.add_argument("--include-agents", action="store_true", help="Include detected agents summary in JSON output.")
    p_sess.add_argument("--home-dir", default=None, help="Override home directory.")
    p_sess.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_sess.set_defaults(handler=_cmd_sessions)

    # pq evaluate-session
    p_es = sub.add_parser("evaluate-session", help="Ingest, flush, and evaluate a specific local agent session.")
    p_es.add_argument("--agent", default="", help="Agent id (claude|t3code|antigravity|codex|cursor|gemini|grok).")
    p_es.add_argument("--session-id", required=True, help="Session ID to ingest and evaluate.")
    p_es.add_argument("--source", default=None, help="Optional explicit local transcript/database path.")
    p_es.add_argument("--server", default=None, help="Override server URL.")
    p_es.add_argument("--label", default=None, help="Optional machine/environment label (e.g. 'vps').")
    p_es.add_argument("--no-flush", action="store_true", help="Queue events locally without uploading immediately.")
    p_es.add_argument("--home-dir", default=None, help="Override home directory.")
    p_es.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_es.set_defaults(handler=_cmd_evaluate_session)

    # pq link
    p_link = sub.add_parser(
        "link",
        help="Link a VPS or second machine to your PromptyQ Side Panel identity over HTTPS.",
    )
    link_grp = p_link.add_mutually_exclusive_group()
    link_grp.add_argument("--export", action="store_true", help="Print a JSON link bundle to stdout for piping over SSH.")
    link_grp.add_argument("--from-stdin", action="store_true", help="Read a link bundle (or bearer token) from stdin.")
    link_grp.add_argument("--token-stdin", action="store_true", help="Alias for --from-stdin.")
    p_link.add_argument("--server", default=None, help="Override server URL (HTTPS or localhost only).")
    p_link.add_argument("--label", default=None, help="Short machine label shown in Side Panel (e.g. 'vps').")
    p_link.add_argument("--clear-label", action="store_true", help="Remove the saved host label.")
    p_link.add_argument("--offline", action="store_true", help="Skip /me token verification when linking.")
    p_link.add_argument("--home-dir", default=None, help="Override home directory.")
    p_link.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_link.set_defaults(handler=_cmd_link)

    # pq sync
    p_sync = sub.add_parser(
        "sync",
        help="Sync recent local coding sessions (T3 Code + diffs, Claude, Codex, etc.) to your PromptyQ server.",
    )
    p_sync.add_argument("--agent", default=None, help="Filter by agent (t3code|claude|codex|cursor|antigravity|gemini|grok).")
    p_sync.add_argument("--days", type=int, default=14, help="Lookback window in days (default: 14).")
    p_sync.add_argument("--limit", type=int, default=20, help="Maximum recent sessions to check (default: 20).")
    p_sync.add_argument("--project", default=None, help="Filter by project ID or project name.")
    p_sync.add_argument("--label", default=None, help="Optional host label override (e.g. 'vps').")
    p_sync.add_argument("--server", default=None, help="Override server URL.")
    p_sync.add_argument("--force", action="store_true", help="Re-upload sessions even if unchanged since last sync.")
    p_sync.add_argument("--no-flush", action="store_true", help="Queue locally without uploading immediately.")
    p_sync.add_argument("--watch", action="store_true", help="Continuously poll and sync new/updated sessions.")
    p_sync.add_argument("--interval", type=float, default=30.0, help="Polling interval in seconds for --watch (default: 30).")
    p_sync.add_argument("--home-dir", default=None, help="Override home directory.")
    p_sync.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_sync.set_defaults(handler=_cmd_sync)

    # pq mini
    p_mini = sub.add_parser("mini", help="Launch PromptyQ Side Panel (macOS app or cross-platform Windows/Linux bridge).")
    p_mini.add_argument("--url", default=None, help="Override server base URL.")
    p_mini.add_argument("--project-dir", default=None, help="Project directory (default: current directory).")
    p_mini.add_argument("--session", default=None, help="Optional session ID to open directly.")
    p_mini.add_argument("--bridge", action="store_true", help="Force local loopback companion bridge (auto on Windows/Linux).")
    p_mini.add_argument("--port", type=int, default=0, help="Loopback port for --bridge (default: ephemeral).")
    p_mini.add_argument("--no-open", action="store_true", help="Print Mini URL without opening app/browser.")
    p_mini.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_mini.set_defaults(handler=_cmd_mini)

    # pq update
    p_up = sub.add_parser("update", help="Check server client version and safely update local checkout.")
    p_up.add_argument("--check", action="store_true", help="Only check for updates without modifying files.")
    p_up.add_argument("--server", default=None, help="Override server URL.")
    p_up.add_argument("--yes", "-y", action="store_true", help="Apply local update without interactive prompt.")
    p_up.add_argument("--dir", default=None, help="Override local app directory (default: ~/.promptyq/app).")
    p_up.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_up.set_defaults(handler=_cmd_update)

    # pq config
    p_cfg = sub.add_parser("config", help="Read or write ~/.promptyq/config.json (mode 0600).")
    p_cfg.add_argument("config_action", nargs="?", default="show", choices=("show", "get", "set", "set-url", "unset"))
    p_cfg.add_argument("key", nargs="?", default=None)
    p_cfg.add_argument("value", nargs="?", default=None)
    p_cfg.add_argument("--reveal", action="store_true", help="Show unmasked token value.")
    p_cfg.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_cfg.set_defaults(handler=_cmd_config)

    # pq telemetry
    p_tel = sub.add_parser("telemetry", help="Show or toggle optional install/client telemetry (GDPR opt-out).")
    p_tel.add_argument("telemetry_action", nargs="?", default="status", choices=("on", "off", "status"))
    p_tel.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_tel.set_defaults(handler=_cmd_telemetry)

    # pq doctor
    p_doc = sub.add_parser("doctor", help="Run local diagnostics (hooks, server, spool, git identity).")
    p_doc.add_argument("--server", default=None, help="Override server URL.")
    p_doc.add_argument("--home-dir", default=None, help="Override home directory.")
    p_doc.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_doc.set_defaults(handler=_cmd_doctor)

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    raw = list(sys.argv[1:] if argv is None else argv)
    # Pass `pq run ...` straight to pq_run so child flags are never consumed by top-level argparse.
    if raw and raw[0] == "run":
        return pq_run_main(raw[1:])

    parser = build_parser()
    args = parser.parse_args(raw)
    handler = getattr(args, "handler", None)
    if handler is None:
        parser.print_help()
        return 0
    return int(handler(args, _make_style()))


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
