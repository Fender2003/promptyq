"""Cross-platform multi-agent detection, session discovery, and single-session ingestion.

Supports 7 local coding-agent harnesses across macOS, Windows, and Linux:
  1. Claude Code  (`~/.claude/projects/.../*.jsonl`)
  2. T3 Code      (`~/.t3/userdata/statev2.sqlite` + Antigravity ACP token enrichment)
  3. Antigravity  (`~/.gemini/antigravity/brain/.../transcript.jsonl` & `antigravity-cli`)
  4. Codex CLI    (`~/.codex/sessions/.../rollout-*.jsonl`)
  5. Cursor       (`~/.cursor/projects/.../agent-transcripts/.../*.jsonl`)
  6. Gemini CLI   (`~/.gemini/tmp/.../chats/session-*.json(l)`)
  7. Grok CLI     (`~/.grok/sessions/.../updates.jsonl`, `chat_history.jsonl`, `summary.json`)

Invariants:
- Pure Python stdlib; zero external dependencies; safe on POSIX and Windows paths.
- Strictly read-only during agent/session discovery (`mode=ro` SQLite with short timeout).
- Folderless, `$HOME`, `/tmp`, Claude `scratch-workspaces`, `.t3/scratch`, and Cursor
  `empty-window` sessions map cleanly to canonical `general-scratch` ("General / Scratch")
  so users can select and evaluate ANY session without creating dozens of scratch IDs.
- Subagent transcripts are NEVER emitted as user `prompt_submitted` events; they are
  captured strictly as structured child-execution telemetry.
- All extracted prompt/output text runs through `redact_sensitive_text()` BEFORE spooling.
"""
from __future__ import annotations

import hashlib
import json
import os
import posixpath
import re
import secrets
import shutil
import sqlite3
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.error import HTTPError, URLError
from urllib.parse import unquote
from urllib.request import Request, urlopen

from .git_snapshot import project_identity
from .pq_hooks import (
    flush_spool,
    is_safe_endpoint,
    load_config,
    make_shared_event_id,
    redact_sensitive_text,
    resolve_server_url,
    resolve_token,
    resolve_user_id,
)
from .pq_projects import (
    load_projects_registry,
    save_projects_registry,
)
from .pq_run import SpoolDB, promptyq_home
from .pq_tailer import (
    TailerOffsetDB,
    _extract_gemini_content_and_images,
    _normalize_timestamp,
    _strip_codex_wrapper_text,
    default_claude_dir,
    default_codex_dir,
    default_gemini_dir,
    parse_claude_transcript,
    parse_codex_transcript,
    parse_gemini_transcript,
)

GENERAL_SCRATCH_PROJECT_ID = "general-scratch"
GENERAL_SCRATCH_PROJECT_NAME = "General / Scratch"

AGENT_SPECS: Tuple[Dict[str, Any], ...] = (
    {
        "id": "claude",
        "label": "Claude Code",
        "short_label": "Claude",
        "provider": "claude_code",
        "bins": ("claude",),
        "plugin_ui": "AbovePrompt Band + Capu",
    },
    {
        "id": "t3code",
        "label": "T3 Code",
        "short_label": "T3 Code",
        "provider": "t3_code",
        "bins": ("t3", "t3-code"),
        "plugin_ui": "Side Panel Session Selector",
    },
    {
        "id": "antigravity",
        "label": "Antigravity",
        "short_label": "Antigravity",
        "provider": "google_antigravity",
        "bins": ("agy", "antigravity"),
        "plugin_ui": "IDE Sidebar + agy statusLine",
    },
    {
        "id": "codex",
        "label": "Codex CLI",
        "short_label": "Codex",
        "provider": "openai_codex",
        "bins": ("codex",),
        "plugin_ui": "statusLine + $promptyq skill",
    },
    {
        "id": "cursor",
        "label": "Cursor",
        "short_label": "Cursor",
        "provider": "cursor_ide",
        "bins": ("cursor", "cursor-agent"),
        "plugin_ui": "Cursor Activity Bar Sidebar + Hooks",
    },
    {
        "id": "gemini",
        "label": "Gemini CLI",
        "short_label": "Gemini",
        "provider": "google_gemini",
        "bins": ("gemini",),
        "plugin_ui": "/pq command + statusLine",
    },
    {
        "id": "grok",
        "label": "Grok CLI",
        "short_label": "Grok",
        "provider": "xai_grok",
        "bins": ("grok",),
        "plugin_ui": "Grok Plugin Marketplace + Hooks",
    },
)

AGENT_LABEL_MAP: Dict[str, str] = {spec["id"]: spec["label"] for spec in AGENT_SPECS}
AGENT_PROVIDER_MAP: Dict[str, str] = {spec["id"]: spec["provider"] for spec in AGENT_SPECS}

_SCRATCH_PATH_MARKERS: Tuple[str, ...] = (
    "/application support/claude/scratch-workspaces",
    "/appdata/roaming/claude/scratch-workspaces",
    "/appdata/local/temp/",
    "/.t3/scratch",
    "/.t3/caches/",
    "/tmp/",
    "/private/tmp/",
    "/var/folders/",
    "/private/var/folders/",
    "/empty-window",
)

_WIN_DRIVE_ROOT_RE = re.compile(r"^[a-zA-Z]:[\\/]?$")
_WIN_SLUG_DRIVE_RE = re.compile(r"^([a-zA-Z])-(.+)$")

_TEST_CMD_RE = re.compile(
    r"(?:^|[\s;&|])(?:pytest|py\.test|python(?:\d+(?:\.\d+)?)?\s+-m\s+pytest|"
    r"(?:npx|pnpm|yarn|bunx)?\s*(?:vitest|jest|mocha|rspec|phpunit)|"
    r"npm\s+(?:run\s+)?test|cargo\s+test|go\s+test|claude\s+plugin\s+test|swift\s+test)\b",
    re.I,
)
_EDIT_TOOL_NAMES = frozenset({
    "edit",
    "write",
    "multiedit",
    "write_file",
    "edit_file",
    "replace",
    "strreplace",
    "str_replace_editor",
    "apply_patch",
    "applypatch",
    "create_file",
    "update_file",
    "delete",
    "notebookedit",
})
_SHELL_TOOL_NAMES = frozenset({
    "bash",
    "shell",
    "run_command",
    "exec_command",
    "run_shell_command",
    "shell_command",
    "terminal",
})

_STRIP_TAG_BLOCKS_RE = re.compile(
    r"<(?:CONTEXT_SUMMARY|t3_code_instructions|runtime_info|ADDITIONAL_METADATA|SYSTEM_MESSAGE|timestamp)>.*?"
    r"</(?:CONTEXT_SUMMARY|t3_code_instructions|runtime_info|ADDITIONAL_METADATA|SYSTEM_MESSAGE|timestamp)>",
    re.S | re.I,
)
_USER_REQ_INNER_RE = re.compile(r"<(?:user_request|user_query)>(.*?)</(?:user_request|user_query)>", re.S | re.I)
_IDE_TAG_ONLY_RE = re.compile(r"^\s*(?:<ide_[a-z0-9_]+[^>]*>.*?</ide_[a-z0-9_]+>\s*)+$", re.S | re.I)
_AG_CONV_ID_RE = re.compile(r"provider-instance(?:%3A|:)antigravity(?:%3A|:)([0-9a-fA-F-]{8,64})")
_AG_WORKSPACE_RE = re.compile(r"Active Workspaces:\s*\n\s*-\s*([^\n\r]+)", re.I)
_HOST_LABEL_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$")
_UNIFIED_HUNK_RE = re.compile(r"^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@", re.M)
_OS_HOME_PREFIX_RE = re.compile(r"^(?:[a-zA-Z]:)?/(?:Users|home)/[^/]+/", re.I)
_WIN_DRIVE_PREFIX_RE = re.compile(r"^[a-zA-Z]:/")
_T3_MAX_FILE_DIFF_CHARS = 16_000
_T3_MAX_TURN_DIFF_CHARS = 64_000
_FAILED_ITEM_STATUSES = frozenset({"failed", "error", "cancelled", "canceled", "rejected"})


def _safe_nonneg_int(val: Any) -> int:
    """Safely parse a non-negative integer (rejects bool and non-numeric values like git binary '-')."""
    if isinstance(val, bool) or val is None:
        return 0
    try:
        return max(0, int(val))
    except (TypeError, ValueError):
        return 0


def sanitize_host_label(raw: Optional[str]) -> str:
    """Validate and return a short non-PII machine/environment label (e.g. 'vps', 'devbox-1')."""
    cleaned = str(raw or "").strip()
    if not cleaned or not _HOST_LABEL_RE.fullmatch(cleaned):
        return ""
    return cleaned


def _strip_prefix_norm(raw: str, prefix: str) -> Optional[str]:
    """Strip directory ``prefix`` from ``raw`` (handling macOS /private symlinks and Windows drive case)."""
    if not prefix:
        return None
    p = _norm_slashes(prefix).rstrip("/")
    if not p:
        return None
    candidates = [p]
    try:
        rp = _norm_slashes(str(Path(prefix).expanduser().resolve())).rstrip("/")
        if rp and rp not in candidates:
            candidates.append(rp)
    except OSError:
        pass
    if p.startswith("/private/"):
        candidates.append(p[len("/private"):])
    elif p.startswith(("/var/", "/tmp/")):
        candidates.append("/private" + p)

    raw_low = raw.lower()
    for cand in candidates:
        if raw.startswith(cand + "/"):
            return raw[len(cand) + 1 :]
        if _WIN_DRIVE_PREFIX_RE.match(cand) and raw_low.startswith(cand.lower() + "/"):
            return raw[len(cand) + 1 :]
    return None


def _relativize_diff_path(
    path: str,
    *,
    ws_root: str = "",
    home_dir: Optional[str | Path] = None,
    strip_diff_prefix: bool = False,
) -> str:
    """Strip workspace root or OS home prefixes so emitted diff headers stay repo-relative and traversal-free."""
    raw = _norm_slashes(str(path or "").split("\t", 1)[0])
    if not raw or raw == "/dev/null":
        return ""
    if strip_diff_prefix and raw.startswith(("a/", "b/")):
        raw = raw[2:]

    stripped = _strip_prefix_norm(raw, ws_root)
    if stripped is not None:
        raw = stripped
    else:
        home_stripped = _strip_prefix_norm(raw, str(_home_root(home_dir)))
        if home_stripped is not None:
            raw = home_stripped
        else:
            raw = _OS_HOME_PREFIX_RE.sub("", raw)
            raw = _WIN_DRIVE_PREFIX_RE.sub("", raw)

    # Collapse slashes and reject any path-traversal escape via `..`
    raw = raw.lstrip("/")
    if not raw:
        return ""
    norm = posixpath.normpath(raw)
    if norm in ("", ".", "..") or norm.startswith("../"):
        return ""
    return norm


def _split_t3code_diff_blocks(lines: List[str]) -> List[List[str]]:
    """Split a multi-file unified diff string into per-file blocks safely."""
    blocks: List[List[str]] = []
    cur: List[str] = []
    in_hunk = False
    has_git_hdr = False
    for idx, line in enumerate(lines):
        is_git_start = line.startswith("diff --git ")
        is_headerless_start = (
            not is_git_start
            and line.startswith("--- ")
            and idx + 1 < len(lines)
            and lines[idx + 1].startswith("+++ ")
            and (
                not cur
                or (
                    in_hunk
                    and idx + 2 < len(lines)
                    and bool(_UNIFIED_HUNK_RE.match(lines[idx + 2]))
                )
            )
        )
        if is_git_start or (is_headerless_start and cur and (in_hunk or has_git_hdr)):
            if cur:
                blocks.append(cur)
            cur = [line]
            in_hunk = False
            has_git_hdr = is_git_start
            continue
        if line.startswith("@@ "):
            in_hunk = True
        cur.append(line)
    if cur:
        blocks.append(cur)
    return blocks


def _normalize_single_t3code_diff_block(
    file_name: str,
    lines: List[str],
    *,
    ws_root: str = "",
    home_dir: Optional[str | Path] = None,
    max_chars: int = _T3_MAX_FILE_DIFF_CHARS,
) -> Optional[Dict[str, Any]]:
    raw_block = "\n".join(lines)
    has_git_hdr = bool(lines) and lines[0].startswith("diff --git ")
    if not has_git_hdr and not _UNIFIED_HUNK_RE.search(raw_block):
        return None

    status = "modified"
    added = 0
    removed = 0
    hunk_start_idx: Optional[int] = None
    in_hunk = False
    header_rel = ""
    old_header_rel = ""
    rename_from = ""
    rename_to = ""

    for idx, line in enumerate(lines):
        if not in_hunk:
            if line.startswith("@@ "):
                hunk_start_idx = idx
                in_hunk = True
                continue
            if line.startswith("diff --git "):
                parts = line.split(" b/", 1)
                if len(parts) == 2 and not header_rel:
                    header_rel = _relativize_diff_path(
                        parts[1], ws_root=ws_root, home_dir=home_dir, strip_diff_prefix=False
                    )
            elif line.startswith("new file mode"):
                status = "added"
            elif line.startswith("deleted file mode"):
                status = "deleted"
            elif line.startswith("rename from "):
                rename_from = _relativize_diff_path(
                    line[len("rename from "):], ws_root=ws_root, home_dir=home_dir, strip_diff_prefix=False
                )
            elif line.startswith("rename to "):
                status = "renamed"
                rename_to = _relativize_diff_path(
                    line[len("rename to "):], ws_root=ws_root, home_dir=home_dir, strip_diff_prefix=False
                )
                if rename_to:
                    header_rel = rename_to
            elif line.startswith("--- "):
                tgt = line[4:].strip().split("\t", 1)[0].strip()
                if tgt == "/dev/null":
                    status = "added"
                elif not old_header_rel:
                    old_header_rel = _relativize_diff_path(
                        tgt, ws_root=ws_root, home_dir=home_dir, strip_diff_prefix=True
                    )
            elif line.startswith("+++ "):
                tgt = line[4:].strip().split("\t", 1)[0].strip()
                if tgt == "/dev/null":
                    status = "deleted"
                else:
                    cand = _relativize_diff_path(
                        tgt, ws_root=ws_root, home_dir=home_dir, strip_diff_prefix=True
                    )
                    if cand:
                        header_rel = cand
            continue

        # Inside a unified diff hunk: count every added/removed line accurately
        if line.startswith("@@ "):
            continue
        if line.startswith("+"):
            added += 1
        elif line.startswith("-"):
            removed += 1

    rel = header_rel or old_header_rel or _relativize_diff_path(
        file_name, ws_root=ws_root, home_dir=home_dir, strip_diff_prefix=False
    )
    if not rel:
        return None

    old_path = rename_from or old_header_rel or rel
    old_hdr = "--- /dev/null" if status == "added" else f"--- a/{old_path}"
    new_hdr = "+++ /dev/null" if status == "deleted" else f"+++ b/{rel}"
    body_lines = lines[hunk_start_idx:] if hunk_start_idx is not None else []
    header_lines = [f"diff --git a/{old_path} b/{rel}"]
    if status == "added":
        header_lines.append("new file mode 100644")
    elif status == "deleted":
        header_lines.append("deleted file mode 100644")
    elif status == "renamed" and rename_from and rename_to:
        header_lines.append(f"rename from {rename_from}")
        header_lines.append(f"rename to {rename_to}")
    if body_lines:
        header_lines.extend([old_hdr, new_hdr])
    patch_text = "\n".join(header_lines + body_lines)

    truncated = False
    if len(patch_text) > max_chars:
        cut = patch_text.rfind("\n", 0, max_chars)
        patch_text = patch_text[: cut if cut > 0 else max_chars]
        truncated = True

    return {
        "path": rel,
        "status": status,
        "added": added,
        "removed": removed,
        "patch": patch_text,
        "truncated": truncated,
    }


def _normalize_t3code_diff_blocks(
    file_name: str,
    diff_str: str,
    *,
    ws_root: str = "",
    home_dir: Optional[str | Path] = None,
    max_chars: int = _T3_MAX_FILE_DIFF_CHARS,
) -> List[Dict[str, Any]]:
    """Convert a single- or multi-file T3 Code ``diffStr`` into redacted canonical unified git diff blocks."""
    raw_diff = str(diff_str or "").strip("\r\n")
    if not raw_diff:
        return []
    redacted = redact_sensitive_text(raw_diff)
    blocks = _split_t3code_diff_blocks(redacted.splitlines())
    out: List[Dict[str, Any]] = []
    for blk in blocks:
        fallback_name = file_name if len(blocks) == 1 else ""
        parsed = _normalize_single_t3code_diff_block(
            fallback_name,
            blk,
            ws_root=ws_root,
            home_dir=home_dir,
            max_chars=max_chars,
        )
        if parsed is not None:
            out.append(parsed)
    return out


def _normalize_t3code_diff_str(
    file_name: str,
    diff_str: str,
    *,
    ws_root: str = "",
    home_dir: Optional[str | Path] = None,
    max_chars: int = _T3_MAX_FILE_DIFF_CHARS,
) -> Optional[Dict[str, Any]]:
    """Return the first normalized diff block for single-file callers."""
    blocks = _normalize_t3code_diff_blocks(
        file_name,
        diff_str,
        ws_root=ws_root,
        home_dir=home_dir,
        max_chars=max_chars,
    )
    return blocks[0] if blocks else None


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _home_root(home_dir: Optional[str | Path] = None) -> Path:
    if home_dir is not None:
        return Path(home_dir).expanduser()
    return Path.home()


def _norm_slashes(p: str) -> str:
    return str(p or "").strip().replace("\\", "/")


def is_scratch_workspace(cwd: str, *, home_dir: Optional[str | Path] = None) -> bool:
    """Return True when ``cwd`` is empty, filesystem root, $HOME, or an ephemeral/scratch folder."""
    raw = str(cwd or "").strip()
    if not raw:
        return True
    if raw in ("/", "\\") or _WIN_DRIVE_ROOT_RE.fullmatch(raw):
        return True

    norm = _norm_slashes(raw).rstrip("/")
    if not norm:
        return True
    low = norm.lower()
    low_trailing = low + "/"

    home_norm = _norm_slashes(str(_home_root(home_dir))).rstrip("/").lower()
    if home_norm and low == home_norm:
        return True

    # When `cwd` lives inside `home_dir`, check scratch markers against the home-relative
    # suffix so a custom/test `home_dir` mounted under `/tmp` or `/var/folders` does not
    # misclassify real repositories inside `home_dir` as scratch.
    check_path = low_trailing
    if home_norm and low.startswith(home_norm + "/"):
        check_path = "/" + low[len(home_norm) + 1 :] + "/"

    if any(marker in check_path for marker in _SCRATCH_PATH_MARKERS):
        return True

    base = norm.rsplit("/", 1)[-1].lower()
    if base in ("empty-window", "no project", "scratch") or base.startswith(("scratch-", "scratch_")):
        return True

    return False


def classify_workspace(
    cwd: str,
    *,
    fallback_name: str = "",
    home_dir: Optional[str | Path] = None,
) -> Dict[str, Any]:
    """Resolve a workspace path into a canonical project dict (or ``general-scratch``)."""
    raw = str(cwd or "").strip()
    if is_scratch_workspace(raw, home_dir=home_dir):
        return {
            "id": GENERAL_SCRATCH_PROJECT_ID,
            "name": GENERAL_SCRATCH_PROJECT_NAME,
            "root": raw,
            "is_scratch": True,
        }

    p = Path(raw)
    try:
        if p.exists():
            ident = project_identity(raw)
            return {
                "id": ident["id"],
                "name": ident["name"] or fallback_name or p.name or "project",
                "root": str(p.resolve()),
                "is_scratch": False,
            }
    except OSError:
        pass

    norm = _norm_slashes(raw).rstrip("/")
    name = (norm.rsplit("/", 1)[-1] if "/" in norm else norm) or fallback_name or "project"
    pid = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]
    return {"id": pid, "name": name, "root": raw, "is_scratch": False}


def decode_cursor_project_slug(slug: str, *, home_dir: Optional[str | Path] = None) -> str:
    """Decode Cursor's project directory slug (macOS/Linux and Windows) back to a real path when possible."""
    raw = str(slug or "").strip()
    if not raw or raw.lower() in ("empty-window", "untitled") or raw.isdigit():
        return ""

    # Windows slug: e.g. C-Users-alice-my-repo
    m_win = _WIN_SLUG_DRIVE_RE.match(raw)
    if m_win:
        drive = m_win.group(1).upper()
        rest = m_win.group(2)
        home = _home_root(home_dir)
        home_parts = _norm_slashes(str(home)).strip("/").split("/")
        if len(home_parts) >= 2 and home_parts[0].rstrip(":").upper() == drive:
            prefix = "-".join(home_parts[1:])
            if rest == prefix:
                return str(home)
            if rest.startswith(prefix + "-"):
                tail = rest[len(prefix) + 1 :]
                cand = home / tail
                if cand.exists():
                    return str(cand)
                joined_home = "\\".join(home_parts[1:])
                return f"{drive}:\\{joined_home}\\{tail}"
        rest_win = rest.replace("-", "\\")
        return f"{drive}:\\{rest_win}"

    # POSIX slug: e.g. Users-dhruv-promptIQ_3.0 (repo names themselves may contain hyphens!)
    home = _home_root(home_dir)
    home_slug = _norm_slashes(str(home)).strip("/").replace("/", "-")
    if home_slug and raw == home_slug:
        return str(home)
    if home_slug and raw.startswith(home_slug + "-"):
        tail = raw[len(home_slug) + 1 :]
        # Prefer direct child under $HOME if it exists (handles hyphenated repo names like `hc-lab-dpu`)
        direct = home / tail
        if direct.exists():
            return str(direct)
        # Walk greedily matching existing directory segments
        cur = home
        parts = tail.split("-")
        i = 0
        while i < len(parts):
            matched = False
            for j in range(len(parts), i, -1):
                seg = "-".join(parts[i:j])
                nxt = cur / seg
                if nxt.exists():
                    cur = nxt
                    i = j
                    matched = True
                    break
            if not matched:
                cur = cur / "-".join(parts[i:])
                break
        return str(cur)

    if raw.lower().startswith(("var-folders-", "private-var-folders-", "tmp-", "private-tmp-")):
        return f"/{raw.replace('-', '/')}"

    return "/" + raw.replace("-", "/")


def _clean_preview(text: str, max_len: int = 120) -> str:
    cleaned = redact_sensitive_text(str(text or ""))
    cleaned = re.sub(r"[\x00-\x1f\x7f]+", " ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) <= max_len:
        return cleaned
    return cleaned[: max_len - 1].rstrip() + "…"


def extract_antigravity_human_prompt(raw: str) -> str:
    """Strip Antigravity / T3 Code wrapper XML blocks and return the real human prompt text."""
    text = str(raw or "").strip()
    if not text:
        return ""
    stripped = _STRIP_TAG_BLOCKS_RE.sub("", text).strip()
    # Unwrap nested <USER_REQUEST> / <user_request> blocks cleanly
    for _ in range(3):
        m = _USER_REQ_INNER_RE.search(stripped)
        if not m:
            break
        stripped = _STRIP_TAG_BLOCKS_RE.sub("", m.group(1)).strip()
    # Remove any lingering bare wrapper tags
    stripped = re.sub(r"</?(?:USER_REQUEST|user_request|user_query)>", "", stripped, flags=re.I).strip()
    if not stripped or _IDE_TAG_ONLY_RE.fullmatch(stripped):
        return ""
    return stripped


def extract_cursor_human_prompt(raw: str) -> str:
    """Strip Cursor `<timestamp>` / `<user_query>` XML wrappers and return the human prompt text."""
    text = str(raw or "").strip()
    if not text:
        return ""
    stripped = _STRIP_TAG_BLOCKS_RE.sub("", text).strip()
    m = _USER_REQ_INNER_RE.search(stripped)
    if m:
        stripped = m.group(1).strip()
    stripped = re.sub(r"</?(?:user_query|attached_files)>", "", stripped, flags=re.I).strip()
    if not stripped or _IDE_TAG_ONLY_RE.fullmatch(stripped):
        return ""
    return stripped


# --------------------------------------------------------------------------------------
# Cross-Platform Agent Root Resolvers (macOS + Windows + Linux)
# --------------------------------------------------------------------------------------

def default_t3_userdata_dirs(home_dir: Optional[str | Path] = None) -> List[Path]:
    env_dir = (
        os.environ.get("PROMPTYQ_T3_DIR")
        or os.environ.get("T3_USERDATA_DIR")
        or os.environ.get("T3_STATE_DIR")
    )
    if env_dir:
        return [Path(env_dir).expanduser()]
    home = _home_root(home_dir)
    cands = [home / ".t3" / "userdata"]
    appdata = os.environ.get("APPDATA")
    if appdata:
        cands.append(Path(appdata) / "T3 Code" / "userdata")
        cands.append(Path(appdata) / "t3-code" / "userdata")
    xdg_cfg = os.environ.get("XDG_CONFIG_HOME")
    if xdg_cfg:
        cands.append(Path(xdg_cfg) / "T3 Code" / "userdata")
        cands.append(Path(xdg_cfg) / "t3-code" / "userdata")
    xdg_data = os.environ.get("XDG_DATA_HOME")
    if xdg_data:
        cands.append(Path(xdg_data) / "t3-code" / "userdata")
    cands.extend([
        home / ".config" / "T3 Code" / "userdata",
        home / ".config" / "t3-code" / "userdata",
        home / ".local" / "share" / "t3-code" / "userdata",
        home / "Library" / "Application Support" / "T3 Code" / "userdata",
    ])
    out: List[Path] = []
    seen: set[str] = set()
    for p in cands:
        key = str(p)
        if key not in seen:
            seen.add(key)
            out.append(p)
    return out


def default_antigravity_brain_roots(home_dir: Optional[str | Path] = None) -> List[Tuple[Path, str]]:
    """Return ``(brain_dir, origin)`` roots for standalone Antigravity IDE/CLI and T3 ACP."""
    env_dir = os.environ.get("PROMPTYQ_ANTIGRAVITY_DIR")
    if env_dir:
        return [(Path(env_dir).expanduser(), "standalone")]
    home = _home_root(home_dir)
    roots: List[Tuple[Path, str]] = [
        (home / ".gemini" / "antigravity" / "brain", "antigravity_ide"),
        (home / ".gemini" / "antigravity-cli" / "brain", "antigravity_cli"),
    ]
    for t3_ud in default_t3_userdata_dirs(home):
        ag_prov = t3_ud / "providers" / "antigravity"
        if ag_prov.is_dir():
            for brain in ag_prov.glob("*/antigravity-acp/brain"):
                if brain.is_dir():
                    roots.append((brain, "t3_acp"))
    return roots


def default_cursor_dir(home_dir: Optional[str | Path] = None) -> Path:
    env_dir = os.environ.get("PROMPTYQ_CURSOR_DIR") or os.environ.get("CURSOR_HOME")
    if env_dir:
        return Path(env_dir).expanduser()
    return _home_root(home_dir) / ".cursor"


def default_grok_dir(home_dir: Optional[str | Path] = None) -> Path:
    env_dir = os.environ.get("PROMPTYQ_GROK_DIR") or os.environ.get("GROK_HOME")
    if env_dir:
        return Path(env_dir).expanduser()
    return _home_root(home_dir) / ".grok"


def _resolve_claude_projects_dir(home_dir: Optional[str | Path] = None) -> Path:
    if home_dir is not None and not (os.environ.get("PROMPTYQ_CLAUDE_DIR") or os.environ.get("PQ_CLAUDE_DIR")):
        return _home_root(home_dir) / ".claude" / "projects"
    return default_claude_dir()


def _resolve_codex_sessions_dirs(home_dir: Optional[str | Path] = None) -> List[Path]:
    if home_dir is not None and not (
        os.environ.get("PROMPTYQ_CODEX_DIR") or os.environ.get("PQ_CODEX_DIR") or os.environ.get("CODEX_HOME")
    ):
        base = _home_root(home_dir) / ".codex"
        return [base / "sessions", base / "archived_sessions"]
    codex_home = os.environ.get("CODEX_HOME")
    if codex_home and not (os.environ.get("PROMPTYQ_CODEX_DIR") or os.environ.get("PQ_CODEX_DIR")):
        base = Path(codex_home).expanduser()
        return [base / "sessions", base / "archived_sessions"]
    sdir = default_codex_dir()
    return [sdir, sdir.parent / "archived_sessions"]


def _resolve_gemini_tmp_dir(home_dir: Optional[str | Path] = None) -> Path:
    if home_dir is not None and not (os.environ.get("PROMPTYQ_GEMINI_DIR") or os.environ.get("PQ_GEMINI_DIR")):
        return _home_root(home_dir) / ".gemini" / "tmp"
    return default_gemini_dir()


def _open_sqlite_readonly(db_path: Path, timeout: float = 2.0) -> Optional[sqlite3.Connection]:
    if not db_path.is_file():
        return None
    try:
        uri = f"{db_path.resolve().as_uri()}?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=timeout)
        conn.row_factory = sqlite3.Row
        return conn
    except sqlite3.Error:
        return None


# --------------------------------------------------------------------------------------
# Per-Agent Fast Session Discovery (Read-Only)
# --------------------------------------------------------------------------------------

_CLAUDE_WRAPPER_RE = re.compile(
    r"<(?:ide_opened_file|ide_selection|command-message|command-name|command-args|local-command-[a-z-]+|system-reminder)>.*?"
    r"</(?:ide_opened_file|ide_selection|command-message|command-name|command-args|local-command-[a-z-]+|system-reminder)>",
    re.S | re.I,
)
_PASTED_TAG_RE = re.compile(r"</?pasted_content[^>]*>", re.I)
_COMPACT_CONT_PREFIX = "this session is being continued from a previous conversation"


def _extract_claude_user_text(content: Any) -> str:
    parts: List[str] = []
    if isinstance(content, str):
        parts.append(content)
    elif isinstance(content, list):
        for blk in content:
            if isinstance(blk, str):
                parts.append(blk)
            elif isinstance(blk, dict):
                btype = str(blk.get("type") or "").lower()
                if btype == "tool_result":
                    continue
                if btype in ("text", "input_text"):
                    parts.append(str(blk.get("text") or ""))
    joined = _CLAUDE_WRAPPER_RE.sub("", "\n".join(parts))
    joined = _PASTED_TAG_RE.sub("", joined).strip()
    return joined


def _discover_claude_sessions(
    cutoff_epoch: float,
    home_dir: Optional[str | Path],
    limit: int,
) -> List[Dict[str, Any]]:
    root = _resolve_claude_projects_dir(home_dir)
    if not root.is_dir():
        return []
    candidates: List[Tuple[float, Path]] = []
    try:
        for p in root.rglob("*.jsonl"):
            if "subagents" in p.parts:
                continue
            try:
                st = p.stat()
            except OSError:
                continue
            if st.st_size <= 0 or st.st_mtime < cutoff_epoch:
                continue
            candidates.append((st.st_mtime, p))
    except OSError:
        return []

    candidates.sort(key=lambda x: x[0], reverse=True)
    sessions: List[Dict[str, Any]] = []
    for mtime, fpath in candidates[: max(limit * 2, 40)]:
        sid = fpath.stem
        cwd = ""
        first_prompt = ""
        prompt_count = 0
        try:
            with fpath.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    try:
                        rec = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(rec, dict):
                        continue
                    if not cwd and isinstance(rec.get("cwd"), str) and rec["cwd"].strip():
                        cwd = rec["cwd"].strip()
                    if isinstance(rec.get("sessionId"), str) and rec["sessionId"].strip():
                        sid = rec["sessionId"].strip()
                    rtype = str(rec.get("type") or "").strip().lower()
                    if rtype == "user" and not rec.get("isMeta") and not rec.get("isSidechain"):
                        msg = rec.get("message")
                        content = msg.get("content") if isinstance(msg, dict) else rec.get("content")
                        ptxt = _extract_claude_user_text(content)
                        if ptxt:
                            is_compact_cont = bool(rec.get("isCompactSummary")) or ptxt.lower().startswith(_COMPACT_CONT_PREFIX)
                            if not is_compact_cont:
                                prompt_count += 1
                                if not first_prompt:
                                    first_prompt = ptxt
                            elif not first_prompt:
                                first_prompt = ptxt
        except OSError:
            continue
        if prompt_count == 0:
            continue
        proj = classify_workspace(cwd, fallback_name=fpath.parent.name, home_dir=home_dir)
        updated_iso = datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat()
        title = _clean_preview(first_prompt, 84) or f"{proj['name']} session"
        sessions.append({
            "session_id": sid,
            "agent": "claude",
            "agent_label": AGENT_LABEL_MAP["claude"],
            "provider": AGENT_PROVIDER_MAP["claude"],
            "title": title,
            "preview": _clean_preview(first_prompt, 120),
            "project_id": proj["id"],
            "project_name": proj["name"],
            "project_path": proj["root"],
            "is_scratch": bool(proj["is_scratch"]),
            "updated_at": updated_iso,
            "prompt_count": prompt_count,
            "source_path": str(fpath),
            "source_kind": "claude_jsonl",
        })
        if len(sessions) >= limit:
            break
    return sessions


def _discover_codex_sessions(
    cutoff_epoch: float,
    home_dir: Optional[str | Path],
    limit: int,
) -> List[Dict[str, Any]]:
    candidates: List[Tuple[float, Path]] = []
    for sdir in _resolve_codex_sessions_dirs(home_dir):
        if not sdir.is_dir():
            continue
        try:
            for p in sdir.rglob("rollout-*.jsonl"):
                try:
                    st = p.stat()
                except OSError:
                    continue
                if st.st_size <= 0 or st.st_mtime < cutoff_epoch:
                    continue
                candidates.append((st.st_mtime, p))
        except OSError:
            continue

    candidates.sort(key=lambda x: x[0], reverse=True)
    sessions: List[Dict[str, Any]] = []
    for mtime, fpath in candidates[: max(limit * 2, 40)]:
        sid = fpath.stem
        cwd = ""
        first_prompt = ""
        prompt_count = 0
        try:
            with fpath.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    try:
                        rec = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(rec, dict):
                        continue
                    payload = rec.get("payload") if isinstance(rec.get("payload"), dict) else {}
                    if rec.get("type") == "session_meta":
                        if isinstance(payload.get("id"), str) and payload["id"].strip():
                            sid = payload["id"].strip()
                        if isinstance(payload.get("cwd"), str) and payload["cwd"].strip():
                            cwd = payload["cwd"].strip()
                    elif not cwd and isinstance(rec.get("cwd"), str) and rec["cwd"].strip():
                        cwd = rec["cwd"].strip()
                    rtype = str(rec.get("type") or "").strip().lower()
                    if rtype == "event_msg" and str(payload.get("type") or "").lower() == "user_message":
                        raw_msg = str(payload.get("message") or payload.get("text") or "")
                        cleaned = _strip_codex_wrapper_text(raw_msg)
                        if cleaned:
                            prompt_count += 1
                            if not first_prompt:
                                first_prompt = cleaned
                    elif rtype == "response_item" and str(payload.get("role") or "").lower() == "user":
                        content = payload.get("content")
                        parts: List[str] = []
                        if isinstance(content, str):
                            parts.append(content)
                        elif isinstance(content, list):
                            for b in content:
                                if isinstance(b, dict) and b.get("type") in ("input_text", "text"):
                                    parts.append(str(b.get("text") or ""))
                        cleaned = _strip_codex_wrapper_text("\n".join(parts))
                        if cleaned and prompt_count == 0:
                            prompt_count += 1
                            first_prompt = cleaned
        except OSError:
            continue
        if prompt_count == 0:
            continue
        proj = classify_workspace(cwd, home_dir=home_dir)
        updated_iso = datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat()
        sessions.append({
            "session_id": sid,
            "agent": "codex",
            "agent_label": AGENT_LABEL_MAP["codex"],
            "provider": AGENT_PROVIDER_MAP["codex"],
            "title": _clean_preview(first_prompt, 84) or f"{proj['name']} Codex session",
            "preview": _clean_preview(first_prompt, 120),
            "project_id": proj["id"],
            "project_name": proj["name"],
            "project_path": proj["root"],
            "is_scratch": bool(proj["is_scratch"]),
            "updated_at": updated_iso,
            "prompt_count": prompt_count,
            "source_path": str(fpath),
            "source_kind": "codex_jsonl",
        })
        if len(sessions) >= limit:
            break
    return sessions


def _discover_gemini_sessions(
    cutoff_epoch: float,
    home_dir: Optional[str | Path],
    limit: int,
) -> List[Dict[str, Any]]:
    root = _resolve_gemini_tmp_dir(home_dir)
    if not root.is_dir():
        return []
    candidates: List[Tuple[float, Path]] = []
    try:
        for pat in ("**/chats/session-*.json", "**/chats/session-*.jsonl"):
            for p in root.glob(pat):
                try:
                    st = p.stat()
                except OSError:
                    continue
                if st.st_size <= 0 or st.st_mtime < cutoff_epoch:
                    continue
                candidates.append((st.st_mtime, p))
    except OSError:
        return []

    candidates.sort(key=lambda x: x[0], reverse=True)
    sessions: List[Dict[str, Any]] = []
    for mtime, fpath in candidates[: max(limit * 2, 40)]:
        sid = fpath.stem
        cwd = ""
        first_prompt = ""
        prompt_count = 0
        try:
            if fpath.suffix.lower() == ".json":
                data = json.loads(fpath.read_text(encoding="utf-8", errors="replace"))
                if isinstance(data, dict):
                    sid = str(data.get("sessionId") or data.get("session_id") or sid)
                    cwd = str(data.get("cwd") or data.get("workspace") or "")
                    for m in data.get("messages") or []:
                        if not isinstance(m, dict):
                            continue
                        if str(m.get("type") or m.get("role") or "").lower() == "user":
                            ptxt, _ = _extract_gemini_content_and_images(m.get("content") if "content" in m else m.get("parts"))
                            if ptxt.strip():
                                prompt_count += 1
                                if not first_prompt:
                                    first_prompt = ptxt.strip()
            else:
                with fpath.open("r", encoding="utf-8", errors="replace") as fh:
                    for line in fh:
                        if not line.strip():
                            continue
                        try:
                            rec = json.loads(line)
                        except json.JSONDecodeError:
                            continue
                        if not isinstance(rec, dict):
                            continue
                        if not cwd and isinstance(rec.get("cwd"), str):
                            cwd = rec["cwd"].strip()
                        if str(rec.get("type") or rec.get("role") or "").lower() == "user":
                            ptxt, _ = _extract_gemini_content_and_images(rec.get("content") if "content" in rec else rec.get("parts"))
                            if ptxt.strip():
                                prompt_count += 1
                                if not first_prompt:
                                    first_prompt = ptxt.strip()
        except (OSError, json.JSONDecodeError):
            continue
        if prompt_count == 0:
            continue
        proj = classify_workspace(cwd, home_dir=home_dir)
        updated_iso = datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat()
        sessions.append({
            "session_id": sid,
            "agent": "gemini",
            "agent_label": AGENT_LABEL_MAP["gemini"],
            "provider": AGENT_PROVIDER_MAP["gemini"],
            "title": _clean_preview(first_prompt, 84) or f"{proj['name']} Gemini session",
            "preview": _clean_preview(first_prompt, 120),
            "project_id": proj["id"],
            "project_name": proj["name"],
            "project_path": proj["root"],
            "is_scratch": bool(proj["is_scratch"]),
            "updated_at": updated_iso,
            "prompt_count": prompt_count,
            "source_path": str(fpath),
            "source_kind": "gemini_session",
        })
        if len(sessions) >= limit:
            break
    return sessions


def _discover_t3code_sessions(
    cutoff_iso: str,
    home_dir: Optional[str | Path],
    limit: int,
) -> Tuple[List[Dict[str, Any]], set[str]]:
    """Return T3 Code threads plus the set of linked Antigravity brain conversation IDs."""
    sessions: List[Dict[str, Any]] = []
    linked_ag_convs: set[str] = set()
    for ud in default_t3_userdata_dirs(home_dir):
        db_path = ud / "statev2.sqlite"
        conn = _open_sqlite_readonly(db_path)
        if conn is None:
            continue
        try:
            tables = {
                str(r[0])
                for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            }
            if "orchestration_v2_projection_threads" not in tables:
                continue

            has_projects = "projection_projects" in tables
            has_msgs = "orchestration_v2_projection_messages" in tables
            has_items = "orchestration_v2_projection_turn_items" in tables

            if has_items:
                for row in conn.execute(
                    "SELECT DISTINCT substr(turn_item_id, 1, 180) AS tid FROM orchestration_v2_projection_turn_items "
                    "WHERE turn_item_id LIKE '%antigravity%'"
                ).fetchall():
                    m = _AG_CONV_ID_RE.search(str(row["tid"] or ""))
                    if m:
                        linked_ag_convs.add(m.group(1))

            query = """
                SELECT t.thread_id, t.project_id, t.title, t.default_provider,
                       t.created_at, t.updated_at
            """
            if has_projects:
                query += ", p.title AS project_title, p.workspace_root "
                query += "FROM orchestration_v2_projection_threads t "
                query += "LEFT JOIN projection_projects p ON p.project_id = t.project_id "
            else:
                query += ", '' AS project_title, '' AS workspace_root "
                query += "FROM orchestration_v2_projection_threads t "
            query += """
                WHERE t.deleted_at IS NULL
                  AND t.thread_id NOT LIKE 'thread:subagent:%'
                  AND t.thread_id NOT LIKE 'import:%'
                  AND t.updated_at >= ?
                ORDER BY t.updated_at DESC
                LIMIT ?
            """
            rows = conn.execute(query, (cutoff_iso, max(limit * 2, 40))).fetchall()
            for r in rows:
                tid = str(r["thread_id"] or "").strip()
                if not tid:
                    continue
                prompt_count = 0
                first_prompt = ""
                if has_msgs:
                    cnt_row = conn.execute(
                        "SELECT COUNT(*) AS n FROM orchestration_v2_projection_messages WHERE thread_id = ? AND role = 'user'",
                        (tid,),
                    ).fetchone()
                    prompt_count = int(cnt_row["n"] or 0) if cnt_row else 0
                    first_row = conn.execute(
                        "SELECT payload_json FROM orchestration_v2_projection_messages "
                        "WHERE thread_id = ? AND role = 'user' ORDER BY created_at ASC LIMIT 1",
                        (tid,),
                    ).fetchone()
                    if first_row and first_row["payload_json"]:
                        try:
                            pobj = json.loads(first_row["payload_json"])
                            if isinstance(pobj, dict):
                                first_prompt = str(pobj.get("text") or "").strip()
                        except json.JSONDecodeError:
                            pass
                if prompt_count == 0:
                    continue
                ws_root = str(r["workspace_root"] or "").strip()
                proj_title = str(r["project_title"] or "").strip()
                proj = classify_workspace(ws_root, fallback_name=proj_title, home_dir=home_dir)
                provider_raw = str(r["default_provider"] or "").strip()
                provider_suffix = f" ({provider_raw})" if provider_raw else ""
                title = _clean_preview(str(r["title"] or "") or first_prompt, 84) or f"{proj['name']} thread"
                sessions.append({
                    "session_id": f"t3:{tid}",
                    "agent": "t3code",
                    "agent_label": f"T3 Code{provider_suffix}",
                    "provider": provider_raw or AGENT_PROVIDER_MAP["t3code"],
                    "title": title,
                    "preview": _clean_preview(first_prompt or title, 120),
                    "project_id": proj["id"],
                    "project_name": proj["name"],
                    "project_path": proj["root"],
                    "is_scratch": bool(proj["is_scratch"]),
                    "updated_at": _normalize_timestamp(r["updated_at"]),
                    "prompt_count": prompt_count,
                    "source_path": str(db_path),
                    "source_kind": "t3code_sqlite",
                })
                if len(sessions) >= limit:
                    break
        except sqlite3.Error:
            continue
        finally:
            conn.close()
    return sessions, linked_ag_convs


def _discover_antigravity_sessions(
    cutoff_epoch: float,
    home_dir: Optional[str | Path],
    limit: int,
    linked_t3_convs: set[str],
) -> List[Dict[str, Any]]:
    candidates: List[Tuple[float, Path, str]] = []
    for brain_root, origin in default_antigravity_brain_roots(home_dir):
        if not brain_root.is_dir():
            continue
        try:
            for p in brain_root.glob("*/.system_generated/logs/transcript.jsonl"):
                conv_id = p.parent.parent.parent.name
                if origin == "t3_acp" and conv_id in linked_t3_convs:
                    continue
                try:
                    st = p.stat()
                except OSError:
                    continue
                if st.st_size <= 0 or st.st_mtime < cutoff_epoch:
                    continue
                candidates.append((st.st_mtime, p, origin))
        except OSError:
            continue

    candidates.sort(key=lambda x: x[0], reverse=True)
    sessions: List[Dict[str, Any]] = []
    seen_convs: set[str] = set()
    for mtime, fpath, origin in candidates[: max(limit * 2, 40)]:
        conv_id = fpath.parent.parent.parent.name
        if conv_id in seen_convs:
            continue
        seen_convs.add(conv_id)
        cwd = ""
        first_prompt = ""
        prompt_count = 0
        try:
            with fpath.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    try:
                        rec = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(rec, dict):
                        continue
                    rtype = str(rec.get("type") or "").upper()
                    src = str(rec.get("source") or "").upper()
                    if rtype == "SYSTEM_MESSAGE" and not cwd:
                        m_ws = _AG_WORKSPACE_RE.search(str(rec.get("content") or ""))
                        if m_ws:
                            cwd = m_ws.group(1).strip()
                    elif rtype == "USER_INPUT" and src == "USER_EXPLICIT":
                        cleaned = extract_antigravity_human_prompt(str(rec.get("content") or ""))
                        if cleaned:
                            prompt_count += 1
                            if not first_prompt:
                                first_prompt = cleaned
        except OSError:
            continue
        # Subagent brain conversations have 0 USER_EXPLICIT prompts -> skip from user session list
        if prompt_count == 0:
            continue
        proj = classify_workspace(cwd, home_dir=home_dir)
        updated_iso = datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat()
        sessions.append({
            "session_id": f"ag:{conv_id}",
            "agent": "antigravity",
            "agent_label": AGENT_LABEL_MAP["antigravity"],
            "provider": AGENT_PROVIDER_MAP["antigravity"],
            "title": _clean_preview(first_prompt, 84) or f"{proj['name']} Antigravity session",
            "preview": _clean_preview(first_prompt, 120),
            "project_id": proj["id"],
            "project_name": proj["name"],
            "project_path": proj["root"],
            "is_scratch": bool(proj["is_scratch"]),
            "updated_at": updated_iso,
            "prompt_count": prompt_count,
            "source_path": str(fpath),
            "source_kind": f"antigravity_{origin}",
        })
        if len(sessions) >= limit:
            break
    return sessions


def _discover_cursor_sessions(
    cutoff_epoch: float,
    home_dir: Optional[str | Path],
    limit: int,
) -> List[Dict[str, Any]]:
    projects_dir = default_cursor_dir(home_dir) / "projects"
    if not projects_dir.is_dir():
        return []
    candidates: List[Tuple[float, Path, str]] = []
    try:
        for proj_slug_dir in projects_dir.iterdir():
            if not proj_slug_dir.is_dir():
                continue
            tr_dir = proj_slug_dir / "agent-transcripts"
            if not tr_dir.is_dir():
                continue
            for p in tr_dir.rglob("*.jsonl"):
                if "subagents" in p.parts:
                    continue
                try:
                    st = p.stat()
                except OSError:
                    continue
                if st.st_size <= 0 or st.st_mtime < cutoff_epoch:
                    continue
                candidates.append((st.st_mtime, p, proj_slug_dir.name))
    except OSError:
        return []

    candidates.sort(key=lambda x: x[0], reverse=True)
    sessions: List[Dict[str, Any]] = []
    for mtime, fpath, slug in candidates[: max(limit * 2, 40)]:
        sid = f"cursor:{fpath.stem}"
        first_prompt = ""
        prompt_count = 0
        try:
            with fpath.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    try:
                        rec = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(rec, dict):
                        continue
                    if str(rec.get("role") or "").lower() != "user":
                        continue
                    msg = rec.get("message")
                    content = msg.get("content") if isinstance(msg, dict) else rec.get("content")
                    parts: List[str] = []
                    if isinstance(content, str):
                        parts.append(content)
                    elif isinstance(content, list):
                        for b in content:
                            if isinstance(b, dict) and b.get("type") in ("text", "input_text"):
                                parts.append(str(b.get("text") or ""))
                    cleaned = extract_cursor_human_prompt("\n".join(parts))
                    if cleaned:
                        prompt_count += 1
                        if not first_prompt:
                            first_prompt = cleaned
        except OSError:
            continue
        if prompt_count == 0:
            continue
        decoded_cwd = decode_cursor_project_slug(slug, home_dir=home_dir)
        proj = classify_workspace(decoded_cwd, fallback_name=slug, home_dir=home_dir)
        updated_iso = datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat()
        sessions.append({
            "session_id": sid,
            "agent": "cursor",
            "agent_label": AGENT_LABEL_MAP["cursor"],
            "provider": AGENT_PROVIDER_MAP["cursor"],
            "title": _clean_preview(first_prompt, 84) or f"{proj['name']} Cursor session",
            "preview": _clean_preview(first_prompt, 120),
            "project_id": proj["id"],
            "project_name": proj["name"],
            "project_path": proj["root"],
            "is_scratch": bool(proj["is_scratch"]),
            "updated_at": updated_iso,
            "prompt_count": prompt_count,
            "source_path": str(fpath),
            "source_kind": "cursor_jsonl",
        })
        if len(sessions) >= limit:
            break
    return sessions


def _discover_grok_sessions(
    cutoff_epoch: float,
    home_dir: Optional[str | Path],
    limit: int,
) -> List[Dict[str, Any]]:
    sess_root = default_grok_dir(home_dir) / "sessions"
    if not sess_root.is_dir():
        return []
    candidates: List[Tuple[float, Path]] = []
    try:
        for p in sess_root.rglob("updates.jsonl"):
            try:
                st = p.stat()
            except OSError:
                continue
            if st.st_size > 0 and st.st_mtime >= cutoff_epoch:
                candidates.append((st.st_mtime, p.parent))
        seen_dirs = {d for _, d in candidates}
        for p in sess_root.rglob("chat_history.jsonl"):
            if p.parent in seen_dirs:
                continue
            try:
                st = p.stat()
            except OSError:
                continue
            if st.st_size > 0 and st.st_mtime >= cutoff_epoch:
                candidates.append((st.st_mtime, p.parent))
    except OSError:
        return []

    candidates.sort(key=lambda x: x[0], reverse=True)
    sessions: List[Dict[str, Any]] = []
    for mtime, sdir in candidates[: max(limit * 2, 40)]:
        summary: Dict[str, Any] = {}
        summary_file = sdir / "summary.json"
        if summary_file.is_file():
            try:
                loaded = json.loads(summary_file.read_text(encoding="utf-8", errors="replace"))
                if isinstance(loaded, dict):
                    summary = loaded
            except (OSError, json.JSONDecodeError):
                pass

        raw_sid = str(summary.get("session_id") or summary.get("sessionId") or sdir.name).strip()
        cwd = str(
            summary.get("cwd")
            or summary.get("working_directory")
            or summary.get("workspace")
            or ""
        ).strip()
        if not cwd and sdir.parent != sess_root:
            try:
                decoded = unquote(sdir.parent.name)
                if decoded.startswith("/") or _WIN_DRIVE_ROOT_RE.match(decoded[:3]):
                    cwd = decoded
            except Exception:
                pass

        prompts = _read_grok_user_prompts(sdir)
        prompt_count = len(prompts) or int(summary.get("user_message_count") or 0)
        if prompt_count <= 0:
            continue
        first_prompt = prompts[0] if prompts else str(summary.get("title") or "")
        proj = classify_workspace(cwd, home_dir=home_dir)
        updated_iso = _normalize_timestamp(
            summary.get("updated_at") or summary.get("updatedAt"),
            fallback=datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat(),
        )
        title = _clean_preview(str(summary.get("title") or first_prompt), 84) or f"{proj['name']} Grok session"
        sessions.append({
            "session_id": f"grok:{raw_sid}",
            "agent": "grok",
            "agent_label": AGENT_LABEL_MAP["grok"],
            "provider": AGENT_PROVIDER_MAP["grok"],
            "title": title,
            "preview": _clean_preview(first_prompt or title, 120),
            "project_id": proj["id"],
            "project_name": proj["name"],
            "project_path": proj["root"],
            "is_scratch": bool(proj["is_scratch"]),
            "updated_at": updated_iso,
            "prompt_count": prompt_count,
            "source_path": str(sdir),
            "source_kind": "grok_session_dir",
        })
        if len(sessions) >= limit:
            break
    return sessions


def _read_grok_user_prompts(sdir: Path) -> List[str]:
    """Extract ordered human prompt strings from Grok `updates.jsonl` or `chat_history.jsonl`."""
    prompts: List[str] = []
    updates_file = sdir / "updates.jsonl"
    if updates_file.is_file():
        cur_chunks: List[str] = []
        try:
            with updates_file.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    try:
                        rec = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(rec, dict):
                        continue
                    params = rec.get("params") if isinstance(rec.get("params"), dict) else {}
                    upd = params.get("update") if isinstance(params.get("update"), dict) else {}
                    kind = str(upd.get("sessionUpdate") or upd.get("type") or "").strip().lower()
                    if kind == "user_message_chunk":
                        content = upd.get("content")
                        if isinstance(content, dict):
                            chunk = str(content.get("text") or "")
                        else:
                            chunk = str(content or upd.get("text") or "")
                        if chunk:
                            cur_chunks.append(chunk)
                    else:
                        if cur_chunks:
                            joined = "".join(cur_chunks).strip()
                            if joined:
                                prompts.append(joined)
                            cur_chunks = []
            if cur_chunks:
                joined = "".join(cur_chunks).strip()
                if joined:
                    prompts.append(joined)
        except OSError:
            pass
    if prompts:
        return prompts

    hist_file = sdir / "chat_history.jsonl"
    if hist_file.is_file():
        try:
            with hist_file.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    try:
                        rec = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(rec, dict):
                        continue
                    item_type = str(rec.get("type") or rec.get("role") or "").strip().lower()
                    if item_type == "user":
                        raw = rec.get("content") or rec.get("text") or rec.get("message") or ""
                        if isinstance(raw, list):
                            raw = "\n".join(
                                str(b.get("text") or "") for b in raw if isinstance(b, dict)
                            )
                        txt = str(raw).strip()
                        if txt:
                            prompts.append(txt)
        except OSError:
            pass
    return prompts


def _is_agent_installed(spec: Dict[str, Any], home_dir: Optional[str | Path]) -> bool:
    aid = spec["id"]
    home = _home_root(home_dir)
    if aid == "claude":
        pdir = _resolve_claude_projects_dir(home)
        if pdir.exists() or pdir.parent.exists():
            return True
    elif aid == "t3code":
        if any((d / "statev2.sqlite").is_file() for d in default_t3_userdata_dirs(home)):
            return True
    elif aid == "antigravity":
        if any(r.exists() for r, _ in default_antigravity_brain_roots(home)):
            return True
        if (home / "Library" / "Application Support" / "Antigravity").exists():
            return True
    elif aid == "codex":
        sdirs = _resolve_codex_sessions_dirs(home)
        if any(d.exists() or d.parent.exists() for d in sdirs):
            return True
    elif aid == "cursor":
        if default_cursor_dir(home).exists():
            return True
    elif aid == "gemini":
        gdir = _resolve_gemini_tmp_dir(home)
        if gdir.exists() or gdir.parent.exists():
            return True
    elif aid == "grok":
        if default_grok_dir(home).exists():
            return True
    for b in spec.get("bins") or ():
        if shutil.which(b):
            return True
    return False


def discover_sessions(
    *,
    agent: Optional[str] = None,
    days: int = 90,
    limit: int = 80,
    home_dir: Optional[str | Path] = None,
) -> Dict[str, Any]:
    """Discover installed/active coding agents and their recent local sessions across macOS/Windows/Linux."""
    window_days = max(1, min(365, int(days or 90)))
    max_items = max(1, min(300, int(limit or 80)))
    now_dt = datetime.now(timezone.utc)
    cutoff_dt = now_dt - timedelta(days=window_days)
    cutoff_epoch = cutoff_dt.timestamp()
    cutoff_iso = cutoff_dt.isoformat()

    agent_filter = str(agent or "").strip().lower()
    if agent_filter in ("", "all"):
        agent_filter = ""

    per_agent_limit = max(25, max_items)
    all_sessions: List[Dict[str, Any]] = []
    counts_by_agent: Dict[str, int] = {spec["id"]: 0 for spec in AGENT_SPECS}
    latest_by_agent: Dict[str, str] = {}

    def _add(items: List[Dict[str, Any]]) -> None:
        for item in items:
            aid = str(item.get("agent") or "")
            counts_by_agent[aid] = counts_by_agent.get(aid, 0) + 1
            upd = str(item.get("updated_at") or "")
            if upd and upd > latest_by_agent.get(aid, ""):
                latest_by_agent[aid] = upd
            if not agent_filter or aid == agent_filter:
                all_sessions.append(item)

    # Always run T3 discovery before Antigravity so T3-linked ACP brains aren't duplicated
    t3_sessions, linked_ag_convs = _discover_t3code_sessions(cutoff_iso, home_dir, per_agent_limit)
    _add(t3_sessions)
    _add(_discover_antigravity_sessions(cutoff_epoch, home_dir, per_agent_limit, linked_ag_convs))
    _add(_discover_claude_sessions(cutoff_epoch, home_dir, per_agent_limit))
    _add(_discover_codex_sessions(cutoff_epoch, home_dir, per_agent_limit))
    _add(_discover_cursor_sessions(cutoff_epoch, home_dir, per_agent_limit))
    _add(_discover_gemini_sessions(cutoff_epoch, home_dir, per_agent_limit))
    _add(_discover_grok_sessions(cutoff_epoch, home_dir, per_agent_limit))

    all_sessions.sort(key=lambda s: str(s.get("updated_at") or ""), reverse=True)
    reg = load_projects_registry(home_dir)
    active_sid = str(reg.get("active_session_id") or "").strip()
    evaluated_map = reg.get("evaluated_sessions") if isinstance(reg.get("evaluated_sessions"), dict) else {}

    # Preserve per-agent representation when showing all agents so high-volume agents
    # (e.g. 80 Claude Code transcripts) never hide recent Cursor/T3/Antigravity/Grok sessions.
    if not agent_filter and len(all_sessions) > max_items:
        guaranteed: List[Dict[str, Any]] = []
        seen_ids: set[str] = set()
        per_agent_seen: Dict[str, int] = {}
        for item in all_sessions:
            aid = str(item.get("agent") or "")
            sid = str(item.get("session_id") or "")
            if per_agent_seen.get(aid, 0) < 5 and sid not in seen_ids:
                guaranteed.append(item)
                seen_ids.add(sid)
                per_agent_seen[aid] = per_agent_seen.get(aid, 0) + 1
        trimmed = list(guaranteed)
        for item in all_sessions:
            if len(trimmed) >= max_items:
                break
            sid = str(item.get("session_id") or "")
            if sid not in seen_ids:
                trimmed.append(item)
                seen_ids.add(sid)
        trimmed.sort(key=lambda s: str(s.get("updated_at") or ""), reverse=True)
        trimmed = trimmed[:max_items]
    else:
        trimmed = all_sessions[:max_items]
    for item in trimmed:
        sid = str(item.get("session_id") or "")
        item["active"] = bool(active_sid and sid == active_sid)
        item["evaluated"] = sid in evaluated_map

    agents_out: List[Dict[str, Any]] = []
    for spec in AGENT_SPECS:
        aid = spec["id"]
        installed = _is_agent_installed(spec, home_dir)
        scount = counts_by_agent.get(aid, 0)
        agents_out.append({
            "id": aid,
            "label": spec["label"],
            "short_label": spec["short_label"],
            "provider": spec["provider"],
            "installed": installed,
            "detected": bool(installed or scount > 0),
            "session_count": scount,
            "latest_session_at": latest_by_agent.get(aid) or None,
            "plugin_ui": spec["plugin_ui"],
        })

    return {
        "agents": agents_out,
        "sessions": trimmed,
        "total_sessions": len(all_sessions),
        "active_session_id": active_sid or None,
        "window_days": window_days,
    }


def detect_agents(
    *,
    days: int = 30,
    home_dir: Optional[str | Path] = None,
) -> List[Dict[str, Any]]:
    return discover_sessions(days=days, limit=60, home_dir=home_dir)["agents"]


# --------------------------------------------------------------------------------------
# Canonical Event Extraction for T3 Code, Antigravity, Cursor, and Grok
# --------------------------------------------------------------------------------------

def _is_test_command(cmd: str) -> bool:
    return bool(_TEST_CMD_RE.search(str(cmd or "")))


def _load_antigravity_token_usage(
    conv_id: str,
    home_dir: Optional[str | Path] = None,
) -> List[Dict[str, Any]]:
    """Read `PLANNER_RESPONSE` token/cache/model records from an Antigravity ACP transcript."""
    if not conv_id:
        return []
    for brain_root, _origin in default_antigravity_brain_roots(home_dir):
        cand = brain_root / conv_id / ".system_generated" / "logs" / "transcript.jsonl"
        if not cand.is_file():
            continue
        out: List[Dict[str, Any]] = []
        try:
            with cand.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    try:
                        rec = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(rec, dict):
                        continue
                    if str(rec.get("type") or "").upper() != "PLANNER_RESPONSE":
                        continue
                    out.append({
                        "created_at": _normalize_timestamp(rec.get("created_at")),
                        "model": str(rec.get("model") or ""),
                        "input_tokens": max(0, int(rec.get("input_tokens") or 0)),
                        "cache_read_tokens": max(0, int(rec.get("cache_read_tokens") or 0)),
                        "output_tokens": max(0, int(rec.get("output_tokens") or 0)),
                    })
        except OSError:
            return []
        return out
    return []


def extract_t3code_session_events(
    db_path: Path,
    thread_id: str,
    *,
    user_id: str,
    home_dir: Optional[str | Path] = None,
    host_label: Optional[str] = None,
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Extract canonical PromptyQ events (including file diffs and checkpoints) for one T3 Code thread."""
    raw_tid = thread_id[3:] if thread_id.startswith("t3:") else thread_id
    session_id = f"t3:{raw_tid}"
    clean_host = sanitize_host_label(host_label)
    conn = _open_sqlite_readonly(db_path)
    if conn is None:
        return [], {}

    events: List[Dict[str, Any]] = []
    meta: Dict[str, Any] = {}
    try:
        tables = {
            str(r[0])
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        if not {"orchestration_v2_projection_threads", "orchestration_v2_projection_messages"}.issubset(tables):
            return [], {}
        has_projects_tbl = "projection_projects" in tables
        has_items_tbl = "orchestration_v2_projection_turn_items" in tables
        has_checkpoints_tbl = "orchestration_v2_projection_checkpoints" in tables
        if has_projects_tbl:
            trow = conn.execute(
                """
                SELECT t.thread_id, t.title, t.default_provider, t.created_at, t.updated_at,
                       p.title AS project_title, p.workspace_root
                FROM orchestration_v2_projection_threads t
                LEFT JOIN projection_projects p ON p.project_id = t.project_id
                WHERE t.thread_id = ?
                """,
                (raw_tid,),
            ).fetchone()
        else:
            trow = conn.execute(
                """
                SELECT thread_id, title, default_provider, created_at, updated_at,
                       '' AS project_title, '' AS workspace_root
                FROM orchestration_v2_projection_threads
                WHERE thread_id = ?
                """,
                (raw_tid,),
            ).fetchone()
        if trow is None:
            return [], {}

        ws_root = str(trow["workspace_root"] or "").strip()
        proj_title = str(trow["project_title"] or "").strip()
        proj = classify_workspace(ws_root, fallback_name=proj_title, home_dir=home_dir)
        provider_raw = str(trow["default_provider"] or "t3_code").strip()
        agent_provider = "google_antigravity" if "antigravity" in provider_raw.lower() else (provider_raw or "t3_code")
        meta = {
            "session_id": session_id,
            "project": proj,
            "agent": "t3code",
            "provider": agent_provider,
            "title": _clean_preview(redact_sensitive_text(str(trow["title"] or "")), 84),
        }
        if clean_host:
            meta["host_label"] = clean_host

        msgs = conn.execute(
            """
            SELECT message_id, run_id, role, created_at, payload_json
            FROM orchestration_v2_projection_messages
            WHERE thread_id = ?
            ORDER BY created_at ASC, rowid ASC
            """,
            (raw_tid,),
        ).fetchall()

        turn_items = (
            conn.execute(
                """
                SELECT turn_item_id, run_id, type, status, updated_at, payload_json
                FROM orchestration_v2_projection_turn_items
                WHERE thread_id = ?
                ORDER BY ordinal ASC, updated_at ASC
                """,
                (raw_tid,),
            ).fetchall()
            if has_items_tbl
            else []
        )

        checkpoints: List[Any] = []
        if has_checkpoints_tbl:
            try:
                checkpoints = conn.execute(
                    """
                    SELECT checkpoint_id, run_id, status, captured_at, payload_json
                    FROM orchestration_v2_projection_checkpoints
                    WHERE thread_id = ?
                    ORDER BY captured_at ASC, rowid ASC
                    """,
                    (raw_tid,),
                ).fetchall()
            except sqlite3.Error:
                checkpoints = []

        # Map run_id -> turn_index from ordered user messages
        run_to_turn: Dict[str, int] = {}
        turn_index = 0
        for m in msgs:
            role = str(m["role"] or "").lower()
            rid = str(m["run_id"] or "")
            ts = _normalize_timestamp(m["created_at"])
            pobj: Dict[str, Any] = {}
            if m["payload_json"]:
                try:
                    loaded = json.loads(m["payload_json"])
                    if isinstance(loaded, dict):
                        pobj = loaded
                except json.JSONDecodeError:
                    pass
            text = str(pobj.get("text") or "").strip()
            if role == "user":
                if not text:
                    continue
                turn_index += 1
                if rid:
                    run_to_turn[rid] = turn_index
                redacted = redact_sensitive_text(text)
                prompt_payload: Dict[str, Any] = {
                    "provider": agent_provider,
                    "agent": "t3code",
                    "source": "tailer",
                    "cwd": ws_root,
                    "project": proj,
                    "prompt": redacted,
                    "text": redacted,
                    "thread_title": meta["title"],
                }
                if clean_host:
                    prompt_payload["host_label"] = clean_host
                events.append({
                    "id": make_shared_event_id("t3code", session_id, "prompt_submitted", extra={"msg": str(m["message_id"])}),
                    "session_id": session_id,
                    "user_id": user_id,
                    "turn_index": turn_index,
                    "event_type": "prompt_submitted",
                    "timestamp": ts,
                    "payload": prompt_payload,
                })
            elif role == "assistant":
                t_idx = run_to_turn.get(rid, max(1, turn_index))
                if text:
                    events.append({
                        "id": make_shared_event_id("t3code", session_id, "response_received", extra={"msg": str(m["message_id"])}),
                        "session_id": session_id,
                        "user_id": user_id,
                        "turn_index": t_idx,
                        "event_type": "response_received",
                        "timestamp": ts,
                        "payload": {
                            "provider": agent_provider,
                            "agent": "t3code",
                            "source": "tailer",
                            "cwd": ws_root,
                            "project": proj,
                            "response_length": len(text),
                            "text_preview": redact_sensitive_text(text[:240]),
                        },
                    })

        # Accumulate per-turn file diffs from file_change turn items + git checkpoints
        # turn_diffs[t_idx] = {"ts": str, "patches": List[str], "files": Dict[path, dict], "truncated": bool}
        turn_diffs: Dict[int, Dict[str, Any]] = {}

        def _ensure_turn_diff(t_i: int, ts_val: str) -> Dict[str, Any]:
            bucket = turn_diffs.get(t_i)
            if bucket is None:
                bucket = {"ts": ts_val, "patches": [], "files": {}, "truncated": False}
                turn_diffs[t_i] = bucket
            elif ts_val > bucket["ts"]:
                bucket["ts"] = ts_val
            return bucket

        # Discover any linked Antigravity conversation IDs for exact token/cache enrichment
        ag_conv_ids: List[str] = []
        seen_ag: set[str] = set()
        for it in turn_items:
            iid = str(it["turn_item_id"] or "")
            m_ag = _AG_CONV_ID_RE.search(iid)
            if m_ag and m_ag.group(1) not in seen_ag:
                seen_ag.add(m_ag.group(1))
                ag_conv_ids.append(m_ag.group(1))

            itype = str(it["type"] or "").lower()
            istatus = str(it["status"] or "").lower()
            rid = str(it["run_id"] or "")
            t_idx = run_to_turn.get(rid, max(1, turn_index))
            ts = _normalize_timestamp(it["updated_at"])
            pobj = {}
            if it["payload_json"]:
                try:
                    loaded = json.loads(it["payload_json"])
                    if isinstance(loaded, dict):
                        pobj = loaded
                except json.JSONDecodeError:
                    pass

            if itype == "command_execution":
                cmd = redact_sensitive_text(str(pobj.get("input") or ""))
                exit_code = pobj.get("exitCode")
                exit_int = int(exit_code) if isinstance(exit_code, int) else (0 if istatus == "completed" else None)
                out_preview = redact_sensitive_text(str(pobj.get("output") or "")[:400])
                ev_type = "test_run" if _is_test_command(cmd) else "command_completed"
                events.append({
                    "id": make_shared_event_id("t3code", session_id, ev_type, extra={"item": iid}),
                    "session_id": session_id,
                    "user_id": user_id,
                    "turn_index": t_idx,
                    "event_type": ev_type,
                    "timestamp": ts,
                    "payload": {
                        "provider": agent_provider,
                        "agent": "t3code",
                        "source": "tailer",
                        "cwd": ws_root,
                        "project": proj,
                        "tool_name": "run_command",
                        "command": cmd,
                        "exit_code": exit_int,
                        "passed": exit_int == 0 if exit_int is not None else None,
                        "output_preview": out_preview,
                    },
                })
            elif itype == "file_change":
                if istatus in _FAILED_ITEM_STATUSES:
                    continue
                fname = str(pobj.get("fileName") or pobj.get("path") or "").strip()
                raw_diff = str(pobj.get("diffStr") or pobj.get("diff") or pobj.get("patch") or "")
                parsed_blocks = _normalize_t3code_diff_blocks(
                    fname,
                    raw_diff,
                    ws_root=ws_root,
                    home_dir=home_dir,
                )
                if parsed_blocks:
                    bucket = _ensure_turn_diff(t_idx, ts)
                    file_paths: List[str] = []
                    total_added = 0
                    total_removed = 0
                    for pb in parsed_blocks:
                        rp = pb["path"]
                        if rp not in file_paths:
                            file_paths.append(rp)
                        total_added += pb["added"]
                        total_removed += pb["removed"]
                        bucket["patches"].append(pb["patch"])
                        if pb["truncated"]:
                            bucket["truncated"] = True
                        existing_meta = bucket["files"].get(rp)
                        if existing_meta is None:
                            bucket["files"][rp] = {
                                "path": rp,
                                "status": pb["status"],
                                "added": pb["added"],
                                "removed": pb["removed"],
                            }
                        else:
                            existing_meta["added"] = int(existing_meta.get("added") or 0) + pb["added"]
                            existing_meta["removed"] = int(existing_meta.get("removed") or 0) + pb["removed"]
                            if pb["status"] != "modified":
                                existing_meta["status"] = pb["status"]
                    events.append({
                        "id": make_shared_event_id("t3code", session_id, "file_edited", extra={"item": iid}),
                        "session_id": session_id,
                        "user_id": user_id,
                        "turn_index": t_idx,
                        "event_type": "file_edited",
                        "timestamp": ts,
                        "payload": {
                            "provider": agent_provider,
                            "agent": "t3code",
                            "source": "tailer",
                            "cwd": ws_root,
                            "project": proj,
                            "tool_name": "edit_file",
                            "file_path": file_paths[0],
                            "files": file_paths,
                            "added": total_added,
                            "removed": total_removed,
                            "has_diff": True,
                        },
                    })
                else:
                    rel_path = _relativize_diff_path(
                        fname, ws_root=ws_root, home_dir=home_dir, strip_diff_prefix=False
                    )
                    if rel_path:
                        events.append({
                            "id": make_shared_event_id("t3code", session_id, "file_edited", extra={"item": iid}),
                            "session_id": session_id,
                            "user_id": user_id,
                            "turn_index": t_idx,
                            "event_type": "file_edited",
                            "timestamp": ts,
                            "payload": {
                                "provider": agent_provider,
                                "agent": "t3code",
                                "source": "tailer",
                                "cwd": ws_root,
                                "project": proj,
                                "tool_name": "edit_file",
                                "file_path": rel_path,
                                "files": [rel_path],
                            },
                        })
                        bucket = _ensure_turn_diff(t_idx, ts)
                        if rel_path not in bucket["files"]:
                            bucket["files"][rel_path] = {
                                "path": rel_path,
                                "status": "modified",
                                "added": 0,
                                "removed": 0,
                            }
            elif itype == "subagent":
                # Structured child execution telemetry only — NEVER a user prompt!
                sub_id = str(pobj.get("subagentId") or pobj.get("childThreadId") or iid)
                started_at = _normalize_timestamp(pobj.get("startedAt"), fallback=ts)
                completed_at = _normalize_timestamp(pobj.get("completedAt"), fallback=ts)
                events.append({
                    "id": make_shared_event_id("t3code", session_id, "subagent_stopped", extra={"item": iid}),
                    "session_id": session_id,
                    "user_id": user_id,
                    "turn_index": t_idx,
                    "event_type": "subagent_stopped",
                    "timestamp": completed_at,
                    "payload": {
                        "provider": agent_provider,
                        "agent": "t3code",
                        "source": "tailer",
                        "cwd": ws_root,
                        "project": proj,
                        "subagent_id": sub_id,
                        "role": redact_sensitive_text(str(pobj.get("title") or "subagent")),
                        "started_at": started_at,
                        "stopped_at": completed_at,
                        "status": str(pobj.get("status") or it["status"] or "completed"),
                    },
                })

        # Merge checkpoint file summaries (captures shell/script edits even when no file_change item ran)
        for cp in checkpoints:
            cstatus = str(cp["status"] or "").lower()
            if cstatus in _FAILED_ITEM_STATUSES:
                continue
            rid = str(cp["run_id"] or "")
            t_idx = run_to_turn.get(rid, max(1, turn_index))
            ts = _normalize_timestamp(cp["captured_at"])
            cp_obj: Dict[str, Any] = {}
            if cp["payload_json"]:
                try:
                    loaded = json.loads(cp["payload_json"])
                    if isinstance(loaded, dict):
                        cp_obj = loaded
                except json.JSONDecodeError:
                    pass
            cp_files = cp_obj.get("files")
            if not isinstance(cp_files, list) or not cp_files:
                continue
            bucket = _ensure_turn_diff(t_idx, ts)
            for cf in cp_files:
                if not isinstance(cf, dict):
                    continue
                cf_path = _relativize_diff_path(
                    str(cf.get("path") or cf.get("fileName") or ""),
                    ws_root=ws_root,
                    home_dir=home_dir,
                )
                if not cf_path:
                    continue
                raw_kind = str(cf.get("kind") or cf.get("status") or "modified").lower()
                cf_status = {
                    "add": "added",
                    "added": "added",
                    "create": "added",
                    "delete": "deleted",
                    "deleted": "deleted",
                    "remove": "deleted",
                    "rename": "renamed",
                    "renamed": "renamed",
                }.get(raw_kind, "modified")
                cf_added = _safe_nonneg_int(cf.get("additions") if cf.get("additions") is not None else cf.get("added"))
                cf_removed = _safe_nonneg_int(cf.get("deletions") if cf.get("deletions") is not None else cf.get("removed"))
                existing_meta = bucket["files"].get(cf_path)
                if existing_meta is None:
                    bucket["files"][cf_path] = {
                        "path": cf_path,
                        "status": cf_status,
                        "added": cf_added,
                        "removed": cf_removed,
                    }
                else:
                    existing_meta["added"] = max(int(existing_meta.get("added") or 0), cf_added)
                    existing_meta["removed"] = max(int(existing_meta.get("removed") or 0), cf_removed)
                    if existing_meta.get("status") == "modified" and cf_status != "modified":
                        existing_meta["status"] = cf_status

        # Emit one canonical diff_snapshot per turn with changed files (consumed by Core Engine AST & domain packs)
        for t_i in sorted(turn_diffs):
            bucket = turn_diffs[t_i]
            files_list = list(bucket["files"].values())
            if not files_list:
                continue
            combined_patch = "\n".join(bucket["patches"])
            truncated = bool(bucket["truncated"])
            if len(combined_patch) > _T3_MAX_TURN_DIFF_CHARS:
                cut = combined_patch.rfind("\n", 0, _T3_MAX_TURN_DIFF_CHARS)
                combined_patch = combined_patch[: cut if cut > 0 else _T3_MAX_TURN_DIFF_CHARS]
                truncated = True
            diff_payload: Dict[str, Any] = {
                "provider": agent_provider,
                "agent": "t3code",
                "source": "t3code_file_change",
                "cwd": ws_root,
                "project": proj,
                "patch": combined_patch,
                "files": files_list,
                "truncated": truncated,
            }
            if clean_host:
                diff_payload["host_label"] = clean_host
            diff_digest = hashlib.sha256(
                json.dumps(
                    {"patch": combined_patch, "files": files_list},
                    sort_keys=True,
                    separators=(",", ":"),
                ).encode("utf-8")
            ).hexdigest()[:12]
            events.append({
                "id": make_shared_event_id("t3code", session_id, "diff_snapshot", extra={"t": t_i, "h": diff_digest}),
                "session_id": session_id,
                "user_id": user_id,
                "turn_index": t_i,
                "event_type": "diff_snapshot",
                "timestamp": bucket["ts"],
                "payload": diff_payload,
            })

        # Enrich with exact token/cache/model metrics from linked Antigravity brain transcripts
        for conv_id in ag_conv_ids:
            usage_rows = _load_antigravity_token_usage(conv_id, home_dir=home_dir)
            for idx, u in enumerate(usage_rows):
                if u["input_tokens"] <= 0 and u["output_tokens"] <= 0 and u["cache_read_tokens"] <= 0:
                    continue
                events.append({
                    "id": make_shared_event_id("t3code", session_id, "turn_completed", extra={"ag": conv_id, "i": idx}),
                    "session_id": session_id,
                    "user_id": user_id,
                    "turn_index": max(1, min(turn_index or 1, idx + 1)),
                    "event_type": "turn_completed",
                    "timestamp": u["created_at"],
                    "payload": {
                        "provider": agent_provider,
                        "agent": "t3code",
                        "source": "tailer",
                        "cwd": ws_root,
                        "project": proj,
                        "model": u["model"],
                        "tokens_in": u["input_tokens"],
                        "tokens_out": u["output_tokens"],
                        "cache_read_tokens": u["cache_read_tokens"],
                        "context_tokens": u["input_tokens"] + u["cache_read_tokens"],
                    },
                })
    except sqlite3.Error:
        return [], {}
    finally:
        conn.close()

    return events, meta


def extract_antigravity_session_events(
    transcript_path: Path,
    *,
    user_id: str,
    home_dir: Optional[str | Path] = None,
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Extract canonical PromptyQ events from an Antigravity `transcript.jsonl`."""
    if not transcript_path.is_file():
        return [], {}
    conv_id = transcript_path.parent.parent.parent.name
    session_id = f"ag:{conv_id}"
    events: List[Dict[str, Any]] = []
    cwd = ""
    turn_index = 0
    first_prompt = ""
    lines = transcript_path.read_text(encoding="utf-8", errors="replace").splitlines()
    # First pass for workspace path
    for ln in lines[:20]:
        try:
            rec = json.loads(ln)
        except json.JSONDecodeError:
            continue
        if isinstance(rec, dict) and str(rec.get("type") or "").upper() == "SYSTEM_MESSAGE":
            m_ws = _AG_WORKSPACE_RE.search(str(rec.get("content") or ""))
            if m_ws:
                cwd = m_ws.group(1).strip()
                break

    proj = classify_workspace(cwd, home_dir=home_dir)
    pending_cmd: Optional[str] = None
    for idx, ln in enumerate(lines):
        if not ln.strip():
            continue
        try:
            rec = json.loads(ln)
        except json.JSONDecodeError:
            continue
        if not isinstance(rec, dict):
            continue
        rtype = str(rec.get("type") or "").upper()
        src = str(rec.get("source") or "").upper()
        ts = _normalize_timestamp(rec.get("created_at"))

        if rtype == "USER_INPUT" and src == "USER_EXPLICIT":
            prompt_txt = extract_antigravity_human_prompt(str(rec.get("content") or ""))
            if not prompt_txt:
                continue
            turn_index += 1
            if not first_prompt:
                first_prompt = prompt_txt
            redacted = redact_sensitive_text(prompt_txt)
            events.append({
                "id": make_shared_event_id("antigravity", session_id, "prompt_submitted", extra={"step": rec.get("step_index", idx)}),
                "session_id": session_id,
                "user_id": user_id,
                "turn_index": turn_index,
                "event_type": "prompt_submitted",
                "timestamp": ts,
                "payload": {
                    "provider": "google_antigravity",
                    "agent": "antigravity",
                    "source": "tailer",
                    "cwd": cwd,
                    "project": proj,
                    "prompt": redacted,
                    "text": redacted,
                },
            })
        elif rtype == "PLANNER_RESPONSE":
            in_tok = max(0, int(rec.get("input_tokens") or 0))
            cache_tok = max(0, int(rec.get("cache_read_tokens") or 0))
            out_tok = max(0, int(rec.get("output_tokens") or 0))
            model = str(rec.get("model") or "")
            if in_tok > 0 or out_tok > 0 or cache_tok > 0:
                events.append({
                    "id": make_shared_event_id("antigravity", session_id, "turn_completed", extra={"step": rec.get("step_index", idx)}),
                    "session_id": session_id,
                    "user_id": user_id,
                    "turn_index": max(1, turn_index),
                    "event_type": "turn_completed",
                    "timestamp": ts,
                    "payload": {
                        "provider": "google_antigravity",
                        "agent": "antigravity",
                        "source": "tailer",
                        "cwd": cwd,
                        "project": proj,
                        "model": model,
                        "tokens_in": in_tok,
                        "tokens_out": out_tok,
                        "cache_read_tokens": cache_tok,
                        "context_tokens": in_tok + cache_tok,
                    },
                })
            for t_idx, tc in enumerate(rec.get("tool_calls") or []):
                if not isinstance(tc, dict):
                    continue
                tname = str(tc.get("name") or "").strip()
                tlow = tname.lower()
                args = tc.get("args") if isinstance(tc.get("args"), dict) else {}
                if tlow in _SHELL_TOOL_NAMES:
                    pending_cmd = str(args.get("CommandLine") or args.get("command") or "").strip().strip('"')
                elif tlow in _EDIT_TOOL_NAMES:
                    fp = str(args.get("Path") or args.get("path") or args.get("file_path") or "").strip().strip('"')
                    if fp:
                        events.append({
                            "id": make_shared_event_id("antigravity", session_id, "file_edited", extra={"step": rec.get("step_index", idx), "t": t_idx}),
                            "session_id": session_id,
                            "user_id": user_id,
                            "turn_index": max(1, turn_index),
                            "event_type": "file_edited",
                            "timestamp": ts,
                            "payload": {
                                "provider": "google_antigravity",
                                "agent": "antigravity",
                                "source": "tailer",
                                "cwd": cwd,
                                "project": proj,
                                "tool_name": tname,
                                "file_path": fp,
                                "files": [fp],
                            },
                        })
        elif rtype == "GENERIC" and "exit_code" in rec:
            exit_code = rec.get("exit_code")
            cmd = redact_sensitive_text(pending_cmd or "")
            pending_cmd = None
            ev_type = "test_run" if _is_test_command(cmd) else "command_completed"
            events.append({
                "id": make_shared_event_id("antigravity", session_id, ev_type, extra={"step": rec.get("step_index", idx)}),
                "session_id": session_id,
                "user_id": user_id,
                "turn_index": max(1, turn_index),
                "event_type": ev_type,
                "timestamp": ts,
                "payload": {
                    "provider": "google_antigravity",
                    "agent": "antigravity",
                    "source": "tailer",
                    "cwd": cwd,
                    "project": proj,
                    "tool_name": "run_command",
                    "command": cmd,
                    "exit_code": int(exit_code) if isinstance(exit_code, int) else None,
                    "passed": exit_code == 0 if isinstance(exit_code, int) else None,
                    "output_preview": redact_sensitive_text(str(rec.get("content") or "")[:360]),
                },
            })

    meta = {
        "session_id": session_id,
        "project": proj,
        "agent": "antigravity",
        "provider": "google_antigravity",
        "title": _clean_preview(first_prompt, 84) or f"{proj['name']} Antigravity session",
    }
    return events, meta


def extract_cursor_session_events(
    transcript_path: Path,
    *,
    user_id: str,
    home_dir: Optional[str | Path] = None,
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Extract canonical PromptyQ events from a Cursor `agent-transcripts/<id>/<id>.jsonl` file."""
    if not transcript_path.is_file():
        return [], {}
    session_id = f"cursor:{transcript_path.stem}"
    # Path layout: ~/.cursor/projects/<slug>/agent-transcripts/<uuid>/<uuid>.jsonl
    slug = ""
    parts = list(transcript_path.parts)
    if "agent-transcripts" in parts:
        at_idx = parts.index("agent-transcripts")
        if at_idx > 0:
            slug = parts[at_idx - 1]
    cwd = decode_cursor_project_slug(slug, home_dir=home_dir)
    proj = classify_workspace(cwd, fallback_name=slug, home_dir=home_dir)

    st = transcript_path.stat()
    base_ts = datetime.fromtimestamp(st.st_mtime, tz=timezone.utc)
    lines = transcript_path.read_text(encoding="utf-8", errors="replace").splitlines()
    events: List[Dict[str, Any]] = []
    turn_index = 0
    first_prompt = ""

    for idx, ln in enumerate(lines):
        if not ln.strip():
            continue
        try:
            rec = json.loads(ln)
        except json.JSONDecodeError:
            continue
        if not isinstance(rec, dict):
            continue
        ts = _normalize_timestamp(
            rec.get("timestamp") or rec.get("created_at"),
            fallback=(base_ts - timedelta(seconds=max(0, len(lines) - idx))).isoformat(),
        )
        role = str(rec.get("role") or "").lower()
        msg = rec.get("message")
        content = msg.get("content") if isinstance(msg, dict) else rec.get("content")

        if role == "user":
            text_parts: List[str] = []
            if isinstance(content, str):
                text_parts.append(content)
            elif isinstance(content, list):
                for b in content:
                    if isinstance(b, dict) and b.get("type") in ("text", "input_text"):
                        text_parts.append(str(b.get("text") or ""))
            cleaned = extract_cursor_human_prompt("\n".join(text_parts))
            if not cleaned:
                continue
            turn_index += 1
            if not first_prompt:
                first_prompt = cleaned
            redacted = redact_sensitive_text(cleaned)
            events.append({
                "id": make_shared_event_id("cursor", session_id, "prompt_submitted", extra={"line": idx}),
                "session_id": session_id,
                "user_id": user_id,
                "turn_index": turn_index,
                "event_type": "prompt_submitted",
                "timestamp": ts,
                "payload": {
                    "provider": "cursor_ide",
                    "agent": "cursor",
                    "source": "tailer",
                    "cwd": cwd,
                    "project": proj,
                    "prompt": redacted,
                    "text": redacted,
                },
            })
        elif role == "assistant":
            blocks = content if isinstance(content, list) else []
            resp_texts: List[str] = []
            for b_idx, b in enumerate(blocks):
                if not isinstance(b, dict):
                    continue
                btype = str(b.get("type") or "").lower()
                if btype == "text":
                    resp_texts.append(str(b.get("text") or ""))
                elif btype == "tool_use":
                    tname = str(b.get("name") or "").strip()
                    tlow = tname.lower()
                    inp = b.get("input") if isinstance(b.get("input"), dict) else {}
                    if tlow in _EDIT_TOOL_NAMES:
                        fp = str(inp.get("path") or inp.get("file_path") or inp.get("target_file") or "").strip()
                        if fp:
                            events.append({
                                "id": make_shared_event_id("cursor", session_id, "file_edited", extra={"l": idx, "b": b_idx}),
                                "session_id": session_id,
                                "user_id": user_id,
                                "turn_index": max(1, turn_index),
                                "event_type": "file_edited",
                                "timestamp": ts,
                                "payload": {
                                    "provider": "cursor_ide",
                                    "agent": "cursor",
                                    "source": "tailer",
                                    "cwd": cwd,
                                    "project": proj,
                                    "tool_name": tname,
                                    "file_path": fp,
                                    "files": [fp],
                                },
                            })
                    elif tlow in _SHELL_TOOL_NAMES:
                        cmd = redact_sensitive_text(str(inp.get("command") or inp.get("cmd") or ""))
                        ev_type = "test_run" if _is_test_command(cmd) else "command_completed"
                        events.append({
                            "id": make_shared_event_id("cursor", session_id, ev_type, extra={"l": idx, "b": b_idx}),
                            "session_id": session_id,
                            "user_id": user_id,
                            "turn_index": max(1, turn_index),
                            "event_type": ev_type,
                            "timestamp": ts,
                            "payload": {
                                "provider": "cursor_ide",
                                "agent": "cursor",
                                "source": "tailer",
                                "cwd": cwd,
                                "project": proj,
                                "tool_name": tname,
                                "command": cmd,
                            },
                        })
                    else:
                        events.append({
                            "id": make_shared_event_id("cursor", session_id, "tool_completed", extra={"l": idx, "b": b_idx}),
                            "session_id": session_id,
                            "user_id": user_id,
                            "turn_index": max(1, turn_index),
                            "event_type": "tool_completed",
                            "timestamp": ts,
                            "payload": {
                                "provider": "cursor_ide",
                                "agent": "cursor",
                                "source": "tailer",
                                "cwd": cwd,
                                "project": proj,
                                "tool_name": tname,
                            },
                        })
            joined_resp = "\n".join(resp_texts).strip()
            if joined_resp:
                events.append({
                    "id": make_shared_event_id("cursor", session_id, "response_received", extra={"line": idx}),
                    "session_id": session_id,
                    "user_id": user_id,
                    "turn_index": max(1, turn_index),
                    "event_type": "response_received",
                    "timestamp": ts,
                    "payload": {
                        "provider": "cursor_ide",
                        "agent": "cursor",
                        "source": "tailer",
                        "cwd": cwd,
                        "project": proj,
                        "response_length": len(joined_resp),
                        "text_preview": redact_sensitive_text(joined_resp[:240]),
                    },
                })

    meta = {
        "session_id": session_id,
        "project": proj,
        "agent": "cursor",
        "provider": "cursor_ide",
        "title": _clean_preview(first_prompt, 84) or f"{proj['name']} Cursor session",
    }
    return events, meta


def extract_grok_session_events(
    session_dir: Path,
    *,
    user_id: str,
    home_dir: Optional[str | Path] = None,
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Extract canonical PromptyQ events from a Grok CLI session directory (`updates.jsonl` / `chat_history.jsonl`)."""
    if not session_dir.is_dir():
        return [], {}
    summary: Dict[str, Any] = {}
    summary_file = session_dir / "summary.json"
    if summary_file.is_file():
        try:
            loaded = json.loads(summary_file.read_text(encoding="utf-8", errors="replace"))
            if isinstance(loaded, dict):
                summary = loaded
        except (OSError, json.JSONDecodeError):
            pass

    raw_sid = str(summary.get("session_id") or summary.get("sessionId") or session_dir.name).strip()
    session_id = f"grok:{raw_sid}"
    cwd = str(summary.get("cwd") or summary.get("working_directory") or summary.get("workspace") or "").strip()
    if not cwd:
        parent_decoded = unquote(session_dir.parent.name)
        if parent_decoded.startswith("/") or _WIN_DRIVE_ROOT_RE.match(parent_decoded) or (len(parent_decoded) > 2 and parent_decoded[1] == ":"):
            cwd = parent_decoded
    proj = classify_workspace(cwd, home_dir=home_dir)
    model = str(summary.get("model") or summary.get("model_id") or "")

    events: List[Dict[str, Any]] = []
    turn_index = 0
    first_prompt = ""
    updates_file = session_dir / "updates.jsonl"

    if updates_file.is_file():
        cur_user_chunks: List[str] = []
        cur_user_ts = _iso_now()
        cur_agent_chunks: List[str] = []
        cur_agent_ts = _iso_now()

        def _flush_user(ev_idx: int) -> None:
            nonlocal turn_index, first_prompt, cur_user_chunks
            if not cur_user_chunks:
                return
            joined = "".join(cur_user_chunks).strip()
            cur_user_chunks = []
            if not joined:
                return
            turn_index += 1
            if not first_prompt:
                first_prompt = joined
            redacted = redact_sensitive_text(joined)
            events.append({
                "id": make_shared_event_id("grok", session_id, "prompt_submitted", extra={"u": turn_index, "i": ev_idx}),
                "session_id": session_id,
                "user_id": user_id,
                "turn_index": turn_index,
                "event_type": "prompt_submitted",
                "timestamp": cur_user_ts,
                "payload": {
                    "provider": "xai_grok",
                    "agent": "grok",
                    "source": "tailer",
                    "cwd": cwd,
                    "project": proj,
                    "model": model,
                    "prompt": redacted,
                    "text": redacted,
                },
            })

        def _flush_agent(ev_idx: int) -> None:
            nonlocal cur_agent_chunks
            if not cur_agent_chunks:
                return
            joined = "".join(cur_agent_chunks).strip()
            cur_agent_chunks = []
            if not joined:
                return
            events.append({
                "id": make_shared_event_id("grok", session_id, "response_received", extra={"t": turn_index, "i": ev_idx}),
                "session_id": session_id,
                "user_id": user_id,
                "turn_index": max(1, turn_index),
                "event_type": "response_received",
                "timestamp": cur_agent_ts,
                "payload": {
                    "provider": "xai_grok",
                    "agent": "grok",
                    "source": "tailer",
                    "cwd": cwd,
                    "project": proj,
                    "model": model,
                    "response_length": len(joined),
                    "text_preview": redact_sensitive_text(joined[:240]),
                },
            })

        lines = updates_file.read_text(encoding="utf-8", errors="replace").splitlines()
        for idx, ln in enumerate(lines):
            if not ln.strip():
                continue
            try:
                rec = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if not isinstance(rec, dict):
                continue
            params = rec.get("params") if isinstance(rec.get("params"), dict) else {}
            meta_obj = params.get("_meta") if isinstance(params.get("_meta"), dict) else {}
            upd = params.get("update") if isinstance(params.get("update"), dict) else {}
            ts = _normalize_timestamp(meta_obj.get("agentTimestampMs") or rec.get("timestamp"))
            kind = str(upd.get("sessionUpdate") or upd.get("type") or "").strip().lower()

            if kind == "user_message_chunk":
                _flush_agent(idx)
                content = upd.get("content")
                txt = str(content.get("text") if isinstance(content, dict) else (content or upd.get("text") or ""))
                if not cur_user_chunks:
                    cur_user_ts = ts
                if txt:
                    cur_user_chunks.append(txt)
            elif kind == "agent_message_chunk":
                _flush_user(idx)
                content = upd.get("content")
                txt = str(content.get("text") if isinstance(content, dict) else (content or upd.get("text") or ""))
                if not cur_agent_chunks:
                    cur_agent_ts = ts
                if txt:
                    cur_agent_chunks.append(txt)
            elif kind in ("tool_call", "tool_call_update"):
                _flush_user(idx)
                tname = str(upd.get("title") or upd.get("name") or upd.get("toolName") or "tool").strip()
                tlow = tname.lower()
                raw_input = upd.get("rawInput") or upd.get("input") or {}
                inp = raw_input if isinstance(raw_input, dict) else {}
                if kind == "tool_call_update" and str(upd.get("status") or "").lower() not in ("completed", "failed", "error"):
                    continue
                if tlow in _EDIT_TOOL_NAMES:
                    fp = str(inp.get("path") or inp.get("file_path") or "").strip()
                    if fp:
                        events.append({
                            "id": make_shared_event_id("grok", session_id, "file_edited", extra={"i": idx}),
                            "session_id": session_id,
                            "user_id": user_id,
                            "turn_index": max(1, turn_index),
                            "event_type": "file_edited",
                            "timestamp": ts,
                            "payload": {
                                "provider": "xai_grok",
                                "agent": "grok",
                                "source": "tailer",
                                "cwd": cwd,
                                "project": proj,
                                "tool_name": tname,
                                "file_path": fp,
                                "files": [fp],
                            },
                        })
                elif tlow in _SHELL_TOOL_NAMES:
                    cmd = redact_sensitive_text(str(inp.get("command") or inp.get("cmd") or ""))
                    ev_type = "test_run" if _is_test_command(cmd) else "command_completed"
                    events.append({
                        "id": make_shared_event_id("grok", session_id, ev_type, extra={"i": idx}),
                        "session_id": session_id,
                        "user_id": user_id,
                        "turn_index": max(1, turn_index),
                        "event_type": ev_type,
                        "timestamp": ts,
                        "payload": {
                            "provider": "xai_grok",
                            "agent": "grok",
                            "source": "tailer",
                            "cwd": cwd,
                            "project": proj,
                            "tool_name": tname,
                            "command": cmd,
                        },
                    })
        _flush_user(len(lines))
        _flush_agent(len(lines))

    # Fallback to chat_history.jsonl if updates.jsonl was absent or empty
    if not events and (session_dir / "chat_history.jsonl").is_file():
        lines = (session_dir / "chat_history.jsonl").read_text(encoding="utf-8", errors="replace").splitlines()
        for idx, ln in enumerate(lines):
            if not ln.strip():
                continue
            try:
                rec = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if not isinstance(rec, dict):
                continue
            ts = _normalize_timestamp(rec.get("timestamp") or rec.get("created_at"))
            itype = str(rec.get("type") or rec.get("role") or "").strip().lower()
            raw_content = rec.get("content") if rec.get("content") is not None else (rec.get("text") if rec.get("text") is not None else rec.get("message"))
            if isinstance(raw_content, list):
                raw_content = "\n".join(str(b.get("text") or "") for b in raw_content if isinstance(b, dict))
            txt = str(raw_content or "").strip()
            if itype == "user":
                if not txt:
                    continue
                turn_index += 1
                if not first_prompt:
                    first_prompt = txt
                redacted = redact_sensitive_text(txt)
                events.append({
                    "id": make_shared_event_id("grok", session_id, "prompt_submitted", extra={"ch": idx}),
                    "session_id": session_id,
                    "user_id": user_id,
                    "turn_index": turn_index,
                    "event_type": "prompt_submitted",
                    "timestamp": ts,
                    "payload": {
                        "provider": "xai_grok",
                        "agent": "grok",
                        "source": "tailer",
                        "cwd": cwd,
                        "project": proj,
                        "model": model,
                        "prompt": redacted,
                        "text": redacted,
                    },
                })
            elif itype == "assistant":
                if txt:
                    events.append({
                        "id": make_shared_event_id("grok", session_id, "response_received", extra={"ch": idx}),
                        "session_id": session_id,
                        "user_id": user_id,
                        "turn_index": max(1, turn_index),
                        "event_type": "response_received",
                        "timestamp": ts,
                        "payload": {
                            "provider": "xai_grok",
                            "agent": "grok",
                            "source": "tailer",
                            "cwd": cwd,
                            "project": proj,
                            "model": model,
                            "response_length": len(txt),
                            "text_preview": redact_sensitive_text(txt[:240]),
                        },
                    })

    # Optional signals.json token usage
    signals_file = session_dir / "signals.json"
    if signals_file.is_file() and events:
        try:
            sig = json.loads(signals_file.read_text(encoding="utf-8", errors="replace"))
            if isinstance(sig, dict):
                tok_in = max(0, int(sig.get("input_tokens") or sig.get("tokens_in") or 0))
                tok_out = max(0, int(sig.get("output_tokens") or sig.get("tokens_out") or 0))
                cache_read = max(0, int(sig.get("cache_read_tokens") or 0))
                if tok_in > 0 or tok_out > 0 or cache_read > 0:
                    events.append({
                        "id": make_shared_event_id("grok", session_id, "turn_completed", extra={"sig": 1}),
                        "session_id": session_id,
                        "user_id": user_id,
                        "turn_index": max(1, turn_index),
                        "event_type": "turn_completed",
                        "timestamp": _normalize_timestamp(summary.get("updated_at")),
                        "payload": {
                            "provider": "xai_grok",
                            "agent": "grok",
                            "source": "tailer",
                            "cwd": cwd,
                            "project": proj,
                            "model": model,
                            "tokens_in": tok_in,
                            "tokens_out": tok_out,
                            "cache_read_tokens": cache_read,
                        },
                    })
        except (OSError, json.JSONDecodeError, ValueError, TypeError):
            pass

    meta = {
        "session_id": session_id,
        "project": proj,
        "agent": "grok",
        "provider": "xai_grok",
        "title": _clean_preview(str(summary.get("title") or first_prompt), 84) or f"{proj['name']} Grok session",
    }
    return events, meta


# --------------------------------------------------------------------------------------
# Single-Session Evaluation & Upload (`pq evaluate-session`)
# --------------------------------------------------------------------------------------

def _post_mini_refresh(
    server_url: str,
    token: Optional[str],
    *,
    project_id: str,
    session_id: str,
    timeout: float = 12.0,
) -> Dict[str, Any]:
    base = str(server_url or "").strip().rstrip("/")
    if not base or not is_safe_endpoint(base):
        return {"ok": False, "error": "unsafe_server_url"}
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    body = json.dumps({
        "project_id": project_id,
        "session_id": session_id,
        "days": 14,
    }).encode("utf-8")
    req = Request(f"{base}/api/v3/me/mini/refresh", data=body, headers=headers, method="POST")
    try:
        with urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return {"ok": 200 <= resp.status < 300, "status": resp.status, "body": json.loads(raw) if raw.strip() else {}}
    except (HTTPError, URLError, OSError, json.JSONDecodeError) as exc:
        return {"ok": False, "error": str(exc)}


def _record_evaluated_session(
    *,
    session_id: str,
    agent: str,
    project: Dict[str, Any],
    title: str,
    home_dir: Optional[str | Path] = None,
) -> None:
    reg = load_projects_registry(home_dir)
    pid = str(project.get("id") or GENERAL_SCRATCH_PROJECT_ID)
    pname = str(project.get("name") or GENERAL_SCRATCH_PROJECT_NAME)
    proot = str(project.get("root") or "")
    now = _iso_now()

    projects = reg.setdefault("projects", {})
    existing = projects.get(pid) if isinstance(projects.get(pid), dict) else None
    if existing is None:
        projects[pid] = {
            "id": pid,
            "name": pname,
            "path": proot,
            "enabled": True,
            "enabled_at": now,
            "last_seen_at": now,
            "last_agent": agent,
            "import_history": False,
            "detected_only": False,
        }
    else:
        existing["last_seen_at"] = now
        existing["last_agent"] = agent
        if pid == GENERAL_SCRATCH_PROJECT_ID:
            existing["name"] = GENERAL_SCRATCH_PROJECT_NAME
            existing["enabled"] = True

    eval_map = reg.get("evaluated_sessions")
    if not isinstance(eval_map, dict):
        eval_map = {}
    eval_map[session_id] = {
        "session_id": session_id,
        "agent": agent,
        "project_id": pid,
        "project_name": pname,
        "title": title,
        "evaluated_at": now,
    }
    # Bound stored map cleanly to the 120 most recently evaluated sessions
    if len(eval_map) > 120:
        ordered = sorted(eval_map.items(), key=lambda kv: str((kv[1] or {}).get("evaluated_at") or ""), reverse=True)
        eval_map = dict(ordered[:120])

    reg["evaluated_sessions"] = eval_map
    reg["active_project_id"] = pid
    reg["active_session_id"] = session_id
    reg["active_agent"] = agent
    save_projects_registry(reg, home_dir=home_dir)


def _find_session_in_discovery(
    agent: str,
    session_id: str,
    *,
    home_dir: Optional[str | Path] = None,
) -> Optional[Dict[str, Any]]:
    catalog = discover_sessions(agent=agent or None, days=365, limit=250, home_dir=home_dir)
    for item in catalog["sessions"]:
        if item["session_id"] == session_id:
            return item
    # Also accept bare ID without prefix (`t3:`, `ag:`, `cursor:`, `grok:`)
    for item in catalog["sessions"]:
        sid = str(item["session_id"] or "")
        if ":" in sid and sid.split(":", 1)[1] == session_id:
            return item
    return None


def evaluate_session_local(
    *,
    agent: str,
    session_id: str,
    source_path: Optional[str | Path] = None,
    allow_custom_source: bool = False,
    flush: bool = True,
    server_url: Optional[str] = None,
    home_dir: Optional[str | Path] = None,
    spool: Optional[SpoolDB] = None,
    host_label: Optional[str] = None,
) -> Dict[str, Any]:
    """Ingest, upload, and trigger evaluation for ONE explicitly selected local session."""
    agent_norm = str(agent or "").strip().lower()
    sid_req = str(session_id or "").strip()
    if not sid_req:
        return {"ok": False, "error": "session_id is required"}

    # Always resolve via trusted local session discovery first so metadata (project,
    # scratch classification, title) and canonical source paths stay authoritative.
    discovered = _find_session_in_discovery(agent_norm, sid_req, home_dir=home_dir)
    src_path: Optional[Path] = None
    if discovered is not None:
        agent_norm = str(discovered["agent"])
        sid_req = str(discovered["session_id"])
        src_path = Path(str(discovered["source_path"]))
    elif allow_custom_source and source_path:
        cand = Path(source_path).expanduser()
        if cand.exists():
            src_path = cand

    if not agent_norm or src_path is None or not src_path.exists():
        return {
            "ok": False,
            "error": f"session '{sid_req}' not found locally for agent '{agent_norm or 'any'}'",
            "agent": agent_norm,
            "session_id": sid_req,
        }

    cfg_override = (Path(home_dir).expanduser() / ".promptyq" / "config.json") if home_dir is not None else None
    cfg = load_config(cfg_override) if cfg_override is not None else load_config()
    uid = resolve_user_id(cfg)
    eff_server = (server_url or resolve_server_url(cfg)).strip().rstrip("/")
    token = resolve_token(cfg)
    eff_host_label = sanitize_host_label(host_label if host_label is not None else cfg.get("host_label"))
    db = spool or SpoolDB(promptyq_home() / "spool.sqlite3" if home_dir is None else Path(home_dir).expanduser() / ".promptyq" / "spool.sqlite3")

    events_queued = 0
    prompts_count = 0
    meta: Dict[str, Any] = {}

    if agent_norm in ("claude", "codex", "gemini"):
        # Parse this single file using an ephemeral in-memory-like offset DB so it ALWAYS
        # ingests the full session cleanly regardless of opt_in_only or prior bookmarks!
        tmp_offset_path = db.path.parent / f".eval-session-{os.getpid()}-{int(time.time() * 1000)}.sqlite3"
        try:
            odb = TailerOffsetDB(tmp_offset_path)
            if agent_norm == "claude":
                st = parse_claude_transcript(
                    src_path,
                    offset_db=odb,
                    spool=db,
                    user_id=uid,
                    only_enabled_projects=False,
                )
            elif agent_norm == "codex":
                st = parse_codex_transcript(
                    src_path,
                    offset_db=odb,
                    spool=db,
                    user_id=uid,
                    only_enabled_projects=False,
                )
            else:
                st = parse_gemini_transcript(
                    src_path,
                    offset_db=odb,
                    spool=db,
                    user_id=uid,
                    only_enabled_projects=False,
                )
            events_queued = int(st.events_emitted)
            prompts_count = int(discovered.get("prompt_count") or 0) if discovered else 0
            # Re-normalize scratch project ID and optional host_label on buffered rows for this session
            if (discovered and discovered.get("is_scratch")) or eff_host_label:
                _retag_spool_session_project(
                    db,
                    sid_req,
                    GENERAL_SCRATCH_PROJECT_ID if (discovered and discovered.get("is_scratch")) else None,
                    GENERAL_SCRATCH_PROJECT_NAME if (discovered and discovered.get("is_scratch")) else None,
                    host_label=eff_host_label,
                )
            proj = {
                "id": str(discovered["project_id"]) if discovered else GENERAL_SCRATCH_PROJECT_ID,
                "name": str(discovered["project_name"]) if discovered else GENERAL_SCRATCH_PROJECT_NAME,
                "root": str(discovered.get("project_path") or "") if discovered else "",
                "is_scratch": bool(discovered.get("is_scratch")) if discovered else False,
            }
            meta = {
                "session_id": sid_req,
                "project": proj,
                "agent": agent_norm,
                "provider": AGENT_PROVIDER_MAP.get(agent_norm, agent_norm),
                "title": str(discovered.get("title") or sid_req) if discovered else sid_req,
            }
        finally:
            for suffix in ("", "-wal", "-shm"):
                try:
                    Path(f"{tmp_offset_path}{suffix}").unlink(missing_ok=True)
                except OSError:
                    pass
    else:
        if agent_norm == "t3code":
            extracted, meta = extract_t3code_session_events(
                src_path,
                sid_req,
                user_id=uid,
                home_dir=home_dir,
                host_label=eff_host_label,
            )
        elif agent_norm == "antigravity":
            extracted, meta = extract_antigravity_session_events(src_path, user_id=uid, home_dir=home_dir)
        elif agent_norm == "cursor":
            extracted, meta = extract_cursor_session_events(src_path, user_id=uid, home_dir=home_dir)
        elif agent_norm == "grok":
            extracted, meta = extract_grok_session_events(src_path, user_id=uid, home_dir=home_dir)
        else:
            return {"ok": False, "error": f"unsupported agent '{agent_norm}'"}

        if eff_host_label and extracted and agent_norm != "t3code":
            for ev in extracted:
                if ev.get("event_type") == "prompt_submitted" and isinstance(ev.get("payload"), dict):
                    ev["payload"]["host_label"] = eff_host_label
        if extracted:
            db.enqueue_events_batch(extracted)
        events_queued = len(extracted)
        prompts_count = sum(1 for e in extracted if e.get("event_type") == "prompt_submitted")

    proj_meta = meta.get("project") if isinstance(meta.get("project"), dict) else {
        "id": GENERAL_SCRATCH_PROJECT_ID,
        "name": GENERAL_SCRATCH_PROJECT_NAME,
        "root": "",
        "is_scratch": True,
    }
    final_sid = str(meta.get("session_id") or sid_req)
    final_pid = str(proj_meta.get("id") or GENERAL_SCRATCH_PROJECT_ID)
    final_pname = str(proj_meta.get("name") or GENERAL_SCRATCH_PROJECT_NAME)
    final_title = str(meta.get("title") or final_sid)

    _record_evaluated_session(
        session_id=final_sid,
        agent=agent_norm,
        project=proj_meta,
        title=final_title,
        home_dir=home_dir,
    )

    flush_res: Dict[str, Any] = {"sent": 0, "remaining": db.pending_event_count()}
    refresh_res: Dict[str, Any] = {"ok": False}
    if flush and eff_server:
        try:
            sent_count = flush_spool(
                db,
                endpoint=f"{eff_server}/events/batch",
                token=token,
                timeout=10.0,
                max_batches=None,
                max_seconds=30.0,
            )
            flush_res = {"sent": int(sent_count), "remaining": db.pending_event_count()}
        except Exception as exc:
            flush_res = {"sent": 0, "remaining": db.pending_event_count(), "error": str(exc)}
        refresh_res = _post_mini_refresh(
            eff_server,
            token,
            project_id=final_pid,
            session_id=final_sid,
        )

    out_res: Dict[str, Any] = {
        "ok": True,
        "agent": agent_norm,
        "agent_label": AGENT_LABEL_MAP.get(agent_norm, agent_norm),
        "session_id": final_sid,
        "project_id": final_pid,
        "project_name": final_pname,
        "is_scratch": bool(proj_meta.get("is_scratch")),
        "title": final_title,
        "events_queued": events_queued,
        "prompts_count": prompts_count,
        "flush": flush_res,
        "refresh": {"ok": bool(refresh_res.get("ok")), "error": refresh_res.get("error")},
    }
    if eff_host_label:
        out_res["host_label"] = eff_host_label
    return out_res


def _retag_spool_session_project(
    db: SpoolDB,
    session_id: str,
    project_id: Optional[str],
    project_name: Optional[str],
    *,
    host_label: str = "",
) -> None:
    """Normalize buffered events for an explicitly selected session (scratch project and/or host_label)."""
    try:
        with db._connect() as conn:
            rows = conn.execute("SELECT id, payload FROM buffered_events").fetchall()
            for r in rows:
                try:
                    ev = json.loads(r["payload"])
                except json.JSONDecodeError:
                    continue
                if not isinstance(ev, dict) or str(ev.get("session_id") or "") != session_id:
                    continue
                payload = ev.get("payload")
                if not isinstance(payload, dict):
                    continue
                changed = False
                if project_id:
                    proj = payload.get("project")
                    if not isinstance(proj, dict):
                        proj = {}
                    proj["id"] = project_id
                    if project_name:
                        proj["name"] = project_name
                    proj["is_scratch"] = True
                    payload["project"] = proj
                    payload["project_id"] = project_id
                    changed = True
                if host_label and ev.get("event_type") == "prompt_submitted":
                    payload["host_label"] = host_label
                    changed = True
                if changed:
                    conn.execute(
                        "UPDATE buffered_events SET payload = ? WHERE id = ?",
                        (json.dumps(ev, sort_keys=True), r["id"]),
                    )
    except Exception:
        pass


# --------------------------------------------------------------------------------------
# Multi-Machine / VPS Session Sync (`pq sync`)
# --------------------------------------------------------------------------------------

def _sync_state_path(home_dir: Optional[str | Path] = None) -> Path:
    base = promptyq_home() if home_dir is None else Path(home_dir).expanduser() / ".promptyq"
    return base / "sync_state.json"


def _load_sync_state(home_dir: Optional[str | Path] = None) -> Dict[str, Any]:
    path = _sync_state_path(home_dir)
    if not path.is_file():
        return {"sessions": {}}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("sessions"), dict):
            return data
    except (OSError, json.JSONDecodeError):
        pass
    return {"sessions": {}}


def _save_sync_state(state: Dict[str, Any], home_dir: Optional[str | Path] = None) -> Path:
    path = _sync_state_path(home_dir)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Keep state file bounded to the 400 most recent session fingerprints
    sess_map = state.get("sessions") if isinstance(state.get("sessions"), dict) else {}
    if len(sess_map) > 400:
        ordered = sorted(
            sess_map.items(),
            key=lambda kv: str((kv[1] or {}).get("synced_at") or ""),
            reverse=True,
        )
        state = dict(state, sessions=dict(ordered[:400]))
    payload_bytes = (json.dumps(state, indent=2, sort_keys=True) + "\n").encode("utf-8")
    tmp = path.parent / f".{path.name}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
    fd = -1
    try:
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as handle:
            fd = -1
            handle.write(payload_bytes)
        os.replace(tmp, path)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    except BaseException:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    return path


def _session_sync_fingerprint(sess: Dict[str, Any]) -> str:
    return f"{sess.get('updated_at') or ''}|{int(sess.get('prompt_count') or 0)}|{sess.get('project_id') or ''}"


def sync_recent_sessions(
    *,
    agent: Optional[str] = None,
    days: int = 14,
    limit: int = 20,
    project: Optional[str] = None,
    force: bool = False,
    flush: bool = True,
    server_url: Optional[str] = None,
    home_dir: Optional[str | Path] = None,
    spool: Optional[SpoolDB] = None,
    host_label: Optional[str] = None,
) -> Dict[str, Any]:
    """Discover and upload new/changed local coding sessions (T3 Code + diffs, Claude, Codex, etc.).

    Designed for headless VPS/remote sync into a shared PromptyQ server so remote sessions
    appear automatically in the developer's Mac/desktop Side Panel.
    """
    cfg_override = (Path(home_dir).expanduser() / ".promptyq" / "config.json") if home_dir is not None else None
    cfg = load_config(cfg_override) if cfg_override is not None else load_config()
    eff_server = (server_url or resolve_server_url(cfg)).strip().rstrip("/")
    token = resolve_token(cfg)
    uid = resolve_user_id(cfg)
    eff_host = sanitize_host_label(host_label if host_label is not None else cfg.get("host_label"))
    db = spool or SpoolDB(promptyq_home() / "spool.sqlite3" if home_dir is None else Path(home_dir).expanduser() / ".promptyq" / "spool.sqlite3")

    if flush and eff_server and not is_safe_endpoint(eff_server):
        return {
            "ok": False,
            "error": f"refusing insecure remote HTTP URL '{eff_server}'",
            "synced": 0,
            "skipped": 0,
        }

    catalog = discover_sessions(
        agent=agent or None,
        days=max(1, min(365, int(days or 14))),
        limit=max(1, min(200, int(limit or 20))),
        home_dir=home_dir,
    )
    sessions = list(catalog.get("sessions") or [])
    if project:
        proj_q = str(project).strip().lower()
        sessions = [
            s for s in sessions
            if str(s.get("project_id") or "").lower() == proj_q
            or str(s.get("project_name") or "").lower() == proj_q
        ]

    sync_state = _load_sync_state(home_dir)
    prev_map = sync_state.get("sessions") if isinstance(sync_state.get("sessions"), dict) else {}

    pending_marks: Dict[str, Dict[str, Any]] = {}
    synced_items: List[Dict[str, Any]] = []
    errors: List[Dict[str, Any]] = []
    skipped = 0
    total_events = 0

    # Iterate oldest-to-newest so local registry active_session_id lands on the newest synced session
    for sess in reversed(sessions):
        sid = str(sess.get("session_id") or "").strip()
        if not sid:
            continue
        fp = _session_sync_fingerprint(sess)
        prev = prev_map.get(sid) if isinstance(prev_map.get(sid), dict) else None
        if (
            not force
            and prev
            and prev.get("fingerprint") == fp
            and prev.get("host_label", "") == eff_host
            and prev.get("server_url", "") == eff_server
            and prev.get("user_id", "") == uid
        ):
            skipped += 1
            continue

        res = evaluate_session_local(
            agent=str(sess.get("agent") or ""),
            session_id=sid,
            flush=False,
            server_url=eff_server,
            home_dir=home_dir,
            spool=db,
            host_label=eff_host,
        )
        if res.get("ok"):
            total_events += int(res.get("events_queued") or 0)
            synced_items.append({
                "session_id": res.get("session_id"),
                "agent": res.get("agent"),
                "project_id": res.get("project_id"),
                "project_name": res.get("project_name"),
                "title": res.get("title"),
                "events_queued": int(res.get("events_queued") or 0),
            })
            pending_marks[sid] = {
                "fingerprint": fp,
                "host_label": eff_host,
                "server_url": eff_server,
                "user_id": uid,
                "synced_at": _iso_now(),
            }
        else:
            errors.append({"session_id": sid, "error": str(res.get("error") or "sync_failed")})

    synced_items.reverse()

    flush_res: Dict[str, Any] = {"sent": 0, "remaining": db.pending_event_count()}
    refresh_res: Dict[str, Any] = {"ok": False}
    flush_ok = True

    if flush and eff_server and (total_events > 0 or db.pending_event_count() > 0):
        try:
            sent_count = flush_spool(
                db,
                endpoint=f"{eff_server}/events/batch",
                token=token,
                timeout=15.0,
                max_batches=None,
                max_seconds=45.0,
            )
            remaining = db.pending_event_count()
            flush_res = {"sent": int(sent_count), "remaining": remaining}
            if remaining > 0:
                flush_ok = False
        except Exception as exc:
            flush_res = {"sent": 0, "remaining": db.pending_event_count(), "error": str(exc)}
            flush_ok = False

        if flush_ok and synced_items:
            last = synced_items[0]
            refresh_res = _post_mini_refresh(
                eff_server,
                token,
                project_id=str(last.get("project_id") or ""),
                session_id=str(last.get("session_id") or ""),
            )

    # Persist sync fingerprints ONLY when flush succeeded (or when --no-flush was explicitly requested)
    if pending_marks and (not flush or flush_ok):
        prev_map.update(pending_marks)
        sync_state["sessions"] = prev_map
        sync_state["last_sync_at"] = _iso_now()
        _save_sync_state(sync_state, home_dir=home_dir)

    return {
        "ok": flush_ok and len(errors) == 0,
        "server_url": eff_server,
        "host_label": eff_host or None,
        "scanned": len(sessions),
        "synced": len(synced_items),
        "skipped": skipped,
        "events_queued": total_events,
        "sessions": synced_items,
        "errors": errors,
        "flush": flush_res,
        "refresh": {"ok": bool(refresh_res.get("ok")), "error": refresh_res.get("error")},
    }
