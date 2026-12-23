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
import stat
import subprocess
import sys
import time
import uuid
import webbrowser
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlparse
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


def ensure_anonymous_auth(
    server_url: str,
    cfg: Dict[str, Any],
    install_method: str = "cli",
    *,
    timeout: float = 4.0,
    save: bool = True,
    config_file: str | Path | None = None,
) -> Dict[str, Any]:
    """Mint a zero-signup anonymous device token for non-loopback HTTPS servers when no token exists.

    Respects GDPR opt-out (`PROMPTYQ_TELEMETRY=0` or `cfg['telemetry'] is False`) by omitting
    telemetry metadata fields (`install_method`, `client_version`, `os`) and sending `DNT: 1`
    when disabled. Never raises on network errors so `pq init` and first-launch bootstrap remain failsafe.
    """
    base = (server_url or "").strip().rstrip("/")
    parsed = urlparse(base)
    if parsed.scheme != "https" or not parsed.netloc or _is_loopback_url(base):
        return {"status": "skipped_local", "authenticated": bool(cfg.get("api_token") or cfg.get("token"))}

    existing_tok = str(cfg.get("api_token") or cfg.get("token") or "").strip()
    if existing_tok:
        return {
            "status": "existing",
            "authenticated": True,
            "device_id": cfg.get("device_id"),
        }

    device_id = str(cfg.get("device_id") or "").strip()
    if not device_id:
        device_id = uuid.uuid4().hex
        cfg["device_id"] = device_id

    telemetry_on = is_telemetry_enabled(cfg)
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
            if data.get("user_id") and not cfg.get("user_id"):
                cfg["user_id"] = str(data["user_id"])
            if save:
                save_config(cfg, path=config_file)
            return {
                "status": "provisioned",
                "authenticated": True,
                "device_id": device_id,
                "user_id": data.get("user_id"),
                "telemetry_sent": telemetry_on,
            }

    if save:
        save_config(cfg, path=config_file)
    return {
        "status": "offline_skipped",
        "authenticated": False,
        "device_id": device_id,
        "telemetry_sent": telemetry_on,
        "error": err or f"HTTP {status}",
    }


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

    raw_turns = th.get("avg_turns_to_green")
    if raw_turns is None:
        raw_turns = payload.get("turns_to_green")
    turns_to_green = _opt_score_float(raw_turns)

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
        "turns_to_green": turns_to_green,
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
    days: int = 7,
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
        try:
            odb_path = default_offsets_db_path(home_dir=home_dir) if home_dir is not None else None
            TailerOffsetDB(odb_path).sync_server_url(server_url)
        except Exception:
            pass
        anon_auth = ensure_anonymous_auth(server_url, cfg, install_method="cli", save=True)
        ensure_projects_registry(opt_in_only=True, home_dir=home_dir)

    hooks_res = install_hooks(agents, home_dir=home_dir, dry_run=bool(args.dry_run))
    skills_res = {} if args.no_skills else install_agent_skills(agents, home_dir=home_dir, dry_run=bool(args.dry_run))
    sl_res = (
        None
        if (args.no_statusline or "claude" not in agents)
        else install_claude_statusline(home_dir=home_dir, dry_run=bool(args.dry_run))
    )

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
    history_mode = "fresh" if fresh else ("all" if import_all else "7d")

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
        reset_files = odb.reset_project_offsets(entry["id"])
        try:
            res = tail_once(
                claude_dir=claude_dir,
                codex_dir=codex_dir,
                gemini_dir=gemini_dir,
                offset_db=odb,
                spool=bm_spool,
                flush=True,
                bookmark_only=False,
                max_age_days=None if import_all else 7,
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
            "run without --fresh for 7-day import or --import-history for all)"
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
            f"  History: imported last 7 days ({events_ingested} event(s) ingested, "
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


def _format_statusline_from_cache(
    proj_name: str,
    cached: Dict[str, Any],
    *,
    detail: bool = False,
    ascii_only: bool = False,
) -> str:
    name = _strip_control_chars(cached.get("project_name")) or proj_name
    craft = _opt_score_int(cached.get("overall_score"))
    eff = _opt_score_int(cached.get("efficiency_score"))
    cache_pct = _opt_score_int(cached.get("kv_cache_hit_pct"))
    turns = _opt_score_float(cached.get("turns_to_green"))
    status = str(cached.get("thread_status") or "").strip().lower()

    craft_txt = str(craft) if craft is not None else "--"
    eff_txt = str(eff) if eff is not None else "--"
    cache_txt = f"{cache_pct}%" if cache_pct is not None else "--%"

    if status == "polluted":
        health = "[!] polluted (/compact)" if ascii_only else "⚠ polluted (/compact)"
    elif status == "drifting":
        health = "[!] drifting" if ascii_only else "⚠ drifting"
    else:
        health = "ok clean" if ascii_only else "✓ clean"

    turns_suffix = ""
    if turns is not None:
        t_str = f"{turns:.1f}".rstrip("0").rstrip(".")
        turns_suffix = f" · {t_str}t"

    if not detail:
        line = f"PQ {name} · Craft {craft_txt} · Eff {eff_txt} · Cache {cache_txt} · {health}{turns_suffix}"
        return _ascii_safe_text(line) if ascii_only else line

    line1 = f"PQ {name} · Craft {craft_txt}/100 · Eff {eff_txt}/100 · Cache {cache_txt} · {health}{turns_suffix}"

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
            label_low = str(item.get("label") or "").strip().lower()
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

    mastery = cached.get("mastery") if isinstance(cached.get("mastery"), dict) else {}
    solo = _opt_score_int(mastery.get("indep_pct"))
    solo_txt = f"{solo}%" if solo is not None else "--%"

    line2 = (
        f"Habits: Clarity {habit_scores['clarity']} · Plan {habit_scores['plan']} · "
        f"Test {habit_scores['test']} · Sec {habit_scores['sec']} · "
        f"Context {habit_scores['context']} | Solo {solo_txt}"
    )
    rendered = f"{line1}\n{line2}"
    return _ascii_safe_text(rendered) if ascii_only else rendered


def _cmd_statusline(args: argparse.Namespace, _st: _Style) -> int:
    cwd = str(Path(args.project_dir or os.getcwd()).expanduser().resolve())
    home_dir = Path(args.home_dir).expanduser() if getattr(args, "home_dir", None) else None
    proj = resolve_project_fast(cwd, home_dir=home_dir)
    ascii_only = _use_ascii_symbols()
    safe_name = _strip_control_chars(proj.get("name")) or _strip_control_chars(proj.get("id")) or "project"
    enabled = is_project_enabled(proj["id"], cwd=cwd, home_dir=home_dir)
    if not enabled:
        paused_line = f"PQ {safe_name} [paused]"
        print(_ascii_safe_text(paused_line) if ascii_only else paused_line)
        return 0

    cached = _load_score_cache(proj["id"], home_dir=home_dir)
    _spawn_background_score_refresh(proj["id"], home_dir=home_dir)

    has_scores = isinstance(cached, dict) and any(
        cached.get(k) is not None for k in ("overall_score", "efficiency_score", "kv_cache_hit_pct")
    )
    if has_scores and cached is not None:
        print(
            _format_statusline_from_cache(
                safe_name,
                cached,
                detail=bool(getattr(args, "detail", False)),
                ascii_only=ascii_only,
            )
        )
        return 0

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
    if saved > 0:
        saved_str = f"{saved // 1000}k" if saved >= 1000 else str(saved)
        line = f"PQ {safe_name} · saved:{saved_str}" + (f" · spool:{pending}" if pending > 0 else "")
    elif pending > 0:
        line = f"PQ {safe_name} · ready (0 prompts) · spool:{pending}"
    else:
        line = f"PQ {safe_name} · ready (0 prompts)"
    print(_ascii_safe_text(line) if ascii_only else line)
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

    print(
        f"{st.green('✓')} Tailed {stats.files_scanned} file(s) "
        f"({stats.files_updated} updated, {stats.events_emitted} new events, "
        f"{stats.events_deduped} deduped, {stats.events_flushed} flushed)"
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
        flushed = flush_spool(
            spool,
            endpoint=server_url,
            timeout=float(args.timeout),
            batch_size=int(args.batch_size),
            max_batches=int(args.max_batches),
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
    window_days = int(coach.get("window_days") or 7)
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
    if not token and parsed_srv.scheme == "https" and not _is_loopback_url(server_url):
        ensure_anonymous_auth(server_url, cfg, install_method="cli", save=True)
        token = resolve_token(cfg)

    project_id = (args.project or "").strip() if args.project else ""
    if not project_id:
        target_dir = str(Path(args.project_dir or os.getcwd()).expanduser().resolve())
        git_root, _, _ = _git_scope(target_dir)
        proj = project_identity(target_dir)
        if git_root or is_project_enabled(proj["id"], cwd=target_dir, home_dir=home_dir):
            project_id = proj["id"]

    days = max(1, min(90, int(args.days or 7)))
    params: Dict[str, Any] = {"days": days}
    if project_id:
        params["project_id"] = project_id
    url = f"{server_url}/api/v3/me/mini?{urlencode(params)}"

    status, data, err = _http_get_json(url, timeout=6.0, token=token or None)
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

    mini_url = f"{base_url}/mini?project={proj['id']}"
    app_path = _find_macos_mini_app()
    launched = False
    target_kind = "macos_app" if app_path is not None else "browser"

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
    p_en = sub.add_parser("enable", help="Opt a repository into PromptyQ tracking (imports last 7 days by default).")
    p_en.add_argument("path", nargs="?", default=None, help="Repository path (default: current directory).")
    hist_grp = p_en.add_mutually_exclusive_group()
    hist_grp.add_argument(
        "--fresh",
        action="store_true",
        help="Bookmark existing transcripts at EOF to start from 0 today (skip 7-day auto-import).",
    )
    hist_grp.add_argument(
        "--import-history",
        action="store_true",
        help="Import ALL historical transcripts for this repository (instead of last 7 days).",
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
    p_sl = sub.add_parser("statusline", help="Print a fast (<10ms) local status line for Claude Code.")
    p_sl.add_argument("--project-dir", default=None, help="Project directory (default: current directory).")
    p_sl.add_argument("--detail", action="store_true", help="Show expanded 2-line view with 5 habits and solo mastery.")
    p_sl.add_argument("--home-dir", default=None, help="Override home directory.")
    p_sl.set_defaults(handler=_cmd_statusline)

    # pq tail
    p_tail = sub.add_parser("tail", help="Tail local Claude Code, Codex CLI, and Gemini CLI transcripts.")
    mode_grp = p_tail.add_mutually_exclusive_group()
    mode_grp.add_argument("--once", action="store_true", help="Run a single tail sweep and exit (default).")
    mode_grp.add_argument("--watch", action="store_true", help="Continuously watch for new transcript events.")
    p_tail.add_argument("--flush", action="store_true", help="Flush spooled redacted events to server.")
    p_tail.add_argument("--agents", default=None, help="Comma-separated agents (claude,codex,gemini).")
    p_tail.add_argument("--interval", type=float, default=2.0, help="Polling interval in seconds for --watch.")
    p_tail.add_argument("--server", default=None, help="Override server URL.")
    p_tail.add_argument("--all-projects", action="store_true", help="Include untracked projects.")
    p_tail.add_argument("--project-id", default=None, help="Filter to a single project ID.")
    p_tail.add_argument("--home-dir", default=None, help="Override home directory.")
    p_tail.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_tail.set_defaults(handler=_cmd_tail)

    # pq flush
    p_fl = sub.add_parser("flush", help="Flush spooled redacted events to the configured server.")
    p_fl.add_argument("--clear", action="store_true", help="Discard all pending local spool events.")
    p_fl.add_argument("--server", default=None, help="Override server URL.")
    p_fl.add_argument("--batch-size", type=int, default=100, help="Events per HTTP batch.")
    p_fl.add_argument("--max-batches", type=int, default=20, help="Maximum batches per flush.")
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
    p_sc.add_argument("--days", type=int, default=7, help="Rolling evaluation window in days (1-90, default: 7).")
    p_sc.add_argument("--server", default=None, help="Override server URL.")
    p_sc.add_argument("--home-dir", default=None, help="Override home directory.")
    p_sc.add_argument(
        "--refresh-cache-only",
        action="store_true",
        help="Fetch scores and update local statusline cache silently without printing.",
    )
    p_sc.add_argument("--json", action="store_true", help="Emit raw /api/v3/me/mini JSON output.")
    p_sc.set_defaults(handler=_cmd_score)

    # pq mini
    p_mini = sub.add_parser("mini", help="Launch PromptyQ Mini.app (macOS) or open <server_url>/mini in browser.")
    p_mini.add_argument("--url", default=None, help="Override server base URL.")
    p_mini.add_argument("--project-dir", default=None, help="Project directory (default: current directory).")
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
