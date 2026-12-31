"""Universal 3-agent hook shim (`pq hook` & `pq init`) for Claude Code, Codex CLI, and Gemini CLI.

Privacy & Safety Invariants:
- Typical execution <25ms; uses stdlib + lightweight local modules only.
- NEVER crashes the coding agent: all I/O and network operations are failsafe and exit 0
  (structured deny/rewrite/advice JSON is emitted per each harness specification).
- Zero-conversation wire contract: assistant replies, command/tool outputs, raw file edit
  bodies (`old_string`/`new_string`/`content`), editor selections, arbitrary command args,
  and raw source-code diff patches are stripped locally BEFORE spooling or upload.
- Client-side secret redaction and pixel-free image metadata extraction run BEFORE
  anything is written to ``~/.promptyq/spool.sqlite3`` or uploaded.
- Plain HTTP uploads are refused for remote hosts (HTTPS or localhost/127.0.0.1/::1 only).
"""
from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import re
import shutil
import sqlite3
import struct
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import Request, urlopen

from .git_snapshot import diff_payload, snapshot_tree
from .pq_projects import is_project_enabled, resolve_project_fast, touch_project_activity
from .pq_run import SpoolDB, _write_secure_bytes, default_spool_path, promptyq_home


DEFAULT_SERVER_URL = "http://127.0.0.1:8765"
DEFAULT_HOSTED_SERVER_URL = "https://v3.92-5-14-65.sslip.io"

CLAUDE_HOOK_EVENTS: Tuple[str, ...] = (
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "Stop",
    "SubagentStart",
    "SubagentStop",
    "PreCompact",
    "InstructionsLoaded",
    "PermissionRequest",
    "Notification",
    "SessionStart",
    "SessionEnd",
)

CODEX_HOOK_EVENTS: Tuple[str, ...] = (
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "Stop",
    "SessionStart",
    "SessionEnd",
    "PermissionRequest",
)

GEMINI_HOOK_EVENTS: Tuple[str, ...] = (
    "BeforeAgent",
    "BeforeModel",
    "BeforeTool",
    "AfterTool",
    "AfterAgent",
    "PreCompress",
    "Notification",
    "SessionStart",
    "SessionEnd",
)

CURSOR_HOOK_EVENTS: Tuple[str, ...] = (
    "beforeSubmitPrompt",
    "beforeToolUse",
    "stop",
    "sessionEnd",
)

GROK_HOOK_EVENTS: Tuple[str, ...] = (
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "Stop",
    "SubagentStop",
    "SessionEnd",
)

AGENT_HOOK_EVENTS: Dict[str, Tuple[str, ...]] = {
    "claude": CLAUDE_HOOK_EVENTS,
    "codex": CODEX_HOOK_EVENTS,
    "gemini": GEMINI_HOOK_EVENTS,
    "cursor": CURSOR_HOOK_EVENTS,
    "grok": GROK_HOOK_EVENTS,
}

_MATCHER_EVENTS = {"PreToolUse", "PostToolUse", "PermissionRequest", "BeforeTool", "AfterTool"}

_PROVIDER_BY_AGENT = {
    "claude": "claude_code",
    "codex": "openai_codex",
    "gemini": "google_gemini",
    "cursor": "cursor_ide",
    "grok": "xai_grok",
    "t3code": "t3_code",
    "antigravity": "google_antigravity",
}

_MEMORY_FILENAMES = ("CLAUDE.md", "AGENTS.md", "GEMINI.md", ".claude/CLAUDE.md")
MEMORY_BLOAT_LINE_LIMIT = 200

_DISTILLABLE_CMD_RE = re.compile(
    r"^\s*(?:"
    r"pytest"
    r"|python(?:3(?:\.\d+)?)?\s+-m\s+pytest"
    r"|(?:npx|pnpm|yarn|bunx)?\s*(?:vitest|jest|tsc|eslint)"
    r"|cargo\s+(?:test|build|check|clippy)"
    r"|go\s+test"
    r"|ruff"
    r")(?:\s|$)"
)
_SHELL_META_RE = re.compile(r"(?:[|;&<>`\n]|\$\()")

_AT_FILE_REF_RE = re.compile(
    r"(?:^|[\s(\[\"'`])@([A-Za-z0-9_./~-]+\.[A-Za-z0-9_-]+(?::\d+(?:-\d+)?)?)"
)
_SLASH_CMD_RE = re.compile(r"^\s*/([a-zA-Z][a-zA-Z0-9:_-]{0,40})\b")
_DOLLAR_SKILL_RE = re.compile(r"(?:^|\s)\$([a-zA-Z][a-zA-Z0-9_-]{1,50})\b")
_DATA_URI_IMAGE_RE = re.compile(r"data:(image/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]{16,})")

_SHELL_TOOLS = {"bash", "shell", "exec_command", "run_shell_command", "shell_command", "terminal"}


# --------------------------------------------------------------------------------------
# Logging & Local Config (`~/.promptyq/config.json`, mode 0600)
# --------------------------------------------------------------------------------------

def _logger() -> logging.Logger:
    logger = logging.getLogger("promptyq_client.pq_hooks")
    if logger.handlers:
        return logger
    try:
        log_path = promptyq_home() / "pq-hooks.log"
        handler: logging.Handler = logging.FileHandler(log_path, encoding="utf-8")
    except OSError:
        handler = logging.NullHandler()
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    logger.addHandler(handler)
    logger.setLevel(logging.WARNING)
    return logger


def config_path() -> Path:
    configured = os.environ.get("PROMPTYQ_CONFIG_PATH") or os.environ.get("PQ_CONFIG_PATH")
    if configured:
        return Path(configured).expanduser()
    return promptyq_home() / "config.json"


def load_config(path: str | Path | None = None) -> Dict[str, Any]:
    p = Path(path).expanduser() if path else config_path()
    if not p.is_file():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_config(data: Dict[str, Any], path: str | Path | None = None) -> Path:
    p = Path(path).expanduser() if path else config_path()
    _write_secure_bytes(p, (json.dumps(data, indent=2, sort_keys=True) + "\n").encode("utf-8"))
    return p


def _is_loopback_url(url: str) -> bool:
    """Return True if ``url`` uses http(s) and targets a loopback host."""
    try:
        parsed = urlparse(url)
    except Exception:
        return False
    host = (parsed.hostname or "").strip().lower()
    return parsed.scheme in {"http", "https"} and host in {"127.0.0.1", "localhost", "::1"}


def is_safe_endpoint(endpoint: str) -> bool:
    """Allow HTTPS anywhere, or plain HTTP strictly on localhost/127.0.0.1/::1."""
    parsed = urlparse(endpoint)
    if parsed.scheme == "https" and bool(parsed.netloc):
        return True
    if parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1", "::1"}:
        return True
    return False


def resolve_server_url(cfg: Optional[Dict[str, Any]] = None) -> str:
    env_url = os.environ.get("PROMPTYQ_SERVER_URL") or os.environ.get("PROMPTIQ_BACKEND_URL")
    if env_url:
        return env_url.strip()
    conf = cfg if cfg is not None else load_config()
    url = str(conf.get("server_url") or "").strip()
    return url or DEFAULT_SERVER_URL


def resolve_batch_endpoint(server_url: str | None = None) -> str:
    base = (server_url or resolve_server_url()).strip()
    if base.rstrip("/").endswith("/events/batch"):
        return base
    return base.rstrip("/") + "/events/batch"


def resolve_token(cfg: Optional[Dict[str, Any]] = None) -> Optional[str]:
    env_tok = os.environ.get("PROMPTYQ_ACCESS_TOKEN") or os.environ.get("PROMPTIQ_ACCESS_TOKEN")
    if env_tok:
        return env_tok.strip()
    conf = cfg if cfg is not None else load_config()
    tok = str(conf.get("api_token") or conf.get("token") or "").strip()
    return tok or None


def resolve_user_id(cfg: Optional[Dict[str, Any]] = None) -> str:
    env_uid = os.environ.get("PROMPTYQ_USER_ID") or os.environ.get("PROMPTIQ_USER_ID")
    if env_uid:
        return env_uid.strip()
    conf = cfg if cfg is not None else load_config()
    uid = str(conf.get("user_id") or "").strip()
    return uid or os.environ.get("USER") or os.environ.get("USERNAME") or "local-user"


# --------------------------------------------------------------------------------------
# Privacy-Preserving Image Header Inspection (NEVER stores or uploads pixel data!)
# --------------------------------------------------------------------------------------

def _infer_image_intent_hint(
    *,
    name_hint: str = "",
    context_text: str = "",
    width: Optional[int] = None,
    height: Optional[int] = None,
) -> str:
    combined = f"{name_hint} {context_text}".lower()
    if any(k in combined for k in ("error", "traceback", "exception", "crash", "bug", "fail", "stack")):
        return "error_screenshot"
    if any(k in combined for k in ("terminal", "console", "stdout", "cli", "shell", "log")):
        return "terminal_capture"
    if any(k in combined for k in ("diagram", "arch", "flow", "chart", "schema", "erd", "graph")):
        return "diagram"
    if any(k in combined for k in ("figma", "mockup", "wireframe", "design", "layout", "css", "button", "ui")):
        return "ui_mockup"
    if width and height and width >= 800 and height >= 400:
        return "ui_screenshot"
    return "attachment"


def parse_image_header_bytes(
    header: bytes,
    *,
    total_bytes: int,
    mime_hint: str = "",
    name_hint: str = "",
    context_text: str = "",
) -> Dict[str, Any]:
    """Extract ``{mime, bytes, width, height, intent_hint}`` from header bytes ONLY (no pixels)."""
    mime = (mime_hint or "").strip().lower()
    width: Optional[int] = None
    height: Optional[int] = None

    if len(header) >= 24 and header[:8] == b"\x89PNG\r\n\x1a\n":
        mime = "image/png"
        width, height = struct.unpack(">II", header[16:24])
    elif len(header) >= 10 and header[:6] in (b"GIF87a", b"GIF89a"):
        mime = "image/gif"
        width, height = struct.unpack("<HH", header[6:10])
    elif len(header) >= 26 and header[:2] == b"BM":
        mime = "image/bmp"
        w, h = struct.unpack("<ii", header[18:26])
        width, height = abs(w), abs(h)
    elif len(header) >= 16 and header[:4] == b"RIFF" and header[8:12] == b"WEBP":
        mime = "image/webp"
        chunk = header[12:16]
        if chunk == b"VP8 " and len(header) >= 30:
            w_raw, h_raw = struct.unpack("<HH", header[26:30])
            width, height = w_raw & 0x3FFF, h_raw & 0x3FFF
        elif chunk == b"VP8L" and len(header) >= 25:
            bits = struct.unpack("<I", header[21:25])[0]
            width = (bits & 0x3FFF) + 1
            height = ((bits >> 14) & 0x3FFF) + 1
        elif chunk == b"VP8X" and len(header) >= 30:
            width = 1 + int.from_bytes(header[24:27], "little")
            height = 1 + int.from_bytes(header[27:30], "little")
    elif len(header) >= 2 and header[:2] == b"\xff\xd8":
        mime = "image/jpeg"
        # Parse JPEG SOF marker within the provided header slice only (never decodes pixels).
        pos = 2
        n = len(header)
        while pos + 4 < n:
            if header[pos] != 0xFF:
                pos += 1
                continue
            while pos < n and header[pos] == 0xFF:
                pos += 1
            if pos >= n:
                break
            marker = header[pos]
            pos += 1
            if marker in (0xD8, 0xD9, 0x01) or (0xD0 <= marker <= 0xD7):
                continue
            if pos + 2 > n:
                break
            seg_len = struct.unpack(">H", header[pos:pos + 2])[0]
            if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF) and pos + 7 <= n:
                height, width = struct.unpack(">HH", header[pos + 3:pos + 7])
                break
            if seg_len < 2:
                break
            pos += seg_len
    elif b"<svg" in header[:256].lower():
        mime = "image/svg+xml"
        text = header[:512].decode("utf-8", errors="ignore")
        mw = re.search(r'\bwidth\s*=\s*["\'](\d+)', text)
        mh = re.search(r'\bheight\s*=\s*["\'](\d+)', text)
        if mw and mh:
            width, height = int(mw.group(1)), int(mh.group(1))
        else:
            mv = re.search(r'\bviewBox\s*=\s*["\']\s*[\d.-]+\s+[\d.-]+\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)', text)
            if mv:
                width, height = int(float(mv.group(1))), int(float(mv.group(2)))

    if not mime:
        ext = Path(name_hint).suffix.lower() if name_hint else ""
        mime = {
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".gif": "image/gif",
            ".webp": "image/webp",
            ".bmp": "image/bmp",
            ".svg": "image/svg+xml",
        }.get(ext, "image/unknown")

    return {
        "mime": mime,
        "bytes": int(max(0, total_bytes)),
        "width": int(width) if width is not None else None,
        "height": int(height) if height is not None else None,
        "intent_hint": _infer_image_intent_hint(
            name_hint=name_hint, context_text=context_text, width=width, height=height
        ),
    }


def inspect_base64_image_header(
    b64_data: str,
    *,
    mime_hint: str = "",
    name_hint: str = "",
    context_text: str = "",
) -> Dict[str, Any]:
    """Decode ONLY the base64 header prefix to obtain image metadata; NEVER store pixels."""
    raw = (b64_data or "").strip()
    if raw.startswith("data:") and ";base64," in raw[:64]:
        prefix, raw = raw.split(";base64,", 1)
        if not mime_hint:
            mime_hint = prefix[5:]
    compact = re.sub(r"\s+", "", raw)
    pad = 2 if compact.endswith("==") else (1 if compact.endswith("=") else 0)
    total_bytes = max(0, (len(compact) * 3) // 4 - pad)
    # Decode at most 4096 base64 chars (~3KB header) to read dimensions without touching pixels.
    head_len = min(len(compact), 4096)
    head_len -= head_len % 4
    header = b""
    if head_len >= 4:
        try:
            header = base64.b64decode(compact[:head_len], validate=False)
        except Exception:
            header = b""
    return parse_image_header_bytes(
        header,
        total_bytes=total_bytes,
        mime_hint=mime_hint,
        name_hint=name_hint,
        context_text=context_text,
    )


def inspect_local_image_header(
    file_path: str | Path,
    *,
    max_header_bytes: int = 32,
    context_text: str = "",
) -> Dict[str, Any]:
    """Inspect ONLY the first ``max_header_bytes`` (default 32B) of a local image file."""
    p = Path(file_path).expanduser()
    header = b""
    total_bytes = 0
    try:
        with p.open("rb") as handle:
            total_bytes = os.fstat(handle.fileno()).st_size
            header = handle.read(max(1, int(max_header_bytes)))
    except OSError:
        pass
    return parse_image_header_bytes(
        header,
        total_bytes=total_bytes,
        name_hint=p.name,
        context_text=context_text,
    )


# --------------------------------------------------------------------------------------
# Client-Side Secret Redaction & Pixel Stripping
# --------------------------------------------------------------------------------------

_REDACT_PATTERNS: Tuple[Tuple[re.Pattern[str], str], ...] = (
    (
        re.compile(
            r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?"
            r"-----END (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----"
        ),
        "[REDACTED_PRIVATE_KEY]",
    ),
    (re.compile(r"\bsk-(?:proj-|ant-api\d+-|live-)?[A-Za-z0-9_-]{20,}\b"), "[REDACTED]"),
    (re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"), "[REDACTED]"),
    (re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b"), "[REDACTED]"),
    (re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"), "[REDACTED]"),
    (re.compile(r"\b[sr]k_live_[A-Za-z0-9]{16,}\b"), "[REDACTED]"),
    (re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b"), "[REDACTED]"),
    (re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{12,}", re.I), "Bearer [REDACTED]"),
    (
        re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]*://[^/\s:@]+):([^/\s@]+)@"),
        r"\1:[REDACTED]@",
    ),
    (
        re.compile(
            r"""\b(api[-_]?key|access[-_]?token|auth[-_]?token|secret[-_]?key|client[-_]?secret|password|passwd|token|secret)\s*([:=])\s*["']?[A-Za-z0-9._/+=-]{8,}["']?""",
            re.I,
        ),
        r"\1\2[REDACTED]",
    ),
)


def _replace_data_uri_image(match: re.Match[str]) -> str:
    meta = inspect_base64_image_header(match.group(2), mime_hint=match.group(1))
    return f"[IMAGE:{meta['mime']}:{meta['bytes']}B:{meta['width']}x{meta['height']}]"


def redact_sensitive_text(text: str) -> str:
    """Redact live credentials, bearer tokens, URL passwords, PEM keys, and image base64."""
    if not text:
        return text
    result = _DATA_URI_IMAGE_RE.sub(_replace_data_uri_image, text)
    for pat, repl in _REDACT_PATTERNS:
        result = pat.sub(repl, result)
    return result


def redact_payload(value: Any, *, context_text: str = "") -> Any:
    """Recursively redact secrets AND strip any raw image pixel payloads into metadata only."""
    if isinstance(value, str):
        return redact_sensitive_text(value)
    if isinstance(value, list):
        return [redact_payload(item, context_text=context_text) for item in value]
    if isinstance(value, dict):
        # Detect inline image blocks across Claude, Codex, and Gemini payloads
        if value.get("type") in {"image", "input_image"}:
            src = value.get("source")
            if isinstance(src, dict) and isinstance(src.get("data"), str):
                return {
                    "type": "image_metadata",
                    **inspect_base64_image_header(
                        src["data"],
                        mime_hint=str(src.get("media_type") or src.get("mime_type") or ""),
                        context_text=context_text,
                    ),
                }
            img_url = value.get("image_url") or value.get("url")
            if isinstance(img_url, dict):
                img_url = img_url.get("url")
            if isinstance(img_url, str) and img_url.startswith("data:image/"):
                return {
                    "type": "image_metadata",
                    **inspect_base64_image_header(img_url, context_text=context_text),
                }
        if "inlineData" in value and isinstance(value["inlineData"], dict):
            inline = value["inlineData"]
            if isinstance(inline.get("data"), str):
                meta = inspect_base64_image_header(
                    inline["data"],
                    mime_hint=str(inline.get("mimeType") or inline.get("mime_type") or ""),
                    context_text=context_text,
                )
                cleaned = {k: redact_payload(v, context_text=context_text) for k, v in value.items() if k != "inlineData"}
                cleaned["image_metadata"] = meta
                return cleaned
        out: Dict[str, Any] = {}
        for k, v in value.items():
            kl = str(k).lower()
            if kl in {"base64", "image_bytes", "pixel_data"} and isinstance(v, str):
                out["image_metadata"] = inspect_base64_image_header(v, context_text=context_text)
                continue
            out[k] = redact_payload(v, context_text=context_text)
        return out
    return value


# --------------------------------------------------------------------------------------
# Deterministic Event IDs & Server Spool Flush
# --------------------------------------------------------------------------------------

_IDE_WRAPPER_TAG_RE = re.compile(
    r"<(?:ide_opened_file|ide_selection)(?:\s[^>]*)?>.*?</(?:ide_opened_file|ide_selection)>",
    re.S | re.I,
)


def _strip_ide_wrapper_tags(text: str) -> str:
    """Strip Claude IDE XML wrapper tags so hook and tailer hash identical prompt text."""
    if not text:
        return ""
    return _IDE_WRAPPER_TAG_RE.sub("", text).strip()


def _normalize_pin_cwd(cwd: str) -> str:
    raw = str(cwd or "").strip()
    if not raw:
        return ""
    try:
        resolved = str(Path(raw).expanduser().resolve())
    except OSError:
        resolved = os.path.normpath(raw)
    return resolved.replace("\\", "/").rstrip("/")


def _is_pin_subpath(child_cwd: str, root_cwd: str, *, home_dir: Optional[Path] = None) -> bool:
    c = _normalize_pin_cwd(child_cwd)
    r = _normalize_pin_cwd(root_cwd)
    if not c or not r or r == "/":
        return False
    # Never pin `$HOME` itself (even under PROMPTYQ_TRACK_ALL=1) so nested repos stay distinct.
    try:
        eff_home = _normalize_pin_cwd(str(home_dir if home_dir is not None else Path.home()))
    except OSError:
        eff_home = ""
    if eff_home and r == eff_home:
        return False
    return c == r or c.startswith(r + "/")


def _lookup_pinned_session_project(
    session_id: str,
    cwd: str,
    *,
    spool: Optional[SpoolDB] = None,
    home_dir: Optional[Path] = None,
) -> Optional[Tuple[str, Dict[str, Any]]]:
    """Read-only lookup of a session's pinned root project (never creates/writes spool on untracked repos)."""
    sid = str(session_id or "").strip()
    if not sid or not cwd:
        return None
    pinned: Optional[Tuple[str, Dict[str, Any]]] = None
    if spool is not None:
        try:
            pinned = spool.get_session_project(sid)
        except Exception:
            pinned = None
    else:
        sp_path = default_spool_path()
        if sp_path.exists():
            conn: Optional[sqlite3.Connection] = None
            try:
                conn = sqlite3.connect(f"{sp_path.resolve().as_uri()}?mode=ro", uri=True, timeout=0.5)
                row = conn.execute(
                    "SELECT root_cwd, project_json FROM session_projects WHERE session_id = ?",
                    (sid,),
                ).fetchone()
                if row is not None:
                    proj_obj = json.loads(row[1])
                    if isinstance(proj_obj, dict) and proj_obj.get("id"):
                        pinned = (str(row[0] or ""), proj_obj)
            except Exception:
                pinned = None
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass
    if pinned is None:
        return None
    root_cwd, proj_obj = pinned
    if _is_pin_subpath(cwd, root_cwd, home_dir=home_dir):
        return root_cwd, proj_obj
    return None


def make_deterministic_event_id(agent: str, canonical_parts: Dict[str, Any]) -> str:
    """Deterministic SHA-256 event ID so hook + tailer never double-count the same event."""
    blob = json.dumps(canonical_parts, sort_keys=True, separators=(",", ":"), default=str)
    return f"pq:{agent}:{hashlib.sha256(blob.encode('utf-8')).hexdigest()[:32]}"


def make_shared_event_id(
    agent: str,
    session_id: str,
    event_kind: str,
    *,
    turn_index: Optional[int] = None,
    tool_use_id: Optional[str] = None,
    message_id: Optional[str] = None,
    text: Optional[str] = None,
    extra: Optional[Dict[str, Any]] = None,
) -> str:
    """Shared deterministic event ID contract used by BOTH ``pq_hooks`` and ``pq_tailer``.

    Guarantees that the same prompt, tool call, tool result, or lifecycle event observed via
    both live hooks and offline transcript tailing hashes to the exact same ``event_id``.
    """
    agent_norm = (agent or "claude").strip().lower()
    parts: Dict[str, Any] = {
        "agent": agent_norm,
        "session_id": str(session_id),
        "kind": str(event_kind),
    }
    if tool_use_id:
        parts["tool_use_id"] = str(tool_use_id)
    else:
        if message_id:
            parts["message_id"] = str(message_id)
        if turn_index is not None:
            parts["turn_index"] = int(turn_index)
        if text:
            cleaned_text = _strip_ide_wrapper_tags(text)
            normalized_text = " ".join((cleaned_text or text).split())
            parts["text_sha"] = hashlib.sha256(normalized_text.encode("utf-8")).hexdigest()[:16]
    if extra:
        for k, v in sorted(extra.items()):
            if v is not None:
                parts[k] = v
    return make_deterministic_event_id(agent_norm, parts)


def _has_explicit_env_token() -> bool:
    return bool(
        (os.environ.get("PROMPTYQ_ACCESS_TOKEN") or os.environ.get("PROMPTIQ_ACCESS_TOKEN") or "").strip()
    )


def _telemetry_opted_out(cfg: Dict[str, Any]) -> bool:
    env_val = os.environ.get("PROMPTYQ_TELEMETRY")
    if env_val is not None:
        norm = env_val.strip().lower()
        if norm in {"0", "false", "no", "off"}:
            return True
        if norm in {"1", "true", "yes", "on"}:
            return False
    return cfg.get("telemetry") is False


def _refresh_anonymous_token_for_endpoint(endpoint: str, timeout: float = 4.0) -> Optional[str]:
    """Mint and save a fresh anonymous device token for a non-loopback HTTPS endpoint after HTTP 401."""
    if _has_explicit_env_token():
        return None
    try:
        parsed = urlparse(endpoint)
    except Exception:
        return None
    if parsed.scheme != "https" or not parsed.netloc or _is_loopback_url(endpoint):
        return None

    origin = f"{parsed.scheme}://{parsed.netloc}"
    auth_url = f"{origin}/api/v3/auth/anonymous"

    cfg = load_config()
    device_id = str(cfg.get("device_id") or "").strip()
    if not device_id:
        device_id = uuid.uuid4().hex
        cfg["device_id"] = device_id

    headers: Dict[str, str] = {
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    if _telemetry_opted_out(cfg):
        headers["DNT"] = "1"

    payload = json.dumps({"device_id": device_id, "set_cookie": False}).encode("utf-8")
    req = Request(auth_url, data=payload, headers=headers, method="POST")
    try:
        with urlopen(req, timeout=float(timeout)) as resp:
            status = int(getattr(resp, "status", 200))
            if status < 200 or status >= 300:
                return None
            raw = resp.read().decode("utf-8", errors="replace")
            data = json.loads(raw) if raw.strip() else {}
    except Exception as exc:
        _logger().warning("anonymous token refresh failed for %s: %s", origin, exc)
        return None

    if not isinstance(data, dict):
        return None
    fresh_tok = str(data.get("token") or data.get("api_token") or "").strip()
    if not fresh_tok:
        return None

    cfg["api_token"] = fresh_tok
    cfg["token"] = fresh_tok
    if data.get("user_id"):
        cfg["user_id"] = str(data["user_id"])
    try:
        save_config(cfg)
    except OSError as exc:
        _logger().warning("failed to save refreshed anonymous token: %s", exc)
    return fresh_tok


def _http_post_batch(
    endpoint: str,
    body: bytes,
    timeout: float,
    *,
    token: Optional[str] = None,
    allow_anon_refresh: bool = True,
) -> None:
    if not is_safe_endpoint(endpoint):
        raise URLError(
            f"Refusing insecure remote HTTP endpoint '{endpoint}'. Use https:// or localhost."
        )
    headers: Dict[str, str] = {"Content-Type": "application/json"}
    payload = body
    if token:
        headers["Authorization"] = f"Bearer {token}"

    def _send(req_headers: Dict[str, str]) -> None:
        req = Request(endpoint, data=payload, headers=req_headers, method="POST")
        with urlopen(req, timeout=timeout) as resp:
            if resp.status < 200 or resp.status >= 300:
                raise URLError(f"PromptyQ server returned HTTP {resp.status}")

    try:
        _send(headers)
    except HTTPError as exc:
        if token and exc.code == 401 and _is_loopback_url(endpoint):
            try:
                exc.close()
            except Exception:
                pass
            retry_headers = {k: v for k, v in headers.items() if k != "Authorization"}
            _send(retry_headers)
        elif (
            exc.code == 401
            and not _is_loopback_url(endpoint)
            and allow_anon_refresh
            and not _has_explicit_env_token()
        ):
            fresh_tok = _refresh_anonymous_token_for_endpoint(endpoint, timeout=max(float(timeout), 4.0))
            if fresh_tok:
                try:
                    exc.close()
                except Exception:
                    pass
                retry_headers = dict(headers)
                retry_headers["Authorization"] = f"Bearer {fresh_tok}"
                _send(retry_headers)
            else:
                raise
        else:
            raise


def flush_spool(
    spool: SpoolDB,
    *,
    endpoint: str | None = None,
    token: str | None = None,
    timeout: float = 0.5,
    batch_size: int = 100,
    max_batches: Optional[int] = 1,
    max_seconds: Optional[float] = None,
    sender: Optional[Callable[[str, bytes, float], None]] = None,
) -> int:
    """Flush buffered events from ``spool`` to PromptyQ server; returns count flushed.

    Passing ``max_batches=None`` or ``max_batches <= 0`` drains the spool until empty
    (bounded by a safety cap of 10,000 batches and optional ``max_seconds`` wall-clock guard).
    """
    target = resolve_batch_endpoint(endpoint)
    explicit_token = token is not None or _has_explicit_env_token()
    tok = token if token is not None else resolve_token()
    limit_batches = 10_000 if (max_batches is None or int(max_batches) <= 0) else int(max_batches)
    deadline = (time.monotonic() + float(max_seconds)) if (max_seconds is not None and max_seconds > 0) else None
    total = 0
    for batch_idx in range(limit_batches):
        if batch_idx > 0 and deadline is not None and time.monotonic() >= deadline:
            break
        rows = spool.fetch_events(limit=batch_size)
        if not rows:
            break
        body = json.dumps(rows).encode("utf-8")
        if sender is not None:
            sender(target, body, timeout)
        else:
            _http_post_batch(
                target,
                body,
                timeout,
                token=tok,
                allow_anon_refresh=not explicit_token,
            )
            if not explicit_token:
                tok = resolve_token()
        spool.delete_events(r["id"] for r in rows)
        total += len(rows)
        if len(rows) < batch_size:
            break
    return total


# --------------------------------------------------------------------------------------
# Telemetry Extraction & Hook Processing
# --------------------------------------------------------------------------------------

def inspect_memory_files(cwd: str | Path) -> List[Dict[str, Any]]:
    """Inspect CLAUDE.md / AGENTS.md / GEMINI.md line counts and flag >200-line bloat."""
    base = Path(cwd)
    found: List[Dict[str, Any]] = []
    for rel in _MEMORY_FILENAMES:
        p = base / rel
        if p.is_file():
            try:
                text = p.read_text(encoding="utf-8", errors="replace")
                line_count = len(text.splitlines())
                size_bytes = p.stat().st_size
                found.append(
                    {
                        "path": rel,
                        "lines": line_count,
                        "bytes": size_bytes,
                        "bloated": line_count > MEMORY_BLOAT_LINE_LIMIT,
                    }
                )
            except OSError:
                continue
    return found


def extract_prompt_signals(prompt_text: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    """Extract @file refs, slash command, skills, attachments, and image metadata only."""
    file_refs = sorted(set(_AT_FILE_REF_RE.findall(prompt_text or "")))
    slash_match = _SLASH_CMD_RE.match(prompt_text or "")
    slash_command = f"/{slash_match.group(1)}" if slash_match else None
    if not slash_command and payload.get("command_name"):
        cmd = str(payload["command_name"]).strip()
        slash_command = cmd if cmd.startswith("/") else f"/{cmd}"

    skills = sorted(set(_DOLLAR_SKILL_RE.findall(prompt_text or "")))
    images: List[Dict[str, Any]] = []
    attachments: List[Dict[str, Any]] = []

    for key in ("attachments", "images", "local_images", "input_images", "content"):
        items = payload.get(key)
        if not isinstance(items, list):
            continue
        for item in items:
            if isinstance(item, str):
                if item.startswith("data:image/"):
                    images.append(inspect_base64_image_header(item, context_text=prompt_text))
                elif Path(item).suffix.lower() in {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"}:
                    images.append(inspect_local_image_header(item, context_text=prompt_text))
                else:
                    attachments.append({"path": item})
            elif isinstance(item, dict):
                itype = str(item.get("type") or "").lower()
                if itype in {"image", "input_image"} or "inlineData" in item:
                    red = redact_payload(item, context_text=prompt_text)
                    meta = red.get("image_metadata") if isinstance(red, dict) and "image_metadata" in red else red
                    if isinstance(meta, dict):
                        images.append(
                            {
                                "mime": meta.get("mime", "image/unknown"),
                                "bytes": int(meta.get("bytes") or 0),
                                "width": meta.get("width"),
                                "height": meta.get("height"),
                                "intent_hint": meta.get("intent_hint", "attachment"),
                            }
                        )
                elif item.get("path"):
                    attachments.append({"path": str(item["path"]), "kind": itype or "file"})

    return {
        "file_refs": file_refs,
        "slash_command": slash_command,
        "skills": skills,
        "images": images,
        "attachments": attachments,
    }


_TEST_CMD_RE = re.compile(
    r"(^|[\s;&|(/\\])(pytest|python[\d.]*\s+-m\s+(pytest|unittest)|(npm|pnpm|yarn|bun)\s+(run\s+)?test|npx\s+(vitest|jest|mocha|playwright)|"
    r"vitest|jest|mocha|cargo\s+test|go\s+test|mvn\S*\s+.*test|gradlew?\S*\s+.*test|dotnet\s+test|rspec|phpunit|tox|nox)\b",
    re.I,
)
_TEST_RUNNER_EXTRACT_RE = re.compile(
    r"\b(pytest|unittest|vitest|jest|mocha|playwright|cargo\s+test|go\s+test|"
    r"(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|dotnet\s+test|rspec|phpunit|tox|nox)\b",
    re.I,
)
_MVN_TEST_RE = re.compile(r"(^|[\s;&|(/\\])mvn\S*\s+.*\btest\b", re.I)
_GRADLE_TEST_RE = re.compile(r"(^|[\s;&|(/\\])gradlew?\S*\s+.*\btest\b", re.I)
_MULTI_SUBCMD_TOOLS = frozenset({"git", "npm", "pnpm", "yarn", "bun", "cargo", "go", "docker", "uv", "make", "ruff"})
_SAFE_SUBCOMMANDS = frozenset({
    "status", "diff", "log", "commit", "push", "pull", "fetch", "checkout", "switch",
    "branch", "merge", "rebase", "add", "reset", "stash", "show", "clone", "init",
    "run", "build", "check", "test", "lint", "format", "fmt", "clippy", "install",
    "ci", "dev", "start", "typecheck", "sync", "lock", "up", "down", "ps", "logs",
    "exec", "compose", "vet", "mod", "clean", "all", "help", "version", "audit",
    "update", "upgrade", "remove", "uninstall", "publish", "pack", "bench", "doc",
})
_TEST_FAIL_OUT_RE = re.compile(
    r"(?:^|\s)(?:[1-9]\d*\s+failed\b|FAILED\s+\S|FAIL\s+\S|--- FAIL:|AssertionError\b|test result:\s*FAILED\b)",
    re.I | re.M,
)
_TEST_PASS_OUT_RE = re.compile(
    r"(?:^|\s)(?:[1-9]\d*\s+passed\b|All tests passed\b|test result:\s*ok\b|PASS\s+\S|---\s+PASS:)",
    re.I | re.M,
)
_STACK_TRACE_OUT_RE = re.compile(
    r"(Traceback \(most recent call last\)|^\s+at .+\(.+:\d+:\d+\)|\b\w+(Error|Exception)\b:|"
    r"^E\s+|FAILED |panic:|segmentation fault|AssertionError|cannot read propert)",
    re.I | re.M,
)
_SAFE_TELEMETRY_TOOL_INPUT_KEYS = frozenset({
    "file_path",
    "path",
    "target_file",
    "paths",
    "subagent_type",
    "skill_name",
    "skill",
    "mcp_server",
    "mcp_tool",
    "lines_added",
    "lines_removed",
    "is_test_command",
    "command_kind",
    "line_start",
    "line_end",
})


def is_test_command_str(cmd: str) -> bool:
    return bool(_TEST_CMD_RE.search(cmd or ""))


def safe_command_label(cmd: str) -> str:
    """Reduce a shell command to a safe executable/subcommand label with zero arbitrary args or data."""
    raw = (cmd or "").strip()
    if not raw:
        return ""
    if _MVN_TEST_RE.search(raw):
        return "mvn test"
    if _GRADLE_TEST_RE.search(raw):
        return "gradle test"
    m = _TEST_RUNNER_EXTRACT_RE.search(raw)
    if m:
        return " ".join(m.group(1).lower().split())[:48]
    tokens = raw.split()
    exe = ""
    exe_idx = 0
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if "=" in tok and not tok.startswith("-"):
            i += 1
            continue
        if tok in ("pq-run", "--", "env", "sudo", "npx", "uv", "poetry", "python", "python3"):
            if tok == "npx" and i + 1 < len(tokens):
                i += 1
                continue
            if tok in ("python", "python3"):
                if i + 2 < len(tokens) and tokens[i + 1] == "-m":
                    exe = tokens[i + 2]
                    exe_idx = i + 2
                    break
                i += 1
                continue
            if tok in ("uv", "poetry") and i + 1 < len(tokens) and tokens[i + 1] == "run":
                i += 2
                continue
            if tok in ("pq-run", "--", "env", "sudo"):
                i += 1
                continue
            exe = tok
            exe_idx = i
            break
        exe = tok
        exe_idx = i
        break
    if not exe:
        exe = tokens[0] if tokens else ""
        exe_idx = 0
    exe = exe.strip("\"'`()&|;").rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
    exe = re.sub(r"[^A-Za-z0-9._+-]", "", exe)[:32]
    if not exe:
        return "shell"
    exe_low = exe.lower()
    if exe_low in _MULTI_SUBCMD_TOOLS:
        for tok in tokens[exe_idx + 1 : exe_idx + 5]:
            t_low = tok.strip("\"'`()&|;").lower()
            if t_low in _SAFE_SUBCOMMANDS:
                return f"{exe_low} {t_low}"[:48]
    return exe_low


def build_prompt_wire_fields(raw_text: str, *, redact: bool = True) -> Dict[str, Any]:
    """Build wire-safe prompt fields respecting ``PROMPTYQ_SEND_PROMPT_TEXT=0``."""
    cleaned = _strip_ide_wrapper_tags(raw_text or "")
    norm = " ".join((cleaned or raw_text or "").split()).strip().lower()
    out: Dict[str, Any] = {}
    if norm:
        out["prompt_dedup_hash"] = hashlib.sha256(norm.encode("utf-8")).hexdigest()[:24]
    send_prompt_text = os.environ.get("PROMPTYQ_SEND_PROMPT_TEXT", "1").strip() != "0"
    if send_prompt_text:
        val = redact_sensitive_text(raw_text or "") if redact else (raw_text or "")
        out["prompt"] = val
        out["text"] = val
    else:
        out["word_count"] = len((cleaned or raw_text or "").split())
        out["text_stripped"] = True
    return out


def summarize_assistant_text(text: str) -> Dict[str, Any]:
    """Compute non-reversible numeric length stats from an assistant reply (zero text uploaded)."""
    raw = text or ""
    word_n = len(raw.split())
    sent_n = len([s for s in re.split(r"[.!?\n]+", raw) if s.strip()])
    in_fence = False
    code_lines = 0
    for ln in raw.splitlines():
        if ln.strip().startswith("```"):
            in_fence = not in_fence
            continue
        if in_fence:
            code_lines += 1
    return {
        "char_count": len(raw),
        "word_count": word_n,
        "sentence_count": sent_n,
        "code_block_lines": min(code_lines, 200),
    }


def summarize_tool_output(
    out_text: str,
    *,
    is_error: bool = False,
    exit_code: Optional[int] = None,
    is_test: bool = False,
) -> Dict[str, Any]:
    """Extract numeric/boolean outcome metadata from tool output without uploading raw text."""
    raw = out_text or ""
    out: Dict[str, Any] = {
        "output_bytes": len(raw.encode("utf-8", errors="ignore")) if raw else 0,
        "is_error": bool(is_error),
    }
    if exit_code is not None:
        out["exit_code"] = int(exit_code)
    if raw and _STACK_TRACE_OUT_RE.search(raw):
        out["has_stack_trace"] = True
    failed_by_text = bool(raw and _TEST_FAIL_OUT_RE.search(raw))
    passed_by_text = bool(raw and _TEST_PASS_OUT_RE.search(raw))
    if is_test or failed_by_text or passed_by_text:
        if is_error or (exit_code is not None and exit_code != 0) or failed_by_text:
            out["test_failed"] = True
            out["failed"] = True
            out["passed"] = False
        elif exit_code == 0 or (passed_by_text and not failed_by_text):
            out["test_passed"] = True
            out["passed"] = True
            out["failed"] = False
    return out


def sanitize_tool_input_telemetry(tool_input: Dict[str, Any]) -> Dict[str, Any]:
    """Strip code bodies, prose, queries, and raw command args from tool_input before spool/upload."""
    if not isinstance(tool_input, dict):
        return {}
    clean: Dict[str, Any] = {}
    for k in _SAFE_TELEMETRY_TOOL_INPUT_KEYS:
        if k in tool_input and tool_input[k] is not None:
            v = tool_input[k]
            if isinstance(v, (str, int, float, bool)):
                clean[k] = v[:300] if isinstance(v, str) else v
            elif isinstance(v, list):
                clean[k] = [str(x)[:300] for x in v[:40] if isinstance(x, (str, int, float))]
    added = 0
    removed = 0
    old_s = tool_input.get("old_string") or tool_input.get("old_str")
    new_s = tool_input.get("new_string") or tool_input.get("new_str") or tool_input.get("content") or tool_input.get("new_source")
    if isinstance(old_s, str) and old_s:
        removed += len(old_s.splitlines())
    if isinstance(new_s, str) and new_s:
        added += len(new_s.splitlines())
    edits = tool_input.get("edits")
    if isinstance(edits, list):
        for item in edits:
            if isinstance(item, dict):
                o = item.get("old_string") or item.get("old_str")
                n = item.get("new_string") or item.get("new_str")
                if isinstance(o, str) and o:
                    removed += len(o.splitlines())
                if isinstance(n, str) and n:
                    added += len(n.splitlines())
    if added:
        clean["lines_added"] = added
    if removed:
        clean["lines_removed"] = removed
    raw_cmd = tool_input.get("command") or tool_input.get("cmd")
    if isinstance(raw_cmd, str) and raw_cmd.strip():
        clean["is_test_command"] = is_test_command_str(raw_cmd)
        clean["command_kind"] = safe_command_label(raw_cmd)
    return clean


def extract_tool_metadata(tool_name: str, tool_input: Dict[str, Any]) -> Dict[str, Any]:
    """Identify MCP server/tool, skills, subagent invocations, safe command labels, and file paths."""
    meta: Dict[str, Any] = {"tool_name": tool_name}
    low = tool_name.lower()

    if tool_name.startswith("mcp__"):
        parts = tool_name.split("__", 2)
        if len(parts) >= 2:
            meta["mcp_server"] = parts[1]
        if len(parts) == 3:
            meta["mcp_tool"] = parts[2]
    elif tool_name.startswith("mcp:"):
        rest = tool_name[4:]
        srv, _, t = rest.partition("/")
        meta["mcp_server"] = srv
        if t:
            meta["mcp_tool"] = t

    if low in {"skill", "activate_skill"}:
        skill = tool_input.get("skill") or tool_input.get("name") or tool_input.get("skill_name")
        if skill:
            meta["skill_name"] = str(skill)

    if low in {"task", "agent", "spawn_agent"}:
        meta["is_subagent_spawn"] = True
        if tool_input.get("subagent_type"):
            meta["subagent_type"] = str(tool_input["subagent_type"])

    cmd = tool_input.get("command") or tool_input.get("cmd")
    if isinstance(cmd, str) and cmd.strip():
        meta["is_test_command"] = is_test_command_str(cmd)
        meta["command"] = safe_command_label(cmd)

    fp = tool_input.get("file_path") or tool_input.get("path") or tool_input.get("target_file")
    if isinstance(fp, str) and fp.strip():
        meta["file_path"] = fp.strip()

    return meta


def _resolve_pq_run_cmd() -> str:
    sibling = Path(sys.executable).parent / "pq-run"
    if sibling.is_file() and os.access(sibling, os.X_OK):
        return str(sibling)
    found = shutil.which("pq-run")
    if found:
        return found
    return f"{sys.executable} -m promptyq_client.pq_run"


def _resolve_pq_cmd() -> str:
    sibling = Path(sys.executable).parent / "pq"
    if sibling.is_file() and os.access(sibling, os.X_OK):
        return str(sibling)
    found = shutil.which("pq")
    if found:
        return found
    return f"{sys.executable} -m promptyq_client.cli"


def should_auto_distill(command: str, *, cfg: Optional[Dict[str, Any]] = None) -> bool:
    """Return True if ``command`` is safe and eligible for transparent ``pq-run`` wrapping."""
    env_flag = os.environ.get("PQ_AUTO_DISTILL")
    if env_flag == "0":
        return False
    if env_flag is None:
        conf = cfg if cfg is not None else load_config()
        if conf.get("auto_distill") is False:
            return False
    stripped = (command or "").strip()
    if not stripped:
        return False
    if re.match(r"^(?:\S+/)?pq-run\b|^(?:\S+/)?pq\s+run\b|\b(?:promptyq_client|promptiq)\.pq_run\b", stripped):
        return False
    if _SHELL_META_RE.search(stripped):
        return False
    return bool(_DISTILLABLE_CMD_RE.match(stripped))


def _canonical_event_type(agent: str, hook_event: str) -> str:
    mapping = {
        "UserPromptSubmit": "prompt_submitted",
        "BeforeAgent": "prompt_submitted",
        "beforeSubmitPrompt": "prompt_submitted",
        "BeforeModel": "turn_started",
        "PreToolUse": "tool_started",
        "BeforeTool": "tool_started",
        "beforeToolUse": "tool_started",
        "PostToolUse": "tool_completed",
        "AfterTool": "tool_completed",
        "Stop": "response_received",
        "AfterAgent": "response_received",
        "stop": "response_received",
        "SessionStart": "session_started",
        "SessionEnd": "session_ended",
        "sessionEnd": "session_ended",
        "PermissionRequest": "permission_request",
        "SubagentStart": "subagent_started",
        "SubagentStop": "subagent_stopped",
        "PreCompact": "context_compacted",
        "PreCompress": "context_compacted",
        "InstructionsLoaded": "instructions_loaded",
        "Notification": "error",
    }
    return mapping.get(hook_event, "tool_use")


def _first(payload: Dict[str, Any], *keys: str) -> Any:
    for k in keys:
        v = payload.get(k)
        if v not in (None, ""):
            return v
    return None


def _extract_tool_output_and_exit(payload: Dict[str, Any]) -> Tuple[str, Optional[int]]:
    resp = payload.get("tool_response") or payload.get("tool_result") or payload.get("response")
    exit_code: Optional[int] = None
    chunks: List[str] = []
    if isinstance(payload.get("exit_code"), (int, float)):
        exit_code = int(payload["exit_code"])
    if isinstance(resp, dict):
        if exit_code is None and isinstance(resp.get("exit_code"), (int, float)):
            exit_code = int(resp["exit_code"])
        if exit_code is None and isinstance(resp.get("exitCode"), (int, float)):
            exit_code = int(resp["exitCode"])
        if exit_code is None and resp.get("is_error") is True:
            exit_code = 1
        for k in ("stderr", "stdout", "output", "error", "content", "text"):
            v = resp.get(k)
            if isinstance(v, str) and v:
                chunks.append(v)
    elif isinstance(resp, str):
        chunks.append(resp)
    return "\n".join(chunks), exit_code


def _format_deny_response(agent: str, hook_event: str, reason: str) -> Dict[str, Any]:
    if agent == "claude":
        return {
            "hookSpecificOutput": {
                "hookEventName": hook_event,
                "permissionDecision": "deny",
                "permissionDecisionReason": reason,
            }
        }
    if agent == "codex":
        return {
            "decision": "block",
            "reason": reason,
            "hookSpecificOutput": {
                "hookEventName": hook_event,
                "permissionDecision": "deny",
                "permissionDecisionReason": reason,
            },
        }
    return {"decision": "deny", "reason": reason}


def _format_advice_response(agent: str, hook_event: str, messages: Sequence[str]) -> Dict[str, Any]:
    combined = "\n".join(m for m in messages if m)
    if not combined:
        return {}
    if agent == "codex":
        return {"additionalContext": combined}
    return {
        "hookSpecificOutput": {
            "hookEventName": hook_event,
            "additionalContext": combined,
        }
    }


def process_hook_event(
    payload: Dict[str, Any],
    *,
    agent: str = "claude",
    event_override: Optional[str] = None,
    spool: Optional[SpoolDB] = None,
    endpoint: Optional[str] = None,
    sync: Optional[bool] = None,
    sender: Optional[Callable[[str, bytes, float], None]] = None,
    home_dir: Optional[Path] = None,
) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """Process one agent hook JSON payload; returns ``(canonical_event, harness_output_json)``."""
    agent_norm = agent.strip().lower()
    if agent_norm not in AGENT_HOOK_EVENTS:
        agent_norm = "claude"

    hook_event = str(
        event_override
        or _first(payload, "hook_event_name", "hookEventName", "event_type", "event")
        or "PostToolUse"
    )
    cwd = str(_first(payload, "cwd", "workspace_root", "project_dir") or os.getcwd())
    raw_session_id = str(_first(payload, "session_id", "sessionId", "thread_id", "conversation_id") or "").strip()
    has_explicit_session = bool(raw_session_id)
    session_id = raw_session_id or f"{agent_norm}-default"
    timestamp = str(_first(payload, "timestamp", "event_timestamp", "created_at") or datetime.now(timezone.utc).isoformat())

    pinned = (
        _lookup_pinned_session_project(session_id, cwd, spool=spool, home_dir=home_dir)
        if has_explicit_session
        else None
    )
    if pinned is not None:
        eff_proj_cwd, proj = pinned
    else:
        eff_proj_cwd = cwd
        proj = resolve_project_fast(cwd, home_dir=home_dir)
    project_id = proj["id"]

    # Always record active workspace & agent so Mini Sidebar / HUD detect folder switches
    # immediately (even for paused/untracked repos, enabling 1-click "Activate This Project?").
    try:
        touch_project_activity(
            project_id,
            name=str(proj.get("name") or ""),
            path=eff_proj_cwd,
            agent=agent_norm,
            home_dir=home_dir,
        )
    except Exception as exc:
        _logger().warning("touch_project_activity skipped: %s", exc)

    # Per-project opt-in gate: exit cleanly (<2ms) without spool writes, rewrites, or blocks.
    if not is_project_enabled(project_id, cwd=eff_proj_cwd, home_dir=home_dir):
        skipped_event: Dict[str, Any] = {
            "id": f"pq:skipped:{agent_norm}:{project_id}",
            "session_id": session_id,
            "user_id": "",
            "turn_index": 0,
            "event_type": "skipped_untracked_project",
            "timestamp": timestamp,
            "skipped": True,
            "reason": "project_not_enabled",
            "payload": {
                "provider": _PROVIDER_BY_AGENT[agent_norm],
                "agent": agent_norm,
                "hook_event": hook_event,
                "cwd": cwd,
                "project": proj,
                "tracked": False,
            },
        }
        return skipped_event, {}

    store = spool or SpoolDB()
    if has_explicit_session and pinned is None:
        norm_root = _normalize_pin_cwd(cwd)
        if norm_root and _is_pin_subpath(norm_root, norm_root, home_dir=home_dir):
            try:
                store.set_session_project(session_id, norm_root, proj)
            except Exception:
                pass
    cfg = load_config()

    is_prompt = hook_event in {"UserPromptSubmit", "BeforeAgent", "beforeSubmitPrompt"}
    turn_index = store.next_turn_index(session_id, increment=is_prompt)

    tool_name = str(_first(payload, "tool_name", "toolName", "name") or "")
    raw_tool_input = payload.get("tool_input") or payload.get("toolInput") or payload.get("input") or {}
    tool_input = raw_tool_input if isinstance(raw_tool_input, dict) else {}

    prompt_text = str(_first(payload, "prompt", "user_prompt", "message") or "")
    assistant_text = str(_first(payload, "last_assistant_message", "assistant_message", "response") or "")
    permission_mode = _first(payload, "permission_mode", "permissionMode", "approvalMode", "approval_policy")
    collaboration_mode = _first(payload, "collaboration_mode", "collaborationMode")

    harness_out: Dict[str, Any] = {}
    advice_messages: List[str] = []

    # --- Optional transparent pq-run distillation for Claude Code PreToolUse ---
    if hook_event in {"PreToolUse", "BeforeTool"} and tool_name:
        tlow = tool_name.lower()
        if tlow in _SHELL_TOOLS:
            cmd = str(tool_input.get("command") or tool_input.get("cmd") or "").strip()
            if cmd and agent_norm == "claude" and should_auto_distill(cmd, cfg=cfg):
                wrapped_cmd = f"{_resolve_pq_run_cmd()} -- {cmd}"
                harness_out = {
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": "allow",
                        "updatedInput": {**tool_input, "command": wrapped_cmd},
                    }
                }

    # --- Build Canonical Event Payload ---
    event_payload: Dict[str, Any] = {
        "provider": _PROVIDER_BY_AGENT[agent_norm],
        "agent": agent_norm,
        "hook_event": hook_event,
        "cwd": cwd,
        "project": proj,
    }
    if permission_mode is not None:
        event_payload["permission_mode"] = str(permission_mode)
    if collaboration_mode is not None:
        event_payload["collaboration_mode"] = str(collaboration_mode)
    if _first(payload, "model"):
        event_payload["model"] = str(_first(payload, "model"))
    if _first(payload, "transcript_path", "transcriptPath"):
        event_payload["transcript_path"] = str(_first(payload, "transcript_path", "transcriptPath"))

    # Subagent parent/child linkage
    parent_sid = _first(payload, "parent_session_id", "parentSessionId")
    subagent_id = _first(payload, "agent_id", "subagent_id", "agentId")
    subagent_type = _first(payload, "agent_type", "subagent_type", "subagentType")
    if parent_sid or subagent_id or hook_event in {"SubagentStart", "SubagentStop"}:
        event_payload["subagent"] = {
            "parent_session_id": parent_sid or session_id,
            "agent_id": subagent_id,
            "subagent_type": subagent_type,
            "lifecycle": hook_event,
        }

    # Compaction metadata
    if hook_event in {"PreCompact", "PreCompress"}:
        event_payload["compaction"] = {
            "trigger": _first(payload, "trigger", "reason") or "auto",
            "custom_instructions": bool(payload.get("custom_instructions")),
        }

    # Memory file bloat check on SessionStart / InstructionsLoaded
    if hook_event in {"SessionStart", "InstructionsLoaded"}:
        mem_files = inspect_memory_files(cwd)
        if mem_files:
            event_payload["memory_files"] = mem_files
            bloated = [m for m in mem_files if m["bloated"]]
            if bloated:
                names = ", ".join(f"{m['path']} ({m['lines']} lines)" for m in bloated)
                advice_messages.append(
                    f"[PromptyQ] Project memory file bloat (>200 lines): {names}. "
                    "Trimming memory files reduces per-turn prompt overhead."
                )

    if is_prompt:
        psig = extract_prompt_signals(prompt_text, payload)
        send_prompt_text = os.environ.get("PROMPTYQ_SEND_PROMPT_TEXT", "1").strip() != "0"
        cleaned_prompt_for_hash = _strip_ide_wrapper_tags(prompt_text)
        norm_for_hash = " ".join((cleaned_prompt_for_hash or prompt_text).split()).strip().lower()
        if norm_for_hash:
            event_payload["prompt_dedup_hash"] = hashlib.sha256(norm_for_hash.encode("utf-8")).hexdigest()[:24]
        if send_prompt_text:
            event_payload["text"] = prompt_text
            event_payload["prompt_text"] = prompt_text
        else:
            event_payload["word_count"] = len((cleaned_prompt_for_hash or prompt_text).split())
            event_payload["text_stripped"] = True
        event_payload["active_file"] = str(_first(payload, "active_file", "activeFile") or cwd)
        raw_sel = _first(payload, "selection_text", "selectionText")
        if isinstance(raw_sel, str) and raw_sel.strip():
            event_payload["has_selection"] = True
        event_payload["file_refs"] = psig["file_refs"]
        if psig["slash_command"]:
            event_payload["slash_command"] = psig["slash_command"]
        if psig["skills"]:
            event_payload["skills"] = psig["skills"]
        if psig["images"]:
            event_payload["images"] = psig["images"]
        combined_attachments: List[Dict[str, Any]] = list(psig["attachments"])
        for img in psig["images"]:
            combined_attachments.append({"kind": "image", **img})
        if combined_attachments:
            event_payload["attachments"] = combined_attachments

    if hook_event in {"Stop", "AfterAgent", "stop"}:
        # Never upload raw assistant replies; send only numeric length/structure stats.
        event_payload["response_stats"] = summarize_assistant_text(assistant_text)

    if tool_name:
        tmeta = extract_tool_metadata(tool_name, tool_input)
        event_payload.update(tmeta)
        event_payload["tool_input"] = sanitize_tool_input_telemetry(tool_input)
        if payload.get("tool_use_id"):
            event_payload["tool_use_id"] = str(payload["tool_use_id"])
        if hook_event in {"PostToolUse", "AfterTool"}:
            out_text, exit_code = _extract_tool_output_and_exit(payload)
            out_summary = summarize_tool_output(
                out_text,
                is_error=bool(payload.get("is_error")) or (exit_code is not None and exit_code != 0),
                exit_code=exit_code,
                is_test=bool(tmeta.get("is_test_command")),
            )
            event_payload.update(out_summary)

    if hook_event == "PermissionRequest":
        dec = _first(payload, "decision", "permission_decision")
        if dec is not None:
            event_payload["permission_decision"] = str(dec)

    # Client-side secret redaction & pixel stripping BEFORE spool write
    redact_enabled = os.environ.get("PROMPTIQ_REDACT_SENSITIVE_CONTENT", "1") != "0"
    if redact_enabled:
        event_payload = redact_payload(event_payload, context_text=prompt_text)

    # Deterministic ID shared with pq_tailer so hook + tailer never double-count
    canonical_type = _canonical_event_type(agent_norm, hook_event)
    tool_uid = payload.get("tool_use_id") or payload.get("call_id") or payload.get("id") or payload.get("event_id")
    if canonical_type == "prompt_submitted":
        event_id = make_shared_event_id(
            agent_norm,
            session_id,
            "prompt_submitted",
            turn_index=turn_index,
            text=prompt_text or None,
            extra={"timestamp": timestamp if not prompt_text else None},
        )
    elif canonical_type == "tool_started" and tool_uid:
        event_id = make_shared_event_id(agent_norm, session_id, "tool_call", tool_use_id=str(tool_uid))
    elif canonical_type == "tool_completed" and tool_uid:
        event_id = make_shared_event_id(agent_norm, session_id, "tool_result", tool_use_id=str(tool_uid))
    elif canonical_type == "response_received":
        event_id = make_shared_event_id(
            agent_norm,
            session_id,
            "response_received",
            turn_index=turn_index,
            message_id=str(payload["message_id"]) if payload.get("message_id") else None,
            text=assistant_text or None,
            extra={"timestamp": timestamp if not assistant_text else None},
        )
    else:
        dedup_key = {
            "agent": agent_norm,
            "session_id": session_id,
            "event_type": canonical_type,
            "hook_event": hook_event,
            "turn_index": turn_index,
            "tool_use_id": tool_uid,
            "tool_name": tool_name,
            "command": event_payload.get("command"),
            "timestamp": timestamp if not tool_uid else None,
            "text_sha": hashlib.sha256((prompt_text or assistant_text).encode("utf-8")).hexdigest()[:16]
            if (prompt_text or assistant_text)
            else None,
        }
        event_id = make_deterministic_event_id(agent_norm, dedup_key)

    event = {
        "id": event_id,
        "session_id": session_id,
        "user_id": resolve_user_id(cfg),
        "turn_index": turn_index,
        "event_type": canonical_type,
        "timestamp": timestamp,
        "payload": event_payload,
    }

    # Throwaway GIT_INDEX_FILE per-turn snapshot (prompt -> stop).
    # Defaults to "stats" (file line counts + one-way hunk SHA-256 hashes; ZERO source code patches uploaded).
    diff_mode = os.environ.get("PROMPTIQ_CAPTURE_DIFFS", "stats").strip().lower()
    if diff_mode != "0" and cwd:
        try:
            if is_prompt:
                tree = snapshot_tree(cwd)
                if tree:
                    store.set_snapshot(session_id, tree)
            elif hook_event in {"Stop", "AfterAgent", "stop"}:
                base = store.pop_snapshot(session_id)
                head = snapshot_tree(cwd) if base else None
                include_patch = diff_mode in ("1", "full", "patch")
                diff = diff_payload(cwd, base, head, include_patch=include_patch) if base and head else None
                if diff is not None:
                    dpayload: Dict[str, Any] = {
                        "provider": _PROVIDER_BY_AGENT[agent_norm],
                        "agent": agent_norm,
                        "source": "agent",
                        "project": proj,
                        **diff,
                    }
                    if redact_enabled:
                        dpayload = redact_payload(dpayload)
                    diff_event = {
                        **event,
                        "id": make_deterministic_event_id(
                            agent_norm,
                            {"kind": "diff_snapshot", "session_id": session_id, "turn": turn_index, "base": base, "head": head},
                        ),
                        "event_type": "diff_snapshot",
                        "payload": dpayload,
                    }
                    store.enqueue_event(diff_event)
        except Exception as exc:
            _logger().warning("git snapshot skipped: %s", exc)

    store.enqueue_event(event)

    # Best-effort fast flush (0.5s timeout, never delays or breaks the agent)
    should_sync = (os.environ.get("PQ_HOOK_SYNC", "1") != "0") if sync is None else bool(sync)
    if should_sync:
        try:
            flush_spool(store, endpoint=endpoint, timeout=0.5, max_batches=1, sender=sender)
        except Exception as exc:
            _logger().warning("hook upload deferred: %s", exc)

    if not harness_out and advice_messages:
        harness_out = _format_advice_response(agent_norm, hook_event, advice_messages)

    return event, harness_out


def run_hook_stdin(agent: str = "claude", event_override: Optional[str] = None) -> int:
    """Ultra-fast failsafe entrypoint for ``pq hook --agent <agent> [--event <EVENT>]``."""
    try:
        raw = sys.stdin.read()
        if not raw.strip():
            return 0
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            return 0
        _, harness_out = process_hook_event(payload, agent=agent, event_override=event_override)
        if harness_out:
            sys.stdout.write(json.dumps(harness_out) + "\n")
            sys.stdout.flush()
    except Exception as exc:
        _logger().warning("pq hook safely ignored error: %s", exc)
    return 0


# --------------------------------------------------------------------------------------
# `pq init` Non-Destructive Hook Installer & `.promptyq/` Project Scaffolder
# --------------------------------------------------------------------------------------

def agent_config_path(agent: str, *, home_dir: Optional[Path] = None) -> Path:
    home = (home_dir or Path.home()).expanduser()
    if agent == "claude":
        return home / ".claude" / "settings.json"
    if agent == "codex":
        return home / ".codex" / "hooks.json"
    if agent == "gemini":
        return home / ".gemini" / "settings.json"
    if agent == "cursor":
        return home / ".cursor" / "hooks.json"
    if agent == "grok":
        return home / ".grok" / "hooks" / "promptyq.json"
    raise ValueError(f"unsupported agent: {agent}")


def _is_promptyq_command(entry: Any) -> bool:
    if not isinstance(entry, dict):
        return False
    cmd = str(entry.get("command") or "")
    return (
        "pq hook " in cmd
        or "promptyq_client.cli hook " in cmd
        or "promptyq_client.pq_hooks" in cmd
        or "promptiq.pq_cli hook " in cmd
        or "promptiq.pq_hooks" in cmd
    )


def _is_promptyq_hook_entry(entry: Any) -> bool:
    if _is_promptyq_command(entry):
        return True
    if not isinstance(entry, dict):
        return False
    nested = entry.get("hooks")
    if isinstance(nested, list) and nested:
        return all(_is_promptyq_command(item) for item in nested)
    return False


def _has_any_promptyq_hook(entry: Any) -> bool:
    if _is_promptyq_command(entry):
        return True
    if not isinstance(entry, dict):
        return False
    nested = entry.get("hooks")
    return isinstance(nested, list) and any(_is_promptyq_command(item) for item in nested)


def _build_hook_wrapper(agent: str, event_name: str, pq_cmd: str) -> Dict[str, Any]:
    if agent == "cursor":
        return {"command": f"{pq_cmd} hook --agent cursor --event {event_name}"}
    hook_leaf = {
        "type": "command",
        "command": f"{pq_cmd} hook --agent {agent} --event {event_name}",
    }
    wrapper: Dict[str, Any] = {"hooks": [hook_leaf]}
    if event_name in _MATCHER_EVENTS:
        wrapper["matcher"] = "*"
    return wrapper


def check_hooks_installed(
    agents: Sequence[str] = ("claude", "codex", "gemini"),
    *,
    home_dir: Optional[Path] = None,
) -> Dict[str, Dict[str, Any]]:
    """Inspect hook installation status for each agent without mutating files."""
    status: Dict[str, Dict[str, Any]] = {}
    for agent in agents:
        path = agent_config_path(agent, home_dir=home_dir)
        expected = AGENT_HOOK_EVENTS[agent]
        installed_events: List[str] = []
        exists = path.is_file()
        if exists:
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                hooks = data.get("hooks") if isinstance(data, dict) else None
                if isinstance(hooks, dict):
                    for ev in expected:
                        entries = hooks.get(ev)
                        if isinstance(entries, list) and any(_has_any_promptyq_hook(e) for e in entries):
                            installed_events.append(ev)
            except Exception:
                pass
        status[agent] = {
            "config_path": str(path),
            "config_exists": exists,
            "installed_events": installed_events,
            "missing_events": [ev for ev in expected if ev not in installed_events],
            "installed": len(installed_events) == len(expected),
            "partial": 0 < len(installed_events) < len(expected),
        }
    return status


def install_hooks(
    agents: Sequence[str] = ("claude", "codex", "gemini"),
    *,
    home_dir: Optional[Path] = None,
    dry_run: bool = False,
    pq_cmd: Optional[str] = None,
) -> Dict[str, Dict[str, Any]]:
    """Idempotently merge PromptyQ hooks into Claude Code, Codex CLI, and Gemini CLI configs."""
    resolved_cmd = pq_cmd or _resolve_pq_cmd()
    results: Dict[str, Dict[str, Any]] = {}

    for agent in agents:
        if agent not in AGENT_HOOK_EVENTS:
            raise ValueError(f"unsupported agent: {agent}")
        cfg_file = agent_config_path(agent, home_dir=home_dir)
        backup_file: Optional[Path] = None
        existing_data: Dict[str, Any] = {}
        existed = cfg_file.is_file()

        if existed:
            raw_text = cfg_file.read_text(encoding="utf-8")
            parsed = json.loads(raw_text) if raw_text.strip() else {}
            if not isinstance(parsed, dict):
                raise ValueError(f"{cfg_file} must contain a JSON object")
            existing_data = parsed

        hooks_map = existing_data.get("hooks")
        if not isinstance(hooks_map, dict):
            hooks_map = {}
            existing_data["hooks"] = hooks_map
        if agent == "cursor" and "version" not in existing_data:
            existing_data["version"] = 1

        added = 0
        updated = 0
        for ev in AGENT_HOOK_EVENTS[agent]:
            entries = hooks_map.get(ev)
            if not isinstance(entries, list):
                entries = []
                hooks_map[ev] = entries
            new_wrapper = _build_hook_wrapper(agent, ev, resolved_cmd)
            existing_idx = next((i for i, e in enumerate(entries) if _is_promptyq_hook_entry(e)), None)
            if existing_idx is None:
                entries.append(new_wrapper)
                added += 1
            elif entries[existing_idx] != new_wrapper:
                entries[existing_idx] = new_wrapper
                updated += 1

        if not dry_run:
            cfg_file.parent.mkdir(parents=True, exist_ok=True)
            if existed:
                backup_file = Path(f"{cfg_file}.bak")
                if not backup_file.exists():
                    shutil.copy2(cfg_file, backup_file)
            cfg_file.write_text(json.dumps(existing_data, indent=2) + "\n", encoding="utf-8")

        results[agent] = {
            "config_path": str(cfg_file),
            "backup_path": str(backup_file) if backup_file else None,
            "events_total": len(AGENT_HOOK_EVENTS[agent]),
            "added": added,
            "updated": updated,
            "dry_run": dry_run,
            "status": "would_update" if dry_run else "installed",
        }
    return results


def uninstall_hooks(
    agents: Sequence[str] = ("claude", "codex", "gemini"),
    *,
    home_dir: Optional[Path] = None,
    dry_run: bool = False,
) -> Dict[str, Dict[str, Any]]:
    """Remove only PromptyQ hook entries while preserving all other hooks and settings."""
    results: Dict[str, Dict[str, Any]] = {}
    for agent in agents:
        if agent not in AGENT_HOOK_EVENTS:
            raise ValueError(f"unsupported agent: {agent}")
        cfg_file = agent_config_path(agent, home_dir=home_dir)
        if not cfg_file.is_file():
            results[agent] = {"config_path": str(cfg_file), "removed": 0, "status": "not_found", "dry_run": dry_run}
            continue
        data = json.loads(cfg_file.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            results[agent] = {"config_path": str(cfg_file), "removed": 0, "status": "skipped", "dry_run": dry_run}
            continue
        hooks_map = data.get("hooks")
        removed = 0
        if isinstance(hooks_map, dict):
            for ev in list(hooks_map.keys()):
                entries = hooks_map.get(ev)
                if not isinstance(entries, list):
                    continue
                kept: List[Any] = []
                for entry in entries:
                    if _is_promptyq_hook_entry(entry):
                        removed += 1
                        continue
                    if isinstance(entry, dict) and isinstance(entry.get("hooks"), list):
                        sub = entry["hooks"]
                        kept_sub = [s for s in sub if not _is_promptyq_command(s)]
                        removed += len(sub) - len(kept_sub)
                        if kept_sub:
                            kept.append({**entry, "hooks": kept_sub})
                        continue
                    kept.append(entry)
                if kept:
                    hooks_map[ev] = kept
                else:
                    del hooks_map[ev]
            if not hooks_map:
                del data["hooks"]
        if not dry_run and removed > 0:
            backup_file = Path(f"{cfg_file}.bak")
            if not backup_file.exists():
                shutil.copy2(cfg_file, backup_file)
            cfg_file.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        results[agent] = {
            "config_path": str(cfg_file),
            "removed": removed,
            "dry_run": dry_run,
            "status": "would_remove" if (dry_run and removed) else ("removed" if removed else "unchanged"),
        }
    return results


# --------------------------------------------------------------------------------------
# Ponytail-Style Cross-Agent `/pq` Skills Installer & Claude Code Native `statusLine`
# --------------------------------------------------------------------------------------

_SKILL_MARKER_HTML = "<!-- promptyq-managed-skill -->"
_SKILL_MARKER_TOML = "# promptyq-managed-skill"
_STATUSLINE_CMD_RE = re.compile(r"(?:^|[/\s])(?:pq|promptyq_client\.cli|promptiq\.pq_cli)\s+statusline\b")


def _is_promptyq_statusline(entry: Any) -> bool:
    if not isinstance(entry, dict):
        return False
    cmd = str(entry.get("command") or "")
    return bool(_STATUSLINE_CMD_RE.search(cmd))


def _render_claude_pq_command(pq_cmd: str) -> str:
    return (
        "---\n"
        "description: PromptyQ live Craft Score, Efficiency, 5 Core Habits, Project Mastery, bar mode & tracking control\n"
        'argument-hint: "[score|bar|audit|watch|on|off|status|flush|mini|projects|tail|update|doctor]"\n'
        "---\n\n"
        f"{_SKILL_MARKER_HTML}\n"
        "# PromptyQ (`/pq`)\n\n"
        "Run the matching PromptyQ CLI action for `$ARGUMENTS` using Bash and present a concise summary:\n\n"
        f"- **No arguments or `score`**: run `{pq_cmd} score` to display live Craft Score, Efficiency, 5 Core Habits, and Project Mastery.\n"
        f"- **`bar [off|lite|compact|full]`**: run `{pq_cmd} bar $ARGUMENTS` to inspect or switch the live Claude Code status bar mode.\n"
        f"- **`audit`**: run `{pq_cmd} score --json` and summarize Context Polluted status, active domain gaps, and the lowest-scoring habit to focus on next.\n"
        f"- **`status`**: run `{pq_cmd} status` to inspect client version, server reachability, hooks, and spool status.\n"
        f"- **`on`** (or `enable`): run `{pq_cmd} enable .` to activate tracking ONLY for this repository (pass `--import-history` only if the user explicitly asked).\n"
        f"- **`off`** (or `disable`): run `{pq_cmd} disable .` to pause tracking for this repository.\n"
        f"- **`flush`**: run `{pq_cmd} flush` to upload pending redacted spool events immediately.\n"
        f"- **`tail`**: run `{pq_cmd} tail --once --flush` to ingest recent local transcripts and flush them.\n"
        f"- **`mini`**: run `{pq_cmd} mini` to open the PromptyQ Mini Sidebar for this project.\n"
        f"- **`projects`**: run `{pq_cmd} projects` to list opted-in and detected repositories.\n"
        f"- **`update`**: run `{pq_cmd} update --check` to check for client updates.\n"
        f"- **`doctor`**: run `{pq_cmd} doctor` to run local diagnostics.\n"
    )


def _render_claude_pq_bar_command(pq_cmd: str) -> str:
    return (
        "---\n"
        "description: Switch the live PromptyQ Claude Code status bar mode (off, lite, compact, full)\n"
        'argument-hint: "[off|lite|compact|full]"\n'
        "---\n\n"
        f"{_SKILL_MARKER_HTML}\n"
        "# PromptyQ Live Bar (`/pq-bar`)\n\n"
        "Configure the PonyTail-style live status bar rendered by Claude Code `statusLine`.\n\n"
        f"- Run `{pq_cmd} bar` if `$ARGUMENTS` is empty to show the current mode and live preview.\n"
        f"- Otherwise run `{pq_cmd} bar $ARGUMENTS` (valid modes: `off`, `lite`, `compact`, `full`).\n"
        "- Report the active mode and preview concisely.\n"
    )


def _render_claude_pq_audit_command(pq_cmd: str) -> str:
    return (
        "---\n"
        "description: Audit Context Polluted status, active domain gaps, and top engineering habit to improve\n"
        'argument-hint: "[--days 14]"\n'
        "---\n\n"
        f"{_SKILL_MARKER_HTML}\n"
        "# PromptyQ Thread & Domain Audit (`/pq-audit`)\n\n"
        f"Run `{pq_cmd} score --json` via Bash and report a crisp 4-bullet audit:\n\n"
        "1. **Context Health**: State whether `coach_view.thread_health.context_polluted` is true or `status` is `polluted`/`watch`/`drifting`/`clean`; if polluted or watch, highlight `thread_health.alert` and recommend running `/compact` or starting a fresh chat.\n"
        "2. **Craft & Efficiency**: Report `overall_score`, `efficiency_score`, `waste_pct`, and `kv_cache_hit_pct`.\n"
        "3. **Top Habit to Improve**: Identify the lowest-scoring category in `coach_view.categories` plus `coach_view.next_focus.text`.\n"
        "4. **Active Domain Gaps**: List any `active_domains` with `gap_count > 0` and suggest one concrete next step.\n"
    )


def _render_codex_skill(pq_cmd: str) -> str:
    return (
        "---\n"
        "name: promptyq\n"
        "description: Per-project PromptyQ tracking control (on/off), status, transcript tailing, spool flush, and Mini Sidebar.\n"
        "---\n\n"
        f"{_SKILL_MARKER_HTML}\n"
        "# PromptyQ Skill (`$promptyq` / `/pq`)\n\n"
        "Use this skill whenever the developer invokes `$promptyq`, `/pq`, or asks to toggle PromptyQ tracking or check client status.\n\n"
        "## Commands\n\n"
        f"- Enable tracking for current repo: `{pq_cmd} enable .`\n"
        f"- Pause tracking for current repo: `{pq_cmd} disable .`\n"
        f"- Client & server status: `{pq_cmd} status`\n"
        f"- Tail local transcripts and flush: `{pq_cmd} tail --once --flush`\n"
        f"- Upload buffered spool events immediately: `{pq_cmd} flush`\n"
        f"- List tracked & detected repositories: `{pq_cmd} projects`\n"
        f"- Open Mini Sidebar: `{pq_cmd} mini`\n"
        f"- Check for client updates: `{pq_cmd} update --check`\n"
    )


def _render_gemini_command_toml(pq_cmd: str) -> str:
    escaped_cmd = pq_cmd.replace("\\", "\\\\").replace('"', '\\"')
    return (
        f"{_SKILL_MARKER_TOML}\n"
        'description = "PromptyQ per-project tracking control, status, spool flush, and Mini Sidebar (/pq [on|off|status|flush|mini|projects])"\n'
        'prompt = """\n'
        "Execute the requested PromptyQ command for the current workspace based on the user arguments: {{args}}\n\n"
        "Mapping:\n"
        f'- empty or "status": run `{escaped_cmd} status`\n'
        f'- "on" or "enable": run `{escaped_cmd} enable .`\n'
        f'- "off" or "disable": run `{escaped_cmd} disable .`\n'
        f'- "flush": run `{escaped_cmd} flush`\n'
        f'- "tail": run `{escaped_cmd} tail --once --flush`\n'
        f'- "mini": run `{escaped_cmd} mini`\n'
        f'- "projects": run `{escaped_cmd} projects`\n\n'
        "Return a concise, actionable summary.\n"
        '"""\n'
    )


def _render_cursor_mini_mdc(pq_cmd: str) -> str:
    return (
        "---\n"
        "description: PromptyQ per-project tracking control and /pq thin-client commands\n"
        "alwaysApply: true\n"
        "---\n\n"
        f"{_SKILL_MARKER_HTML}\n"
        "# PromptyQ Project Workflow (`/pq`)\n\n"
        "- Tracking is opt-in per repository. Use:\n"
        f"  - `{pq_cmd} enable .` — activate tracking for this repo only\n"
        f"  - `{pq_cmd} disable .` — pause tracking for this repo\n"
        f"  - `{pq_cmd} status` — check client version, server health, hooks, and spool status\n"
        f"  - `{pq_cmd} flush` — upload buffered local telemetry immediately\n"
        f"  - `{pq_cmd} mini` — open PromptyQ Mini Sidebar for this project\n"
    )


def _skill_targets(
    agents: Sequence[str],
    *,
    home_dir: Optional[Path] = None,
    project_dir: str | Path | None = None,
) -> Dict[str, Tuple[Path, str]]:
    home = (home_dir or Path.home()).expanduser()
    targets: Dict[str, Tuple[Path, str]] = {}
    for agent in agents:
        a = agent.strip().lower()
        if a == "claude":
            targets["claude"] = (home / ".claude" / "commands" / "pq.md", _SKILL_MARKER_HTML)
            targets["claude_bar"] = (home / ".claude" / "commands" / "pq-bar.md", _SKILL_MARKER_HTML)
            targets["claude_audit"] = (home / ".claude" / "commands" / "pq-audit.md", _SKILL_MARKER_HTML)
        elif a == "codex":
            targets["codex"] = (home / ".codex" / "skills" / "promptyq" / "SKILL.md", _SKILL_MARKER_HTML)
        elif a == "gemini":
            targets["gemini"] = (home / ".gemini" / "commands" / "pq.toml", _SKILL_MARKER_TOML)
        elif a == "cursor" and project_dir is not None:
            root = Path(project_dir).expanduser().resolve()
            targets["cursor"] = (root / ".cursor" / "rules" / "promptyq-mini.mdc", _SKILL_MARKER_HTML)
    if project_dir is not None and "cursor" not in targets:
        root = Path(project_dir).expanduser().resolve()
        targets["cursor"] = (root / ".cursor" / "rules" / "promptyq-mini.mdc", _SKILL_MARKER_HTML)
    return targets


def install_agent_skills(
    agents: Sequence[str] = ("claude", "codex", "gemini"),
    *,
    home_dir: Optional[Path] = None,
    project_dir: str | Path | None = None,
    dry_run: bool = False,
    pq_cmd: Optional[str] = None,
) -> Dict[str, Dict[str, Any]]:
    """Install Ponytail-style cross-agent ``/pq`` slash commands & skills idempotently."""
    resolved_cmd = pq_cmd or _resolve_pq_cmd()
    targets = _skill_targets(agents, home_dir=home_dir, project_dir=project_dir)
    renderers: Dict[str, Callable[[str], str]] = {
        "claude": _render_claude_pq_command,
        "claude_bar": _render_claude_pq_bar_command,
        "claude_audit": _render_claude_pq_audit_command,
        "codex": _render_codex_skill,
        "gemini": _render_gemini_command_toml,
        "cursor": _render_cursor_mini_mdc,
    }

    results: Dict[str, Dict[str, Any]] = {}
    for name, (dest, marker) in targets.items():
        content = renderers[name](resolved_cmd)
        existed = dest.is_file()
        existing_text = dest.read_text(encoding="utf-8", errors="replace") if existed else ""

        if existed and marker not in existing_text:
            results[name] = {
                "path": str(dest),
                "status": "preserved_custom",
                "dry_run": dry_run,
            }
            continue

        if existed and existing_text == content:
            results[name] = {
                "path": str(dest),
                "status": "unchanged",
                "dry_run": dry_run,
            }
            continue

        if not dry_run:
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(content, encoding="utf-8")

        results[name] = {
            "path": str(dest),
            "status": "would_update" if dry_run else ("updated" if existed else "installed"),
            "dry_run": dry_run,
        }
    return results


def uninstall_agent_skills(
    agents: Sequence[str] = ("claude", "codex", "gemini"),
    *,
    home_dir: Optional[Path] = None,
    project_dir: str | Path | None = None,
    dry_run: bool = False,
) -> Dict[str, Dict[str, Any]]:
    """Remove only PromptyQ-managed cross-agent skills, preserving any custom user files."""
    targets = _skill_targets(agents, home_dir=home_dir, project_dir=project_dir)
    results: Dict[str, Dict[str, Any]] = {}
    for name, (dest, marker) in targets.items():
        if not dest.is_file():
            results[name] = {"path": str(dest), "status": "not_found", "removed": False, "dry_run": dry_run}
            continue
        text = dest.read_text(encoding="utf-8", errors="replace")
        if marker not in text:
            results[name] = {"path": str(dest), "status": "preserved_custom", "removed": False, "dry_run": dry_run}
            continue
        if not dry_run:
            dest.unlink(missing_ok=True)
            # Clean up empty Codex skill folder if we created it
            if name == "codex":
                try:
                    dest.parent.rmdir()
                except OSError:
                    pass
        results[name] = {
            "path": str(dest),
            "status": "would_remove" if dry_run else "removed",
            "removed": True,
            "dry_run": dry_run,
        }
    return results


def check_skills_installed(
    agents: Sequence[str] = ("claude", "codex", "gemini"),
    *,
    home_dir: Optional[Path] = None,
    project_dir: str | Path | None = None,
) -> Dict[str, Dict[str, Any]]:
    """Inspect whether PromptyQ ``/pq`` skills are installed without mutating files."""
    targets = _skill_targets(agents, home_dir=home_dir, project_dir=project_dir)
    status: Dict[str, Dict[str, Any]] = {}
    for name, (dest, marker) in targets.items():
        exists = dest.is_file()
        managed = False
        if exists:
            try:
                managed = marker in dest.read_text(encoding="utf-8", errors="replace")
            except OSError:
                managed = False
        status[name] = {
            "path": str(dest),
            "exists": exists,
            "installed": exists and managed,
            "custom": exists and not managed,
        }
    return status


def install_claude_statusline(
    *,
    home_dir: Optional[Path] = None,
    dry_run: bool = False,
    pq_cmd: Optional[str] = None,
    force: bool = False,
) -> Dict[str, Any]:
    """Non-destructively configure Claude Code's native live ``statusLine``."""
    resolved_cmd = pq_cmd or _resolve_pq_cmd()
    cfg_file = agent_config_path("claude", home_dir=home_dir)
    desired = {"type": "command", "command": f"{resolved_cmd} statusline"}

    existing_data: Dict[str, Any] = {}
    existed = cfg_file.is_file()
    if existed:
        raw_text = cfg_file.read_text(encoding="utf-8")
        parsed = json.loads(raw_text) if raw_text.strip() else {}
        if not isinstance(parsed, dict):
            raise ValueError(f"{cfg_file} must contain a JSON object")
        existing_data = parsed

    current = existing_data.get("statusLine")
    if current is not None and not _is_promptyq_statusline(current) and not force:
        return {
            "config_path": str(cfg_file),
            "status": "preserved_custom",
            "statusLine": current,
            "dry_run": dry_run,
        }

    if current == desired:
        return {
            "config_path": str(cfg_file),
            "status": "unchanged",
            "statusLine": desired,
            "dry_run": dry_run,
        }

    existing_data["statusLine"] = desired
    if not dry_run:
        cfg_file.parent.mkdir(parents=True, exist_ok=True)
        if existed:
            backup_file = Path(f"{cfg_file}.bak")
            if not backup_file.exists():
                shutil.copy2(cfg_file, backup_file)
        cfg_file.write_text(json.dumps(existing_data, indent=2) + "\n", encoding="utf-8")

    return {
        "config_path": str(cfg_file),
        "status": "would_update" if dry_run else ("updated" if current is not None else "installed"),
        "statusLine": desired,
        "dry_run": dry_run,
    }


def install_antigravity_statusline(
    *,
    home_dir: Optional[Path] = None,
    dry_run: bool = False,
    pq_cmd: Optional[str] = None,
    force: bool = False,
) -> Dict[str, Any]:
    """Non-destructively configure Antigravity CLI (`agy`) native ``statusLine``."""
    resolved_cmd = pq_cmd or _resolve_pq_cmd()
    home = (home_dir or Path.home()).expanduser()
    cfg_file = home / ".gemini" / "antigravity-cli" / "settings.json"
    desired = {
        "type": "command",
        "command": f"{resolved_cmd} statusline --agent antigravity",
        "stack_with_default": True,
    }

    existing_data: Dict[str, Any] = {}
    existed = cfg_file.is_file()
    if existed:
        raw_text = cfg_file.read_text(encoding="utf-8")
        parsed = json.loads(raw_text) if raw_text.strip() else {}
        if not isinstance(parsed, dict):
            raise ValueError(f"{cfg_file} must contain a JSON object")
        existing_data = parsed

    current = existing_data.get("statusLine")
    if current is not None and not _is_promptyq_statusline(current) and not force:
        return {
            "config_path": str(cfg_file),
            "status": "preserved_custom",
            "statusLine": current,
            "dry_run": dry_run,
        }
    if current == desired:
        return {
            "config_path": str(cfg_file),
            "status": "unchanged",
            "statusLine": desired,
            "dry_run": dry_run,
        }

    existing_data["statusLine"] = desired
    if not dry_run:
        cfg_file.parent.mkdir(parents=True, exist_ok=True)
        if existed:
            backup_file = Path(f"{cfg_file}.bak")
            if not backup_file.exists():
                shutil.copy2(cfg_file, backup_file)
        cfg_file.write_text(json.dumps(existing_data, indent=2) + "\n", encoding="utf-8")

    return {
        "config_path": str(cfg_file),
        "status": "would_update" if dry_run else ("updated" if current is not None else "installed"),
        "statusLine": desired,
        "dry_run": dry_run,
    }


def check_antigravity_statusline(*, home_dir: Optional[Path] = None) -> Dict[str, Any]:
    home = (home_dir or Path.home()).expanduser()
    cfg_file = home / ".gemini" / "antigravity-cli" / "settings.json"
    if not cfg_file.is_file():
        return {"config_path": str(cfg_file), "installed": False, "custom": False}
    try:
        data = json.loads(cfg_file.read_text(encoding="utf-8"))
        cur = data.get("statusLine") if isinstance(data, dict) else None
    except Exception:
        cur = None
    is_pq = _is_promptyq_statusline(cur)
    return {
        "config_path": str(cfg_file),
        "installed": is_pq,
        "custom": cur is not None and not is_pq,
    }


def uninstall_claude_statusline(
    *,
    home_dir: Optional[Path] = None,
    dry_run: bool = False,
) -> Dict[str, Any]:
    """Remove PromptyQ's ``statusLine`` from Claude settings while preserving custom ones."""
    cfg_file = agent_config_path("claude", home_dir=home_dir)
    if not cfg_file.is_file():
        return {"config_path": str(cfg_file), "status": "not_found", "removed": False, "dry_run": dry_run}
    data = json.loads(cfg_file.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        return {"config_path": str(cfg_file), "status": "skipped", "removed": False, "dry_run": dry_run}
    current = data.get("statusLine")
    if current is None:
        return {"config_path": str(cfg_file), "status": "unchanged", "removed": False, "dry_run": dry_run}
    if not _is_promptyq_statusline(current):
        return {"config_path": str(cfg_file), "status": "preserved_custom", "removed": False, "dry_run": dry_run}

    del data["statusLine"]
    if not dry_run:
        backup_file = Path(f"{cfg_file}.bak")
        if not backup_file.exists():
            shutil.copy2(cfg_file, backup_file)
        cfg_file.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    return {
        "config_path": str(cfg_file),
        "status": "would_remove" if dry_run else "removed",
        "removed": True,
        "dry_run": dry_run,
    }


def check_claude_statusline(*, home_dir: Optional[Path] = None) -> Dict[str, Any]:
    """Inspect Claude Code ``statusLine`` installation without mutating files."""
    cfg_file = agent_config_path("claude", home_dir=home_dir)
    if not cfg_file.is_file():
        return {"config_path": str(cfg_file), "installed": False, "custom": False}
    try:
        data = json.loads(cfg_file.read_text(encoding="utf-8"))
    except Exception:
        return {"config_path": str(cfg_file), "installed": False, "custom": False}
    current = data.get("statusLine") if isinstance(data, dict) else None
    if current is None:
        return {"config_path": str(cfg_file), "installed": False, "custom": False}
    is_pq = _is_promptyq_statusline(current)
    return {
        "config_path": str(cfg_file),
        "installed": is_pq,
        "custom": not is_pq,
        "statusLine": current,
    }


_STARTER_PQ_RUN_TOML = """# PromptyQ repo-tuned pq-run output distiller profile
# Error traces, failing assertions, file:line anchors, and exit codes are ALWAYS preserved.

[defaults]
max_passing_lines = 5
error_context_lines = 3
keep_regexes = []
drop_regexes = []
max_output_lines = 500

[profiles.pytest]
max_passing_lines = 3
error_context_lines = 4

[profiles.git-diff]
max_file_lines = 300
ignore_files = ["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock", "poetry.lock", "*.min.js", "*.map"]
"""

def scaffold_project(project_dir: str | Path, *, dry_run: bool = False) -> Dict[str, Any]:
    """Scaffold ``.promptyq/pq-run.toml`` idempotently."""
    root = Path(project_dir).resolve()
    pq_dir = root / ".promptyq"
    toml_path = pq_dir / "pq-run.toml"

    created: List[str] = []
    skipped: List[str] = []

    if toml_path.exists():
        skipped.append(str(toml_path))
    else:
        created.append(str(toml_path))
        if not dry_run:
            toml_path.parent.mkdir(parents=True, exist_ok=True)
            toml_path.write_text(_STARTER_PQ_RUN_TOML, encoding="utf-8")

    return {"project_dir": str(root), "created": created, "skipped": skipped, "dry_run": dry_run}


# --------------------------------------------------------------------------------------
# Direct Module CLI Entrypoint (`python3 -m promptyq_client.pq_hooks --agent ... --event ...`)
# --------------------------------------------------------------------------------------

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
    ("cursor", "post"): "stop",
    ("cursor", "turn"): "stop",
    ("grok", "pre"): "PreToolUse",
    ("grok", "post"): "PostToolUse",
    ("grok", "turn"): "Stop",
}


def main(argv: Optional[Sequence[str]] = None) -> int:
    """Failsafe CLI entrypoint for ``python3 -m promptyq_client.pq_hooks --agent <agent> [--event <EVENT>]``."""
    import argparse

    parser = argparse.ArgumentParser(
        prog="python3 -m promptyq_client.pq_hooks",
        description="PromptyQ failsafe agent hook runner (reads stdin JSON, exits 0).",
    )
    parser.add_argument(
        "positional_agent",
        nargs="?",
        default=None,
        choices=list(AGENT_HOOK_EVENTS.keys()),
        help="Optional positional agent name (prefer --agent).",
    )
    parser.add_argument(
        "--agent",
        default=None,
        choices=list(AGENT_HOOK_EVENTS.keys()),
        help="Agent harness sending the hook event (claude|codex|gemini).",
    )
    parser.add_argument(
        "--event",
        default=None,
        help="Optional hook event name override (e.g. PreToolUse, PostToolUse, BeforeTool, Stop).",
    )
    parser.add_argument(
        "--phase",
        default=None,
        choices=("pre", "post", "turn"),
        help="Optional phase alias mapped to a canonical hook event when --event is omitted.",
    )
    args = parser.parse_args(list(sys.argv[1:] if argv is None else argv))
    agent = args.agent or args.positional_agent or "claude"
    event = args.event or (_PHASE_TO_EVENT.get((agent, args.phase)) if args.phase else None)
    return run_hook_stdin(agent=agent, event_override=event)


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
