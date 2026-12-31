"""Local multi-agent transcript tailer daemon (`pq tail`) for Claude Code, Codex CLI, and Gemini CLI.

Architecture & invariants:
- Persists byte-offset checkpoints and Claude ``message.id`` usage high-water marks in
  ``~/.promptyq/tailer_offsets.sqlite3`` (mode 0600, WAL journal).
- Handles log rotation (inode change), truncation (size < offset), and mid-write partial JSONL lines cleanly.
- Parses all 3 local transcript formats:
  1. Claude Code: ``~/.claude/projects/**/*.jsonl`` (including ``subagents/agent-*.jsonl``)
  2. OpenAI Codex CLI: ``~/.codex/sessions/**/rollout-*.jsonl``
  3. Google Gemini CLI: ``~/.gemini/tmp/*/chats/session-*.jsonl`` and ``session-*.json``
- Privacy invariant: NEVER reads, stores, logs, or uploads raw image pixels or base64 payloads.
  Inspects ONLY base64 header prefixes or the first 32 bytes of local image files for
  ``{mime, bytes, width, height, intent_hint}``.
- Deterministic SHA-256 ``event_id`` shared with ``pq_hooks.py`` guarantees hook + tailer NEVER double-count.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import signal
import sqlite3
import threading
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
import time
from typing import Any, Callable, Dict, Iterator, List, Optional, Sequence, Tuple
from urllib.parse import urlparse

from .git_snapshot import project_identity
from .pq_hooks import (
    extract_prompt_signals,
    extract_tool_metadata,
    flush_spool,
    inspect_base64_image_header,
    inspect_local_image_header,
    load_config,
    make_deterministic_event_id,
    make_shared_event_id,
    redact_payload,
    resolve_user_id,
    sanitize_tool_input_telemetry,
    summarize_assistant_text,
    summarize_tool_output,
)
from .pq_projects import is_project_enabled, load_projects_registry, registry_exists
from .pq_run import SpoolDB, promptyq_home


SUPPORTED_AGENTS: Tuple[str, ...] = ("claude", "codex", "gemini")

_PROVIDER_BY_AGENT: Dict[str, str] = {
    "claude": "claude_code",
    "codex": "openai_codex",
    "gemini": "google_gemini",
}

_IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"}

_IDE_OPENED_FILE_RE = re.compile(r"<ide_opened_file>(.*?)</ide_opened_file>", re.S)
_IDE_SELECTION_RE = re.compile(r"<ide_selection>(.*?)</ide_selection>", re.S)
_COMMAND_NAME_RE = re.compile(r"<command-name>(.*?)</command-name>", re.S)
_COMMAND_ARGS_RE = re.compile(r"<command-args>(.*?)</command-args>", re.S)
_CLAUDE_META_TAG_RE = re.compile(
    r"<(?:ide_opened_file|ide_selection|command-name|command-message|command-args|"
    r"local-command-stdout|local-command-stderr|local-command-caveat|"
    r"system-reminder|task-notification|bash-stdout|bash-stderr)(?:\s[^>]*)?>.*?"
    r"</(?:ide_opened_file|ide_selection|command-name|command-message|command-args|"
    r"local-command-stdout|local-command-stderr|local-command-caveat|"
    r"system-reminder|task-notification|bash-stdout|bash-stderr)>"
    r"|<artifact-content-authored-by-others\s*/?>",
    re.S | re.I,
)
_CODEX_WRAPPER_TAG_RE = re.compile(
    r"<(?:environment_context|permissions\s+instructions|INSTRUCTIONS|user_instructions|"
    r"external_codex_apps_open_page|collaboration_mode|turn_aborted|"
    r"system-reminder|task-notification|ide_opened_file|ide_selection)(?:\s[^>]*)?>.*?"
    r"</(?:environment_context|permissions\s+instructions|INSTRUCTIONS|user_instructions|"
    r"external_codex_apps_open_page|collaboration_mode|turn_aborted|"
    r"system-reminder|task-notification|ide_opened_file|ide_selection)>",
    re.S | re.I,
)
_CLAUDE_LOCAL_META_COMMANDS = frozenset({
    "/model", "/clear", "/compact", "/exit", "/quit", "/help", "/status",
    "/cost", "/context", "/config", "/doctor", "/login", "/logout", "/memory",
    "/mcp", "/permissions", "/resume", "/vim", "/theme", "/terminal-setup",
    "/add-dir", "/bug", "/export", "/init", "/release-notes", "/usage",
    "/plugin", "/plugins",
    "/pq", "/pq-bar", "/pq-audit",
    "/promptyq:pq", "/promptyq:pq-bar", "/promptyq:pq-audit",
})
_SUBAGENT_EDIT_TOOLS = frozenset({
    "edit", "write", "multiedit", "notebookedit", "edit_file", "write_file",
    "apply_patch", "create_file", "replace", "str_replace_editor", "update_file",
})
_SUBAGENT_READ_TOOLS = frozenset({
    "read", "read_file", "view_file", "grep", "glob", "list_dir", "find_by_name", "search",
})


def _strip_codex_wrapper_text(text: str) -> str:
    """Remove Codex harness-injected wrapper blocks and AGENTS.md system preambles."""
    raw = str(text or "").strip()
    if not raw:
        return ""
    if raw.startswith("# AGENTS.md instructions for "):
        return ""
    cleaned = _CODEX_WRAPPER_TAG_RE.sub("", raw).strip()
    return cleaned


_APPLY_PATCH_PATH_RE = re.compile(
    r"^\*{3}\s+(?:Update|Add|Delete)\s+File:\s+(.+?)\s*$|^\*{3}\s+Move\s+to:\s+(.+?)\s*$|^\+\+\+\s+b/(.+?)\s*$",
    re.M,
)


def _extract_tool_target_paths(tool_name: str, tool_input: Dict[str, Any], raw_input: Any = None) -> List[str]:
    """Extract all target file paths from a tool invocation (JSON args OR raw apply_patch text)."""
    found: List[str] = []
    seen: set[str] = set()

    def _add(val: Any) -> None:
        if isinstance(val, str):
            clean = val.strip().strip("\"'")
            if clean and clean != "/dev/null" and clean not in seen:
                seen.add(clean)
                found.append(clean[:400])

    if isinstance(tool_input, dict):
        for key in ("file_path", "path", "target_file", "file", "notebook_path"):
            _add(tool_input.get(key))

    patch_candidates: List[str] = []
    if isinstance(raw_input, str) and raw_input.strip():
        patch_candidates.append(raw_input)
    if isinstance(tool_input, dict):
        for pkey in ("raw", "patch", "input", "diff"):
            pval = tool_input.get(pkey)
            if isinstance(pval, str) and pval.strip():
                patch_candidates.append(pval)
    if patch_candidates and (
        tool_name.lower() in {"apply_patch", "patch", "custom_tool_call"}
        or any("*** " in pc or "+++ b/" in pc for pc in patch_candidates)
    ):
        for pc in patch_candidates:
            for m in _APPLY_PATCH_PATH_RE.finditer(pc):
                _add(m.group(1) or m.group(2) or m.group(3))

    return found


def _extract_tool_target_path(tool_input: Dict[str, Any]) -> str:
    paths = _extract_tool_target_paths("", tool_input)
    return paths[0] if paths else ""
_SELECTION_LINES_RE = re.compile(
    r"lines?\s+(\d+)\s*(?:to|-)\s*(\d+)\s+(?:from|in|of)\s+([^\n:]+)",
    re.I,
)
_OPENED_FILE_PATH_RE = re.compile(
    r"(?:opened the file|file)\s+([^\s\"'<>]+\.[A-Za-z0-9_-]+)",
    re.I,
)
_EXIT_CODE_RE = re.compile(r"(?:exit(?:ed with)?\s*code|Process exited with code)[:\s]+(-?\d+)", re.I)


def _logger() -> logging.Logger:
    logger = logging.getLogger("promptyq_client.pq_tailer")
    if logger.handlers:
        return logger
    try:
        log_path = promptyq_home() / "pq-tailer.log"
        handler: logging.Handler = logging.FileHandler(log_path, encoding="utf-8")
    except OSError:
        handler = logging.NullHandler()
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    logger.addHandler(handler)
    logger.setLevel(logging.WARNING)
    return logger


def default_offsets_db_path(home_dir: str | Path | None = None) -> Path:
    if home_dir is not None:
        base = Path(home_dir).expanduser()
        if base.name == ".promptyq":
            return base / "tailer_offsets.sqlite3"
        return base / ".promptyq" / "tailer_offsets.sqlite3"
    configured = os.environ.get("PQ_TAILER_DB_PATH") or os.environ.get("PROMPTYQ_TAILER_DB_PATH")
    if configured:
        return Path(configured).expanduser()
    return promptyq_home() / "tailer_offsets.sqlite3"


def default_claude_dir() -> Path:
    configured = os.environ.get("PROMPTYQ_CLAUDE_DIR") or os.environ.get("PQ_CLAUDE_DIR")
    if configured:
        return Path(configured).expanduser()
    return Path.home() / ".claude" / "projects"


def default_codex_dir() -> Path:
    configured = os.environ.get("PROMPTYQ_CODEX_DIR") or os.environ.get("PQ_CODEX_DIR")
    if configured:
        return Path(configured).expanduser()
    return Path.home() / ".codex" / "sessions"


def default_gemini_dir() -> Path:
    configured = os.environ.get("PROMPTYQ_GEMINI_DIR") or os.environ.get("PQ_GEMINI_DIR")
    if configured:
        return Path(configured).expanduser()
    return Path.home() / ".gemini" / "tmp"


def _nonneg_int(val: Any) -> int:
    if val is None or isinstance(val, bool):
        return 0
    try:
        return max(0, int(val))
    except (TypeError, ValueError):
        return 0


def _opt_nonneg_int(val: Any) -> Optional[int]:
    if val is None or isinstance(val, bool):
        return None
    try:
        parsed = int(val)
        return parsed if parsed >= 0 else None
    except (TypeError, ValueError):
        return None


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _normalize_timestamp(raw: Any, fallback: Optional[str] = None) -> str:
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        secs = float(raw) / 1000.0 if float(raw) > 1e12 else float(raw)
        try:
            return datetime.fromtimestamp(secs, tz=timezone.utc).isoformat()
        except (OSError, OverflowError, ValueError):
            return fallback or _iso_now()
    if isinstance(raw, str) and raw.strip():
        candidate = raw.strip()
        try:
            dt = datetime.fromisoformat(candidate.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.isoformat()
        except ValueError:
            pass
    return fallback or _iso_now()


def _redact_enabled() -> bool:
    return os.environ.get("PROMPTIQ_REDACT_SENSITIVE_CONTENT", "1") != "0"


# --------------------------------------------------------------------------------------
# Byte-Offset Checkpoint & Message-Usage Dedup Store (`~/.promptyq/tailer_offsets.sqlite3`)
# --------------------------------------------------------------------------------------

class TailerOffsetDB:
    """SQLite store for byte-offset checkpoints and deduplicated per-message token usage."""

    def __init__(self, path: str | Path | None = None):
        self.path = Path(path).expanduser() if path is not None else default_offsets_db_path()
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self._init()
        self._chmod_secure()

    def _chmod_secure(self) -> None:
        for suffix in ("", "-wal", "-shm"):
            p = Path(f"{self.path}{suffix}")
            if p.exists():
                try:
                    os.chmod(p, 0o600)
                except OSError:
                    pass

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.path, timeout=3.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA busy_timeout=3000")
        return conn

    def _init(self) -> None:
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS file_offsets (
                    file_path TEXT PRIMARY KEY,
                    agent TEXT NOT NULL,
                    inode INTEGER NOT NULL DEFAULT 0,
                    byte_offset INTEGER NOT NULL DEFAULT 0,
                    file_size INTEGER NOT NULL DEFAULT 0,
                    mtime_ns INTEGER NOT NULL DEFAULT 0,
                    state_json TEXT NOT NULL DEFAULT '{}',
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_file_offsets_agent ON file_offsets(agent);

                CREATE TABLE IF NOT EXISTS seen_message_usage (
                    agent TEXT NOT NULL,
                    session_id TEXT NOT NULL,
                    message_id TEXT NOT NULL,
                    input_tokens INTEGER NOT NULL DEFAULT 0,
                    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
                    output_tokens INTEGER NOT NULL DEFAULT 0,
                    thinking_tokens INTEGER NOT NULL DEFAULT 0,
                    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
                    tool_tokens INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (agent, session_id, message_id)
                );

                CREATE TABLE IF NOT EXISTS meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                """
            )

    def get_checkpoint(self, file_path: str | Path) -> Optional[Dict[str, Any]]:
        key = str(Path(file_path).resolve())
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT file_path, agent, inode, byte_offset, file_size, mtime_ns, state_json, updated_at
                FROM file_offsets
                WHERE file_path = ?
                """,
                (key,),
            ).fetchone()
        if row is None:
            return None
        try:
            state = json.loads(row["state_json"])
            if not isinstance(state, dict):
                state = {}
        except Exception:
            state = {}
        return {
            "file_path": str(row["file_path"]),
            "agent": str(row["agent"]),
            "inode": int(row["inode"]),
            "byte_offset": int(row["byte_offset"]),
            "file_size": int(row["file_size"]),
            "mtime_ns": int(row["mtime_ns"]),
            "state": state,
            "updated_at": str(row["updated_at"]),
        }

    @contextmanager
    def batch_connection(self) -> Iterator[sqlite3.Connection]:
        """Yield a single SQLite connection with ``PRAGMA synchronous=NORMAL`` for one file."""
        with self._connect() as conn:
            conn.execute("PRAGMA synchronous=NORMAL")
            yield conn

    def save_checkpoint(
        self,
        file_path: str | Path,
        *,
        agent: str,
        inode: int,
        byte_offset: int,
        file_size: int,
        mtime_ns: int,
        state: Dict[str, Any],
        conn: Optional[sqlite3.Connection] = None,
    ) -> None:
        key = str(Path(file_path).resolve())
        now = _iso_now()
        sql = """
            INSERT INTO file_offsets(
                file_path, agent, inode, byte_offset, file_size, mtime_ns, state_json, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(file_path) DO UPDATE SET
                agent = excluded.agent,
                inode = excluded.inode,
                byte_offset = excluded.byte_offset,
                file_size = excluded.file_size,
                mtime_ns = excluded.mtime_ns,
                state_json = excluded.state_json,
                updated_at = excluded.updated_at
        """
        params = (
            key,
            agent,
            int(inode),
            int(byte_offset),
            int(file_size),
            int(mtime_ns),
            json.dumps(state, sort_keys=True),
            now,
        )
        if conn is not None:
            conn.execute(sql, params)
            return
        with self._connect() as own_conn:
            own_conn.execute(sql, params)

    def update_message_usage(
        self,
        agent: str,
        session_id: str,
        message_id: str,
        counts: Dict[str, int],
        *,
        conn: Optional[sqlite3.Connection] = None,
    ) -> Tuple[Dict[str, int], Dict[str, int], bool]:
        """Track high-water-mark token usage for ``(agent, session_id, message_id)``.

        Returns ``(delta_counts, merged_totals, changed)``. Guarantees streaming assistant chunks
        with the same ``message.id`` are NEVER double-counted across sweeps.
        """
        keys = (
            "input_tokens",
            "cache_read_tokens",
            "cache_creation_tokens",
            "output_tokens",
            "thinking_tokens",
            "reasoning_tokens",
            "tool_tokens",
        )
        incoming = {k: _nonneg_int(counts.get(k)) for k in keys}
        now = _iso_now()

        def _exec(c: sqlite3.Connection) -> Tuple[Dict[str, int], Dict[str, int], bool]:
            row = c.execute(
                """
                SELECT input_tokens, cache_read_tokens, cache_creation_tokens,
                       output_tokens, thinking_tokens, reasoning_tokens, tool_tokens
                FROM seen_message_usage
                WHERE agent = ? AND session_id = ? AND message_id = ?
                """,
                (agent, session_id, message_id),
            ).fetchone()
            prev = {k: int(row[k]) for k in keys} if row is not None else {k: 0 for k in keys}
            merged = {k: max(prev[k], incoming[k]) for k in keys}
            delta = {k: max(0, merged[k] - prev[k]) for k in keys}
            changed = any(delta[k] > 0 for k in keys)
            if row is None or changed:
                c.execute(
                    """
                    INSERT INTO seen_message_usage(
                        agent, session_id, message_id,
                        input_tokens, cache_read_tokens, cache_creation_tokens,
                        output_tokens, thinking_tokens, reasoning_tokens, tool_tokens,
                        updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(agent, session_id, message_id) DO UPDATE SET
                        input_tokens = MAX(seen_message_usage.input_tokens, excluded.input_tokens),
                        cache_read_tokens = MAX(seen_message_usage.cache_read_tokens, excluded.cache_read_tokens),
                        cache_creation_tokens = MAX(seen_message_usage.cache_creation_tokens, excluded.cache_creation_tokens),
                        output_tokens = MAX(seen_message_usage.output_tokens, excluded.output_tokens),
                        thinking_tokens = MAX(seen_message_usage.thinking_tokens, excluded.thinking_tokens),
                        reasoning_tokens = MAX(seen_message_usage.reasoning_tokens, excluded.reasoning_tokens),
                        tool_tokens = MAX(seen_message_usage.tool_tokens, excluded.tool_tokens),
                        updated_at = excluded.updated_at
                    """,
                    (
                        agent,
                        session_id,
                        message_id,
                        merged["input_tokens"],
                        merged["cache_read_tokens"],
                        merged["cache_creation_tokens"],
                        merged["output_tokens"],
                        merged["thinking_tokens"],
                        merged["reasoning_tokens"],
                        merged["tool_tokens"],
                        now,
                    ),
                )
            return delta, merged, changed

        if conn is not None:
            return _exec(conn)
        with self._connect() as own_conn:
            return _exec(own_conn)

    @staticmethod
    def _normalize_server_url(server_url: str) -> str:
        cleaned = str(server_url or "").strip()
        if not cleaned:
            return ""
        try:
            parsed = urlparse(cleaned)
        except ValueError:
            return cleaned.rstrip("/").lower()
        if parsed.scheme and parsed.netloc:
            path = parsed.path.rstrip("/")
            return f"{parsed.scheme.lower()}://{parsed.netloc.lower()}{path}"
        return cleaned.rstrip("/").lower()

    def sync_server_url(self, server_url: str) -> bool:
        """Scope saved offsets to ``server_url``; clear offsets when switching servers.

        Returns ``True`` if a different server URL was previously stored and ``file_offsets``
        (and ``seen_message_usage``) were cleared, or ``False`` if unchanged or first recorded.
        """
        normalized = self._normalize_server_url(server_url)
        if not normalized:
            return False
        with self._connect() as conn:
            row = conn.execute(
                "SELECT value FROM meta WHERE key = ?",
                ("server_url",),
            ).fetchone()
            if row is None:
                conn.execute(
                    "INSERT INTO meta(key, value) VALUES (?, ?)",
                    ("server_url", normalized),
                )
                return False
            prev = self._normalize_server_url(str(row["value"] or ""))
            if not prev:
                conn.execute(
                    "UPDATE meta SET value = ? WHERE key = ?",
                    (normalized, "server_url"),
                )
                return False
            if prev == normalized:
                return False
            conn.execute("DELETE FROM file_offsets")
            conn.execute("DELETE FROM seen_message_usage")
            conn.execute(
                "UPDATE meta SET value = ? WHERE key = ?",
                (normalized, "server_url"),
            )
            return True

    def clear_offsets(self) -> int:
        """Delete all saved file_offsets and seen_message_usage rows while keeping meta intact."""
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM file_offsets")
            deleted = int(cur.rowcount or 0)
            conn.execute("DELETE FROM seen_message_usage")
            return deleted

    def reset_project_offsets(
        self,
        project_id: str,
        *,
        folder_path: str | Path | None = None,
    ) -> int:
        """Reset saved file offsets for ``project_id`` or checkpoints whose ``cwd`` is inside ``folder_path``."""
        if not project_id and folder_path is None:
            return 0
        target_root: Optional[Path] = None
        if folder_path is not None and str(folder_path).strip():
            try:
                target_root = Path(folder_path).expanduser().resolve()
            except (OSError, RuntimeError, ValueError):
                target_root = None
        if not project_id and target_root is None:
            return 0
        with self._connect() as conn:
            rows = conn.execute("SELECT file_path, agent, state_json FROM file_offsets").fetchall()
            to_delete: List[str] = []
            sessions_to_clear: List[Tuple[str, str]] = []
            for row in rows:
                try:
                    st = json.loads(row["state_json"])
                except Exception:
                    continue
                if not isinstance(st, dict):
                    continue
                matched = bool(project_id and st.get("project_id") == project_id)
                if not matched and target_root is not None:
                    raw_cwd = str(st.get("cwd") or "").strip()
                    if raw_cwd:
                        try:
                            cwd_resolved = Path(raw_cwd).expanduser().resolve()
                            if cwd_resolved == target_root or cwd_resolved.is_relative_to(target_root):
                                matched = True
                        except (OSError, RuntimeError, ValueError):
                            pass
                if matched:
                    to_delete.append(str(row["file_path"]))
                    sid = str(st.get("session_id") or "")
                    if sid:
                        sessions_to_clear.append((str(row["agent"]), sid))
            if to_delete:
                for i in range(0, len(to_delete), 500):
                    chunk = to_delete[i : i + 500]
                    placeholders = ",".join("?" for _ in chunk)
                    conn.execute(f"DELETE FROM file_offsets WHERE file_path IN ({placeholders})", chunk)
            for ag, sid in sessions_to_clear:
                conn.execute(
                    "DELETE FROM seen_message_usage WHERE agent = ? AND session_id = ?",
                    (ag, sid),
                )
        return len(to_delete)

    def summary(self) -> Dict[str, Any]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT agent, COUNT(*) AS files, COALESCE(SUM(byte_offset), 0) AS bytes_tailed
                FROM file_offsets
                GROUP BY agent
                """
            ).fetchall()
            msg_row = conn.execute("SELECT COUNT(*) AS c FROM seen_message_usage").fetchone()
        by_agent: Dict[str, Dict[str, int]] = {}
        total_files = 0
        total_bytes = 0
        for row in rows:
            a = str(row["agent"])
            f = int(row["files"])
            b = int(row["bytes_tailed"])
            by_agent[a] = {"files": f, "bytes_tailed": b}
            total_files += f
            total_bytes += b
        return {
            "db_path": str(self.path),
            "tracked_files": total_files,
            "bytes_tailed": total_bytes,
            "deduped_messages": int(msg_row["c"]) if msg_row else 0,
            "by_agent": by_agent,
        }


# --------------------------------------------------------------------------------------
# Tail Statistics & Incremental JSONL Reader
# --------------------------------------------------------------------------------------

@dataclass
class TailStats:
    files_scanned: int = 0
    files_updated: int = 0
    files_bookmarked: int = 0
    files_skipped_untracked: int = 0
    events_emitted: int = 0
    events_deduped: int = 0
    events_flushed: int = 0
    events_pending: int = 0
    usage_records_updated: int = 0
    errors: int = 0
    by_agent: Dict[str, Dict[str, int]] = field(
        default_factory=lambda: {
            a: {"files_scanned": 0, "files_updated": 0, "events_emitted": 0, "events_deduped": 0}
            for a in SUPPORTED_AGENTS
        }
    )

    def _agent_bucket(self, agent: str) -> Dict[str, int]:
        if agent not in self.by_agent:
            self.by_agent[agent] = {
                "files_scanned": 0,
                "files_updated": 0,
                "events_emitted": 0,
                "events_deduped": 0,
            }
        return self.by_agent[agent]

    def merge(self, other: "TailStats") -> None:
        self.files_scanned += other.files_scanned
        self.files_updated += other.files_updated
        self.files_bookmarked += other.files_bookmarked
        self.files_skipped_untracked += other.files_skipped_untracked
        self.events_emitted += other.events_emitted
        self.events_deduped += other.events_deduped
        self.events_flushed += other.events_flushed
        self.usage_records_updated += other.usage_records_updated
        self.errors += other.errors
        for agent, bucket in other.by_agent.items():
            dst = self._agent_bucket(agent)
            for k, v in bucket.items():
                dst[k] = dst.get(k, 0) + v

    def to_dict(self) -> Dict[str, Any]:
        return {
            "files_scanned": self.files_scanned,
            "files_updated": self.files_updated,
            "files_bookmarked": self.files_bookmarked,
            "files_skipped_untracked": self.files_skipped_untracked,
            "events_emitted": self.events_emitted,
            "events_deduped": self.events_deduped,
            "events_flushed": self.events_flushed,
            "events_pending": self.events_pending,
            "usage_records_updated": self.usage_records_updated,
            "errors": self.errors,
            "by_agent": self.by_agent,
        }


def _read_incremental_jsonl(
    path: Path,
    checkpoint: Optional[Dict[str, Any]],
) -> Tuple[Optional[List[Dict[str, Any]]], int, int, int, int, Dict[str, Any], bool]:
    """Read only new JSONL records from ``path``, handling rotation, truncation, and partial lines.

    Returns ``(records_or_None_if_unchanged, inode, new_offset, file_size, mtime_ns, state, rotated)``.
    """
    st = path.stat()
    inode = int(st.st_ino)
    file_size = int(st.st_size)
    mtime_ns = int(st.st_mtime_ns)

    rotated = False
    offset = 0
    state: Dict[str, Any] = {}
    if checkpoint is not None:
        stored_inode = int(checkpoint.get("inode") or 0)
        stored_offset = int(checkpoint.get("byte_offset") or 0)
        if (stored_inode != 0 and stored_inode != inode) or file_size < stored_offset:
            rotated = True
            offset = 0
            state = {}
        else:
            offset = stored_offset
            state = dict(checkpoint.get("state") or {})

    if not rotated and checkpoint is not None and file_size == offset:
        return None, inode, offset, file_size, mtime_ns, state, False

    with path.open("rb") as handle:
        handle.seek(offset)
        raw_chunk = handle.read()

    if not raw_chunk:
        return [], inode, offset, file_size, mtime_ns, state, rotated

    records: List[Dict[str, Any]] = []
    pos = 0
    total_len = len(raw_chunk)
    consumed = 0

    while pos < total_len:
        nl = raw_chunk.find(b"\n", pos)
        if nl != -1:
            line_bytes = raw_chunk[pos:nl]
            pos = nl + 1
            consumed = pos
            stripped = line_bytes.strip()
            if not stripped:
                continue
            try:
                parsed = json.loads(stripped.decode("utf-8", errors="replace"))
                if isinstance(parsed, dict):
                    records.append(parsed)
            except json.JSONDecodeError:
                continue
        else:
            # Trailing bytes without newline: accept if complete JSON object, else wait for next write.
            tail_bytes = raw_chunk[pos:]
            stripped = tail_bytes.strip()
            if not stripped:
                consumed = total_len
                break
            try:
                parsed = json.loads(stripped.decode("utf-8", errors="replace"))
                if isinstance(parsed, dict):
                    records.append(parsed)
                    consumed = total_len
            except json.JSONDecodeError:
                # Partial line mid-write: keep byte_offset before this line.
                pass
            break

    return records, inode, offset + consumed, file_size, mtime_ns, state, rotated


class _BatchedSpool:
    """Per-file buffer wrapping ``SpoolDB`` to flush all SQLite writes in ONE transaction."""

    def __init__(
        self,
        spool: SpoolDB,
        *,
        only_enabled_projects: bool = False,
        project_id_filter: Optional[str] = None,
        home_dir: Optional[Path] = None,
        registry_snapshot: Optional[Dict[str, Any]] = None,
        enabled_cache: Optional[Dict[Tuple[str, str], bool]] = None,
    ):
        self._spool = spool
        self.only_enabled_projects = bool(only_enabled_projects)
        self.project_id_filter: Optional[str] = str(project_id_filter).strip() if project_id_filter else None
        self.home_dir = home_dir
        self.registry_snapshot = registry_snapshot
        self.enabled_cache: Dict[Tuple[str, str], bool] = enabled_cache if enabled_cache is not None else {}
        self.current_cwd: str = ""
        self.events: List[Dict[str, Any]] = []
        self.usage_records: List[Dict[str, Any]] = []
        self.skipped_untracked: int = 0

    def is_enabled(self, project_id: str, cwd: str = "") -> bool:
        if self.project_id_filter and project_id and project_id != self.project_id_filter:
            return False
        if not self.only_enabled_projects:
            return True
        eff_cwd = cwd or self.current_cwd
        key = (project_id, eff_cwd)
        cached = self.enabled_cache.get(key)
        if cached is not None:
            return cached
        allowed = is_project_enabled(
            project_id,
            cwd=eff_cwd or None,
            home_dir=self.home_dir,
            registry=self.registry_snapshot,
        )
        self.enabled_cache[key] = allowed
        return allowed

    def buffer_event(self, event: Dict[str, Any]) -> bool:
        self.events.append(event)
        return True

    def record_usage(self, **kwargs: Any) -> None:
        if self.only_enabled_projects or self.project_id_filter:
            pid = str(kwargs.get("project_id") or "")
            if pid and not self.is_enabled(pid, self.current_cwd):
                self.skipped_untracked += 1
                return
        self.usage_records.append(kwargs)

    def flush(self, stats: TailStats, agent: str) -> None:
        if self.usage_records:
            self._spool.record_usage_batch(self.usage_records)
        if self.events:
            inserted, deduped = self._spool.enqueue_events_batch(self.events)
            bucket = stats._agent_bucket(agent)
            stats.events_emitted += inserted
            stats.events_deduped += deduped
            bucket["events_emitted"] += inserted
            bucket["events_deduped"] += deduped
        if self.skipped_untracked > 0 and not self.events and not self.usage_records:
            stats.files_skipped_untracked += 1


def _enqueue_event(
    spool: Any,
    stats: TailStats,
    agent: str,
    event: Dict[str, Any],
    *,
    context_text: str = "",
) -> bool:
    if isinstance(spool, _BatchedSpool):
        if spool.only_enabled_projects or spool.project_id_filter:
            raw_payload = event.get("payload") if isinstance(event.get("payload"), dict) else {}
            proj = raw_payload.get("project") if isinstance(raw_payload.get("project"), dict) else {}
            pid = str(proj.get("id") or "")
            cwd = str(spool.current_cwd or raw_payload.get("cwd") or proj.get("root") or "")
            if pid and not spool.is_enabled(pid, cwd):
                spool.skipped_untracked += 1
                return False
        payload = event.get("payload") or {}
        if _redact_enabled():
            payload = redact_payload(payload, context_text=context_text)
        clean_event = {**event, "payload": payload}
        return spool.buffer_event(clean_event)

    payload = event.get("payload") or {}
    if _redact_enabled():
        payload = redact_payload(payload, context_text=context_text)
    clean_event = {**event, "payload": payload}
    inserted = spool.enqueue_event(clean_event)
    bucket = stats._agent_bucket(agent)
    if inserted:
        stats.events_emitted += 1
        bucket["events_emitted"] += 1
    else:
        stats.events_deduped += 1
        bucket["events_deduped"] += 1
    return inserted


def _project_for_cwd(
    cwd: str,
    fallback_name: str = "",
    *,
    cache: Optional[Dict[Tuple[str, str], Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    key = (cwd or "", fallback_name or "")
    if cache is not None:
        hit = cache.get(key)
        if hit is not None:
            return hit
    if cwd and Path(cwd).exists():
        result = project_identity(cwd)
    elif cwd:
        name = Path(cwd).name or fallback_name or "unknown"
        pid = hashlib.sha256(cwd.encode("utf-8")).hexdigest()[:16]
        result = {"id": pid, "name": name, "root": cwd}
    else:
        label = fallback_name or "unassigned"
        pid = hashlib.sha256(label.encode("utf-8")).hexdigest()[:16]
        result = {"id": pid, "name": label}
    if cache is not None:
        cache[key] = result
    return result


def _scan_jsonl_bytes_for_session_and_cwd(
    chunk: bytes,
    session_id: str = "",
    cwd: str = "",
) -> Tuple[str, str]:
    for line in chunk.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        try:
            rec = json.loads(stripped.decode("utf-8", errors="replace"))
        except json.JSONDecodeError:
            continue
        if not isinstance(rec, dict):
            continue
        payload = rec.get("payload") if isinstance(rec.get("payload"), dict) else {}
        if not session_id:
            sid = rec.get("sessionId") or rec.get("session_id") or payload.get("id")
            if isinstance(sid, str) and sid.strip():
                session_id = sid.strip()
        if not cwd:
            c = rec.get("cwd") or rec.get("workspace") or payload.get("cwd")
            if isinstance(c, str) and c.strip():
                cwd = c.strip()
        if session_id and cwd:
            break
    return session_id, cwd


def _peek_jsonl_session_and_cwd(
    file_path: Path,
    *,
    max_bytes: int = 65536,
    tail_fallback: bool = True,
) -> Tuple[str, str]:
    """Read the head (and bounded tail fallback if needed) of a JSONL file to locate ``(session_id, cwd)`` fast."""
    session_id = ""
    cwd = ""
    try:
        with file_path.open("rb") as handle:
            chunk = handle.read(max_bytes)
            session_id, cwd = _scan_jsonl_bytes_for_session_and_cwd(chunk, session_id, cwd)
            if tail_fallback and not cwd:
                try:
                    file_size = os.fstat(handle.fileno()).st_size
                except OSError:
                    file_size = 0
                if file_size > max_bytes:
                    handle.seek(max(0, file_size - max_bytes))
                    tail_chunk = handle.read(max_bytes)
                    session_id, cwd = _scan_jsonl_bytes_for_session_and_cwd(tail_chunk, session_id, cwd)
    except OSError:
        return "", ""
    return session_id, cwd


_PEEK_GEMINI_JSON_MAX_BYTES = 2 * 1024 * 1024


def _peek_transcript_project_id(
    agent: str,
    file_path: Path,
    offset_db: TailerOffsetDB,
    cwd_cache: Dict[Tuple[str, str], Dict[str, Any]],
) -> Optional[str]:
    """Fast-path project_id lookup for ``project_id_filter`` (checkpoint first, then lightweight header peek).

    Returns ``None`` when project identity cannot be determined cheaply so callers fall through safely.
    """
    try:
        st = file_path.stat()
    except OSError:
        return None

    try:
        cp = offset_db.get_checkpoint(file_path)
    except Exception:
        cp = None
    if cp is not None:
        stored_inode = int(cp.get("inode") or 0)
        stored_offset = int(cp.get("byte_offset") or 0)
        cp_state = cp.get("state")
        if (
            stored_inode != 0
            and stored_inode == int(st.st_ino)
            and int(st.st_size) >= stored_offset
            and isinstance(cp_state, dict)
        ):
            cp_cwd = str(cp_state.get("cwd") or "").strip()
            cp_pid = str(cp_state.get("project_id") or "").strip()
            if cp_cwd and cp_pid:
                return cp_pid

    cwd = ""
    fallback = ""
    if agent == "claude":
        fallback = file_path.parent.name if file_path.parent.name != "subagents" else file_path.parent.parent.parent.name
        _, cwd = _peek_jsonl_session_and_cwd(file_path, tail_fallback=False)
    elif agent == "codex":
        fallback = file_path.stem
        _, cwd = _peek_jsonl_session_and_cwd(file_path, tail_fallback=False)
    elif agent == "gemini":
        fallback = file_path.parent.parent.name if file_path.parent.name == "chats" else file_path.parent.name
        if file_path.suffix.lower() == ".json":
            try:
                if st.st_size <= _PEEK_GEMINI_JSON_MAX_BYTES:
                    raw_data = json.loads(file_path.read_text(encoding="utf-8", errors="replace"))
                    if isinstance(raw_data, dict):
                        cwd = str(raw_data.get("cwd") or raw_data.get("workspace") or "").strip()
                        if raw_data.get("projectHash"):
                            fallback = str(raw_data.get("projectHash"))
            except (OSError, json.JSONDecodeError):
                return None
        else:
            _, cwd = _peek_jsonl_session_and_cwd(file_path, tail_fallback=False)
    else:
        return None

    if not cwd:
        return None
    pid = str(_project_for_cwd(cwd, fallback, cache=cwd_cache).get("id") or "").strip()
    return pid or None


_BOOKMARK_TURN_SCAN_MAX_BYTES = 25 * 1024 * 1024


def _count_jsonl_user_turns(
    file_path: Path,
    agent: str,
    *,
    start_offset: int = 0,
    initial_turn_index: int = 0,
    last_user_prompt_sha: str = "",
    max_scan_bytes: int = _BOOKMARK_TURN_SCAN_MAX_BYTES,
) -> Tuple[int, str]:
    """Quickly count existing user turns in a Claude/Codex JSONL file up to ``max_scan_bytes``."""
    turn_index = max(0, int(initial_turn_index))
    last_sha = last_user_prompt_sha
    if agent not in {"claude", "codex"}:
        return turn_index, last_sha
    try:
        file_size = file_path.stat().st_size
    except OSError:
        return turn_index, last_sha
    offset = max(0, int(start_offset))
    if offset >= file_size or (file_size - offset) > max_scan_bytes:
        return turn_index, last_sha

    try:
        with file_path.open("rb") as handle:
            if offset > 0:
                handle.seek(offset)
            for raw_line in handle:
                if b"user" not in raw_line.lower():
                    continue
                stripped = raw_line.strip()
                if not stripped:
                    continue
                try:
                    rec = json.loads(stripped.decode("utf-8", errors="replace"))
                except json.JSONDecodeError:
                    continue
                if not isinstance(rec, dict):
                    continue
                if agent == "claude":
                    rtype = str(rec.get("type") or "").lower()
                    if rtype and rtype not in {"user", "assistant", "system", "summary"}:
                        continue
                    msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
                    role = str(msg.get("role") or rtype).lower()
                    if rtype != "user" and not (not rtype and role == "user"):
                        continue
                    if (
                        bool(rec.get("isMeta"))
                        or bool(rec.get("isSidechain"))
                        or bool(rec.get("isCompactSummary"))
                        or bool(rec.get("isVisibleInTranscriptOnly"))
                    ):
                        continue
                    content = msg.get("content")
                    raw_texts: List[str] = []
                    has_image = False
                    if isinstance(content, str):
                        raw_texts.append(content)
                    elif isinstance(content, list):
                        for block in content:
                            if isinstance(block, str):
                                raw_texts.append(block)
                            elif isinstance(block, dict):
                                btype = str(block.get("type") or "").lower()
                                if btype == "text":
                                    raw_texts.append(str(block.get("text") or ""))
                                elif btype in {"image", "input_image"}:
                                    has_image = True
                    combined_raw = "\n".join(t for t in raw_texts if t)
                    has_cmd = bool(_COMMAND_NAME_RE.search(combined_raw))
                    clean_prompt = _CLAUDE_META_TAG_RE.sub("", combined_raw).strip()
                    if clean_prompt or has_image or has_cmd:
                        turn_index += 1
                elif agent == "codex":
                    rtype = str(rec.get("type") or "").lower()
                    payload = rec.get("payload") if isinstance(rec.get("payload"), dict) else rec
                    if rtype == "event_msg" and str(payload.get("type") or "").lower() == "user_message":
                        msg_text = _strip_codex_wrapper_text(str(payload.get("message") or payload.get("text") or ""))
                        if msg_text:
                            turn_index += 1
                            last_sha = hashlib.sha256(" ".join(msg_text.split()).encode("utf-8")).hexdigest()[:16]
                    elif rtype == "response_item" and str(payload.get("type") or "").lower() == "message":
                        role = str(payload.get("role") or "").lower()
                        content = payload.get("content")
                        if role == "user" and isinstance(content, list):
                            texts = [
                                str(b.get("text") or "")
                                for b in content
                                if isinstance(b, dict)
                                and str(b.get("type") or "").lower() in {"input_text", "text"}
                                and b.get("text")
                            ]
                            joined_txt = _strip_codex_wrapper_text("\n".join(texts))
                            if joined_txt:
                                txt_sha = hashlib.sha256(" ".join(joined_txt.split()).encode("utf-8")).hexdigest()[:16]
                                if txt_sha != last_sha:
                                    turn_index += 1
                                    last_sha = txt_sha
    except OSError:
        return turn_index, last_sha
    return turn_index, last_sha


def _bookmark_transcript_file(
    file_path: Path,
    *,
    agent: str,
    offset_db: TailerOffsetDB,
    fallback_name: str,
    cwd_cache: Optional[Dict[Tuple[str, str], Dict[str, Any]]] = None,
    project_id_filter: Optional[str] = None,
) -> TailStats:
    """Fast-forward a transcript file's offset to EOF without emitting historical events."""
    stats = TailStats(files_scanned=1)
    stats._agent_bucket(agent)["files_scanned"] = 1
    try:
        st = file_path.stat()
    except OSError as exc:
        _logger().warning("%s bookmark failed for %s: %s", agent, file_path, exc)
        stats.errors += 1
        return stats

    cp = offset_db.get_checkpoint(file_path)
    state: Dict[str, Any] = dict(cp.get("state") or {}) if cp is not None else {}
    if (
        cp is not None
        and int(cp.get("inode") or 0) == int(st.st_ino)
        and int(cp.get("byte_offset") or 0) == int(st.st_size)
        and int(cp.get("mtime_ns") or 0) == int(st.st_mtime_ns)
    ):
        if not project_id_filter or state.get("project_id") == project_id_filter:
            return stats

    if agent == "gemini" and file_path.suffix.lower() == ".json":
        try:
            raw_data = json.loads(file_path.read_text(encoding="utf-8", errors="replace"))
        except (OSError, json.JSONDecodeError):
            raw_data = {}
        if not isinstance(raw_data, dict):
            raw_data = {}
        session_id = str(raw_data.get("sessionId") or raw_data.get("session_id") or state.get("session_id") or file_path.stem)
        cwd = str(raw_data.get("cwd") or raw_data.get("workspace") or state.get("cwd") or "")
        proj = _project_for_cwd(cwd, str(raw_data.get("projectHash") or fallback_name), cache=cwd_cache)
        if project_id_filter and proj["id"] != project_id_filter:
            return stats
        new_sigs: Dict[str, str] = {}
        turn_index = 0
        messages = raw_data.get("messages")
        if isinstance(messages, list):
            for idx, msg in enumerate(messages):
                if not isinstance(msg, dict):
                    continue
                mkey = str(msg.get("id") or f"gmsg-{idx}")
                msig = hashlib.sha256(json.dumps(msg, sort_keys=True, default=str).encode("utf-8")).hexdigest()[:16]
                new_sigs[mkey] = msig
                mtype_low = str(msg.get("type") or msg.get("event") or msg.get("role") or "").strip().lower()
                if mtype_low == "user":
                    turn_index += 1
        state["session_id"] = session_id
        state["cwd"] = cwd
        state["project_id"] = proj["id"]
        state["turn_index"] = turn_index
        state["processed_msg_sigs"] = new_sigs
    else:
        peek_sid, peek_cwd = _peek_jsonl_session_and_cwd(file_path)
        session_id = str(state.get("session_id") or peek_sid or file_path.stem)
        cwd = str(state.get("cwd") or peek_cwd or "")
        proj = _project_for_cwd(cwd, fallback_name, cache=cwd_cache)
        if project_id_filter and proj["id"] != project_id_filter:
            return stats
        prev_offset = 0
        base_turn = 0
        prev_sha = ""
        if (
            cp is not None
            and int(cp.get("inode") or 0) == int(st.st_ino)
            and 0 < int(cp.get("byte_offset") or 0) <= int(st.st_size)
        ):
            prev_offset = int(cp.get("byte_offset") or 0)
            base_turn = int(state.get("turn_index") or 0)
            prev_sha = str(state.get("last_user_prompt_sha") or "")
        if agent in {"claude", "codex"}:
            turn_index, last_sha = _count_jsonl_user_turns(
                file_path,
                agent,
                start_offset=prev_offset,
                initial_turn_index=base_turn,
                last_user_prompt_sha=prev_sha,
            )
            state["turn_index"] = turn_index
            if agent == "codex" and last_sha:
                state["last_user_prompt_sha"] = last_sha
        else:
            state["turn_index"] = int(state.get("turn_index") or 0)
        state["session_id"] = session_id
        state["cwd"] = cwd
        state["project_id"] = proj["id"]

    offset_db.save_checkpoint(
        file_path,
        agent=agent,
        inode=int(st.st_ino),
        byte_offset=int(st.st_size),
        file_size=int(st.st_size),
        mtime_ns=int(st.st_mtime_ns),
        state=state,
    )
    stats.files_bookmarked = 1
    return stats


def _extract_image_meta_from_block(block: Dict[str, Any], *, context_text: str = "") -> Optional[Dict[str, Any]]:
    """Extract metadata-only ``{mime, bytes, width, height, intent_hint}`` from any image block.

    NEVER returns or retains raw pixel bytes or base64 strings.
    """
    btype = str(block.get("type") or "").lower()
    if btype in {"image", "input_image"}:
        src = block.get("source")
        if isinstance(src, dict):
            stype = str(src.get("type") or "").lower()
            if stype == "base64" or isinstance(src.get("data"), str):
                return inspect_base64_image_header(
                    str(src.get("data") or ""),
                    mime_hint=str(src.get("media_type") or src.get("mime_type") or ""),
                    context_text=context_text,
                )
            url = src.get("url")
            if isinstance(url, str):
                if url.startswith("data:image/"):
                    return inspect_base64_image_header(url, context_text=context_text)
                if url.startswith("file://"):
                    return inspect_local_image_header(url[7:], max_header_bytes=32, context_text=context_text)
        img_url = block.get("image_url") or block.get("url")
        if isinstance(img_url, dict):
            img_url = img_url.get("url")
        if isinstance(img_url, str):
            if img_url.startswith("data:image/"):
                return inspect_base64_image_header(img_url, context_text=context_text)
            if img_url.startswith("file://"):
                return inspect_local_image_header(img_url[7:], max_header_bytes=32, context_text=context_text)
            if Path(img_url).suffix.lower() in _IMAGE_EXTENSIONS:
                return inspect_local_image_header(img_url, max_header_bytes=32, context_text=context_text)
        local_path = block.get("path") or block.get("file_path")
        if isinstance(local_path, str) and local_path.strip():
            return inspect_local_image_header(local_path.strip(), max_header_bytes=32, context_text=context_text)

    if "inlineData" in block and isinstance(block["inlineData"], dict):
        inline = block["inlineData"]
        mime = str(inline.get("mimeType") or inline.get("mime_type") or "")
        data = inline.get("data")
        if isinstance(data, str) and (mime.lower().startswith("image/") or not mime):
            meta = inspect_base64_image_header(data, mime_hint=mime, context_text=context_text)
            if meta["mime"].startswith("image/"):
                return meta
    return None


def _extract_claude_ide_path(tag_body: str) -> str:
    body = (tag_body or "").strip()
    if not body:
        return ""
    m = _OPENED_FILE_PATH_RE.search(body)
    if m:
        return m.group(1).strip().rstrip(".,;:")
    first_line = body.splitlines()[0].strip()
    if "/" in first_line or "\\" in first_line or "." in first_line:
        return first_line.strip("\"'`")
    return ""


def _parse_claude_selection(tag_body: str) -> Tuple[str, Optional[List[int]], str]:
    """Return ``(file_path, [start, end] | None, selection_text)`` from ``<ide_selection>``."""
    body = (tag_body or "").strip()
    if not body:
        return "", None, ""
    file_path = ""
    line_range: Optional[List[int]] = None
    m = _SELECTION_LINES_RE.search(body)
    if m:
        line_range = [int(m.group(1)), int(m.group(2))]
        file_path = m.group(3).strip().rstrip(".:")
    if ":" in body and "\n" in body:
        _, _, rest = body.partition("\n")
        sel_text = rest.strip() or body
    else:
        sel_text = body
    return file_path, line_range, sel_text


# --------------------------------------------------------------------------------------
# 1. Claude Code Transcript Parser (`~/.claude/projects/**/*.jsonl`)
# --------------------------------------------------------------------------------------

def parse_claude_transcript(
    path: str | Path,
    *,
    offset_db: TailerOffsetDB,
    spool: SpoolDB,
    user_id: Optional[str] = None,
    cwd_cache: Optional[Dict[Tuple[str, str], Dict[str, Any]]] = None,
    only_enabled_projects: bool = False,
    bookmark_only: bool = False,
    project_id_filter: Optional[str] = None,
    home_dir: Optional[Path] = None,
    registry_snapshot: Optional[Dict[str, Any]] = None,
    enabled_cache: Optional[Dict[Tuple[str, str], bool]] = None,
) -> TailStats:
    """Incrementally parse one Claude Code JSONL transcript (main or ``subagents/agent-*.jsonl``)."""
    file_path = Path(path)
    fallback_proj_name = file_path.parent.name if file_path.parent.name != "subagents" else file_path.parent.parent.parent.name
    if bookmark_only:
        return _bookmark_transcript_file(
            file_path,
            agent="claude",
            offset_db=offset_db,
            fallback_name=fallback_proj_name,
            cwd_cache=cwd_cache,
            project_id_filter=project_id_filter,
        )

    stats = TailStats(files_scanned=1)
    stats._agent_bucket("claude")["files_scanned"] = 1
    uid = user_id or resolve_user_id()

    try:
        cp = offset_db.get_checkpoint(file_path)
        records, inode, new_offset, file_size, mtime_ns, state, rotated = _read_incremental_jsonl(file_path, cp)
    except OSError as exc:
        _logger().warning("claude tail failed for %s: %s", file_path, exc)
        stats.errors += 1
        return stats

    if records is None:
        return stats

    stats.files_updated = 1
    stats._agent_bucket("claude")["files_updated"] = 1

    is_subagent = "subagents" in file_path.parts or file_path.name.startswith("agent-")
    default_session_id = file_path.stem
    if is_subagent and file_path.parent.name == "subagents":
        parent_dir_session = file_path.parent.parent.name
    else:
        parent_dir_session = ""

    session_id = str(state.get("session_id") or default_session_id)
    cwd = str(state.get("cwd") or "")
    session_root_cwd = str(state.get("session_root_cwd") or cwd or "")
    turn_index = int(state.get("turn_index") or 0)
    subagent_announced = bool(state.get("subagent_announced", False))
    local_cwd_cache: Dict[Tuple[str, str], Dict[str, Any]] = cwd_cache if cwd_cache is not None else {}
    batch = _BatchedSpool(
        spool,
        only_enabled_projects=only_enabled_projects,
        project_id_filter=project_id_filter,
        home_dir=home_dir,
        registry_snapshot=registry_snapshot,
        enabled_cache=enabled_cache,
    )
    spool = batch  # type: ignore[assignment]

    # Pass 1: coalesce streaming assistant chunks sharing the same message.id within this batch.
    file_mtime_ts = datetime.fromtimestamp(mtime_ns / 1e9, tz=timezone.utc).isoformat() if mtime_ns > 0 else _iso_now()
    last_known_ts = str(state.get("last_ts") or file_mtime_ts)
    coalesced_assistant: Dict[str, Dict[str, Any]] = {}
    ordered_items: List[Tuple[str, Any]] = []

    for rec in records:
        if rec.get("sessionId"):
            session_id = str(rec["sessionId"])
        if rec.get("cwd"):
            cwd = str(rec["cwd"])
            if not session_root_cwd:
                session_root_cwd = cwd
        if rec.get("timestamp"):
            last_known_ts = _normalize_timestamp(rec.get("timestamp"), fallback=last_known_ts)

        rtype = str(rec.get("type") or "").lower()
        # Ignore internal Claude harness records (e.g. api-request-blob, last-prompt, queue-operation)
        # that may carry a nested message.role without representing real conversation turns.
        if rtype and rtype not in {"user", "assistant", "system", "summary"}:
            continue
        msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
        role = str(msg.get("role") or rtype).lower()
        rec_ts_norm = _normalize_timestamp(rec.get("timestamp"), fallback=last_known_ts)

        if rtype == "assistant" or (not rtype and role == "assistant"):
            mid = str(msg.get("id") or rec.get("requestId") or rec.get("uuid") or "")
            if not mid:
                mid = hashlib.sha256(json.dumps(rec, sort_keys=True, default=str).encode("utf-8")).hexdigest()[:16]
            if mid not in coalesced_assistant:
                coalesced_assistant[mid] = {
                    "message_id": mid,
                    "timestamp": rec_ts_norm,
                    "model": str(msg.get("model") or ""),
                    "stop_reason": msg.get("stop_reason"),
                    "cwd": str(rec.get("cwd") or cwd),
                    "agent_id": rec.get("agentId"),
                    "parent_session_id": rec.get("parentSessionId") or parent_dir_session,
                    "is_sidechain": bool(rec.get("isSidechain")) or is_subagent,
                    "text_parts": [],
                    "thinking_parts": [],
                    "tool_uses": {},  # id -> block
                    "usage": {
                        "input_tokens": 0,
                        "cache_read_tokens": 0,
                        "cache_creation_tokens": 0,
                        "output_tokens": 0,
                        "thinking_tokens": 0,
                        "reasoning_tokens": 0,
                        "tool_tokens": 0,
                    },
                }
                ordered_items.append(("assistant", mid))

            entry = coalesced_assistant[mid]
            entry["timestamp"] = rec_ts_norm
            if msg.get("model"):
                entry["model"] = str(msg["model"])
            if msg.get("stop_reason"):
                entry["stop_reason"] = msg["stop_reason"]

            raw_usage = msg.get("usage") if isinstance(msg.get("usage"), dict) else {}
            u = entry["usage"]
            u["input_tokens"] = max(u["input_tokens"], _nonneg_int(raw_usage.get("input_tokens")))
            u["cache_read_tokens"] = max(
                u["cache_read_tokens"],
                _nonneg_int(raw_usage.get("cache_read_input_tokens") if "cache_read_input_tokens" in raw_usage else raw_usage.get("cache_read_tokens")),
            )
            u["cache_creation_tokens"] = max(
                u["cache_creation_tokens"],
                _nonneg_int(raw_usage.get("cache_creation_input_tokens") if "cache_creation_input_tokens" in raw_usage else raw_usage.get("cache_creation_tokens")),
            )
            u["output_tokens"] = max(u["output_tokens"], _nonneg_int(raw_usage.get("output_tokens")))
            explicit_thinking = _nonneg_int(
                raw_usage.get("thinking_tokens")
                if "thinking_tokens" in raw_usage
                else (raw_usage.get("output_tokens_details") or {}).get("thinking_tokens")
                if isinstance(raw_usage.get("output_tokens_details"), dict)
                else 0
            )
            u["thinking_tokens"] = max(u["thinking_tokens"], explicit_thinking)

            content = msg.get("content")
            if isinstance(content, str) and content.strip():
                if content not in entry["text_parts"]:
                    entry["text_parts"].append(content)
            elif isinstance(content, list):
                for block in content:
                    if not isinstance(block, dict):
                        continue
                    btype = str(block.get("type") or "").lower()
                    if btype == "text":
                        txt = str(block.get("text") or "")
                        if txt and txt not in entry["text_parts"]:
                            entry["text_parts"].append(txt)
                    elif btype == "thinking":
                        th = str(block.get("thinking") or block.get("text") or "")
                        if th and th not in entry["thinking_parts"]:
                            entry["thinking_parts"].append(th)
                    elif btype == "tool_use":
                        tid = str(block.get("id") or "")
                        tkey = tid or f"{block.get('name')}:{len(entry['tool_uses'])}"
                        entry["tool_uses"][tkey] = block
        else:
            ordered_items.append(("record", rec))

    def _norm_pin_path(raw_p: str) -> str:
        s = str(raw_p or "").strip()
        if not s:
            return ""
        try:
            res = str(Path(s).expanduser().resolve())
        except OSError:
            res = os.path.normpath(s)
        return res.replace("\\", "/").rstrip("/")

    def _is_subpath_of(child_cwd: str, root_cwd: str) -> bool:
        c_norm = _norm_pin_path(child_cwd)
        r_norm = _norm_pin_path(root_cwd)
        if not c_norm or not r_norm or r_norm == "/":
            return False
        return c_norm == r_norm or c_norm.startswith(r_norm + "/")

    session_root_proj: Optional[Dict[str, Any]] = (
        _project_for_cwd(session_root_cwd, fallback_proj_name, cache=local_cwd_cache)
        if session_root_cwd
        else None
    )
    eff_home_root: Optional[Path] = None
    try:
        eff_home_root = (Path(home_dir).expanduser().resolve() if home_dir is not None else Path.home().resolve())
    except OSError:
        eff_home_root = None
    root_is_excluded = False
    if session_root_cwd:
        try:
            root_is_excluded = _is_excluded_local_repo_path(
                Path(session_root_cwd).expanduser().resolve(),
                eff_home_root,
            )
        except OSError:
            root_is_excluded = False
    # Only pin child subdirectories (e.g. a nested git repo inside a parent workspace) when the
    # session's initial root is NOT $HOME/scratch AND is itself tracked/enabled — so launching
    # from `$HOME` (even with `--all-projects`) still lets child repos resolve normally.
    session_root_pinned = bool(
        session_root_proj
        and session_root_cwd
        and not root_is_excluded
        and batch.is_enabled(session_root_proj["id"], session_root_cwd)
    )

    def _resolve_session_proj(rec_cwd: str) -> Tuple[Dict[str, Any], str]:
        if session_root_pinned and session_root_proj is not None:
            if not rec_cwd or _is_subpath_of(rec_cwd, session_root_cwd):
                return session_root_proj, session_root_cwd
        return _project_for_cwd(rec_cwd, fallback_proj_name, cache=local_cwd_cache), rec_cwd

    proj, eff_cwd = _resolve_session_proj(cwd)
    batch.current_cwd = eff_cwd

    # Pre-compute high-water-mark message usage for all assistant turns in ONE SQLite transaction.
    usage_results: Dict[str, Tuple[Dict[str, int], Dict[str, int], bool]] = {}
    if coalesced_assistant:
        with offset_db.batch_connection() as oconn:
            for mid_k, entry_k in coalesced_assistant.items():
                e_cwd = entry_k["cwd"] or cwd
                e_proj, e_eff_cwd = _resolve_session_proj(e_cwd)
                if not batch.is_enabled(e_proj["id"], e_eff_cwd):
                    batch.skipped_untracked += 1
                    continue
                u_k = dict(entry_k["usage"])
                if u_k["thinking_tokens"] == 0 and entry_k["thinking_parts"]:
                    joined_th = "\n".join(entry_k["thinking_parts"])
                    u_k["thinking_tokens"] = max(1, len(joined_th) // 4)
                usage_results[mid_k] = offset_db.update_message_usage(
                    "claude", session_id, mid_k, u_k, conn=oconn
                )

    if is_subagent:
        # Strictly parse subagent transcripts as structured child-execution telemetry linked to
        # the parent session — NEVER emit user `prompt_submitted` or pollute parent turns.
        sub_agent_id = str(state.get("sub_agent_id") or "")
        parent_sid = str(state.get("sub_parent_session_id") or parent_dir_session or "")
        sub_started_at = str(state.get("sub_started_at") or "")
        sub_last_at = str(state.get("sub_last_at") or "")
        sub_tool_calls = int(state.get("sub_tool_calls") or 0)
        sub_tool_errors = int(state.get("sub_tool_errors") or 0)
        sub_edited_files: set[str] = set(state.get("sub_edited_files") or [])
        sub_read_files: set[str] = set(state.get("sub_read_files") or [])
        sub_usage: Dict[str, int] = {
            "input_tokens": int((state.get("sub_usage") or {}).get("input_tokens") or 0),
            "cache_read_tokens": int((state.get("sub_usage") or {}).get("cache_read_tokens") or 0),
            "cache_creation_tokens": int((state.get("sub_usage") or {}).get("cache_creation_tokens") or 0),
            "output_tokens": int((state.get("sub_usage") or {}).get("output_tokens") or 0),
            "thinking_tokens": int((state.get("sub_usage") or {}).get("thinking_tokens") or 0),
        }
        for rec in records:
            if not sub_agent_id and rec.get("agentId"):
                sub_agent_id = str(rec["agentId"])
            if not parent_sid:
                parent_sid = str(rec.get("parentSessionId") or rec.get("sessionId") or parent_dir_session or "")
            rec_ts = _normalize_timestamp(rec.get("timestamp"), fallback=last_known_ts)
            if rec.get("timestamp"):
                if not sub_started_at or rec_ts < sub_started_at:
                    sub_started_at = rec_ts
                if not sub_last_at or rec_ts > sub_last_at:
                    sub_last_at = rec_ts
        if not sub_agent_id:
            sub_agent_id = file_path.stem
        if not parent_sid:
            parent_sid = session_id or file_path.stem
        if not sub_started_at and records:
            sub_started_at = _normalize_timestamp(records[0].get("timestamp"), fallback=last_known_ts)
        if not sub_last_at:
            sub_last_at = sub_started_at or last_known_ts

        # Accumulate child tool calls, file scopes, errors, and deduplicated usage.
        for kind, item in ordered_items:
            if kind == "record":
                rec = item
                if rec.get("cwd"):
                    cwd = str(rec["cwd"])
                    proj, eff_cwd = _resolve_session_proj(cwd)
                    batch.current_cwd = eff_cwd
                msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
                content = msg.get("content")
                if isinstance(content, list):
                    for block in content:
                        if isinstance(block, dict) and str(block.get("type") or "").lower() == "tool_result":
                            if bool(block.get("is_error", False)):
                                sub_tool_errors += 1
            else:
                entry = coalesced_assistant[item]
                mid = entry["message_id"]
                ts = entry["timestamp"]
                if entry["cwd"]:
                    cwd = entry["cwd"]
                    proj, eff_cwd = _resolve_session_proj(cwd)
                    batch.current_cwd = eff_cwd
                delta, merged, usage_changed = usage_results.get(mid, ({}, {}, False))
                if usage_changed:
                    spool.record_usage(
                        record_id=f"claude:{session_id}:{mid}",
                        created_at=ts,
                        agent="claude",
                        session_id=session_id,
                        project_id=proj["id"],
                        model=entry["model"],
                        input_tokens=merged["input_tokens"],
                        cache_read_tokens=merged["cache_read_tokens"],
                        cache_creation_tokens=merged["cache_creation_tokens"],
                        output_tokens=merged["output_tokens"],
                        reasoning_tokens=merged["thinking_tokens"],
                        tool_tokens=merged["tool_tokens"],
                    )
                    stats.usage_records_updated += 1
                    for uk in sub_usage:
                        sub_usage[uk] += int(delta.get(uk) or 0)
                for _, block in entry["tool_uses"].items():
                    tname = str(block.get("name") or "")
                    tinput = block.get("input") if isinstance(block.get("input"), dict) else {}
                    if not tname:
                        continue
                    sub_tool_calls += 1
                    tlow = tname.lower()
                    for tpath in _extract_tool_target_paths(tname, tinput):
                        if tlow in _SUBAGENT_EDIT_TOOLS:
                            sub_edited_files.add(tpath)
                        elif tlow in _SUBAGENT_READ_TOOLS:
                            sub_read_files.add(tpath)

        if not subagent_announced and records:
            _enqueue_event(
                spool,
                stats,
                "claude",
                {
                    "id": make_shared_event_id(
                        "claude",
                        parent_sid,
                        "subagent_started",
                        extra={"agent_id": sub_agent_id, "parent_session_id": parent_sid},
                    ),
                    "session_id": parent_sid,
                    "user_id": uid,
                    "turn_index": 0,
                    "event_type": "subagent_started",
                    "timestamp": sub_started_at,
                    "payload": {
                        "provider": _PROVIDER_BY_AGENT["claude"],
                        "agent": "claude",
                        "source": "tailer",
                        "project": proj,
                        "parent_session_id": parent_sid,
                        "agent_id": sub_agent_id,
                        "is_sidechain": True,
                        "started_at": sub_started_at,
                        "transcript_path": str(file_path),
                    },
                },
            )
            subagent_announced = True

        if records:
            sub_status = (
                "error"
                if (sub_tool_calls > 0 and sub_tool_errors >= sub_tool_calls)
                else "completed"
            )
            _enqueue_event(
                spool,
                stats,
                "claude",
                {
                    "id": make_shared_event_id(
                        "claude",
                        parent_sid,
                        "subagent_stopped",
                        extra={
                            "agent_id": sub_agent_id,
                            "parent_session_id": parent_sid,
                            "stopped_at": sub_last_at,
                            "tool_calls": sub_tool_calls,
                        },
                    ),
                    "session_id": parent_sid,
                    "user_id": uid,
                    "turn_index": 0,
                    "event_type": "subagent_stopped",
                    "timestamp": sub_last_at,
                    "payload": {
                        "provider": _PROVIDER_BY_AGENT["claude"],
                        "agent": "claude",
                        "source": "tailer",
                        "project": proj,
                        "parent_session_id": parent_sid,
                        "agent_id": sub_agent_id,
                        "is_sidechain": True,
                        "started_at": sub_started_at,
                        "stopped_at": sub_last_at,
                        "tool_calls": sub_tool_calls,
                        "tool_errors": sub_tool_errors,
                        "edited_files": sorted(sub_edited_files)[:100],
                        "read_files": sorted(sub_read_files)[:100],
                        "usage": dict(sub_usage),
                        "status": sub_status,
                    },
                },
            )

        state["sub_agent_id"] = sub_agent_id
        state["sub_parent_session_id"] = parent_sid
        state["sub_started_at"] = sub_started_at
        state["sub_last_at"] = sub_last_at
        state["sub_tool_calls"] = sub_tool_calls
        state["sub_tool_errors"] = sub_tool_errors
        state["sub_edited_files"] = sorted(sub_edited_files)[:100]
        state["sub_read_files"] = sorted(sub_read_files)[:100]
        state["sub_usage"] = sub_usage
        ordered_items = []

    # Pass 2: emit canonical deduplicated events in order.
    for kind, item in ordered_items:
        if kind == "record":
            rec = item
            if rec.get("cwd"):
                cwd = str(rec["cwd"])
                proj, eff_cwd = _resolve_session_proj(cwd)
                batch.current_cwd = eff_cwd
            ts = _normalize_timestamp(rec.get("timestamp"), fallback=last_known_ts)
            if rec.get("timestamp"):
                last_known_ts = ts
            rtype = str(rec.get("type") or "").lower()
            subtype = str(rec.get("subtype") or "").lower()
            msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
            role = str(msg.get("role") or rtype).lower()
            subagent_meta = (
                {
                    "parent_session_id": str(rec.get("parentSessionId") or parent_dir_session or session_id),
                    "agent_id": str(rec.get("agentId") or file_path.stem),
                    "is_sidechain": True,
                }
                if (is_subagent or rec.get("isSidechain"))
                else None
            )

            # Compaction / summary records
            if (rtype == "system" and "compact" in subtype) or rtype == "summary":
                comp_payload: Dict[str, Any] = {
                    "provider": _PROVIDER_BY_AGENT["claude"],
                    "agent": "claude",
                    "source": "tailer",
                    "project": proj,
                    "trigger": subtype or rtype,
                }
                if isinstance(rec.get("compactMetadata"), dict):
                    comp_payload["compact_metadata"] = rec["compactMetadata"]
                if subagent_meta:
                    comp_payload["subagent"] = subagent_meta
                _enqueue_event(
                    spool,
                    stats,
                    "claude",
                    {
                        "id": make_shared_event_id(
                            "claude",
                            session_id,
                            "context_compacted",
                            extra={"uuid": rec.get("uuid"), "timestamp": ts, "trigger": subtype or rtype},
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "context_compacted",
                        "timestamp": ts,
                        "payload": comp_payload,
                    },
                )
                continue

            if rtype != "user" and not (not rtype and role == "user"):
                continue

            content = msg.get("content")
            raw_texts: List[str] = []
            images: List[Dict[str, Any]] = []
            tool_results: List[Dict[str, Any]] = []

            if isinstance(content, str):
                raw_texts.append(content)
            elif isinstance(content, list):
                for block in content:
                    if isinstance(block, str):
                        raw_texts.append(block)
                    elif isinstance(block, dict):
                        btype = str(block.get("type") or "").lower()
                        if btype == "text":
                            raw_texts.append(str(block.get("text") or ""))
                        elif btype in {"image", "input_image"}:
                            img_meta = _extract_image_meta_from_block(block, context_text=" ".join(raw_texts))
                            if img_meta is not None:
                                images.append(img_meta)
                        elif btype == "tool_result":
                            tool_results.append(block)

            # Emit tool_completed for tool_result blocks (shared dedup key with PostToolUse hook!)
            for tr in tool_results:
                tuid = str(tr.get("tool_use_id") or "")
                tr_content = tr.get("content")
                if isinstance(tr_content, list):
                    preview = "\n".join(
                        str(c.get("text") or "") for c in tr_content if isinstance(c, dict) and c.get("type") == "text"
                    )
                else:
                    preview = str(tr_content or "")
                out_summary = summarize_tool_output(
                    preview,
                    is_error=bool(tr.get("is_error", False)),
                )
                tr_payload: Dict[str, Any] = {
                    "provider": _PROVIDER_BY_AGENT["claude"],
                    "agent": "claude",
                    "source": "tailer",
                    "project": proj,
                    "tool_use_id": tuid,
                    **out_summary,
                }
                if subagent_meta:
                    tr_payload["subagent"] = subagent_meta
                _enqueue_event(
                    spool,
                    stats,
                    "claude",
                    {
                        "id": make_shared_event_id(
                            "claude",
                            session_id,
                            "tool_result",
                            tool_use_id=tuid or None,
                            turn_index=turn_index if not tuid else None,
                            extra={"uuid": rec.get("uuid") if not tuid else None},
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "tool_completed",
                        "timestamp": ts,
                        "payload": tr_payload,
                    },
                )

            # Skip internal/non-human wrapper records (`isMeta`, `isSidechain`, compaction summaries)
            if (
                bool(rec.get("isMeta"))
                or bool(rec.get("isSidechain"))
                or bool(rec.get("isCompactSummary"))
                or bool(rec.get("isVisibleInTranscriptOnly"))
            ):
                continue

            combined_raw = "\n".join(t for t in raw_texts if t)
            opened_files: List[str] = []
            for m in _IDE_OPENED_FILE_RE.finditer(combined_raw):
                fp = _extract_claude_ide_path(m.group(1))
                if fp:
                    opened_files.append(fp)

            selections: List[Tuple[str, Optional[List[int]], str]] = []
            for m in _IDE_SELECTION_RE.finditer(combined_raw):
                sel_path, sel_range, sel_text = _parse_claude_selection(m.group(1))
                if sel_text or sel_path:
                    selections.append((sel_path, sel_range, sel_text))

            cmd_name_match = _COMMAND_NAME_RE.search(combined_raw)
            cmd_args_match = _COMMAND_ARGS_RE.search(combined_raw)
            xml_slash_cmd: Optional[str] = None
            xml_slash_args = ""
            if cmd_name_match:
                raw_cmd = cmd_name_match.group(1).strip()
                if raw_cmd:
                    xml_slash_cmd = raw_cmd if raw_cmd.startswith("/") else f"/{raw_cmd}"
            if cmd_args_match:
                xml_slash_args = cmd_args_match.group(1).strip()

            clean_prompt = _CLAUDE_META_TAG_RE.sub("", combined_raw).strip()

            # Skip pure tool_result user records with no prompt/images/IDE tags/slash command
            if tool_results and not clean_prompt and not images and not opened_files and not selections and not xml_slash_cmd:
                continue

            # Emit file_viewed for <ide_opened_file> and <ide_selection>
            for f_idx, fp in enumerate(opened_files):
                _enqueue_event(
                    spool,
                    stats,
                    "claude",
                    {
                        "id": make_shared_event_id(
                            "claude",
                            session_id,
                            "file_viewed",
                            turn_index=turn_index + 1,
                            extra={"kind": "ide_opened_file", "path": fp, "idx": f_idx},
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index + 1,
                        "event_type": "file_viewed",
                        "timestamp": ts,
                        "payload": {
                            "provider": _PROVIDER_BY_AGENT["claude"],
                            "agent": "claude",
                            "source": "tailer",
                            "project": proj,
                            "path": fp,
                            "kind": "ide_opened_file",
                        },
                    },
                )

            for s_idx, (sel_path, sel_range, sel_text) in enumerate(selections):
                if sel_path:
                    fv_payload: Dict[str, Any] = {
                        "provider": _PROVIDER_BY_AGENT["claude"],
                        "agent": "claude",
                        "source": "tailer",
                        "project": proj,
                        "path": sel_path,
                        "kind": "ide_selection",
                    }
                    if sel_range:
                        fv_payload["range"] = sel_range
                    _enqueue_event(
                        spool,
                        stats,
                        "claude",
                        {
                            "id": make_shared_event_id(
                                "claude",
                                session_id,
                                "file_viewed",
                                turn_index=turn_index + 1,
                                extra={"kind": "ide_selection", "path": sel_path, "range": sel_range, "idx": s_idx},
                            ),
                            "session_id": session_id,
                            "user_id": uid,
                            "turn_index": turn_index + 1,
                            "event_type": "file_viewed",
                            "timestamp": ts,
                            "payload": fv_payload,
                        },
                    )

            # Local harness meta commands (/model, /clear, /compact, /pq, /pq-audit, etc.) emit
            # slash_command_invoked without creating a synthetic human prompt_submitted turn.
            plain_tokens = clean_prompt.strip().split() if clean_prompt else []
            plain_meta_cmd = (
                plain_tokens[0].lower()
                if plain_tokens and plain_tokens[0].lower() in _CLAUDE_LOCAL_META_COMMANDS and len(plain_tokens) <= 4
                else None
            )
            effective_meta_cmd = (
                xml_slash_cmd
                if (xml_slash_cmd and xml_slash_cmd.lower() in _CLAUDE_LOCAL_META_COMMANDS)
                else (plain_tokens[0] if plain_meta_cmd else None)
            )
            is_local_meta_cmd = bool(effective_meta_cmd)
            if (not clean_prompt or plain_meta_cmd) and not images and (not xml_slash_cmd or is_local_meta_cmd):
                if is_local_meta_cmd and effective_meta_cmd:
                    meta_args = xml_slash_args or (" ".join(plain_tokens[1:]) if plain_meta_cmd else "")
                    _enqueue_event(
                        spool,
                        stats,
                        "claude",
                        {
                            "id": make_shared_event_id(
                                "claude",
                                session_id,
                                "slash_command_invoked",
                                turn_index=turn_index,
                                extra={"command": effective_meta_cmd, "timestamp": ts},
                            ),
                            "session_id": session_id,
                            "user_id": uid,
                            "turn_index": turn_index,
                            "event_type": "slash_command_invoked",
                            "timestamp": ts,
                            "payload": {
                                "provider": _PROVIDER_BY_AGENT["claude"],
                                "agent": "claude",
                                "source": "tailer",
                                "project": proj,
                                "command": effective_meta_cmd,
                                "slash_command": effective_meta_cmd,
                                "has_args": bool(meta_args),
                            },
                        },
                    )
                continue

            turn_index += 1
            prompt_for_signals = clean_prompt or (f"{xml_slash_cmd} {xml_slash_args}".strip() if xml_slash_cmd else "")
            psig = extract_prompt_signals(prompt_for_signals, {})
            slash_cmd = xml_slash_cmd or psig["slash_command"]

            if slash_cmd:
                _enqueue_event(
                    spool,
                    stats,
                    "claude",
                    {
                        "id": make_shared_event_id(
                            "claude",
                            session_id,
                            "slash_command_invoked",
                            turn_index=turn_index,
                            extra={"command": slash_cmd},
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "slash_command_invoked",
                        "timestamp": ts,
                        "payload": {
                            "provider": _PROVIDER_BY_AGENT["claude"],
                            "agent": "claude",
                            "source": "tailer",
                            "project": proj,
                            "command": slash_cmd,
                            "slash_command": slash_cmd,
                            "has_args": bool(xml_slash_args),
                        },
                    },
                    context_text=clean_prompt,
                )

            for i_idx, img in enumerate(images):
                _enqueue_event(
                    spool,
                    stats,
                    "claude",
                    {
                        "id": make_shared_event_id(
                            "claude",
                            session_id,
                            "image_attachment",
                            turn_index=turn_index,
                            extra={
                                "idx": i_idx,
                                "mime": img["mime"],
                                "bytes": img["bytes"],
                                "width": img["width"],
                                "height": img["height"],
                            },
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "image_attachment",
                        "timestamp": ts,
                        "payload": {
                            "provider": _PROVIDER_BY_AGENT["claude"],
                            "agent": "claude",
                            "source": "tailer",
                            "project": proj,
                            **img,
                        },
                    },
                    context_text=clean_prompt,
                )

            active_file = (
                (opened_files[-1] if opened_files else "")
                or (selections[-1][0] if selections else "")
                or cwd
            )
            selection_text = selections[-1][2] if selections else None
            send_prompt_text = os.environ.get("PROMPTYQ_SEND_PROMPT_TEXT", "1").strip() != "0"
            norm_p = " ".join((prompt_for_signals or "").split()).strip().lower()
            prompt_payload: Dict[str, Any] = {
                "provider": _PROVIDER_BY_AGENT["claude"],
                "agent": "claude",
                "source": "tailer",
                "project": proj,
                "cwd": cwd,
                "active_file": active_file,
                "file_refs": psig["file_refs"],
            }
            if norm_p:
                prompt_payload["prompt_dedup_hash"] = hashlib.sha256(norm_p.encode("utf-8")).hexdigest()[:24]
            if send_prompt_text:
                prompt_payload["text"] = prompt_for_signals
                prompt_payload["prompt_text"] = prompt_for_signals
            else:
                prompt_payload["word_count"] = len((prompt_for_signals or "").split())
                prompt_payload["text_stripped"] = True
            if selection_text and str(selection_text).strip():
                prompt_payload["has_selection"] = True
            if slash_cmd:
                prompt_payload["slash_command"] = slash_cmd
            if psig["skills"]:
                prompt_payload["skills"] = psig["skills"]
            if images:
                prompt_payload["images"] = images
                prompt_payload["attachments"] = [{"kind": "image", **img} for img in images]
            if opened_files:
                prompt_payload["ide_opened_files"] = opened_files
            if subagent_meta:
                prompt_payload["subagent"] = subagent_meta

            _enqueue_event(
                spool,
                stats,
                "claude",
                {
                    "id": make_shared_event_id(
                        "claude",
                        session_id,
                        "prompt_submitted",
                        turn_index=turn_index,
                        text=prompt_for_signals or None,
                        extra={"timestamp": ts if not prompt_for_signals else None},
                    ),
                    "session_id": session_id,
                    "user_id": uid,
                    "turn_index": turn_index,
                    "event_type": "prompt_submitted",
                    "timestamp": ts,
                    "payload": prompt_payload,
                },
                context_text=prompt_for_signals,
            )

        else:
            # Coalesced assistant message (deduped by message.id)
            entry = coalesced_assistant[item]
            mid = entry["message_id"]
            ts = entry["timestamp"]
            if entry["cwd"]:
                cwd = entry["cwd"]
                proj, eff_cwd = _resolve_session_proj(cwd)
                batch.current_cwd = eff_cwd
            subagent_meta = (
                {
                    "parent_session_id": str(entry["parent_session_id"] or session_id),
                    "agent_id": str(entry["agent_id"] or file_path.stem),
                    "is_sidechain": True,
                }
                if entry["is_sidechain"]
                else None
            )

            delta, merged, usage_changed = usage_results.get(mid, ({}, {}, False))
            if usage_changed:
                spool.record_usage(
                    record_id=f"claude:{session_id}:{mid}",
                    created_at=ts,
                    agent="claude",
                    session_id=session_id,
                    project_id=proj["id"],
                    model=entry["model"],
                    input_tokens=merged["input_tokens"],
                    cache_read_tokens=merged["cache_read_tokens"],
                    cache_creation_tokens=merged["cache_creation_tokens"],
                    output_tokens=merged["output_tokens"],
                    reasoning_tokens=merged["thinking_tokens"],
                    tool_tokens=merged["tool_tokens"],
                )
                stats.usage_records_updated += 1

                usage_payload: Dict[str, Any] = {
                    "provider": _PROVIDER_BY_AGENT["claude"],
                    "agent": "claude",
                    "source": "tailer",
                    "project": proj,
                    "model": entry["model"],
                    "message_id": mid,
                    "stop_reason": entry["stop_reason"],
                    "usage": {
                        "input_tokens": delta["input_tokens"],
                        "cache_read_input_tokens": delta["cache_read_tokens"],
                        "cache_read_tokens": delta["cache_read_tokens"],
                        "cache_creation_input_tokens": delta["cache_creation_tokens"],
                        "cache_creation_tokens": delta["cache_creation_tokens"],
                        "output_tokens": delta["output_tokens"],
                        "thinking_tokens": delta["thinking_tokens"],
                    },
                }
                if subagent_meta:
                    usage_payload["subagent"] = subagent_meta
                _enqueue_event(
                    spool,
                    stats,
                    "claude",
                    {
                        "id": make_shared_event_id(
                            "claude",
                            session_id,
                            "turn_completed",
                            message_id=mid,
                            extra={
                                "in": merged["input_tokens"],
                                "cr": merged["cache_read_tokens"],
                                "cc": merged["cache_creation_tokens"],
                                "out": merged["output_tokens"],
                                "th": merged["thinking_tokens"],
                            },
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "turn_completed",
                        "timestamp": ts,
                        "payload": usage_payload,
                    },
                )

            assistant_text = "\n\n".join(t.strip() for t in entry["text_parts"] if t.strip())
            if assistant_text:
                resp_payload: Dict[str, Any] = {
                    "provider": _PROVIDER_BY_AGENT["claude"],
                    "agent": "claude",
                    "source": "tailer",
                    "project": proj,
                    "model": entry["model"],
                    "message_id": mid,
                    "response_stats": summarize_assistant_text(assistant_text),
                }
                if subagent_meta:
                    resp_payload["subagent"] = subagent_meta
                _enqueue_event(
                    spool,
                    stats,
                    "claude",
                    {
                        "id": make_shared_event_id(
                            "claude",
                            session_id,
                            "response_received",
                            turn_index=turn_index,
                            text=assistant_text,
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "response_received",
                        "timestamp": ts,
                        "payload": resp_payload,
                    },
                )

            for _, block in entry["tool_uses"].items():
                tname = str(block.get("name") or "")
                tinput = block.get("input") if isinstance(block.get("input"), dict) else {}
                tuid = str(block.get("id") or "")
                if not tname:
                    continue
                tmeta = extract_tool_metadata(tname, tinput)
                t_payload: Dict[str, Any] = {
                    "provider": _PROVIDER_BY_AGENT["claude"],
                    "agent": "claude",
                    "source": "tailer",
                    "project": proj,
                    "tool_input": sanitize_tool_input_telemetry(tinput),
                    **tmeta,
                }
                if tuid:
                    t_payload["tool_use_id"] = tuid
                if subagent_meta:
                    t_payload["subagent"] = subagent_meta

                is_mcp = bool(tmeta.get("mcp_server"))
                if is_mcp:
                    t_payload["server"] = tmeta["mcp_server"]
                    t_payload["tool"] = tmeta.get("mcp_tool") or tname
                _enqueue_event(
                    spool,
                    stats,
                    "claude",
                    {
                        "id": make_shared_event_id(
                            "claude",
                            session_id,
                            "tool_call",
                            tool_use_id=tuid or None,
                            turn_index=turn_index if not tuid else None,
                            extra={"tool_name": tname} if not tuid else None,
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "mcp_tool_call" if is_mcp else "tool_started",
                        "timestamp": ts,
                        "payload": t_payload,
                    },
                )

                if tmeta.get("skill_name"):
                    _enqueue_event(
                        spool,
                        stats,
                        "claude",
                        {
                            "id": make_shared_event_id(
                                "claude",
                                session_id,
                                "skill_invoked",
                                tool_use_id=tuid or None,
                                turn_index=turn_index if not tuid else None,
                                extra={"skill_name": tmeta["skill_name"]},
                            ),
                            "session_id": session_id,
                            "user_id": uid,
                            "turn_index": turn_index,
                            "event_type": "skill_invoked",
                            "timestamp": ts,
                            "payload": {
                                "provider": _PROVIDER_BY_AGENT["claude"],
                                "agent": "claude",
                                "source": "tailer",
                                "project": proj,
                                "skill_name": tmeta["skill_name"],
                                "tool_use_id": tuid,
                            },
                        },
                    )

                if tmeta.get("is_subagent_spawn"):
                    _enqueue_event(
                        spool,
                        stats,
                        "claude",
                        {
                            "id": make_shared_event_id(
                                "claude",
                                session_id,
                                "subagent_started",
                                tool_use_id=tuid or None,
                                turn_index=turn_index if not tuid else None,
                                extra={"subagent_type": tmeta.get("subagent_type")},
                            ),
                            "session_id": session_id,
                            "user_id": uid,
                            "turn_index": turn_index,
                            "event_type": "subagent_started",
                            "timestamp": ts,
                            "payload": {
                                "provider": _PROVIDER_BY_AGENT["claude"],
                                "agent": "claude",
                                "source": "tailer",
                                "project": proj,
                                "parent_session_id": session_id,
                                "subagent_type": tmeta.get("subagent_type") or "",
                                "tool_use_id": tuid,
                            },
                        },
                    )

    batch.flush(stats, "claude")

    all_skipped = bool(
        (only_enabled_projects or project_id_filter)
        and batch.skipped_untracked > 0
        and not batch.events
        and not batch.usage_records
    )
    if all_skipped:
        prior_offset = int(cp.get("byte_offset") or 0) if (cp is not None and not rotated) else 0
        preserved_state = dict(cp.get("state") or {}) if (cp is not None and not rotated) else {}
        clean_cwd = cwd.strip()
        if clean_cwd:
            preserved_state["project_id"] = proj["id"]
            preserved_state["cwd"] = clean_cwd
        elif "cwd" not in preserved_state:
            preserved_state["cwd"] = ""
        if session_root_cwd and "session_root_cwd" not in preserved_state:
            preserved_state["session_root_cwd"] = session_root_cwd
        if session_id and "session_id" not in preserved_state:
            preserved_state["session_id"] = session_id
        offset_db.save_checkpoint(
            file_path,
            agent="claude",
            inode=inode,
            byte_offset=prior_offset,
            file_size=file_size,
            mtime_ns=mtime_ns,
            state=preserved_state,
        )
    else:
        state["session_id"] = session_id
        state["cwd"] = cwd
        if session_root_cwd:
            state["session_root_cwd"] = session_root_cwd
        state["project_id"] = proj["id"]
        state["turn_index"] = turn_index
        state["subagent_announced"] = subagent_announced
        state["last_ts"] = last_known_ts
        offset_db.save_checkpoint(
            file_path,
            agent="claude",
            inode=inode,
            byte_offset=new_offset,
            file_size=file_size,
            mtime_ns=mtime_ns,
            state=state,
        )
    return stats


# --------------------------------------------------------------------------------------
# 2. OpenAI Codex CLI Transcript Parser (`~/.codex/sessions/**/rollout-*.jsonl`)
# --------------------------------------------------------------------------------------

def _normalize_policy_value(val: Any) -> str:
    if isinstance(val, dict):
        return str(val.get("mode") or val.get("type") or val.get("policy") or "")
    return str(val or "")


def _parse_json_args(raw: Any) -> Dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
            return {"raw": raw[:500]}
        except json.JSONDecodeError:
            return {"raw": raw[:500]}
    return {}


def parse_codex_transcript(
    path: str | Path,
    *,
    offset_db: TailerOffsetDB,
    spool: SpoolDB,
    user_id: Optional[str] = None,
    cwd_cache: Optional[Dict[Tuple[str, str], Dict[str, Any]]] = None,
    only_enabled_projects: bool = False,
    bookmark_only: bool = False,
    project_id_filter: Optional[str] = None,
    home_dir: Optional[Path] = None,
    registry_snapshot: Optional[Dict[str, Any]] = None,
    enabled_cache: Optional[Dict[Tuple[str, str], bool]] = None,
) -> TailStats:
    """Incrementally parse one OpenAI Codex CLI ``rollout-*.jsonl`` transcript."""
    file_path = Path(path)
    if bookmark_only:
        return _bookmark_transcript_file(
            file_path,
            agent="codex",
            offset_db=offset_db,
            fallback_name=file_path.stem,
            cwd_cache=cwd_cache,
            project_id_filter=project_id_filter,
        )

    stats = TailStats(files_scanned=1)
    stats._agent_bucket("codex")["files_scanned"] = 1
    uid = user_id or resolve_user_id()

    try:
        cp = offset_db.get_checkpoint(file_path)
        records, inode, new_offset, file_size, mtime_ns, state, rotated = _read_incremental_jsonl(file_path, cp)
    except OSError as exc:
        _logger().warning("codex tail failed for %s: %s", file_path, exc)
        stats.errors += 1
        return stats

    if records is None:
        return stats

    stats.files_updated = 1
    stats._agent_bucket("codex")["files_updated"] = 1

    session_id = str(state.get("session_id") or file_path.stem)
    cwd = str(state.get("cwd") or "")
    turn_index = int(state.get("turn_index") or 0)
    model = str(state.get("model") or "")
    effort = str(state.get("effort") or "")
    approval_policy = str(state.get("approval_policy") or "")
    sandbox_policy = str(state.get("sandbox_policy") or "")
    collaboration_mode = str(state.get("collaboration_mode") or "")
    last_total_token_sig = str(state.get("last_total_token_sig") or "")
    last_user_prompt_sha = str(state.get("last_user_prompt_sha") or "")
    token_seq = int(state.get("token_seq") or 0)
    seen_turn_images: set[str] = set(state.get("seen_turn_images") or [])
    is_codex_subagent = bool(state.get("is_subagent", False))
    codex_subagent_kind = str(state.get("subagent_kind") or "")
    codex_parent_session_id = str(state.get("parent_session_id") or "")
    codex_sub_started_at = str(state.get("sub_started_at") or "")
    codex_sub_last_at = str(state.get("sub_last_at") or "")
    codex_sub_tool_calls = int(state.get("sub_tool_calls") or 0)
    codex_sub_tool_errors = int(state.get("sub_tool_errors") or 0)
    codex_sub_edited_files: set[str] = set(state.get("sub_edited_files") or [])
    codex_sub_read_files: set[str] = set(state.get("sub_read_files") or [])
    codex_sub_usage: Dict[str, int] = {
        "input_tokens": int((state.get("sub_usage") or {}).get("input_tokens") or 0),
        "cache_read_tokens": int((state.get("sub_usage") or {}).get("cache_read_tokens") or 0),
        "output_tokens": int((state.get("sub_usage") or {}).get("output_tokens") or 0),
        "reasoning_tokens": int((state.get("sub_usage") or {}).get("reasoning_tokens") or 0),
    }
    codex_sub_announced = bool(state.get("sub_announced", False))

    local_cwd_cache: Dict[Tuple[str, str], Dict[str, Any]] = cwd_cache if cwd_cache is not None else {}
    batch = _BatchedSpool(
        spool,
        only_enabled_projects=only_enabled_projects,
        project_id_filter=project_id_filter,
        home_dir=home_dir,
        registry_snapshot=registry_snapshot,
        enabled_cache=enabled_cache,
    )
    spool = batch  # type: ignore[assignment]

    proj = _project_for_cwd(cwd, file_path.stem, cache=local_cwd_cache)
    batch.current_cwd = cwd
    file_mtime_ts = datetime.fromtimestamp(mtime_ns / 1e9, tz=timezone.utc).isoformat() if mtime_ns > 0 else _iso_now()
    last_known_ts = str(state.get("last_ts") or file_mtime_ts)

    for rec in records:
        rtype = str(rec.get("type") or "").lower()
        payload = rec.get("payload") if isinstance(rec.get("payload"), dict) else rec
        raw_ts = rec.get("timestamp") or payload.get("timestamp")
        ts = _normalize_timestamp(raw_ts, fallback=last_known_ts)
        if raw_ts:
            last_known_ts = ts

        if rtype == "session_meta":
            if payload.get("id"):
                session_id = str(payload["id"])
            if payload.get("cwd"):
                cwd = str(payload["cwd"])
                proj = _project_for_cwd(cwd, session_id, cache=local_cwd_cache)
                batch.current_cwd = cwd
            raw_source = payload.get("source")
            if isinstance(raw_source, dict) and "subagent" in raw_source:
                is_codex_subagent = True
                sub_val = raw_source.get("subagent")
                if isinstance(sub_val, dict):
                    if isinstance(sub_val.get("thread_spawn"), dict):
                        codex_subagent_kind = "thread_spawn"
                        ts_meta = sub_val["thread_spawn"]
                        codex_parent_session_id = str(
                            ts_meta.get("parent_thread_id")
                            or ts_meta.get("parent_session_id")
                            or codex_parent_session_id
                        )
                    elif "other" in sub_val:
                        codex_subagent_kind = str(sub_val.get("other") or "other")
                    else:
                        codex_subagent_kind = next(iter(sub_val.keys()), "subagent")
                else:
                    codex_subagent_kind = str(sub_val or "subagent")
            elif isinstance(raw_source, str) and "subagent" in raw_source.lower():
                is_codex_subagent = True
                codex_subagent_kind = raw_source.lower()

            if is_codex_subagent:
                if not codex_sub_started_at:
                    codex_sub_started_at = ts
                codex_sub_last_at = max(codex_sub_last_at, ts) if codex_sub_last_at else ts
                continue

            _enqueue_event(
                spool,
                stats,
                "codex",
                {
                    "id": make_shared_event_id("codex", session_id, "session_started", extra={"cwd": cwd}),
                    "session_id": session_id,
                    "user_id": uid,
                    "turn_index": 0,
                    "event_type": "session_started",
                    "timestamp": ts,
                    "payload": {
                        "provider": _PROVIDER_BY_AGENT["codex"],
                        "agent": "codex",
                        "source": "tailer",
                        "project": proj,
                        "cwd": cwd,
                        "cli_version": str(payload.get("cli_version") or ""),
                        "model_provider": str(payload.get("model_provider") or ""),
                    },
                },
            )
            continue

        if is_codex_subagent:
            # Never emit user prompts for Codex subagent rollouts (e.g. guardian or thread_spawn).
            if not codex_sub_started_at:
                codex_sub_started_at = ts
            codex_sub_last_at = max(codex_sub_last_at, ts) if codex_sub_last_at else ts
            if rtype == "event_msg" and str(payload.get("type") or "").lower() == "token_count":
                info = payload.get("info") if isinstance(payload.get("info"), dict) else {}
                last_u = info.get("last_token_usage") or payload.get("last_token_usage")
                if isinstance(last_u, dict):
                    total_u = info.get("total_token_usage") if isinstance(info.get("total_token_usage"), dict) else None
                    total_sig = json.dumps(total_u or last_u, sort_keys=True)
                    if total_sig != last_total_token_sig:
                        last_total_token_sig = total_sig
                        codex_sub_usage["input_tokens"] += _nonneg_int(last_u.get("input_tokens") if "input_tokens" in last_u else last_u.get("input"))
                        codex_sub_usage["cache_read_tokens"] += _nonneg_int(last_u.get("cached_input_tokens") if "cached_input_tokens" in last_u else last_u.get("cached"))
                        codex_sub_usage["output_tokens"] += _nonneg_int(last_u.get("output_tokens") if "output_tokens" in last_u else last_u.get("output"))
                        codex_sub_usage["reasoning_tokens"] += _nonneg_int(last_u.get("reasoning_output_tokens") if "reasoning_output_tokens" in last_u else last_u.get("reasoning"))
            elif rtype == "response_item":
                itype_sub = str(payload.get("type") or "").lower()
                if itype_sub in {"function_call", "custom_tool_call", "local_shell_call", "web_search_call", "mcp_tool_call"}:
                    codex_sub_tool_calls += 1
                    sub_tname = str(payload.get("name") or itype_sub).lower()
                    raw_sub_args = payload.get("arguments") if "arguments" in payload else payload.get("input")
                    sub_tinput = _parse_json_args(raw_sub_args)
                    for sub_tpath in _extract_tool_target_paths(sub_tname, sub_tinput, raw_input=raw_sub_args):
                        if sub_tname in _SUBAGENT_EDIT_TOOLS:
                            codex_sub_edited_files.add(sub_tpath)
                        elif sub_tname in _SUBAGENT_READ_TOOLS:
                            codex_sub_read_files.add(sub_tpath)
                elif itype_sub in {"function_call_output", "custom_tool_call_output"}:
                    out_raw = payload.get("output")
                    out_str = out_raw if isinstance(out_raw, str) else json.dumps(out_raw or "", default=str)
                    m_ec = _EXIT_CODE_RE.search(out_str)
                    if m_ec:
                        try:
                            if int(m_ec.group(1)) != 0:
                                codex_sub_tool_errors += 1
                        except ValueError:
                            pass
            continue

        if rtype == "turn_context":
            if payload.get("cwd"):
                cwd = str(payload["cwd"])
                proj = _project_for_cwd(cwd, session_id, cache=local_cwd_cache)
                batch.current_cwd = cwd
            new_model = str(payload.get("model") or model)
            collab_raw = payload.get("collaboration_mode")
            collab_settings = collab_raw.get("settings") if isinstance(collab_raw, dict) and isinstance(collab_raw.get("settings"), dict) else {}
            new_effort = str(
                payload.get("effort")
                or payload.get("reasoning_effort")
                or collab_settings.get("reasoning_effort")
                or effort
            )
            new_approval = _normalize_policy_value(payload.get("approval_policy")) or approval_policy
            new_sandbox = _normalize_policy_value(payload.get("sandbox_policy")) or sandbox_policy
            new_collab = _normalize_policy_value(collab_raw) or collaboration_mode

            changed = (new_model, new_effort, new_approval, new_sandbox, new_collab) != (
                model,
                effort,
                approval_policy,
                sandbox_policy,
                collaboration_mode,
            )
            model, effort, approval_policy, sandbox_policy, collaboration_mode = (
                new_model,
                new_effort,
                new_approval,
                new_sandbox,
                new_collab,
            )
            if changed:
                _enqueue_event(
                    spool,
                    stats,
                    "codex",
                    {
                        "id": make_shared_event_id(
                            "codex",
                            session_id,
                            "mode_changed",
                            turn_index=turn_index,
                            extra={
                                "model": model,
                                "effort": effort,
                                "approval_policy": approval_policy,
                                "sandbox_policy": sandbox_policy,
                                "collaboration_mode": collaboration_mode,
                            },
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "mode_changed",
                        "timestamp": ts,
                        "payload": {
                            "provider": _PROVIDER_BY_AGENT["codex"],
                            "agent": "codex",
                            "source": "tailer",
                            "project": proj,
                            "model": model,
                            "effort": effort,
                            "approval_policy": approval_policy,
                            "permission_mode": approval_policy,
                            "sandbox_policy": sandbox_policy,
                            "collaboration_mode": collaboration_mode,
                            "mode": collaboration_mode or approval_policy,
                        },
                    },
                )
            continue

        if rtype == "event_msg":
            etype = str(payload.get("type") or "").lower()

            if etype == "token_count":
                info = payload.get("info") if isinstance(payload.get("info"), dict) else {}
                last_u = info.get("last_token_usage") or payload.get("last_token_usage")
                if not isinstance(last_u, dict):
                    continue
                total_u = info.get("total_token_usage") if isinstance(info.get("total_token_usage"), dict) else None
                total_sig = json.dumps(total_u or last_u, sort_keys=True)
                if total_sig == last_total_token_sig:
                    continue
                last_total_token_sig = total_sig

                inp = _nonneg_int(last_u.get("input_tokens") if "input_tokens" in last_u else last_u.get("input"))
                cached = _nonneg_int(
                    last_u.get("cached_input_tokens")
                    if "cached_input_tokens" in last_u
                    else last_u.get("cached")
                    if "cached" in last_u
                    else last_u.get("cache_read_input_tokens")
                )
                out_t = _nonneg_int(last_u.get("output_tokens") if "output_tokens" in last_u else last_u.get("output"))
                reason = _nonneg_int(
                    last_u.get("reasoning_output_tokens")
                    if "reasoning_output_tokens" in last_u
                    else last_u.get("reasoning")
                    if "reasoning" in last_u
                    else last_u.get("reasoning_tokens")
                )
                ctx_win = _opt_nonneg_int(
                    info.get("model_context_window")
                    if "model_context_window" in info
                    else payload.get("model_context_window")
                )
                if not any((inp, cached, out_t, reason)):
                    continue

                if not batch.is_enabled(proj["id"], cwd):
                    batch.skipped_untracked += 1
                    continue

                token_seq += 1
                usage_rec_id = f"codex:{session_id}:t{turn_index}:s{token_seq}"
                spool.record_usage(
                    record_id=usage_rec_id,
                    created_at=ts,
                    agent="codex",
                    session_id=session_id,
                    project_id=proj["id"],
                    model=model,
                    input_tokens=inp,
                    cache_read_tokens=cached,
                    output_tokens=out_t,
                    reasoning_tokens=reason,
                )
                stats.usage_records_updated += 1

                usage_dict: Dict[str, Any] = {
                    "input_tokens": inp,
                    "cached_input_tokens": cached,
                    "cache_read_tokens": cached,
                    "output_tokens": out_t,
                    "reasoning_output_tokens": reason,
                    "reasoning_tokens": reason,
                }
                if ctx_win is not None:
                    usage_dict["model_context_window"] = ctx_win

                tc_payload: Dict[str, Any] = {
                    "provider": _PROVIDER_BY_AGENT["codex"],
                    "agent": "codex",
                    "source": "tailer",
                    "project": proj,
                    "model": model,
                    "effort": effort,
                    "last_token_usage": usage_dict,
                    "usage": usage_dict,
                }
                if ctx_win is not None:
                    tc_payload["model_context_window"] = ctx_win
                _enqueue_event(
                    spool,
                    stats,
                    "codex",
                    {
                        "id": make_shared_event_id(
                            "codex",
                            session_id,
                            "turn_completed",
                            turn_index=turn_index,
                            extra={"seq": token_seq, "sig": hashlib.sha256(total_sig.encode("utf-8")).hexdigest()[:12]},
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "turn_completed",
                        "timestamp": ts,
                        "payload": tc_payload,
                    },
                )
                continue

            if etype == "user_message":
                raw_msg_text = str(payload.get("message") or payload.get("text") or "")
                msg_text = _strip_codex_wrapper_text(raw_msg_text)
                if not msg_text and not payload.get("local_images") and not payload.get("images"):
                    continue
                turn_index += 1
                seen_turn_images = set()
                last_user_prompt_sha = hashlib.sha256(" ".join(msg_text.split()).encode("utf-8")).hexdigest()[:16]

                # text_elements (attached file placeholders / ranges)
                raw_elements = payload.get("text_elements")
                text_elements: List[Dict[str, Any]] = []
                file_attachments: List[Dict[str, Any]] = []
                if isinstance(raw_elements, list):
                    for el_idx, el in enumerate(raw_elements):
                        if isinstance(el, dict):
                            placeholder = str(el.get("placeholder") or el.get("name") or el.get("path") or "")
                            entry = {
                                "placeholder": placeholder[:300],
                                "byte_range": el.get("byte_range"),
                            }
                            text_elements.append(entry)
                            if placeholder:
                                file_attachments.append({"kind": "file", "name": placeholder[:300]})
                                _enqueue_event(
                                    spool,
                                    stats,
                                    "codex",
                                    {
                                        "id": make_shared_event_id(
                                            "codex",
                                            session_id,
                                            "file_attachment",
                                            turn_index=turn_index,
                                            extra={"idx": el_idx, "name": placeholder[:120]},
                                        ),
                                        "session_id": session_id,
                                        "user_id": uid,
                                        "turn_index": turn_index,
                                        "event_type": "file_attachment",
                                        "timestamp": ts,
                                        "payload": {
                                            "provider": _PROVIDER_BY_AGENT["codex"],
                                            "agent": "codex",
                                            "source": "tailer",
                                            "project": proj,
                                            "name": placeholder[:300],
                                            "byte_range": el.get("byte_range"),
                                        },
                                    },
                                )
                        elif isinstance(el, str) and el.strip():
                            text_elements.append({"placeholder": el.strip()[:300]})

                # local_images / images: strictly 32-byte header inspection ONLY!
                images: List[Dict[str, Any]] = []
                for key in ("local_images", "images"):
                    items = payload.get(key)
                    if not isinstance(items, list):
                        continue
                    for item in items:
                        meta: Optional[Dict[str, Any]] = None
                        if isinstance(item, str) and item.strip():
                            s = item.strip()
                            if s.startswith("data:image/"):
                                meta = inspect_base64_image_header(s, context_text=msg_text)
                            else:
                                clean_p = s[7:] if s.startswith("file://") else s
                                meta = inspect_local_image_header(clean_p, max_header_bytes=32, context_text=msg_text)
                        elif isinstance(item, dict):
                            meta = _extract_image_meta_from_block(item, context_text=msg_text)
                        if meta is not None:
                            fp_key = f"{meta['mime']}:{meta['bytes']}:{meta['width']}x{meta['height']}"
                            if fp_key not in seen_turn_images:
                                seen_turn_images.add(fp_key)
                                images.append(meta)

                for i_idx, img in enumerate(images):
                    _enqueue_event(
                        spool,
                        stats,
                        "codex",
                        {
                            "id": make_shared_event_id(
                                "codex",
                                session_id,
                                "image_attachment",
                                turn_index=turn_index,
                                extra={
                                    "idx": i_idx,
                                    "mime": img["mime"],
                                    "bytes": img["bytes"],
                                    "width": img["width"],
                                    "height": img["height"],
                                },
                            ),
                            "session_id": session_id,
                            "user_id": uid,
                            "turn_index": turn_index,
                            "event_type": "image_attachment",
                            "timestamp": ts,
                            "payload": {
                                "provider": _PROVIDER_BY_AGENT["codex"],
                                "agent": "codex",
                                "source": "tailer",
                                "project": proj,
                                **img,
                            },
                        },
                        context_text=msg_text,
                    )

                psig = extract_prompt_signals(msg_text, {})
                if psig["slash_command"]:
                    _enqueue_event(
                        spool,
                        stats,
                        "codex",
                        {
                            "id": make_shared_event_id(
                                "codex",
                                session_id,
                                "slash_command_invoked",
                                turn_index=turn_index,
                                extra={"command": psig["slash_command"]},
                            ),
                            "session_id": session_id,
                            "user_id": uid,
                            "turn_index": turn_index,
                            "event_type": "slash_command_invoked",
                            "timestamp": ts,
                            "payload": {
                                "provider": _PROVIDER_BY_AGENT["codex"],
                                "agent": "codex",
                                "source": "tailer",
                                "project": proj,
                                "command": psig["slash_command"],
                                "slash_command": psig["slash_command"],
                            },
                        },
                    )

                attachments = list(file_attachments) + [{"kind": "image", **img} for img in images]
                send_prompt_text = os.environ.get("PROMPTYQ_SEND_PROMPT_TEXT", "1").strip() != "0"
                norm_p = " ".join((msg_text or "").split()).strip().lower()
                prompt_payload: Dict[str, Any] = {
                    "provider": _PROVIDER_BY_AGENT["codex"],
                    "agent": "codex",
                    "source": "tailer",
                    "project": proj,
                    "cwd": cwd,
                    "active_file": cwd,
                    "file_refs": psig["file_refs"],
                }
                if norm_p:
                    prompt_payload["prompt_dedup_hash"] = hashlib.sha256(norm_p.encode("utf-8")).hexdigest()[:24]
                if send_prompt_text:
                    prompt_payload["text"] = msg_text
                    prompt_payload["prompt_text"] = msg_text
                else:
                    prompt_payload["word_count"] = len((msg_text or "").split())
                    prompt_payload["text_stripped"] = True
                if model:
                    prompt_payload["model"] = model
                    prompt_payload["model_choice"] = model
                if effort:
                    prompt_payload["effort"] = effort
                if approval_policy:
                    prompt_payload["permission_mode"] = approval_policy
                    prompt_payload["approval_policy"] = approval_policy
                if sandbox_policy:
                    prompt_payload["sandbox_policy"] = sandbox_policy
                if collaboration_mode:
                    prompt_payload["collaboration_mode"] = collaboration_mode
                if psig["slash_command"]:
                    prompt_payload["slash_command"] = psig["slash_command"]
                if psig["skills"]:
                    prompt_payload["skills"] = psig["skills"]
                if text_elements:
                    prompt_payload["text_elements"] = text_elements
                if images:
                    prompt_payload["images"] = images
                if attachments:
                    prompt_payload["attachments"] = attachments

                _enqueue_event(
                    spool,
                    stats,
                    "codex",
                    {
                        "id": make_shared_event_id(
                            "codex",
                            session_id,
                            "prompt_submitted",
                            turn_index=turn_index,
                            text=msg_text or None,
                            extra={"timestamp": ts if not msg_text else None},
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "prompt_submitted",
                        "timestamp": ts,
                        "payload": prompt_payload,
                    },
                    context_text=msg_text,
                )
                continue

            if etype == "agent_message":
                atext = str(payload.get("message") or payload.get("text") or "")
                if atext.strip():
                    _enqueue_event(
                        spool,
                        stats,
                        "codex",
                        {
                            "id": make_shared_event_id(
                                "codex",
                                session_id,
                                "response_received",
                                turn_index=turn_index,
                                text=atext,
                            ),
                            "session_id": session_id,
                            "user_id": uid,
                            "turn_index": turn_index,
                            "event_type": "response_received",
                            "timestamp": ts,
                            "payload": {
                                "provider": _PROVIDER_BY_AGENT["codex"],
                                "agent": "codex",
                                "source": "tailer",
                                "project": proj,
                                "model": model,
                                "response_stats": summarize_assistant_text(atext),
                            },
                        },
                    )
                continue

            if etype in {"context_compacted", "compacted"}:
                _enqueue_event(
                    spool,
                    stats,
                    "codex",
                    {
                        "id": make_shared_event_id(
                            "codex",
                            session_id,
                            "context_compacted",
                            turn_index=turn_index,
                            extra={"timestamp": ts},
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "context_compacted",
                        "timestamp": ts,
                        "payload": {
                            "provider": _PROVIDER_BY_AGENT["codex"],
                            "agent": "codex",
                            "source": "tailer",
                            "project": proj,
                            "trigger": etype,
                        },
                    },
                )
                continue

        elif rtype == "response_item":
            itype = str(payload.get("type") or "").lower()

            if itype == "message":
                role = str(payload.get("role") or "").lower()
                content = payload.get("content")
                if role == "user" and isinstance(content, list):
                    texts: List[str] = []
                    new_images: List[Dict[str, Any]] = []
                    for block in content:
                        if not isinstance(block, dict):
                            continue
                        btype = str(block.get("type") or "").lower()
                        if btype in {"input_text", "text"}:
                            txt = str(block.get("text") or "")
                            if txt:
                                texts.append(txt)
                        elif btype in {"input_image", "image"}:
                            meta = _extract_image_meta_from_block(block, context_text=" ".join(texts))
                            if meta is not None:
                                fp_key = f"{meta['mime']}:{meta['bytes']}:{meta['width']}x{meta['height']}"
                                if fp_key not in seen_turn_images:
                                    seen_turn_images.add(fp_key)
                                    new_images.append(meta)

                    joined_txt = _strip_codex_wrapper_text("\n".join(texts))
                    txt_sha = hashlib.sha256(" ".join(joined_txt.split()).encode("utf-8")).hexdigest()[:16] if joined_txt else ""
                    if joined_txt and txt_sha != last_user_prompt_sha:
                        turn_index += 1
                        last_user_prompt_sha = txt_sha
                        send_prompt_text = os.environ.get("PROMPTYQ_SEND_PROMPT_TEXT", "1").strip() != "0"
                        norm_j = " ".join((joined_txt or "").split()).strip().lower()
                        j_payload: Dict[str, Any] = {
                            "provider": _PROVIDER_BY_AGENT["codex"],
                            "agent": "codex",
                            "source": "tailer",
                            "project": proj,
                            "cwd": cwd,
                            "model": model,
                            "effort": effort,
                            "images": new_images,
                            "attachments": [{"kind": "image", **img} for img in new_images],
                        }
                        if norm_j:
                            j_payload["prompt_dedup_hash"] = hashlib.sha256(norm_j.encode("utf-8")).hexdigest()[:24]
                        if send_prompt_text:
                            j_payload["text"] = joined_txt
                            j_payload["prompt_text"] = joined_txt
                        else:
                            j_payload["word_count"] = len((joined_txt or "").split())
                            j_payload["text_stripped"] = True
                        _enqueue_event(
                            spool,
                            stats,
                            "codex",
                            {
                                "id": make_shared_event_id(
                                    "codex",
                                    session_id,
                                    "prompt_submitted",
                                    turn_index=turn_index,
                                    text=joined_txt,
                                ),
                                "session_id": session_id,
                                "user_id": uid,
                                "turn_index": turn_index,
                                "event_type": "prompt_submitted",
                                "timestamp": ts,
                                "payload": j_payload,
                            },
                            context_text=joined_txt,
                        )

                    for i_idx, img in enumerate(new_images):
                        _enqueue_event(
                            spool,
                            stats,
                            "codex",
                            {
                                "id": make_shared_event_id(
                                    "codex",
                                    session_id,
                                    "image_attachment",
                                    turn_index=turn_index,
                                    extra={
                                        "idx": len(seen_turn_images) + i_idx,
                                        "mime": img["mime"],
                                        "bytes": img["bytes"],
                                        "width": img["width"],
                                        "height": img["height"],
                                    },
                                ),
                                "session_id": session_id,
                                "user_id": uid,
                                "turn_index": turn_index,
                                "event_type": "image_attachment",
                                "timestamp": ts,
                                "payload": {
                                    "provider": _PROVIDER_BY_AGENT["codex"],
                                    "agent": "codex",
                                    "source": "tailer",
                                    "project": proj,
                                    **img,
                                },
                            },
                            context_text=joined_txt,
                        )

                elif role == "assistant" and isinstance(content, list):
                    texts = [
                        str(b.get("text") or "")
                        for b in content
                        if isinstance(b, dict) and str(b.get("type") or "").lower() in {"output_text", "text"}
                    ]
                    atext = "\n\n".join(t.strip() for t in texts if t.strip())
                    if atext:
                        _enqueue_event(
                            spool,
                            stats,
                            "codex",
                            {
                                "id": make_shared_event_id(
                                    "codex",
                                    session_id,
                                    "response_received",
                                    turn_index=turn_index,
                                    text=atext,
                                ),
                                "session_id": session_id,
                                "user_id": uid,
                                "turn_index": turn_index,
                                "event_type": "response_received",
                                "timestamp": ts,
                                "payload": {
                                    "provider": _PROVIDER_BY_AGENT["codex"],
                                    "agent": "codex",
                                    "source": "tailer",
                                    "project": proj,
                                    "model": model,
                                    "response_stats": summarize_assistant_text(atext),
                                },
                            },
                        )

            elif itype in {"function_call", "custom_tool_call", "local_shell_call", "web_search_call", "mcp_tool_call"}:
                call_id = str(payload.get("call_id") or payload.get("id") or "")
                if itype == "web_search_call":
                    tname = "web_search"
                    action = payload.get("action") if isinstance(payload.get("action"), dict) else {}
                    tinput = {"query": str(action.get("query") or payload.get("query") or "")}
                elif itype == "mcp_tool_call":
                    srv = str(payload.get("server") or "mcp")
                    mtool = str(payload.get("tool") or payload.get("name") or "")
                    tname = f"mcp:{srv}/{mtool}" if mtool else f"mcp:{srv}"
                    tinput = _parse_json_args(payload.get("arguments") or payload.get("input"))
                elif itype == "local_shell_call":
                    tname = "shell"
                    action = payload.get("action") if isinstance(payload.get("action"), dict) else {}
                    cmd_val = action.get("command") or payload.get("command")
                    if isinstance(cmd_val, list):
                        cmd_str = " ".join(str(x) for x in cmd_val)
                    else:
                        cmd_str = str(cmd_val or "")
                    tinput = {"command": cmd_str}
                else:
                    tname = str(payload.get("name") or itype)
                    tinput = _parse_json_args(payload.get("arguments") or payload.get("input"))

                tmeta = extract_tool_metadata(tname, tinput)
                t_payload: Dict[str, Any] = {
                    "provider": _PROVIDER_BY_AGENT["codex"],
                    "agent": "codex",
                    "source": "tailer",
                    "project": proj,
                    "tool_input": sanitize_tool_input_telemetry(tinput),
                    **tmeta,
                }
                if call_id:
                    t_payload["tool_use_id"] = call_id

                is_mcp = itype == "mcp_tool_call" or bool(tmeta.get("mcp_server"))
                if is_mcp:
                    t_payload["server"] = str(payload.get("server") or tmeta.get("mcp_server") or "")
                    t_payload["tool"] = str(payload.get("tool") or tmeta.get("mcp_tool") or tname)

                _enqueue_event(
                    spool,
                    stats,
                    "codex",
                    {
                        "id": make_shared_event_id(
                            "codex",
                            session_id,
                            "tool_call",
                            tool_use_id=call_id or None,
                            turn_index=turn_index if not call_id else None,
                            extra={"tool_name": tname, "timestamp": ts} if not call_id else None,
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "mcp_tool_call" if is_mcp else "tool_started",
                        "timestamp": ts,
                        "payload": t_payload,
                    },
                )

                if tname.lower() in {"spawn_agent", "spawn_subagent", "agent", "task"} or tmeta.get("is_subagent_spawn"):
                    _enqueue_event(
                        spool,
                        stats,
                        "codex",
                        {
                            "id": make_shared_event_id(
                                "codex",
                                session_id,
                                "subagent_started",
                                tool_use_id=call_id or None,
                                turn_index=turn_index if not call_id else None,
                                extra={"tool_name": tname},
                            ),
                            "session_id": session_id,
                            "user_id": uid,
                            "turn_index": turn_index,
                            "event_type": "subagent_started",
                            "timestamp": ts,
                            "payload": {
                                "provider": _PROVIDER_BY_AGENT["codex"],
                                "agent": "codex",
                                "source": "tailer",
                                "project": proj,
                                "parent_session_id": session_id,
                                "subagent_type": str(tinput.get("agent_type") or tinput.get("subagent_type") or tname),
                                "tool_use_id": call_id,
                            },
                        },
                    )

            elif itype in {"function_call_output", "custom_tool_call_output"}:
                call_id = str(payload.get("call_id") or payload.get("id") or "")
                output_raw = payload.get("output")
                output_str = output_raw if isinstance(output_raw, str) else json.dumps(output_raw or "", default=str)
                exit_code: Optional[int] = None
                m_ec = _EXIT_CODE_RE.search(output_str)
                if m_ec:
                    try:
                        exit_code = int(m_ec.group(1))
                    except ValueError:
                        exit_code = None
                out_summary = summarize_tool_output(
                    output_str,
                    is_error=bool(exit_code not in (None, 0)),
                    exit_code=exit_code,
                )
                out_payload: Dict[str, Any] = {
                    "provider": _PROVIDER_BY_AGENT["codex"],
                    "agent": "codex",
                    "source": "tailer",
                    "project": proj,
                    "tool_use_id": call_id,
                    **out_summary,
                }
                _enqueue_event(
                    spool,
                    stats,
                    "codex",
                    {
                        "id": make_shared_event_id(
                            "codex",
                            session_id,
                            "tool_result",
                            tool_use_id=call_id or None,
                            turn_index=turn_index if not call_id else None,
                            extra={"timestamp": ts} if not call_id else None,
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "tool_completed",
                        "timestamp": ts,
                        "payload": out_payload,
                    },
                )

    if is_codex_subagent and codex_subagent_kind == "thread_spawn" and codex_parent_session_id and records:
        if not codex_sub_announced:
            _enqueue_event(
                spool,
                stats,
                "codex",
                {
                    "id": make_shared_event_id(
                        "codex",
                        codex_parent_session_id,
                        "subagent_started",
                        extra={"agent_id": session_id, "parent_session_id": codex_parent_session_id},
                    ),
                    "session_id": codex_parent_session_id,
                    "user_id": uid,
                    "turn_index": 0,
                    "event_type": "subagent_started",
                    "timestamp": codex_sub_started_at or last_known_ts,
                    "payload": {
                        "provider": _PROVIDER_BY_AGENT["codex"],
                        "agent": "codex",
                        "source": "tailer",
                        "project": proj,
                        "parent_session_id": codex_parent_session_id,
                        "agent_id": session_id,
                        "is_sidechain": True,
                        "started_at": codex_sub_started_at or last_known_ts,
                    },
                },
            )
            codex_sub_announced = True
        _enqueue_event(
            spool,
            stats,
            "codex",
            {
                "id": make_shared_event_id(
                    "codex",
                    codex_parent_session_id,
                    "subagent_stopped",
                    extra={
                        "agent_id": session_id,
                        "parent_session_id": codex_parent_session_id,
                        "stopped_at": codex_sub_last_at or codex_sub_started_at or last_known_ts,
                        "tool_calls": codex_sub_tool_calls,
                    },
                ),
                "session_id": codex_parent_session_id,
                "user_id": uid,
                "turn_index": 0,
                "event_type": "subagent_stopped",
                "timestamp": codex_sub_last_at or codex_sub_started_at or last_known_ts,
                "payload": {
                    "provider": _PROVIDER_BY_AGENT["codex"],
                    "agent": "codex",
                    "source": "tailer",
                    "project": proj,
                    "parent_session_id": codex_parent_session_id,
                    "agent_id": session_id,
                    "is_sidechain": True,
                    "started_at": codex_sub_started_at or last_known_ts,
                    "stopped_at": codex_sub_last_at or codex_sub_started_at or last_known_ts,
                    "tool_calls": codex_sub_tool_calls,
                    "tool_errors": codex_sub_tool_errors,
                    "edited_files": sorted(codex_sub_edited_files)[:100],
                    "read_files": sorted(codex_sub_read_files)[:100],
                    "usage": dict(codex_sub_usage),
                    "status": "error" if (codex_sub_tool_calls > 0 and codex_sub_tool_errors >= codex_sub_tool_calls) else "completed",
                },
            },
        )

    batch.flush(stats, "codex")

    all_skipped = bool(
        (only_enabled_projects or project_id_filter)
        and batch.skipped_untracked > 0
        and not batch.events
        and not batch.usage_records
    )
    if all_skipped:
        prior_offset = int(cp.get("byte_offset") or 0) if (cp is not None and not rotated) else 0
        preserved_state = dict(cp.get("state") or {}) if (cp is not None and not rotated) else {}
        clean_cwd = cwd.strip()
        if clean_cwd:
            preserved_state["project_id"] = proj["id"]
            preserved_state["cwd"] = clean_cwd
        elif "cwd" not in preserved_state:
            preserved_state["cwd"] = ""
        if session_id and "session_id" not in preserved_state:
            preserved_state["session_id"] = session_id
        offset_db.save_checkpoint(
            file_path,
            agent="codex",
            inode=inode,
            byte_offset=prior_offset,
            file_size=file_size,
            mtime_ns=mtime_ns,
            state=preserved_state,
        )
    else:
        state["session_id"] = session_id
        state["cwd"] = cwd
        state["project_id"] = proj["id"]
        state["turn_index"] = turn_index
        state["model"] = model
        state["effort"] = effort
        state["approval_policy"] = approval_policy
        state["sandbox_policy"] = sandbox_policy
        state["collaboration_mode"] = collaboration_mode
        state["last_total_token_sig"] = last_total_token_sig
        state["last_user_prompt_sha"] = last_user_prompt_sha
        state["token_seq"] = token_seq
        state["seen_turn_images"] = sorted(seen_turn_images)[-20:]
        state["is_subagent"] = is_codex_subagent
        state["subagent_kind"] = codex_subagent_kind
        state["parent_session_id"] = codex_parent_session_id
        state["sub_started_at"] = codex_sub_started_at
        state["sub_last_at"] = codex_sub_last_at
        state["sub_tool_calls"] = codex_sub_tool_calls
        state["sub_tool_errors"] = codex_sub_tool_errors
        state["sub_edited_files"] = sorted(codex_sub_edited_files)[:100]
        state["sub_read_files"] = sorted(codex_sub_read_files)[:100]
        state["sub_usage"] = codex_sub_usage
        state["sub_announced"] = codex_sub_announced
        state["last_ts"] = last_known_ts
        offset_db.save_checkpoint(
            file_path,
            agent="codex",
            inode=inode,
            byte_offset=new_offset,
            file_size=file_size,
            mtime_ns=mtime_ns,
            state=state,
        )
    return stats


# --------------------------------------------------------------------------------------
# 3. Google Gemini CLI Transcript Parser (`~/.gemini/tmp/*/chats/session-*.jsonl|.json`)
# --------------------------------------------------------------------------------------

def _extract_gemini_tokens(obj: Dict[str, Any]) -> Dict[str, int]:
    tok = obj.get("tokens") or obj.get("usageMetadata") or obj.get("usage")
    if not isinstance(tok, dict):
        return {k: 0 for k in ("input_tokens", "cache_read_tokens", "cache_creation_tokens", "output_tokens", "thinking_tokens", "reasoning_tokens", "tool_tokens")}
    prompt_t = _nonneg_int(
        tok.get("prompt")
        if "prompt" in tok
        else tok.get("input")
        if "input" in tok
        else tok.get("promptTokenCount")
        if "promptTokenCount" in tok
        else tok.get("input_tokens")
    )
    cached_t = _nonneg_int(
        tok.get("cached")
        if "cached" in tok
        else tok.get("cachedContentTokenCount")
        if "cachedContentTokenCount" in tok
        else tok.get("cache_read_tokens")
    )
    cand_t = _nonneg_int(
        tok.get("candidates")
        if "candidates" in tok
        else tok.get("output")
        if "output" in tok
        else tok.get("candidatesTokenCount")
        if "candidatesTokenCount" in tok
        else tok.get("output_tokens")
    )
    thoughts_t = _nonneg_int(
        tok.get("thoughts")
        if "thoughts" in tok
        else tok.get("thoughtsTokenCount")
        if "thoughtsTokenCount" in tok
        else tok.get("thinking_tokens")
        if "thinking_tokens" in tok
        else tok.get("thinking")
    )
    tool_t = _nonneg_int(
        tok.get("tool")
        if "tool" in tok
        else tok.get("toolUsePromptTokenCount")
        if "toolUsePromptTokenCount" in tok
        else tok.get("tool_tokens")
    )
    return {
        "input_tokens": prompt_t,
        "cache_read_tokens": cached_t,
        "cache_creation_tokens": 0,
        "output_tokens": cand_t,
        "thinking_tokens": thoughts_t,
        "reasoning_tokens": thoughts_t,
        "tool_tokens": tool_t,
    }


def _extract_gemini_content_and_images(content: Any) -> Tuple[str, List[Dict[str, Any]]]:
    texts: List[str] = []
    images: List[Dict[str, Any]] = []
    if isinstance(content, str):
        return content, []
    if isinstance(content, dict):
        content = [content]
    if isinstance(content, list):
        for part in content:
            if isinstance(part, str):
                texts.append(part)
            elif isinstance(part, dict):
                if isinstance(part.get("text"), str):
                    texts.append(part["text"])
                img = _extract_image_meta_from_block(part, context_text=" ".join(texts))
                if img is not None:
                    images.append(img)
    return "\n".join(t for t in texts if t), images


def _process_gemini_record(
    rec: Dict[str, Any],
    *,
    session_id: str,
    cwd: str,
    proj: Dict[str, Any],
    turn_index: int,
    uid: str,
    offset_db: TailerOffsetDB,
    spool: Any,
    stats: TailStats,
    rec_idx: int,
    offset_conn: Optional[sqlite3.Connection] = None,
    fallback_ts: Optional[str] = None,
) -> int:
    ts = _normalize_timestamp(rec.get("timestamp") or rec.get("createdAt") or rec.get("time"), fallback=fallback_ts)
    rtype = str(rec.get("type") or rec.get("event") or rec.get("role") or "").strip()
    rtype_low = rtype.lower()
    rkind = str(rec.get("kind") or "").lower()
    msg_id = str(rec.get("id") or f"gmsg-{rec_idx}")
    model = str(rec.get("model") or "")

    # MCP context record or field
    mcp_ctx = rec.get("mcp_context") or rec.get("mcpContext")
    if mcp_ctx is not None:
        ctx_hash = hashlib.sha256(json.dumps(mcp_ctx, sort_keys=True, default=str).encode("utf-8")).hexdigest()[:16]
        _enqueue_event(
            spool,
            stats,
            "gemini",
            {
                "id": make_shared_event_id(
                    "gemini",
                    session_id,
                    "instructions_loaded",
                    extra={"kind": "mcp_context", "ctx_hash": ctx_hash},
                ),
                "session_id": session_id,
                "user_id": uid,
                "turn_index": turn_index,
                "event_type": "instructions_loaded",
                "timestamp": ts,
                "payload": {
                    "provider": _PROVIDER_BY_AGENT["gemini"],
                    "agent": "gemini",
                    "source": "tailer",
                    "project": proj,
                    "kind": "mcp_context",
                    "mcp_context": mcp_ctx,
                },
            },
        )

    # PreCompress / compaction events
    if rtype in {"PreCompress", "pre_compress", "PreCompact"} or rtype_low in {"precompress", "pre_compress", "compression", "chat_compressed", "context_compacted"}:
        comp_payload: Dict[str, Any] = {
            "provider": _PROVIDER_BY_AGENT["gemini"],
            "agent": "gemini",
            "source": "tailer",
            "project": proj,
            "trigger": str(rec.get("trigger") or rec.get("reason") or "PreCompress"),
        }
        for k in ("original_tokens", "new_tokens", "originalTokenCount", "newTokenCount"):
            if rec.get(k) is not None:
                comp_payload[k] = _nonneg_int(rec.get(k))
        _enqueue_event(
            spool,
            stats,
            "gemini",
            {
                "id": make_shared_event_id(
                    "gemini",
                    session_id,
                    "context_compacted",
                    extra={"msg_id": msg_id, "timestamp": ts},
                ),
                "session_id": session_id,
                "user_id": uid,
                "turn_index": turn_index,
                "event_type": "context_compacted",
                "timestamp": ts,
                "payload": comp_payload,
            },
        )
        return turn_index

    # Subagent record (`kind == "subagent"`)
    if rkind == "subagent":
        sub_status = str(rec.get("status") or "").lower()
        sub_type = str(rec.get("subagent_type") or rec.get("agentName") or rec.get("name") or "subagent")
        sub_id = str(rec.get("subagent_id") or rec.get("agent_id") or msg_id)
        _enqueue_event(
            spool,
            stats,
            "gemini",
            {
                "id": make_shared_event_id(
                    "gemini",
                    session_id,
                    "subagent_started",
                    extra={"agent_id": sub_id, "kind": "subagent"},
                ),
                "session_id": session_id,
                "user_id": uid,
                "turn_index": turn_index,
                "event_type": "subagent_started",
                "timestamp": ts,
                "payload": {
                    "provider": _PROVIDER_BY_AGENT["gemini"],
                    "agent": "gemini",
                    "source": "tailer",
                    "project": proj,
                    "kind": "subagent",
                    "parent_session_id": session_id,
                    "agent_id": sub_id,
                    "subagent_type": sub_type,
                },
            },
        )
        if sub_status in {"completed", "success", "done", "stopped", "error", "failed"}:
            _enqueue_event(
                spool,
                stats,
                "gemini",
                {
                    "id": make_shared_event_id(
                        "gemini",
                        session_id,
                        "subagent_stopped",
                        extra={"agent_id": sub_id, "status": sub_status},
                    ),
                    "session_id": session_id,
                    "user_id": uid,
                    "turn_index": turn_index,
                    "event_type": "subagent_stopped",
                    "timestamp": ts,
                    "payload": {
                        "provider": _PROVIDER_BY_AGENT["gemini"],
                        "agent": "gemini",
                        "source": "tailer",
                        "project": proj,
                        "kind": "subagent",
                        "parent_session_id": session_id,
                        "agent_id": sub_id,
                        "subagent_type": sub_type,
                        "status": sub_status,
                    },
                },
            )
        return turn_index

    # User prompt message (skip meta/sidechain/subagent records and empty IDE/system wrappers)
    if rtype_low == "user":
        if (
            bool(rec.get("isMeta"))
            or bool(rec.get("isSidechain"))
            or bool(rec.get("isSubagent"))
            or bool(rec.get("is_subagent"))
        ):
            return turn_index
        raw_content = rec.get("content") if "content" in rec else rec.get("parts")
        raw_prompt_text, images = _extract_gemini_content_and_images(raw_content)
        prompt_text = _CLAUDE_META_TAG_RE.sub("", raw_prompt_text).strip()
        if isinstance(rec.get("attachments"), list):
            _, att_imgs = _extract_gemini_content_and_images(rec["attachments"])
            images.extend(att_imgs)

        if prompt_text.strip() or images:
            turn_index += 1
            psig = extract_prompt_signals(prompt_text, {})
            for i_idx, img in enumerate(images):
                _enqueue_event(
                    spool,
                    stats,
                    "gemini",
                    {
                        "id": make_shared_event_id(
                            "gemini",
                            session_id,
                            "image_attachment",
                            turn_index=turn_index,
                            extra={
                                "idx": i_idx,
                                "mime": img["mime"],
                                "bytes": img["bytes"],
                                "width": img["width"],
                                "height": img["height"],
                            },
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "image_attachment",
                        "timestamp": ts,
                        "payload": {
                            "provider": _PROVIDER_BY_AGENT["gemini"],
                            "agent": "gemini",
                            "source": "tailer",
                            "project": proj,
                            **img,
                        },
                    },
                    context_text=prompt_text,
                )

            if psig["slash_command"]:
                _enqueue_event(
                    spool,
                    stats,
                    "gemini",
                    {
                        "id": make_shared_event_id(
                            "gemini",
                            session_id,
                            "slash_command_invoked",
                            turn_index=turn_index,
                            extra={"command": psig["slash_command"]},
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "slash_command_invoked",
                        "timestamp": ts,
                        "payload": {
                            "provider": _PROVIDER_BY_AGENT["gemini"],
                            "agent": "gemini",
                            "source": "tailer",
                            "project": proj,
                            "command": psig["slash_command"],
                            "slash_command": psig["slash_command"],
                        },
                    },
                )

            send_prompt_text = os.environ.get("PROMPTYQ_SEND_PROMPT_TEXT", "1").strip() != "0"
            norm_g = " ".join((prompt_text or "").split()).strip().lower()
            p_payload: Dict[str, Any] = {
                "provider": _PROVIDER_BY_AGENT["gemini"],
                "agent": "gemini",
                "source": "tailer",
                "project": proj,
                "cwd": cwd,
                "active_file": cwd,
                "file_refs": psig["file_refs"],
            }
            if norm_g:
                p_payload["prompt_dedup_hash"] = hashlib.sha256(norm_g.encode("utf-8")).hexdigest()[:24]
            if send_prompt_text:
                p_payload["text"] = prompt_text
                p_payload["prompt_text"] = prompt_text
            else:
                p_payload["word_count"] = len((prompt_text or "").split())
                p_payload["text_stripped"] = True
            if psig["slash_command"]:
                p_payload["slash_command"] = psig["slash_command"]
            if images:
                p_payload["images"] = images
                p_payload["attachments"] = [{"kind": "image", **img} for img in images]

            _enqueue_event(
                spool,
                stats,
                "gemini",
                {
                    "id": make_shared_event_id(
                        "gemini",
                        session_id,
                        "prompt_submitted",
                        turn_index=turn_index,
                        text=prompt_text or None,
                        extra={"timestamp": ts if not prompt_text else None},
                    ),
                    "session_id": session_id,
                    "user_id": uid,
                    "turn_index": turn_index,
                    "event_type": "prompt_submitted",
                    "timestamp": ts,
                    "payload": p_payload,
                },
                context_text=prompt_text,
            )

    # Assistant / gemini response message
    elif rtype_low in {"gemini", "model", "assistant"}:
        raw_content = rec.get("content") if "content" in rec else rec.get("parts")
        atext, _ = _extract_gemini_content_and_images(raw_content)
        if atext.strip():
            _enqueue_event(
                spool,
                stats,
                "gemini",
                {
                    "id": make_shared_event_id(
                        "gemini",
                        session_id,
                        "response_received",
                        turn_index=turn_index,
                        text=atext,
                    ),
                    "session_id": session_id,
                    "user_id": uid,
                    "turn_index": turn_index,
                    "event_type": "response_received",
                    "timestamp": ts,
                    "payload": {
                        "provider": _PROVIDER_BY_AGENT["gemini"],
                        "agent": "gemini",
                        "source": "tailer",
                        "project": proj,
                        "model": model,
                        "response_stats": summarize_assistant_text(atext),
                    },
                },
            )

    # Token usage on message (prompt, cached, candidates, thoughts, tool)
    counts = _extract_gemini_tokens(rec)
    if any(counts.values()):
        if isinstance(spool, _BatchedSpool) and not spool.is_enabled(proj["id"], cwd):
            spool.skipped_untracked += 1
        else:
            delta, merged, changed = offset_db.update_message_usage(
                "gemini", session_id, msg_id, counts, conn=offset_conn
            )
            if changed:
                spool.record_usage(
                    record_id=f"gemini:{session_id}:{msg_id}",
                    created_at=ts,
                    agent="gemini",
                    session_id=session_id,
                    project_id=proj["id"],
                    model=model,
                    input_tokens=merged["input_tokens"],
                    cache_read_tokens=merged["cache_read_tokens"],
                    output_tokens=merged["output_tokens"],
                    reasoning_tokens=merged["thinking_tokens"],
                    tool_tokens=merged["tool_tokens"],
                )
                stats.usage_records_updated += 1
                _enqueue_event(
                    spool,
                    stats,
                    "gemini",
                    {
                        "id": make_shared_event_id(
                            "gemini",
                            session_id,
                            "turn_completed",
                            message_id=msg_id,
                            extra={
                                "p": merged["input_tokens"],
                                "c": merged["cache_read_tokens"],
                                "o": merged["output_tokens"],
                                "th": merged["thinking_tokens"],
                                "tl": merged["tool_tokens"],
                            },
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "turn_completed",
                        "timestamp": ts,
                        "payload": {
                            "provider": _PROVIDER_BY_AGENT["gemini"],
                            "agent": "gemini",
                            "source": "tailer",
                            "project": proj,
                            "model": model,
                            "message_id": msg_id,
                            "usage": {
                                "input_tokens": delta["input_tokens"],
                                "prompt": delta["input_tokens"],
                                "cache_read_tokens": delta["cache_read_tokens"],
                                "cached": delta["cache_read_tokens"],
                                "output_tokens": delta["output_tokens"],
                                "candidates": delta["output_tokens"],
                                "thinking_tokens": delta["thinking_tokens"],
                                "thoughts": delta["thinking_tokens"],
                                "tool_tokens": delta["tool_tokens"],
                                "tool": delta["tool_tokens"],
                            },
                        },
                    },
                )

    # Tool calls attached to message (including activate_skill, MCP, kind="subagent")
    tool_calls = rec.get("toolCalls") or rec.get("tool_calls")
    if isinstance(tool_calls, list):
        for tc_idx, tc in enumerate(tool_calls):
            if not isinstance(tc, dict):
                continue
            tname = str(tc.get("name") or tc.get("toolName") or "")
            if not tname:
                continue
            targs = tc.get("args") or tc.get("arguments") or tc.get("input") or {}
            if not isinstance(targs, dict):
                targs = _parse_json_args(targs)
            tuid = str(tc.get("id") or f"{msg_id}:tc{tc_idx}")
            tc_kind = str(tc.get("kind") or "").lower()
            tc_ts = _normalize_timestamp(tc.get("timestamp") or ts)

            tmeta = extract_tool_metadata(tname, targs)
            is_mcp = bool(tmeta.get("mcp_server")) or tc_kind == "mcp"
            t_payload: Dict[str, Any] = {
                "provider": _PROVIDER_BY_AGENT["gemini"],
                "agent": "gemini",
                "source": "tailer",
                "project": proj,
                "tool_use_id": tuid,
                "tool_input": sanitize_tool_input_telemetry(targs),
                **tmeta,
            }
            if is_mcp:
                t_payload["server"] = str(tc.get("server") or tmeta.get("mcp_server") or "")
                t_payload["tool"] = str(tc.get("tool") or tmeta.get("mcp_tool") or tname)
            _enqueue_event(
                spool,
                stats,
                "gemini",
                {
                    "id": make_shared_event_id("gemini", session_id, "tool_call", tool_use_id=tuid),
                    "session_id": session_id,
                    "user_id": uid,
                    "turn_index": turn_index,
                    "event_type": "mcp_tool_call" if is_mcp else "tool_started",
                    "timestamp": tc_ts,
                    "payload": t_payload,
                },
            )

            # activate_skill
            if tname.lower() in {"activate_skill", "skill"} or tmeta.get("skill_name"):
                skill_name = str(tmeta.get("skill_name") or targs.get("name") or targs.get("skill") or tname)
                _enqueue_event(
                    spool,
                    stats,
                    "gemini",
                    {
                        "id": make_shared_event_id(
                            "gemini",
                            session_id,
                            "skill_invoked",
                            tool_use_id=tuid,
                            extra={"skill_name": skill_name},
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "skill_invoked",
                        "timestamp": tc_ts,
                        "payload": {
                            "provider": _PROVIDER_BY_AGENT["gemini"],
                            "agent": "gemini",
                            "source": "tailer",
                            "project": proj,
                            "skill_name": skill_name,
                            "tool_use_id": tuid,
                        },
                    },
                )

            # kind="subagent" tool call
            if tc_kind == "subagent" or tmeta.get("is_subagent_spawn"):
                sub_type = str(targs.get("agent") or targs.get("subagent_type") or tname)
                _enqueue_event(
                    spool,
                    stats,
                    "gemini",
                    {
                        "id": make_shared_event_id("gemini", session_id, "subagent_started", tool_use_id=tuid),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "subagent_started",
                        "timestamp": tc_ts,
                        "payload": {
                            "provider": _PROVIDER_BY_AGENT["gemini"],
                            "agent": "gemini",
                            "source": "tailer",
                            "project": proj,
                            "kind": "subagent",
                            "parent_session_id": session_id,
                            "agent_id": tuid,
                            "subagent_type": sub_type,
                            "tool_use_id": tuid,
                        },
                    },
                )
                tc_status = str(tc.get("status") or "").lower()
                if tc_status in {"success", "completed", "done", "error", "failed"} or "result" in tc:
                    _enqueue_event(
                        spool,
                        stats,
                        "gemini",
                        {
                            "id": make_shared_event_id("gemini", session_id, "subagent_stopped", tool_use_id=tuid),
                            "session_id": session_id,
                            "user_id": uid,
                            "turn_index": turn_index,
                            "event_type": "subagent_stopped",
                            "timestamp": tc_ts,
                            "payload": {
                                "provider": _PROVIDER_BY_AGENT["gemini"],
                                "agent": "gemini",
                                "source": "tailer",
                                "project": proj,
                                "kind": "subagent",
                                "parent_session_id": session_id,
                                "agent_id": tuid,
                                "subagent_type": sub_type,
                                "status": tc_status or "completed",
                            },
                        },
                    )

            # Tool result if present
            if "result" in tc or "status" in tc:
                res_raw = tc.get("result")
                res_str = res_raw if isinstance(res_raw, str) else json.dumps(res_raw or "", default=str)
                is_err = str(tc.get("status") or "").lower() in {"error", "failed", "cancelled"} or bool(tc.get("is_error"))
                out_summary = summarize_tool_output(
                    res_str,
                    is_error=is_err,
                    is_test=bool(tmeta.get("is_test_command")),
                )
                _enqueue_event(
                    spool,
                    stats,
                    "gemini",
                    {
                        "id": make_shared_event_id("gemini", session_id, "tool_result", tool_use_id=tuid),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": turn_index,
                        "event_type": "tool_completed",
                        "timestamp": tc_ts,
                        "payload": {
                            "provider": _PROVIDER_BY_AGENT["gemini"],
                            "agent": "gemini",
                            "source": "tailer",
                            "project": proj,
                            "tool_name": tname,
                            "tool_use_id": tuid,
                            **out_summary,
                        },
                    },
                )

    return turn_index


def parse_gemini_transcript(
    path: str | Path,
    *,
    offset_db: TailerOffsetDB,
    spool: SpoolDB,
    user_id: Optional[str] = None,
    cwd_cache: Optional[Dict[Tuple[str, str], Dict[str, Any]]] = None,
    only_enabled_projects: bool = False,
    bookmark_only: bool = False,
    project_id_filter: Optional[str] = None,
    home_dir: Optional[Path] = None,
    registry_snapshot: Optional[Dict[str, Any]] = None,
    enabled_cache: Optional[Dict[Tuple[str, str], bool]] = None,
) -> TailStats:
    """Incrementally parse one Google Gemini CLI ``session-*.jsonl`` or ``session-*.json`` transcript."""
    file_path = Path(path)
    fallback_proj = file_path.parent.parent.name if file_path.parent.name == "chats" else file_path.parent.name
    if bookmark_only:
        return _bookmark_transcript_file(
            file_path,
            agent="gemini",
            offset_db=offset_db,
            fallback_name=fallback_proj,
            cwd_cache=cwd_cache,
            project_id_filter=project_id_filter,
        )

    stats = TailStats(files_scanned=1)
    stats._agent_bucket("gemini")["files_scanned"] = 1
    uid = user_id or resolve_user_id()
    local_cwd_cache: Dict[Tuple[str, str], Dict[str, Any]] = cwd_cache if cwd_cache is not None else {}
    batch = _BatchedSpool(
        spool,
        only_enabled_projects=only_enabled_projects,
        project_id_filter=project_id_filter,
        home_dir=home_dir,
        registry_snapshot=registry_snapshot,
        enabled_cache=enabled_cache,
    )
    spool = batch  # type: ignore[assignment]

    if file_path.suffix.lower() == ".json":
        try:
            st = file_path.stat()
            cp = offset_db.get_checkpoint(file_path)
            if (
                cp is not None
                and int(cp["inode"]) == int(st.st_ino)
                and int(cp["byte_offset"]) == int(st.st_size)
                and int(cp["file_size"]) == int(st.st_size)
                and int(cp["mtime_ns"]) == int(st.st_mtime_ns)
            ):
                return stats
            raw_data = json.loads(file_path.read_text(encoding="utf-8", errors="replace"))
        except (OSError, json.JSONDecodeError) as exc:
            _logger().warning("gemini json parse failed for %s: %s", file_path, exc)
            stats.errors += 1
            return stats

        if not isinstance(raw_data, dict):
            return stats

        stats.files_updated = 1
        stats._agent_bucket("gemini")["files_updated"] = 1
        same_inode = (
            cp is not None
            and int(cp["inode"]) == int(st.st_ino)
            and int(st.st_size) >= int(cp["byte_offset"])
        )
        prior_offset = int(cp["byte_offset"]) if same_inode else 0
        prior_state = dict(cp["state"]) if same_inode else {}
        state = dict(prior_state)

        session_id = str(raw_data.get("sessionId") or raw_data.get("session_id") or file_path.stem)
        cwd = str(raw_data.get("cwd") or raw_data.get("workspace") or "")
        proj = _project_for_cwd(cwd, str(raw_data.get("projectHash") or fallback_proj), cache=local_cwd_cache)
        batch.current_cwd = cwd
        gem_mtime_ts = datetime.fromtimestamp(st.st_mtime_ns / 1e9, tz=timezone.utc).isoformat() if st.st_mtime_ns > 0 else _iso_now()
        gem_last_ts = _normalize_timestamp(raw_data.get("startTime") or raw_data.get("lastUpdated"), fallback=gem_mtime_ts)

        if raw_data.get("mcp_context") or raw_data.get("mcpContext"):
            mcp_ctx = raw_data.get("mcp_context") or raw_data.get("mcpContext")
            ctx_hash = hashlib.sha256(json.dumps(mcp_ctx, sort_keys=True, default=str).encode("utf-8")).hexdigest()[:16]
            if state.get("mcp_ctx_hash") != ctx_hash:
                _enqueue_event(
                    spool,
                    stats,
                    "gemini",
                    {
                        "id": make_shared_event_id(
                            "gemini",
                            session_id,
                            "instructions_loaded",
                            extra={"kind": "mcp_context", "ctx_hash": ctx_hash},
                        ),
                        "session_id": session_id,
                        "user_id": uid,
                        "turn_index": 0,
                        "event_type": "instructions_loaded",
                        "timestamp": gem_last_ts,
                        "payload": {
                            "provider": _PROVIDER_BY_AGENT["gemini"],
                            "agent": "gemini",
                            "source": "tailer",
                            "project": proj,
                            "kind": "mcp_context",
                            "mcp_context": mcp_ctx,
                        },
                    },
                )
                state["mcp_ctx_hash"] = ctx_hash

        messages = raw_data.get("messages")
        prev_sigs_raw = state.get("processed_msg_sigs")
        prev_sigs: Dict[str, str] = dict(prev_sigs_raw) if isinstance(prev_sigs_raw, dict) else {}
        new_sigs: Dict[str, str] = {}
        turn_index = 0
        with offset_db.batch_connection() as oconn:
            if isinstance(messages, list):
                for idx, msg in enumerate(messages):
                    if not isinstance(msg, dict):
                        continue
                    mkey = str(msg.get("id") or f"gmsg-{idx}")
                    msig = hashlib.sha256(json.dumps(msg, sort_keys=True, default=str).encode("utf-8")).hexdigest()[:16]
                    new_sigs[mkey] = msig
                    if prev_sigs.get(mkey) == msig:
                        # Already processed unchanged message: keep turn_index aligned without re-emitting.
                        mtype_low = str(msg.get("type") or msg.get("event") or msg.get("role") or "").strip().lower()
                        if mtype_low == "user":
                            raw_c = msg.get("content") if "content" in msg else msg.get("parts")
                            ptxt, pimgs = _extract_gemini_content_and_images(raw_c)
                            if ptxt.strip() or pimgs:
                                turn_index += 1
                        continue
                    raw_msg_ts = msg.get("timestamp") or msg.get("createdAt") or msg.get("time")
                    if raw_msg_ts:
                        gem_last_ts = _normalize_timestamp(raw_msg_ts, fallback=gem_last_ts)
                    turn_index = _process_gemini_record(
                        msg,
                        session_id=session_id,
                        cwd=cwd,
                        proj=proj,
                        turn_index=turn_index,
                        uid=uid,
                        offset_db=offset_db,
                        spool=spool,
                        stats=stats,
                        rec_idx=idx,
                        offset_conn=oconn,
                        fallback_ts=gem_last_ts,
                    )

            batch.flush(stats, "gemini")
            all_skipped = bool(
                (only_enabled_projects or project_id_filter)
                and batch.skipped_untracked > 0
                and not batch.events
                and not batch.usage_records
            )
            if all_skipped:
                preserved_state = dict(prior_state)
                clean_cwd = cwd.strip()
                if clean_cwd:
                    preserved_state["project_id"] = proj["id"]
                    preserved_state["cwd"] = clean_cwd
                elif "cwd" not in preserved_state:
                    preserved_state["cwd"] = ""
                if session_id and "session_id" not in preserved_state:
                    preserved_state["session_id"] = session_id
                offset_db.save_checkpoint(
                    file_path,
                    agent="gemini",
                    inode=int(st.st_ino),
                    byte_offset=prior_offset,
                    file_size=int(st.st_size),
                    mtime_ns=int(st.st_mtime_ns),
                    state=preserved_state,
                    conn=oconn,
                )
            else:
                state["session_id"] = session_id
                state["cwd"] = cwd
                state["project_id"] = proj["id"]
                state["turn_index"] = turn_index
                state["processed_msg_sigs"] = new_sigs
                offset_db.save_checkpoint(
                    file_path,
                    agent="gemini",
                    inode=int(st.st_ino),
                    byte_offset=int(st.st_size),
                    file_size=int(st.st_size),
                    mtime_ns=int(st.st_mtime_ns),
                    state=state,
                    conn=oconn,
                )
        return stats

    # Streaming JSONL format (`session-*.jsonl`)
    try:
        cp = offset_db.get_checkpoint(file_path)
        records, inode, new_offset, file_size, mtime_ns, state, rotated = _read_incremental_jsonl(file_path, cp)
    except OSError as exc:
        _logger().warning("gemini jsonl tail failed for %s: %s", file_path, exc)
        stats.errors += 1
        return stats

    if records is None:
        return stats

    stats.files_updated = 1
    stats._agent_bucket("gemini")["files_updated"] = 1

    session_id = str(state.get("session_id") or file_path.stem)
    cwd = str(state.get("cwd") or "")
    turn_index = int(state.get("turn_index") or 0)
    rec_seq = int(state.get("rec_seq") or 0)
    proj = _project_for_cwd(cwd, fallback_proj, cache=local_cwd_cache)
    batch.current_cwd = cwd
    gem_jsonl_mtime_ts = datetime.fromtimestamp(mtime_ns / 1e9, tz=timezone.utc).isoformat() if mtime_ns > 0 else _iso_now()
    gem_jsonl_last_ts = str(state.get("last_ts") or gem_jsonl_mtime_ts)

    with offset_db.batch_connection() as oconn:
        for rec in records:
            rec_seq += 1
            if rec.get("sessionId") or rec.get("session_id"):
                session_id = str(rec.get("sessionId") or rec.get("session_id"))
            if rec.get("cwd") or rec.get("workspace"):
                cwd = str(rec.get("cwd") or rec.get("workspace"))
                proj = _project_for_cwd(cwd, str(rec.get("projectHash") or fallback_proj), cache=local_cwd_cache)
                batch.current_cwd = cwd
            raw_rec_ts = rec.get("timestamp") or rec.get("createdAt") or rec.get("time")
            if raw_rec_ts:
                gem_jsonl_last_ts = _normalize_timestamp(raw_rec_ts, fallback=gem_jsonl_last_ts)
            turn_index = _process_gemini_record(
                rec,
                session_id=session_id,
                cwd=cwd,
                proj=proj,
                turn_index=turn_index,
                uid=uid,
                offset_db=offset_db,
                spool=spool,
                stats=stats,
                rec_idx=rec_seq,
                offset_conn=oconn,
                fallback_ts=gem_jsonl_last_ts,
            )

        batch.flush(stats, "gemini")
        all_skipped = bool(
            (only_enabled_projects or project_id_filter)
            and batch.skipped_untracked > 0
            and not batch.events
            and not batch.usage_records
        )
        if all_skipped:
            prior_offset = int(cp.get("byte_offset") or 0) if (cp is not None and not rotated) else 0
            preserved_state = dict(cp.get("state") or {}) if (cp is not None and not rotated) else {}
            clean_cwd = cwd.strip()
            if clean_cwd:
                preserved_state["project_id"] = proj["id"]
                preserved_state["cwd"] = clean_cwd
            elif "cwd" not in preserved_state:
                preserved_state["cwd"] = ""
            if session_id and "session_id" not in preserved_state:
                preserved_state["session_id"] = session_id
            offset_db.save_checkpoint(
                file_path,
                agent="gemini",
                inode=inode,
                byte_offset=prior_offset,
                file_size=file_size,
                mtime_ns=mtime_ns,
                state=preserved_state,
                conn=oconn,
            )
        else:
            state["session_id"] = session_id
            state["cwd"] = cwd
            state["project_id"] = proj["id"]
            state["turn_index"] = turn_index
            state["rec_seq"] = rec_seq
            state["last_ts"] = gem_jsonl_last_ts
            offset_db.save_checkpoint(
                file_path,
                agent="gemini",
                inode=inode,
                byte_offset=new_offset,
                file_size=file_size,
                mtime_ns=mtime_ns,
                state=state,
                conn=oconn,
            )
    return stats


# --------------------------------------------------------------------------------------
# Discovery, Single Sweep (`tail_once`), and Continuous Daemon (`tail_watch`)
# --------------------------------------------------------------------------------------

def discover_transcripts(
    *,
    claude_dir: str | Path | None = None,
    codex_dir: str | Path | None = None,
    gemini_dir: str | Path | None = None,
    agents: Optional[Sequence[str]] = None,
    since_days: Optional[float] = None,
) -> List[Tuple[str, Path]]:
    """Discover local transcript files across Claude Code, Codex CLI, and Gemini CLI."""
    if agents is None:
        explicit = [
            a
            for a, d in (("claude", claude_dir), ("codex", codex_dir), ("gemini", gemini_dir))
            if d is not None
        ]
        selected = tuple(explicit) if explicit else SUPPORTED_AGENTS
    else:
        selected = tuple(a.strip().lower() for a in agents if a.strip().lower() in SUPPORTED_AGENTS)

    cutoff_mtime: Optional[float] = None
    if since_days is not None:
        cutoff_mtime = time.time() - max(0.0, float(since_days)) * 86400.0

    def _keep(path: Path) -> bool:
        try:
            if not path.is_file():
                return False
            if cutoff_mtime is None:
                return True
            return path.stat().st_mtime >= cutoff_mtime
        except OSError:
            return False

    found: List[Tuple[str, Path]] = []

    if "claude" in selected:
        try:
            croot = Path(claude_dir).expanduser() if claude_dir is not None else default_claude_dir()
            if croot.is_dir():
                for p in sorted(croot.rglob("*.jsonl")):
                    if _keep(p):
                        found.append(("claude", p))
        except OSError:
            pass

    if "codex" in selected:
        try:
            xroot = Path(codex_dir).expanduser() if codex_dir is not None else default_codex_dir()
            if xroot.is_dir():
                for p in sorted(xroot.rglob("rollout-*.jsonl")):
                    if _keep(p):
                        found.append(("codex", p))
        except OSError:
            pass

    if "gemini" in selected:
        try:
            groot = Path(gemini_dir).expanduser() if gemini_dir is not None else default_gemini_dir()
            if groot.is_dir():
                seen_g: set[Path] = set()
                for pattern in ("session-*.jsonl", "session-*.json"):
                    for p in sorted(groot.rglob(pattern)):
                        if p not in seen_g and _keep(p):
                            seen_g.add(p)
                            found.append(("gemini", p))
        except OSError:
            pass

    return found


_AGENT_DISPLAY_LABELS: Dict[str, str] = {
    "claude": "Claude Code",
    "codex": "Codex CLI",
    "gemini": "Gemini CLI",
}

_EXCLUDED_LOCAL_REPO_SUBSTRINGS: Tuple[str, ...] = (
    "/application support/claude/scratch-workspaces",
    "/.t3/caches/",
    "/.t3/scratch",
    "/tmp/",
    "/var/folders/",
    "/private/tmp/",
    "/private/var/folders/",
)

_PYTEST_TMP_PREFIX_RE = re.compile(
    r"^(?:/private)?(?:/tmp|/var/folders/[^/]+/[^/]+/T)/pytest-of-[^/]+/pytest-[^/]+/[^/]+(?=/|$)"
)


def _is_excluded_local_repo_path(path: Path, home_root: Optional[Path]) -> bool:
    """Return True if ``path`` is filesystem root, $HOME, or an obvious scratch/cache directory."""
    is_fs_root = (
        path == Path("/")
        or path.parent == path
        or (bool(path.anchor) and str(path) == path.anchor)
    )
    if is_fs_root:
        return True
    if home_root is not None and path == home_root:
        return True
    posix = path.as_posix()
    check_str = (
        _PYTEST_TMP_PREFIX_RE.sub("", posix)
        if os.environ.get("PYTEST_CURRENT_TEST")
        else posix
    )
    low = check_str.lower()
    low_trailing = low if low.endswith("/") else (low + "/")
    return any(marker in low_trailing for marker in _EXCLUDED_LOCAL_REPO_SUBSTRINGS)


def _peek_transcript_session_and_cwd_readonly(agent: str, file_path: Path, file_size: int) -> Tuple[str, str]:
    """Lightweight read-only header peek for ``(session_id, cwd)`` across Claude/Codex/Gemini."""
    if agent in {"claude", "codex"}:
        return _peek_jsonl_session_and_cwd(file_path)
    if agent == "gemini":
        if file_path.suffix.lower() == ".json":
            if file_size > _PEEK_GEMINI_JSON_MAX_BYTES:
                return "", ""
            try:
                raw_data = json.loads(file_path.read_text(encoding="utf-8", errors="replace"))
            except (OSError, json.JSONDecodeError, ValueError):
                return "", ""
            if isinstance(raw_data, dict):
                sid = str(raw_data.get("sessionId") or raw_data.get("session_id") or "").strip()
                cwd = str(raw_data.get("cwd") or raw_data.get("workspace") or "").strip()
                return sid, cwd
            return "", ""
        return _peek_jsonl_session_and_cwd(file_path)
    return "", ""


def discover_recent_local_projects(
    *,
    since_days: float = 14.0,
    limit: int = 8,
    claude_dir: str | Path | None = None,
    codex_dir: str | Path | None = None,
    gemini_dir: str | Path | None = None,
    agents: Optional[Sequence[str]] = None,
) -> List[Dict[str, Any]]:
    """Fast, read-only discovery of recently active local repos from agent transcript headers."""
    max_items = max(0, int(limit))
    if max_items == 0:
        return []

    try:
        files = discover_transcripts(
            claude_dir=claude_dir,
            codex_dir=codex_dir,
            gemini_dir=gemini_dir,
            agents=agents,
            since_days=since_days,
        )
    except Exception:
        return []

    try:
        home_root: Optional[Path] = Path.home().resolve()
    except Exception:
        home_root = None

    cwd_cache: Dict[Tuple[str, str], Dict[str, Any]] = {}
    resolved_cache: Dict[str, Optional[Tuple[str, str, str, bool]]] = {}
    groups: Dict[str, Dict[str, Any]] = {}

    def _safe_exists(p: Path) -> bool:
        try:
            return p.exists()
        except OSError:
            return False

    # Stat once, skip symlinks, sort newest-first, and cap scan count + wall-clock budget.
    ranked_files: List[Tuple[float, int, str, Path]] = []
    for agent, file_path in files:
        try:
            if file_path.is_symlink():
                continue
            st = file_path.stat()
        except OSError:
            continue
        ranked_files.append((float(st.st_mtime), int(st.st_size), agent, file_path))

    ranked_files.sort(key=lambda item: -item[0])
    deadline = time.monotonic() + 1.0

    for mtime, file_size, agent, file_path in ranked_files[:250]:
        if time.monotonic() >= deadline:
            break
        try:
            session_id, raw_cwd = _peek_transcript_session_and_cwd_readonly(agent, file_path, file_size)
        except Exception:
            continue
        if not raw_cwd:
            continue
        try:
            raw_cwd_path = Path(raw_cwd).expanduser()
            if not raw_cwd_path.is_absolute():
                continue
            cwd_path = raw_cwd_path.resolve()
            if not cwd_path.is_dir():
                continue
        except (OSError, RuntimeError, ValueError):
            continue

        cwd_str = str(cwd_path)
        if cwd_str in resolved_cache:
            cached = resolved_cache[cwd_str]
        else:
            cached = None
            if not _is_excluded_local_repo_path(cwd_path, home_root):
                try:
                    proj = _project_for_cwd(cwd_str, cwd_path.name, cache=cwd_cache)
                except Exception:
                    proj = {}
                pid = str(proj.get("id") or "").strip()
                pname = str(proj.get("name") or cwd_path.name or pid).strip()
                if pid:
                    canonical_path = cwd_path
                    has_git = _safe_exists(cwd_path / ".git")
                    if not has_git:
                        for parent in cwd_path.parents:
                            if _is_excluded_local_repo_path(parent, home_root):
                                break
                            if _safe_exists(parent / ".git"):
                                try:
                                    parent_proj = _project_for_cwd(str(parent), parent.name, cache=cwd_cache)
                                except Exception:
                                    parent_proj = {}
                                if str(parent_proj.get("id") or "").strip() == pid:
                                    canonical_path = parent
                                    has_git = True
                                    if parent_proj.get("name"):
                                        pname = str(parent_proj["name"]).strip()
                                break
                    if not _is_excluded_local_repo_path(canonical_path, home_root):
                        cached = (pid, pname or canonical_path.name or pid, str(canonical_path), has_git)
            resolved_cache[cwd_str] = cached

        if cached is None:
            continue

        pid, pname, canonical_str, has_git = cached
        agent_label = _AGENT_DISPLAY_LABELS.get(agent, agent)
        session_key = session_id or str(file_path)
        path_rank = (0 if has_git else 1, len(canonical_str), canonical_str)

        grp = groups.get(pid)
        if grp is None:
            groups[pid] = {
                "project_id": pid,
                "name": pname,
                "path": canonical_str,
                "path_rank": path_rank,
                "agent": agent_label,
                "sessions": {session_key},
                "max_mtime": mtime,
            }
        else:
            grp["sessions"].add(session_key)
            if path_rank < grp["path_rank"]:
                grp["path"] = canonical_str
                grp["path_rank"] = path_rank
            if mtime > grp["max_mtime"]:
                grp["max_mtime"] = mtime
                grp["agent"] = agent_label

    ordered = sorted(
        groups.values(),
        key=lambda g: (-float(g["max_mtime"]), str(g["name"]).lower(), str(g["project_id"])),
    )
    out: List[Dict[str, Any]] = []
    for g in ordered[:max_items]:
        last_seen_iso = datetime.fromtimestamp(float(g["max_mtime"]), tz=timezone.utc).strftime(
            "%Y-%m-%dT%H:%M:%SZ"
        )
        out.append(
            {
                "project_id": str(g["project_id"]),
                "name": str(g["name"]),
                "path": str(g["path"]),
                "agent": str(g["agent"]),
                "session_count": len(g["sessions"]),
                "last_seen_at": last_seen_iso,
            }
        )
    return out


def tail_once(
    *,
    claude_dir: str | Path | None = None,
    codex_dir: str | Path | None = None,
    gemini_dir: str | Path | None = None,
    agents: Optional[Sequence[str]] = None,
    offset_db: Optional[TailerOffsetDB] = None,
    spool: Optional[SpoolDB] = None,
    flush: bool = False,
    endpoint: Optional[str] = None,
    token: Optional[str] = None,
    timeout: float = 8.0,
    max_flush_batches: Optional[int] = None,
    flush_batch_size: int = 200,
    max_flush_seconds: float = 45.0,
    sender: Optional[Callable[[str, bytes, float], None]] = None,
    user_id: Optional[str] = None,
    since_days: Optional[float] = None,
    max_age_days: Optional[int] = None,
    only_enabled_projects: bool = False,
    bookmark_only: bool = False,
    project_id_filter: Optional[str] = None,
    home_dir: Optional[Path] = None,
    progress_cb: Optional[Callable[[int, int, str, Path], None]] = None,
) -> TailStats:
    """Run one complete incremental tail sweep across discovered transcripts (plus optional flush)."""
    odb = offset_db or TailerOffsetDB()
    store = spool or SpoolDB()
    uid = user_id or resolve_user_id(load_config())

    total = TailStats()
    files = discover_transcripts(
        claude_dir=claude_dir,
        codex_dir=codex_dir,
        gemini_dir=gemini_dir,
        agents=agents,
        since_days=since_days,
    )

    max_age_cutoff: Optional[float] = None
    if max_age_days is not None and max_age_days > 0:
        max_age_cutoff = time.time() - float(max_age_days) * 86400.0

    cwd_project_cache: Dict[Tuple[str, str], Dict[str, Any]] = {}
    enabled_cache: Dict[Tuple[str, str], bool] = {}
    registry_snapshot: Optional[Dict[str, Any]] = None
    if only_enabled_projects and registry_exists(home_dir):
        registry_snapshot = load_projects_registry(home_dir)

    total_files = len(files)
    for idx, (agent, path) in enumerate(files, start=1):
        if progress_cb is not None:
            progress_cb(idx, total_files, agent, path)
        file_bookmark_only = bookmark_only
        if not file_bookmark_only and max_age_cutoff is not None:
            try:
                file_mtime = path.stat().st_mtime
            except OSError:
                file_mtime = None
            if file_mtime is not None and file_mtime < max_age_cutoff:
                file_bookmark_only = True
        if project_id_filter and not file_bookmark_only:
            peek_pid = _peek_transcript_project_id(agent, path, odb, cwd_project_cache)
            if peek_pid and peek_pid != project_id_filter:
                continue
        if only_enabled_projects and not file_bookmark_only:
            try:
                st = path.stat()
                cp = odb.get_checkpoint(path)
            except Exception:
                st = None
                cp = None
            if st is not None and cp is not None:
                stored_inode = int(cp.get("inode") or 0)
                stored_offset = int(cp.get("byte_offset") or 0)
                cp_state = cp.get("state")
                if (
                    stored_inode != 0
                    and stored_inode == int(st.st_ino)
                    and int(st.st_size) >= stored_offset
                    and isinstance(cp_state, dict)
                ):
                    cp_cwd = str(cp_state.get("cwd") or "").strip()
                    cp_pid = str(cp_state.get("project_id") or "").strip()
                    if cp_cwd and cp_pid:
                        cache_key = (cp_pid, cp_cwd)
                        allowed = enabled_cache.get(cache_key)
                        if allowed is None:
                            allowed = is_project_enabled(
                                cp_pid,
                                cwd=cp_cwd,
                                home_dir=home_dir,
                                registry=registry_snapshot,
                            )
                            enabled_cache[cache_key] = allowed
                        if not allowed:
                            total.files_scanned += 1
                            total._agent_bucket(agent)["files_scanned"] += 1
                            total.files_skipped_untracked += 1
                            continue
        if agent == "claude":
            part = parse_claude_transcript(
                path,
                offset_db=odb,
                spool=store,
                user_id=uid,
                cwd_cache=cwd_project_cache,
                only_enabled_projects=only_enabled_projects,
                bookmark_only=file_bookmark_only,
                project_id_filter=project_id_filter,
                home_dir=home_dir,
                registry_snapshot=registry_snapshot,
                enabled_cache=enabled_cache,
            )
        elif agent == "codex":
            part = parse_codex_transcript(
                path,
                offset_db=odb,
                spool=store,
                user_id=uid,
                cwd_cache=cwd_project_cache,
                only_enabled_projects=only_enabled_projects,
                bookmark_only=file_bookmark_only,
                project_id_filter=project_id_filter,
                home_dir=home_dir,
                registry_snapshot=registry_snapshot,
                enabled_cache=enabled_cache,
            )
        elif agent == "gemini":
            part = parse_gemini_transcript(
                path,
                offset_db=odb,
                spool=store,
                user_id=uid,
                cwd_cache=cwd_project_cache,
                only_enabled_projects=only_enabled_projects,
                bookmark_only=file_bookmark_only,
                project_id_filter=project_id_filter,
                home_dir=home_dir,
                registry_snapshot=registry_snapshot,
                enabled_cache=enabled_cache,
            )
        else:
            continue
        total.merge(part)

    if flush and not bookmark_only:
        try:
            flushed = flush_spool(
                store,
                endpoint=endpoint,
                token=token,
                timeout=timeout,
                batch_size=max(1, int(flush_batch_size)),
                max_batches=max_flush_batches,
                max_seconds=max_flush_seconds if (max_flush_batches is None or int(max_flush_batches) <= 0) else None,
                sender=sender,
            )
            total.events_flushed += flushed
        except Exception as exc:
            _logger().warning("tail flush deferred: %s", exc)
            total.errors += 1

    try:
        total.events_pending = int(store.pending_event_count())
    except Exception:
        total.events_pending = 0

    return total


def tail_watch(
    *,
    interval: float = 2.0,
    claude_dir: str | Path | None = None,
    codex_dir: str | Path | None = None,
    gemini_dir: str | Path | None = None,
    agents: Optional[Sequence[str]] = None,
    offset_db: Optional[TailerOffsetDB] = None,
    spool: Optional[SpoolDB] = None,
    flush: bool = True,
    endpoint: Optional[str] = None,
    token: Optional[str] = None,
    timeout: float = 2.0,
    sender: Optional[Callable[[str, bytes, float], None]] = None,
    user_id: Optional[str] = None,
    max_cycles: Optional[int] = None,
    stop_event: Optional[threading.Event] = None,
    on_cycle: Optional[Callable[[int, TailStats], None]] = None,
    since_days: Optional[float] = None,
    only_enabled_projects: bool = False,
    home_dir: Optional[Path] = None,
    progress_cb: Optional[Callable[[int, int, str, Path], None]] = None,
) -> TailStats:
    """Continuously tail local transcripts at ``interval`` seconds until stopped or ``max_cycles``."""
    odb = offset_db or TailerOffsetDB()
    store = spool or SpoolDB()
    stop = stop_event or threading.Event()
    cumulative = TailStats()
    sleep_s = max(0.05, float(interval))

    # Install SIGTERM handler only on main thread so daemon stops gracefully.
    prev_sigterm = None
    if threading.current_thread() is threading.main_thread():
        def _handle_sigterm(_signum: int, _frame: Any) -> None:
            stop.set()

        try:
            prev_sigterm = signal.signal(signal.SIGTERM, _handle_sigterm)
        except (ValueError, OSError):
            prev_sigterm = None

    cycle = 0
    try:
        while not stop.is_set():
            cycle += 1
            res = tail_once(
                claude_dir=claude_dir,
                codex_dir=codex_dir,
                gemini_dir=gemini_dir,
                agents=agents,
                offset_db=odb,
                spool=store,
                flush=flush,
                endpoint=endpoint,
                token=token,
                timeout=timeout,
                sender=sender,
                user_id=user_id,
                since_days=since_days,
                only_enabled_projects=only_enabled_projects,
                home_dir=home_dir,
                progress_cb=progress_cb,
            )
            cumulative.merge(res)
            if on_cycle is not None:
                on_cycle(cycle, res)
            if max_cycles is not None and cycle >= max_cycles:
                break
            stop.wait(sleep_s)
    except KeyboardInterrupt:
        pass
    finally:
        if prev_sigterm is not None:
            try:
                signal.signal(signal.SIGTERM, prev_sigterm)
            except (ValueError, OSError):
                pass
    return cumulative


__all__ = [
    "SUPPORTED_AGENTS",
    "TailStats",
    "TailerOffsetDB",
    "default_claude_dir",
    "default_codex_dir",
    "default_gemini_dir",
    "default_offsets_db_path",
    "discover_recent_local_projects",
    "discover_transcripts",
    "make_deterministic_event_id",
    "parse_claude_transcript",
    "parse_codex_transcript",
    "parse_gemini_transcript",
    "tail_once",
    "tail_watch",
]
