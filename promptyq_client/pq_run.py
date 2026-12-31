"""Cache-safe, error-preserving output distiller (`pq-run`) with Bucket-A receipts.

Design invariants (arXiv:2607.12161 & arXiv:2601.06007):
- Pre-ingestion filtering before output enters the agent context (0 KV-cache breaks).
- NEVER strip stack traces, failing assertions, error file:line anchors, panic/traceback
  frames, or subprocess exit codes.
- ALWAYS persist the complete, untouched raw stdout+stderr to ``$TMPDIR/pq/<receipt_id>.log``
  (mode 0600) and append a compact 1-line footer linking to it.
- ALWAYS preserve the exact child subprocess exit code.
- Record a cryptographic Bucket-A byte-verified receipt in ``~/.promptyq/spool.sqlite3``
  and enqueue a canonical ``pq_run_distilled`` event for server sync.
"""
from __future__ import annotations

import base64
import fnmatch
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

from .git_snapshot import project_identity

try:
    import tomllib  # Python 3.11+
except ImportError:  # pragma: no cover
    tomllib = None  # type: ignore[assignment]


DEFAULT_PROMPTYQ_DIR = Path.home() / ".promptyq"
DEFAULT_SPOOL_PATH = DEFAULT_PROMPTYQ_DIR / "spool.sqlite3"

SUPPORTED_PROFILES = (
    "auto",
    "pytest",
    "vitest",
    "jest",
    "cargo",
    "go",
    "tsc",
    "eslint",
    "ruff",
    "git-diff",
    "generic",
)

_ANSI_RE = re.compile(
    r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])"
)

_ERROR_ANCHOR_RE = re.compile(
    r"(?:"
    r"\b(?:error|exception|traceback|failed|failure|fatal|panic|panicked|"
    r"assertionerror|typeerror|valueerror|keyerror|attributeerror|"
    r"importerror|modulenotfounderror|syntaxerror|runtimeerror|"
    r"referenceerror|segfault|segmentation fault)\b"
    r"|error\[E\d+\]"
    r"|---\s+FAIL:"
    r"|^E\s{2,}"
    r"|^\s*File \"[^\"]+\", line \d+"
    r"|\b[\w./\\-]+\.(?:py|ts|tsx|js|jsx|go|rs|java|c|cc|cpp|h|hpp|rb|php|cs|kt|swift):\d+(?::\d+)?"
    r"|\b[\w./\\-]+\.(?:ts|tsx|js|jsx)\(\d+,\d+\):\s*error\b"
    r")",
    re.IGNORECASE,
)

_DEFAULT_GENERATED_DIFF_GLOBS = (
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "poetry.lock",
    "Cargo.lock",
    "go.sum",
    "uv.lock",
    "Pipfile.lock",
    "composer.lock",
    "Gemfile.lock",
    "*.min.js",
    "*.min.css",
    "*.map",
    "*.pb.go",
    "*_pb2.py",
    "*.snap",
)


def promptyq_home() -> Path:
    """Return the PromptyQ local config/spool directory (created mode 0700)."""
    base = Path(os.environ.get("PROMPTYQ_HOME") or str(DEFAULT_PROMPTYQ_DIR)).expanduser()
    base.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(base, 0o700)
    except OSError:
        pass
    return base


def default_spool_path() -> Path:
    configured = os.environ.get("PROMPTYQ_SPOOL_PATH") or os.environ.get("PQ_SPOOL_PATH")
    if configured:
        return Path(configured).expanduser()
    return promptyq_home() / "spool.sqlite3"


def default_raw_log_dir() -> Path:
    """Secure per-user raw log directory under ``$TMPDIR/pq`` (or ``/tmp/pq``)."""
    configured = os.environ.get("PQ_RAW_LOG_DIR")
    if configured:
        target = Path(configured).expanduser()
        target.mkdir(parents=True, exist_ok=True, mode=0o700)
        return target
    tmp_base = Path(os.environ.get("TMPDIR") or tempfile.gettempdir())
    candidate = tmp_base / "pq"
    try:
        if candidate.exists():
            st = candidate.stat()
            if hasattr(os, "getuid") and st.st_uid != os.getuid():
                candidate = tmp_base / f"pq-{os.getuid()}"
        candidate.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            os.chmod(candidate, 0o700)
        except OSError:
            pass
    except OSError:
        candidate = promptyq_home() / "raw_logs"
        candidate.mkdir(parents=True, exist_ok=True, mode=0o700)
    return candidate


def _write_secure_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        handle = os.fdopen(fd, "wb")
    except Exception:
        os.close(fd)
        raise
    with handle:
        handle.write(data)


def strip_ansi(text: str) -> str:
    """Remove ANSI CSI/OSC escape sequences while preserving line structure."""
    if "\x1b" not in text:
        return text
    return _ANSI_RE.sub("", text)


def estimate_tokens(text: str) -> int:
    """Fast deterministic token estimator (4 chars/token floor 1)."""
    return max(1, len(text) // 4)


@dataclass
class DistillProfile:
    name: str = "generic"
    max_passing_lines: int = 5
    error_context_lines: int = 3
    keep_regexes: Tuple[str, ...] = ()
    drop_regexes: Tuple[str, ...] = ()
    ignore_files: Tuple[str, ...] = _DEFAULT_GENERATED_DIFF_GLOBS
    max_file_lines: int = 400
    max_output_lines: int = 500

    def compiled_keep(self) -> List[re.Pattern[str]]:
        out: List[re.Pattern[str]] = []
        for pat in self.keep_regexes:
            try:
                out.append(re.compile(pat))
            except re.error:
                continue
        return out

    def compiled_drop(self) -> List[re.Pattern[str]]:
        out: List[re.Pattern[str]] = []
        for pat in self.drop_regexes:
            try:
                out.append(re.compile(pat))
            except re.error:
                continue
        return out


def _find_repo_toml(project_dir: Path) -> Optional[Path]:
    cur = project_dir.resolve()
    for candidate in (cur, *cur.parents):
        toml_path = candidate / ".promptyq" / "pq-run.toml"
        if toml_path.is_file():
            return toml_path
        if (candidate / ".git").exists():
            break
    return None


def load_repo_profile(project_dir: str | Path, profile_name: str) -> DistillProfile:
    """Load built-in defaults merged with repo-tuned ``.promptyq/pq-run.toml``."""
    base = DistillProfile(name=profile_name)
    if tomllib is None:
        return base
    toml_path = _find_repo_toml(Path(project_dir))
    if toml_path is None:
        return base
    try:
        data = tomllib.loads(toml_path.read_text(encoding="utf-8"))
    except Exception:
        return base
    if not isinstance(data, dict):
        return base

    merged: Dict[str, Any] = {}
    defaults = data.get("defaults")
    if isinstance(defaults, dict):
        merged.update(defaults)
    profiles = data.get("profiles")
    if isinstance(profiles, dict):
        specific = profiles.get(profile_name)
        if isinstance(specific, dict):
            merged.update(specific)

    keep_list = list(base.keep_regexes)
    if isinstance(merged.get("keep_regexes"), list):
        keep_list.extend(str(x) for x in merged["keep_regexes"] if x)
    drop_list = list(base.drop_regexes)
    if isinstance(merged.get("drop_regexes"), list):
        drop_list.extend(str(x) for x in merged["drop_regexes"] if x)
    ignore_files = list(base.ignore_files)
    if isinstance(merged.get("ignore_files"), list):
        ignore_files.extend(str(x) for x in merged["ignore_files"] if x)

    def _int(key: str, default: int) -> int:
        val = merged.get(key)
        return int(val) if isinstance(val, int) and val >= 0 else default

    return DistillProfile(
        name=profile_name,
        max_passing_lines=_int("max_passing_lines", base.max_passing_lines),
        error_context_lines=_int("error_context_lines", base.error_context_lines),
        keep_regexes=tuple(keep_list),
        drop_regexes=tuple(drop_list),
        ignore_files=tuple(dict.fromkeys(ignore_files)),
        max_file_lines=_int("max_file_lines", base.max_file_lines),
        max_output_lines=_int("max_output_lines", base.max_output_lines),
    )


def detect_profile(command: Sequence[str], raw_output: str = "") -> str:
    """Auto-detect the best distiller profile from command tokens and optional output."""
    if not command:
        return "generic"
    tokens = [t.strip() for t in command if t.strip()]
    joined = " ".join(tokens).lower()
    first = Path(tokens[0]).name.lower()

    # Unwrap env/npx/pnpm/yarn/bunx/poetry/uv prefixes
    idx = 0
    wrappers = {"env", "npx", "pnpx", "bunx", "uv", "poetry", "pdm", "pipenv", "time"}
    while idx < len(tokens) and Path(tokens[idx]).name.lower() in wrappers:
        idx += 1
        if idx < len(tokens) and tokens[idx].lower() == "run":
            idx += 1
    head = Path(tokens[idx]).name.lower() if idx < len(tokens) else first
    sub = tokens[idx + 1].lower() if idx + 1 < len(tokens) else ""

    if head in {"pytest", "py.test"} or re.search(r"\bpython[\d.]*\s+-m\s+pytest\b", joined):
        return "pytest"
    if head == "vitest" or re.search(r"\bvitest\b", joined):
        return "vitest"
    if head == "jest" or re.search(r"\bjest\b", joined):
        return "jest"
    if head == "cargo" and sub in {"test", "build", "check", "clippy", "bench", "nextest"}:
        return "cargo"
    if head == "go" and sub in {"test", "build", "vet"}:
        return "go"
    if head == "tsc" or re.search(r"\btsc\b", joined):
        return "tsc"
    if head == "eslint" or re.search(r"\beslint\b", joined):
        return "eslint"
    if head == "ruff" or re.search(r"\bruff\b", joined):
        return "ruff"
    if head == "git" and sub in {"diff", "show"}:
        return "git-diff"

    # Output sniffing for indirect wrappers (npm test, make test, bash -c ...)
    if raw_output:
        clean = strip_ansi(raw_output[:8000])
        if "=== test session starts ===" in clean or "=== short test summary info ===" in clean:
            return "pytest"
        if "Test Files " in clean and ("vitest" in clean.lower() or "Duration " in clean):
            return "vitest"
        if "Test Suites:" in clean and ("PASS " in clean or "FAIL " in clean):
            return "jest"
        if re.search(r"^\s*Compiling\s+\S+\s+v\d", clean, re.M) or "test result: " in clean:
            return "cargo"
        if re.search(r"^(?:=== RUN|--- (?:PASS|FAIL):)\s+", clean, re.M):
            return "go"
        if re.search(r"\(\d+,\d+\):\s+error\s+TS\d+:", clean):
            return "tsc"
        if clean.startswith("diff --git "):
            return "git-diff"

    return "generic"


def _matches_any(line: str, patterns: Sequence[re.Pattern[str]]) -> bool:
    return any(p.search(line) for p in patterns)


def _distill_pytest(lines: List[str], profile: DistillProfile) -> List[str]:
    keep_re = profile.compiled_keep()
    drop_re = profile.compiled_drop()
    out: List[str] = []
    section: str = "body"
    collapsed_pass = 0
    collapsed_warnings = 0
    collapsed_headers = 0

    header_noise = re.compile(
        r"^(?:platform\s+|cachedir:|rootdir:|configfile:|testpaths:|plugins:|"
        r"collecting\s+\.\.\.|collected\s+\d+\s+item|===+ test session starts ===+)"
    )
    passing_verbose = re.compile(r"\bPASSED\b(?:\s+\[\s*\d+%\])?$")
    dot_progress = re.compile(r"^[.sSxX]+\s*(?:\[\s*\d+%\])?$")
    final_summary = re.compile(r"^=+\s+.*\b(?:passed|failed|error|errors|skipped|xfailed|no tests ran)\b.*=+$", re.I)

    for line in lines:
        s = line.strip()
        if re.match(r"^=+\s*(?:FAILURES|ERRORS)\s*=+$", s):
            section = "failures"
            out.append(line)
            continue
        if re.match(r"^=+\s*short test summary info\s*=+$", s, re.I):
            section = "summary"
            out.append(line)
            continue
        if re.match(r"^=+\s*warnings summary\s*=+$", s, re.I):
            section = "warnings"
            collapsed_warnings += 1
            continue
        if final_summary.match(s):
            section = "done"
            if collapsed_headers:
                out.append(f"[pq-run: collapsed {collapsed_headers} pytest header/collection lines]")
                collapsed_headers = 0
            if collapsed_pass:
                out.append(f"[pq-run: collapsed {collapsed_pass} passing test lines]")
                collapsed_pass = 0
            if collapsed_warnings:
                out.append(f"[pq-run: collapsed {collapsed_warnings} warning summary lines]")
                collapsed_warnings = 0
            out.append(line)
            continue

        if keep_re and _matches_any(line, keep_re):
            out.append(line)
            continue

        if section in {"failures", "summary"}:
            out.append(line)
            continue

        if section == "warnings":
            collapsed_warnings += 1
            continue

        if drop_re and _matches_any(line, drop_re) and not _ERROR_ANCHOR_RE.search(line):
            continue

        if header_noise.match(s):
            collapsed_headers += 1
            continue
        if passing_verbose.search(s) or (dot_progress.match(s) and "F" not in s and "E" not in s):
            collapsed_pass += 1
            continue
        if s.startswith(("FAILED ", "ERROR ", "E   ")) or _ERROR_ANCHOR_RE.search(line):
            out.append(line)
            continue
        if s and len(out) < profile.max_passing_lines:
            out.append(line)
        elif s:
            collapsed_pass += 1

    if collapsed_pass:
        out.append(f"[pq-run: collapsed {collapsed_pass} passing/verbose lines]")
    if collapsed_warnings:
        out.append(f"[pq-run: collapsed {collapsed_warnings} warning lines]")
    return out


def _distill_vitest_jest(lines: List[str], profile: DistillProfile) -> List[str]:
    keep_re = profile.compiled_keep()
    drop_re = profile.compiled_drop()
    out: List[str] = []
    in_failure = False
    collapsed_pass = 0

    pass_line = re.compile(r"^\s*(?:✓|✔|PASS\b|RUN\b|○|✎)")
    fail_start = re.compile(r"^\s*(?:FAIL\b|×|✕|✗|●|FAIL\s+|⎯+\s*Failed Tests)")
    summary_re = re.compile(
        r"^\s*(?:Test Files|Tests|Test Suites:|Snapshots|Start at|Duration|Time:|Ran all test suites)"
    )

    for line in lines:
        s = line.strip()
        if keep_re and _matches_any(line, keep_re):
            out.append(line)
            continue
        if summary_re.match(line):
            in_failure = False
            if collapsed_pass:
                out.append(f"[pq-run: collapsed {collapsed_pass} passing test/suite lines]")
                collapsed_pass = 0
            out.append(line)
            continue
        if fail_start.match(line):
            in_failure = True
            out.append(line)
            continue
        if pass_line.match(line) and not _ERROR_ANCHOR_RE.search(line):
            in_failure = False
            collapsed_pass += 1
            continue
        if in_failure:
            out.append(line)
            continue
        if drop_re and _matches_any(line, drop_re) and not _ERROR_ANCHOR_RE.search(line):
            continue
        if _ERROR_ANCHOR_RE.search(line) or re.match(r"^\s*(?:Expected|Received|at\s+|\+\s|-\s|\d+\s*\|)", line):
            out.append(line)
        elif s:
            collapsed_pass += 1

    if collapsed_pass:
        out.append(f"[pq-run: collapsed {collapsed_pass} passing test/suite lines]")
    return out


def _distill_cargo(lines: List[str], profile: DistillProfile) -> List[str]:
    keep_re = profile.compiled_keep()
    drop_re = profile.compiled_drop()
    out: List[str] = []
    in_diagnostic = False
    in_failures = False
    collapsed_compile = 0
    collapsed_ok = 0

    compile_noise = re.compile(
        r"^\s*(?:Compiling|Downloading|Downloaded|Updating|Fresh|Checking|Finished|Blocking|Locking|Doc-tests)\b"
    )
    ok_test = re.compile(r"^test\s+\S+\s+\.\.\.\s+(?:ok|ignored)\b")
    diag_start = re.compile(r"^(?:error(?:\[E\d+\])?:|warning(?:\([^)]+\))?:|thread\s+'[^']+'\s+panicked at)")
    diag_cont = re.compile(r"^(?:\s*-->|\s*\d*\s*\||\s*=\s*(?:note|help):|\s*\^+|\s*note:|\s*help:)")

    for line in lines:
        s = line.strip()
        if keep_re and _matches_any(line, keep_re):
            out.append(line)
            continue
        if s == "failures:":
            in_failures = True
            in_diagnostic = False
            out.append(line)
            continue
        if line.startswith("test result:"):
            in_failures = False
            in_diagnostic = False
            if collapsed_compile:
                out.append(f"[pq-run: collapsed {collapsed_compile} cargo build/compile lines]")
                collapsed_compile = 0
            if collapsed_ok:
                out.append(f"[pq-run: collapsed {collapsed_ok} passing cargo tests]")
                collapsed_ok = 0
            out.append(line)
            continue
        if in_failures:
            out.append(line)
            continue
        if diag_start.match(line):
            in_diagnostic = True
            out.append(line)
            continue
        if in_diagnostic:
            if not s or diag_cont.match(line) or line.startswith("   ") or _ERROR_ANCHOR_RE.search(line):
                out.append(line)
                if not s:
                    in_diagnostic = False
                continue
            in_diagnostic = False
        if ok_test.match(s):
            collapsed_ok += 1
            continue
        if compile_noise.match(line):
            collapsed_compile += 1
            continue
        if drop_re and _matches_any(line, drop_re) and not _ERROR_ANCHOR_RE.search(line):
            continue
        if "FAILED" in line or _ERROR_ANCHOR_RE.search(line):
            out.append(line)

    if collapsed_compile:
        out.append(f"[pq-run: collapsed {collapsed_compile} cargo build/compile lines]")
    if collapsed_ok:
        out.append(f"[pq-run: collapsed {collapsed_ok} passing cargo tests]")
    return out


def _distill_go(lines: List[str], profile: DistillProfile) -> List[str]:
    keep_re = profile.compiled_keep()
    drop_re = profile.compiled_drop()
    out: List[str] = []
    in_fail = False
    collapsed_pass = 0

    noise_re = re.compile(r"^(?:=== (?:RUN|PAUSE|CONT)\s+|--- PASS:\s+|PASS$|\?\s+\S+\s+\[no test files\]|ok\s+\S+)")
    fail_re = re.compile(r"^(?:--- FAIL:|FAIL\b|panic:|fatal error:|#\s+\S+)")

    for line in lines:
        if keep_re and _matches_any(line, keep_re):
            out.append(line)
            continue
        if fail_re.match(line):
            in_fail = True
            out.append(line)
            continue
        if noise_re.match(line):
            if line.startswith("ok"):
                in_fail = False
            collapsed_pass += 1
            continue
        if in_fail:
            out.append(line)
            continue
        if drop_re and _matches_any(line, drop_re) and not _ERROR_ANCHOR_RE.search(line):
            continue
        if _ERROR_ANCHOR_RE.search(line) or re.match(r"^\s*[\w./-]+\.go:\d+", line):
            out.append(line)

    if collapsed_pass:
        out.append(f"[pq-run: collapsed {collapsed_pass} passing/run go test lines]")
    return out


def _distill_linter(lines: List[str], profile: DistillProfile) -> List[str]:
    """Distiller for tsc, eslint, and ruff: preserve every unique diagnostic + counts."""
    keep_re = profile.compiled_keep()
    drop_re = profile.compiled_drop()
    out: List[str] = []
    seen_counts: Dict[str, int] = {}
    seen_order: List[str] = []
    summary_lines: List[str] = []

    summary_re = re.compile(
        r"^(?:Found \d+ error|✖ \d+ problem|\[\*\] \d+ fixable|All checks passed|"
        r"\d+ error(?:s)?(?: and \d+ warning(?:s)?)?)",
        re.I,
    )
    diag_re = re.compile(
        r"(?:\(\d+,\d+\):\s*error\s+TS\d+:|:\d+:\d+:|^\s*\d+:\d+\s+(?:error|warning)\b|"
        r"^[^\s].*\.(?:ts|tsx|js|jsx|py)$|^\s*\d+\s*\||^\s*\^+)"
    )

    for line in lines:
        s = line.strip()
        if not s:
            continue
        if keep_re and _matches_any(line, keep_re):
            out.append(line)
            continue
        if summary_re.match(s):
            summary_lines.append(line)
            continue
        if drop_re and _matches_any(line, drop_re) and not _ERROR_ANCHOR_RE.search(line):
            continue

        # Preserve every unique file:line anchor verbatim; deduplicate repeated explanation prose.
        if diag_re.search(line) or _ERROR_ANCHOR_RE.search(line):
            if line not in seen_counts:
                seen_counts[line] = 1
                seen_order.append(line)
            else:
                seen_counts[line] += 1
        else:
            norm = re.sub(r"\s+", " ", s)
            if norm not in seen_counts:
                seen_counts[norm] = 1
                seen_order.append(line)
            else:
                seen_counts[norm] += 1

    for entry in seen_order:
        key = entry if entry in seen_counts else re.sub(r"\s+", " ", entry.strip())
        count = seen_counts.get(key, 1)
        if count > 1:
            out.append(f"{entry}  [×{count}]")
        else:
            out.append(entry)
    out.extend(summary_lines)
    return out


def _is_ignored_diff_path(path: str, patterns: Sequence[str]) -> bool:
    name = Path(path).name
    for pat in patterns:
        if fnmatch.fnmatch(path, pat) or fnmatch.fnmatch(name, pat):
            return True
    return False


def _distill_git_diff(lines: List[str], profile: DistillProfile) -> List[str]:
    out: List[str] = []
    sections: List[Tuple[str, List[str]]] = []
    current_path = ""
    current_lines: List[str] = []

    for line in lines:
        if line.startswith("diff --git "):
            if current_lines:
                sections.append((current_path, current_lines))
            parts = line.split()
            current_path = parts[3][2:] if len(parts) >= 4 and parts[3].startswith("b/") else (parts[-1] if parts else "")
            current_lines = [line]
        else:
            current_lines.append(line)
    if current_lines:
        sections.append((current_path, current_lines))

    if not sections:
        return lines

    for path, sec_lines in sections:
        total_bytes = sum(len(l.encode("utf-8", errors="ignore")) + 1 for l in sec_lines)
        has_minified_line = any(len(l) > 1500 for l in sec_lines)
        if (path and _is_ignored_diff_path(path, profile.ignore_files)) or (has_minified_line and len(sec_lines) > 10):
            out.append(sec_lines[0])
            out.append(
                f"[pq-run: trimmed generated/lockfile diff for {path or 'file'} "
                f"({len(sec_lines)} lines, {total_bytes} bytes) — see raw log]"
            )
            continue

        if len(sec_lines) > profile.max_file_lines:
            # Keep headers, hunks, and first N lines + explicit trim notice
            kept = sec_lines[: profile.max_file_lines]
            out.extend(kept)
            out.append(
                f"[pq-run: truncated {len(sec_lines) - profile.max_file_lines} remaining lines in {path} — see raw log]"
            )
        else:
            out.extend(sec_lines)

    return out


def _distill_generic(lines: List[str], profile: DistillProfile) -> List[str]:
    keep_re = profile.compiled_keep()
    drop_re = profile.compiled_drop()
    # Step 1: Collapse consecutive identical lines (e.g. progress bars/retries)
    deduped: List[str] = []
    prev: Optional[str] = None
    repeat = 0
    for line in lines:
        if prev is not None and line == prev:
            repeat += 1
            continue
        if repeat > 0:
            deduped[-1] = f"{deduped[-1]}  [repeated {repeat + 1}×]"
            repeat = 0
        deduped.append(line)
        prev = line
    if repeat > 0 and deduped:
        deduped[-1] = f"{deduped[-1]}  [repeated {repeat + 1}×]"

    n = len(deduped)
    if n <= 40:
        return [
            l for l in deduped
            if not (drop_re and _matches_any(l, drop_re) and not _ERROR_ANCHOR_RE.search(l))
        ]

    # Step 2: Mark indices to keep: error anchors +/- context, keep_regexes, head, tail
    ctx = profile.error_context_lines
    keep_idx: set[int] = set()
    head_keep = min(profile.max_passing_lines, n)
    tail_keep = min(max(8, profile.max_passing_lines), n)
    keep_idx.update(range(head_keep))
    keep_idx.update(range(max(0, n - tail_keep), n))

    for i, line in enumerate(deduped):
        if _ERROR_ANCHOR_RE.search(line) or (keep_re and _matches_any(line, keep_re)):
            lo = max(0, i - ctx)
            hi = min(n, i + ctx + 1)
            keep_idx.update(range(lo, hi))

    out: List[str] = []
    skipped = 0
    for i, line in enumerate(deduped):
        if i in keep_idx:
            if drop_re and _matches_any(line, drop_re) and not _ERROR_ANCHOR_RE.search(line) and not (keep_re and _matches_any(line, keep_re)):
                skipped += 1
                continue
            if skipped:
                out.append(f"[pq-run: collapsed {skipped} non-error lines]")
                skipped = 0
            out.append(line)
        else:
            skipped += 1
    if skipped:
        out.append(f"[pq-run: collapsed {skipped} non-error lines]")
    return out


def distill_output(
    raw_text: str,
    *,
    profile_name: str = "generic",
    exit_code: int = 0,
    project_dir: str | Path | None = None,
    profile: Optional[DistillProfile] = None,
) -> str:
    """Distill raw command output while preserving every error/traceback/assertion anchor."""
    cleaned = strip_ansi(raw_text).replace("\r\n", "\n").replace("\r", "\n")
    if not cleaned.strip():
        return cleaned

    resolved_profile = profile or load_repo_profile(project_dir or os.getcwd(), profile_name)
    lines = cleaned.splitlines()

    if profile_name == "pytest":
        distilled_lines = _distill_pytest(lines, resolved_profile)
    elif profile_name in {"vitest", "jest"}:
        distilled_lines = _distill_vitest_jest(lines, resolved_profile)
    elif profile_name == "cargo":
        distilled_lines = _distill_cargo(lines, resolved_profile)
    elif profile_name == "go":
        distilled_lines = _distill_go(lines, resolved_profile)
    elif profile_name in {"tsc", "eslint", "ruff"}:
        distilled_lines = _distill_linter(lines, resolved_profile)
    elif profile_name == "git-diff":
        distilled_lines = _distill_git_diff(lines, resolved_profile)
    else:
        distilled_lines = _distill_generic(lines, resolved_profile)

    # Error-preservation safety net: if exit_code != 0 and distilled lost error anchors, restore them.
    if exit_code != 0:
        distilled_set = set(distilled_lines)
        missing_errors: List[str] = []
        for idx, line in enumerate(lines):
            if _ERROR_ANCHOR_RE.search(line) and line not in distilled_set:
                lo = max(0, idx - 1)
                hi = min(len(lines), idx + 2)
                for k in range(lo, hi):
                    if lines[k] not in distilled_set:
                        missing_errors.append(lines[k])
                        distilled_set.add(lines[k])
        if missing_errors:
            distilled_lines.extend(missing_errors)

    if not distilled_lines:
        distilled_lines = lines[-min(10, len(lines)):]

    return "\n".join(distilled_lines) + "\n"


# --- Cryptographic Receipt Signing (pure stdlib HMAC-SHA256) ---------------------------------


def _load_or_create_hmac_key(key_dir: Path) -> bytes:
    key_path = key_dir / "receipt_hmac.key"
    if key_path.is_file():
        data = key_path.read_bytes()
        if data:
            return data
    raw = secrets.token_bytes(32)
    _write_secure_bytes(key_path, raw)
    return raw


def _canonical_receipt_bytes(receipt_fields: Dict[str, Any]) -> bytes:
    core = {
        "receipt_id": receipt_fields["receipt_id"],
        "command": receipt_fields["command"],
        "profile": receipt_fields["profile"],
        "exit_code": receipt_fields["exit_code"],
        "raw_bytes": receipt_fields["raw_bytes"],
        "distilled_bytes": receipt_fields["distilled_bytes"],
        "tokens_raw": receipt_fields["tokens_raw"],
        "tokens_distilled": receipt_fields["tokens_distilled"],
        "tokens_saved": receipt_fields["tokens_saved"],
        "raw_sha256": receipt_fields["raw_sha256"],
        "distilled_sha256": receipt_fields["distilled_sha256"],
    }
    return json.dumps(core, sort_keys=True, separators=(",", ":")).encode("utf-8")


def sign_receipt(receipt_fields: Dict[str, Any], *, key_dir: Path | None = None) -> Tuple[str, str]:
    """Return ``(algorithm, base64_signature)`` using stdlib HMAC-SHA256."""
    target_dir = key_dir or promptyq_home()
    payload = _canonical_receipt_bytes(receipt_fields)
    hkey = _load_or_create_hmac_key(target_dir)
    mac = hmac.new(hkey, payload, hashlib.sha256).digest()
    return "hmac-sha256", base64.b64encode(mac).decode("ascii")


def verify_receipt_signature(
    receipt_fields: Dict[str, Any],
    algorithm: str,
    signature_b64: str,
    *,
    key_dir: Path | None = None,
) -> bool:
    """Verify a locally signed Bucket-A receipt."""
    target_dir = key_dir or promptyq_home()
    payload = _canonical_receipt_bytes(receipt_fields)
    try:
        sig = base64.b64decode(signature_b64.encode("ascii"))
    except Exception:
        return False
    if algorithm == "hmac-sha256":
        hkey = _load_or_create_hmac_key(target_dir)
        expected = hmac.new(hkey, payload, hashlib.sha256).digest()
        return hmac.compare_digest(expected, sig)
    return False


# --- Local SQLite Spool (`~/.promptyq/spool.sqlite3`, mode 0600) ------------------------------

class SpoolDB:
    """Unified local SQLite spool for pq-run receipts, hook/tailer outbox, and usage stats."""

    def __init__(self, path: str | Path | None = None):
        self.path = Path(path).expanduser() if path is not None else default_spool_path()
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
                CREATE TABLE IF NOT EXISTS buffered_events (
                    id TEXT PRIMARY KEY,
                    payload TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS pq_run_receipts (
                    receipt_id TEXT PRIMARY KEY,
                    created_at TEXT NOT NULL,
                    project_id TEXT NOT NULL,
                    project_name TEXT NOT NULL,
                    command TEXT NOT NULL,
                    profile TEXT NOT NULL,
                    exit_code INTEGER NOT NULL,
                    raw_bytes INTEGER NOT NULL,
                    distilled_bytes INTEGER NOT NULL,
                    tokens_raw INTEGER NOT NULL,
                    tokens_distilled INTEGER NOT NULL,
                    tokens_saved INTEGER NOT NULL,
                    raw_sha256 TEXT NOT NULL,
                    distilled_sha256 TEXT NOT NULL,
                    raw_log_path TEXT NOT NULL,
                    duration_ms INTEGER NOT NULL DEFAULT 0,
                    signature_alg TEXT NOT NULL DEFAULT '',
                    signature TEXT NOT NULL DEFAULT ''
                );
                CREATE INDEX IF NOT EXISTS idx_pq_run_created ON pq_run_receipts(created_at);
                CREATE INDEX IF NOT EXISTS idx_pq_run_proj_created ON pq_run_receipts(project_id, created_at);
                CREATE TABLE IF NOT EXISTS usage_records (
                    id TEXT PRIMARY KEY,
                    created_at TEXT NOT NULL,
                    agent TEXT NOT NULL,
                    session_id TEXT NOT NULL,
                    project_id TEXT NOT NULL DEFAULT '',
                    model TEXT NOT NULL DEFAULT '',
                    input_tokens INTEGER NOT NULL DEFAULT 0,
                    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
                    output_tokens INTEGER NOT NULL DEFAULT 0,
                    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
                    tool_tokens INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_records(created_at);
                CREATE INDEX IF NOT EXISTS idx_usage_proj_created ON usage_records(project_id, created_at);
                CREATE TABLE IF NOT EXISTS session_counters (
                    session_id TEXT PRIMARY KEY,
                    turn_index INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS turn_snapshots (
                    session_id TEXT PRIMARY KEY,
                    tree TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS session_projects (
                    session_id TEXT PRIMARY KEY,
                    root_cwd TEXT NOT NULL,
                    project_json TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                """
            )

    def enqueue_event(self, event: Dict[str, Any]) -> bool:
        now_ms = int(time.time() * 1000)
        with self._connect() as conn:
            cur = conn.execute(
                "INSERT OR IGNORE INTO buffered_events(id, payload, created_at) VALUES (?, ?, ?)",
                (str(event["id"]), json.dumps(event, sort_keys=True), now_ms),
            )
        return cur.rowcount > 0

    def enqueue_events_batch(self, events: Sequence[Dict[str, Any]]) -> Tuple[int, int]:
        """Insert a batch of events in a single SQLite transaction.

        Returns ``(inserted_count, deduped_count)``. Uses ``PRAGMA synchronous=NORMAL``
        with WAL mode for >100x faster bulk transcript ingestion.
        """
        if not events:
            return 0, 0
        now_ms = int(time.time() * 1000)
        rows = [
            (str(ev["id"]), json.dumps(ev, sort_keys=True), now_ms)
            for ev in events
        ]
        with self._connect() as conn:
            conn.execute("PRAGMA synchronous=NORMAL")
            before = conn.total_changes
            conn.executemany(
                "INSERT OR IGNORE INTO buffered_events(id, payload, created_at) VALUES (?, ?, ?)",
                rows,
            )
            inserted = max(0, int(conn.total_changes - before))
        deduped = max(0, len(rows) - inserted)
        return inserted, deduped

    def clear_pending_events(self) -> int:
        """Delete all pending rows in ``buffered_events`` and return deleted count."""
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM buffered_events")
        return int(cur.rowcount) if cur.rowcount is not None and cur.rowcount >= 0 else 0

    def delete_events_for_project(self, project_id: str) -> int:
        """Delete pending rows in ``buffered_events`` matching ``project_id``."""
        pid = str(project_id or "").strip()
        if not pid:
            return 0
        with self._connect() as conn:
            rows = conn.execute("SELECT id, payload FROM buffered_events").fetchall()
            to_delete: List[str] = []
            for r in rows:
                try:
                    ev = json.loads(r["payload"])
                    pl = ev.get("payload") if isinstance(ev, dict) else None
                    if not isinstance(pl, dict):
                        continue
                    proj = pl.get("project") if isinstance(pl.get("project"), dict) else {}
                    ev_pid = str(proj.get("id") or pl.get("project_id") or "").strip()
                    if ev_pid == pid:
                        to_delete.append(str(r["id"]))
                except Exception:
                    continue
            if not to_delete:
                return 0
            deleted_total = 0
            for idx in range(0, len(to_delete), 500):
                batch = to_delete[idx : idx + 500]
                placeholders = ",".join("?" for _ in batch)
                cur = conn.execute(f"DELETE FROM buffered_events WHERE id IN ({placeholders})", batch)
                if cur.rowcount is not None and cur.rowcount > 0:
                    deleted_total += int(cur.rowcount)
        return deleted_total

    def fetch_events(self, limit: int = 100) -> List[Dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT id, payload FROM buffered_events ORDER BY created_at LIMIT ?", (limit,)
            ).fetchall()
        return [json.loads(row["payload"]) for row in rows]

    def delete_events(self, ids: Iterable[str]) -> int:
        id_list = [str(i) for i in ids]
        if not id_list:
            return 0
        placeholders = ",".join("?" for _ in id_list)
        with self._connect() as conn:
            cur = conn.execute(f"DELETE FROM buffered_events WHERE id IN ({placeholders})", id_list)
        return cur.rowcount

    def pending_event_count(self) -> int:
        with self._connect() as conn:
            row = conn.execute("SELECT COUNT(*) AS c FROM buffered_events").fetchone()
        return int(row["c"]) if row else 0

    def next_turn_index(self, session_id: str, increment: bool) -> int:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT turn_index FROM session_counters WHERE session_id = ?", (session_id,)
            ).fetchone()
            current = int(row["turn_index"]) if row else 0
            if increment:
                current += 1
                conn.execute(
                    "INSERT INTO session_counters(session_id, turn_index) VALUES (?, ?) "
                    "ON CONFLICT(session_id) DO UPDATE SET turn_index = excluded.turn_index",
                    (session_id, current),
                )
            return current

    def set_snapshot(self, session_id: str, tree: str) -> None:
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO turn_snapshots(session_id, tree) VALUES (?, ?) "
                "ON CONFLICT(session_id) DO UPDATE SET tree = excluded.tree",
                (session_id, tree),
            )

    def pop_snapshot(self, session_id: str) -> Optional[str]:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT tree FROM turn_snapshots WHERE session_id = ?", (session_id,)
            ).fetchone()
            conn.execute("DELETE FROM turn_snapshots WHERE session_id = ?", (session_id,))
        return str(row["tree"]) if row else None

    def get_session_project(self, session_id: str) -> Optional[Tuple[str, Dict[str, Any]]]:
        """Return ``(root_cwd, project_dict)`` pinned for ``session_id``, or None."""
        sid = str(session_id or "").strip()
        if not sid:
            return None
        with self._connect() as conn:
            row = conn.execute(
                "SELECT root_cwd, project_json FROM session_projects WHERE session_id = ?",
                (sid,),
            ).fetchone()
        if row is None:
            return None
        try:
            proj = json.loads(row["project_json"])
            if isinstance(proj, dict) and proj.get("id"):
                return str(row["root_cwd"] or ""), proj
        except Exception:
            return None
        return None

    def set_session_project(self, session_id: str, root_cwd: str, project: Dict[str, Any]) -> None:
        """Persist the root workspace cwd and project identity for ``session_id``."""
        sid = str(session_id or "").strip()
        rcwd = str(root_cwd or "").strip()
        if not sid or not rcwd or not isinstance(project, dict) or not project.get("id"):
            return
        now_ms = int(time.time() * 1000)
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO session_projects(session_id, root_cwd, project_json, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    root_cwd = excluded.root_cwd,
                    project_json = excluded.project_json,
                    updated_at = excluded.updated_at
                """,
                (sid, rcwd, json.dumps(project, sort_keys=True), now_ms),
            )

    def record_receipt(self, receipt: "BucketAReceipt") -> None:
        with self._connect() as conn:
            conn.execute(
                """
                INSERT OR REPLACE INTO pq_run_receipts(
                    receipt_id, created_at, project_id, project_name, command, profile,
                    exit_code, raw_bytes, distilled_bytes, tokens_raw, tokens_distilled,
                    tokens_saved, raw_sha256, distilled_sha256, raw_log_path, duration_ms,
                    signature_alg, signature
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    receipt.receipt_id,
                    receipt.created_at,
                    receipt.project_id,
                    receipt.project_name,
                    receipt.command,
                    receipt.profile,
                    receipt.exit_code,
                    receipt.raw_bytes,
                    receipt.distilled_bytes,
                    receipt.tokens_raw,
                    receipt.tokens_distilled,
                    receipt.tokens_saved,
                    receipt.raw_sha256,
                    receipt.distilled_sha256,
                    receipt.raw_log_path,
                    receipt.duration_ms,
                    receipt.signature_alg,
                    receipt.signature,
                ),
            )

    def record_usage(
        self,
        *,
        record_id: str,
        created_at: str,
        agent: str,
        session_id: str,
        project_id: str = "",
        model: str = "",
        input_tokens: int = 0,
        cache_read_tokens: int = 0,
        cache_creation_tokens: int = 0,
        output_tokens: int = 0,
        reasoning_tokens: int = 0,
        tool_tokens: int = 0,
    ) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO usage_records(
                    id, created_at, agent, session_id, project_id, model,
                    input_tokens, cache_read_tokens, cache_creation_tokens,
                    output_tokens, reasoning_tokens, tool_tokens
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    input_tokens = MAX(usage_records.input_tokens, excluded.input_tokens),
                    cache_read_tokens = MAX(usage_records.cache_read_tokens, excluded.cache_read_tokens),
                    cache_creation_tokens = MAX(usage_records.cache_creation_tokens, excluded.cache_creation_tokens),
                    output_tokens = MAX(usage_records.output_tokens, excluded.output_tokens),
                    reasoning_tokens = MAX(usage_records.reasoning_tokens, excluded.reasoning_tokens),
                    tool_tokens = MAX(usage_records.tool_tokens, excluded.tool_tokens)
                """,
                (
                    record_id,
                    created_at,
                    agent,
                    session_id,
                    project_id,
                    model,
                    int(input_tokens),
                    int(cache_read_tokens),
                    int(cache_creation_tokens),
                    int(output_tokens),
                    int(reasoning_tokens),
                    int(tool_tokens),
                ),
            )

    def receipt_summary(self, *, days: int = 7, project_id: str | None = None) -> Dict[str, Any]:
        cutoff = (datetime.now(timezone.utc) - timedelta(days=max(1, days))).isoformat()
        where = "created_at >= ?"
        params: List[Any] = [cutoff]
        if project_id:
            where += " AND project_id = ?"
            params.append(project_id)
        with self._connect() as conn:
            row = conn.execute(
                f"""
                SELECT
                    COUNT(*) AS runs,
                    COALESCE(SUM(raw_bytes), 0) AS raw_bytes,
                    COALESCE(SUM(distilled_bytes), 0) AS distilled_bytes,
                    COALESCE(SUM(tokens_raw), 0) AS tokens_raw,
                    COALESCE(SUM(tokens_distilled), 0) AS tokens_distilled,
                    COALESCE(SUM(tokens_saved), 0) AS tokens_saved
                FROM pq_run_receipts
                WHERE {where}
                """,
                params,
            ).fetchone()
        return {
            "runs": int(row["runs"]),
            "raw_bytes": int(row["raw_bytes"]),
            "distilled_bytes": int(row["distilled_bytes"]),
            "tokens_raw": int(row["tokens_raw"]),
            "tokens_distilled": int(row["tokens_distilled"]),
            "tokens_saved": int(row["tokens_saved"]),
        }

    def usage_summary(self, *, days: int = 7, project_id: str | None = None) -> Dict[str, Any]:
        cutoff = (datetime.now(timezone.utc) - timedelta(days=max(1, days))).isoformat()
        where = "created_at >= ?"
        params: List[Any] = [cutoff]
        if project_id:
            where += " AND project_id = ?"
            params.append(project_id)
        with self._connect() as conn:
            row = conn.execute(
                f"""
                SELECT
                    COUNT(*) AS turns,
                    COUNT(DISTINCT session_id) AS sessions,
                    COALESCE(SUM(input_tokens), 0) AS input_tokens,
                    COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                    COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
                    COALESCE(SUM(output_tokens), 0) AS output_tokens,
                    COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
                    COALESCE(SUM(tool_tokens), 0) AS tool_tokens
                FROM usage_records
                WHERE {where}
                """,
                params,
            ).fetchone()
        inp = int(row["input_tokens"])
        cread = int(row["cache_read_tokens"])
        ccreate = int(row["cache_creation_tokens"])
        out_t = int(row["output_tokens"])
        reason = int(row["reasoning_tokens"])
        tool_t = int(row["tool_tokens"])
        total = inp + cread + ccreate + out_t + reason + tool_t
        denom = inp + cread + ccreate
        cache_hit_pct = round((cread / denom) * 100.0, 1) if denom > 0 else 0.0
        return {
            "turns": int(row["turns"]),
            "sessions": int(row["sessions"]),
            "input_tokens": inp,
            "cache_read_tokens": cread,
            "cache_creation_tokens": ccreate,
            "output_tokens": out_t,
            "reasoning_tokens": reason,
            "tool_tokens": tool_t,
            "total_tokens": total,
            "cache_hit_pct": cache_hit_pct,
        }

    def record_usage_batch(self, records: Sequence[Dict[str, Any]]) -> int:
        """Upsert multiple token usage records in a single SQLite transaction."""
        if not records:
            return 0
        rows = [
            (
                str(r["record_id"]),
                str(r["created_at"]),
                str(r["agent"]),
                str(r["session_id"]),
                str(r.get("project_id") or ""),
                str(r.get("model") or ""),
                int(r.get("input_tokens") or 0),
                int(r.get("cache_read_tokens") or 0),
                int(r.get("cache_creation_tokens") or 0),
                int(r.get("output_tokens") or 0),
                int(r.get("reasoning_tokens") or 0),
                int(r.get("tool_tokens") or 0),
            )
            for r in records
        ]
        with self._connect() as conn:
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.executemany(
                """
                INSERT INTO usage_records(
                    id, created_at, agent, session_id, project_id, model,
                    input_tokens, cache_read_tokens, cache_creation_tokens,
                    output_tokens, reasoning_tokens, tool_tokens
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    input_tokens = MAX(usage_records.input_tokens, excluded.input_tokens),
                    cache_read_tokens = MAX(usage_records.cache_read_tokens, excluded.cache_read_tokens),
                    cache_creation_tokens = MAX(usage_records.cache_creation_tokens, excluded.cache_creation_tokens),
                    output_tokens = MAX(usage_records.output_tokens, excluded.output_tokens),
                    reasoning_tokens = MAX(usage_records.reasoning_tokens, excluded.reasoning_tokens),
                    tool_tokens = MAX(usage_records.tool_tokens, excluded.tool_tokens)
                """,
                rows,
            )
        return len(rows)

    def recent_project_summary(
        self,
        project_id: str,
        days: int = 7,
        *,
        breaker_db: Optional[Any] = None,
    ) -> Dict[str, Any]:
        """Ultra-fast (<10ms) local summary strictly for ``project_id``.

        Used by ``pq statusline`` and ``pq hud`` — reads local SQLite only, never touches HTTP.
        """
        cutoff = (datetime.now(timezone.utc) - timedelta(days=max(1, int(days)))).isoformat()
        with self._connect() as conn:
            u_row = conn.execute(
                """
                SELECT
                    COUNT(*) AS turns,
                    COUNT(DISTINCT session_id) AS sessions,
                    COALESCE(SUM(input_tokens), 0) AS input_tokens,
                    COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                    COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
                    COALESCE(SUM(output_tokens), 0) AS output_tokens,
                    COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
                    COALESCE(SUM(tool_tokens), 0) AS tool_tokens,
                    MAX(created_at) AS last_usage_at
                FROM usage_records
                WHERE project_id = ? AND created_at >= ?
                """,
                (project_id, cutoff),
            ).fetchone()

            latest_row = conn.execute(
                """
                SELECT agent, model, input_tokens, cache_read_tokens, cache_creation_tokens, created_at
                FROM usage_records
                WHERE project_id = ? AND created_at >= ?
                ORDER BY created_at DESC
                LIMIT 1
                """,
                (project_id, cutoff),
            ).fetchone()

            r_row = conn.execute(
                """
                SELECT
                    COUNT(*) AS runs,
                    COALESCE(SUM(raw_bytes), 0) AS raw_bytes,
                    COALESCE(SUM(distilled_bytes), 0) AS distilled_bytes,
                    COALESCE(SUM(tokens_raw), 0) AS tokens_raw,
                    COALESCE(SUM(tokens_distilled), 0) AS tokens_distilled,
                    COALESCE(SUM(tokens_saved), 0) AS tokens_saved,
                    MAX(created_at) AS last_receipt_at
                FROM pq_run_receipts
                WHERE project_id = ? AND created_at >= ?
                """,
                (project_id, cutoff),
            ).fetchone()

            p_row = conn.execute("SELECT COUNT(*) AS c FROM buffered_events").fetchone()

        inp = int(u_row["input_tokens"])
        cread = int(u_row["cache_read_tokens"])
        ccreate = int(u_row["cache_creation_tokens"])
        out_t = int(u_row["output_tokens"])
        reason = int(u_row["reasoning_tokens"])
        tool_t = int(u_row["tool_tokens"])
        total_tokens = inp + cread + ccreate + out_t + reason + tool_t
        denom = inp + cread + ccreate
        cache_hit_pct = round((cread / denom) * 100.0, 1) if denom > 0 else 0.0

        latest_model = str(latest_row["model"] or "") if latest_row else ""
        latest_agent = str(latest_row["agent"] or "") if latest_row else ""
        latest_ctx_tokens = (
            int(latest_row["input_tokens"])
            + int(latest_row["cache_read_tokens"])
            + int(latest_row["cache_creation_tokens"])
            if latest_row
            else 0
        )
        mlow = latest_model.lower()
        if "gemini" in mlow or "1m" in mlow:
            ctx_window = 1_000_000
        elif "gpt-5" in mlow or "codex" in mlow:
            ctx_window = 272_000
        else:
            ctx_window = 200_000
        context_pct = min(100, int(round((latest_ctx_tokens / float(ctx_window)) * 100.0))) if latest_ctx_tokens > 0 else 0

        pq_runs = int(r_row["runs"])
        pq_raw = int(r_row["tokens_raw"])
        pq_dist = int(r_row["tokens_distilled"])
        pq_saved = int(r_row["tokens_saved"])
        pq_red_pct = round((pq_saved / float(pq_raw)) * 100.0, 1) if pq_raw > 0 else 0.0

        breaker_summary: Dict[str, Any] = {
            "by_type": {
                "ast_cycle": 0,
                "spin_lock": 0,
                "hard_policy": 0,
                "secret_leak": 0,
                "suppression_laundering": 0,
            },
            "total_triggers": 0,
            "tokens_estimated_saved": 0,
        }
        if breaker_db is not None:
            try:
                breaker_summary = breaker_db.summary(days=days, project_id=project_id)
            except Exception:
                pass

        by_type = breaker_summary.get("by_type") or {}
        loops_prevented = int(by_type.get("spin_lock", 0)) + int(by_type.get("ast_cycle", 0))
        blocks_count = int(by_type.get("hard_policy", 0)) + int(by_type.get("secret_leak", 0))
        breaker_saved = int(breaker_summary.get("tokens_estimated_saved", 0))
        tokens_saved_total = pq_saved + breaker_saved

        baseline = total_tokens if total_tokens > 0 else pq_dist
        if baseline > 0 and tokens_saved_total > 0:
            quota_mult = round(min(10.0, max(1.0, (baseline + tokens_saved_total) / float(baseline))), 2)
        else:
            quota_mult = 1.0

        last_candidates = [t for t in (u_row["last_usage_at"], r_row["last_receipt_at"]) if t]
        last_activity_at = max(last_candidates) if last_candidates else None

        return {
            "project_id": project_id,
            "window_days": int(days),
            "tokens": {
                "turns": int(u_row["turns"]),
                "sessions": int(u_row["sessions"]),
                "input_tokens": inp,
                "cache_read_tokens": cread,
                "cache_creation_tokens": ccreate,
                "output_tokens": out_t,
                "reasoning_tokens": reason,
                "tool_tokens": tool_t,
                "total_tokens": total_tokens,
                "cache_hit_pct": cache_hit_pct,
            },
            "context": {
                "latest_model": latest_model,
                "latest_agent": latest_agent,
                "latest_context_tokens": latest_ctx_tokens,
                "context_window": ctx_window,
                "context_pct": context_pct,
            },
            "receipts": {
                "runs": pq_runs,
                "raw_bytes": int(r_row["raw_bytes"]),
                "distilled_bytes": int(r_row["distilled_bytes"]),
                "tokens_raw": pq_raw,
                "tokens_distilled": pq_dist,
                "tokens_saved": pq_saved,
                "reduction_pct": pq_red_pct,
            },
            "breakers": {
                **breaker_summary,
                "loops_prevented": loops_prevented,
                "blocks_count": blocks_count,
            },
            "tokens_saved_total": tokens_saved_total,
            "quota_multiplier": quota_mult,
            "pending_events": int(p_row["c"]) if p_row else 0,
            "last_activity_at": last_activity_at,
        }


@dataclass
class BucketAReceipt:
    receipt_id: str
    created_at: str
    project_id: str
    project_name: str
    command: str
    profile: str
    exit_code: int
    raw_bytes: int
    distilled_bytes: int
    tokens_raw: int
    tokens_distilled: int
    tokens_saved: int
    raw_sha256: str
    distilled_sha256: str
    raw_log_path: str
    duration_ms: int = 0
    signature_alg: str = ""
    signature: str = ""
    distilled_output: str = field(default="", repr=False)

    @property
    def reduction_pct(self) -> int:
        if self.tokens_raw <= 0:
            return 0
        return int(round((self.tokens_saved / self.tokens_raw) * 100.0))

    def to_dict(self, *, include_output: bool = False) -> Dict[str, Any]:
        data: Dict[str, Any] = {
            "receipt_id": self.receipt_id,
            "bucket": "A",
            "created_at": self.created_at,
            "project": {"id": self.project_id, "name": self.project_name},
            "command": self.command,
            "profile": self.profile,
            "exit_code": self.exit_code,
            "raw_bytes": self.raw_bytes,
            "distilled_bytes": self.distilled_bytes,
            "tokens_raw": self.tokens_raw,
            "tokens_distilled": self.tokens_distilled,
            "tokens_saved": self.tokens_saved,
            "reduction_pct": self.reduction_pct,
            "raw_sha256": self.raw_sha256,
            "distilled_sha256": self.distilled_sha256,
            "raw_log_path": self.raw_log_path,
            "duration_ms": self.duration_ms,
            "signature_alg": self.signature_alg,
            "signature": self.signature,
        }
        if include_output:
            data["distilled_output"] = self.distilled_output
        return data

    def to_event(self, *, session_id: str | None = None, user_id: str | None = None) -> Dict[str, Any]:
        sid = session_id or os.environ.get("PQ_SESSION_ID") or os.environ.get("CLAUDE_SESSION_ID") or f"pq-run-{self.project_id}"
        uid = user_id or os.environ.get("PROMPTYQ_USER_ID") or os.environ.get("PROMPTIQ_USER_ID") or os.environ.get("USER", "local-user")
        ev_payload = self.to_dict(include_output=False)
        # Never upload raw shell arguments or local filesystem log paths to the remote server.
        from .pq_hooks import safe_command_label

        ev_payload["command"] = safe_command_label(self.command)
        ev_payload.pop("raw_log_path", None)
        return {
            "id": f"pqrun:{self.receipt_id}",
            "session_id": sid,
            "user_id": uid,
            "turn_index": 0,
            "event_type": "pq_run_distilled",
            "timestamp": self.created_at,
            "payload": ev_payload,
        }


def run_command_distilled(
    command: Sequence[str],
    *,
    profile: str = "auto",
    project_dir: str | Path | None = None,
    spool_path: str | Path | None = None,
    raw_log_dir: str | Path | None = None,
    persist_spool: bool = True,
    env: Optional[Dict[str, str]] = None,
) -> BucketAReceipt:
    """Execute ``command``, preserve untouched raw log, distill output, and emit Bucket-A receipt."""
    if not command:
        raise ValueError("command must not be empty")
    cwd = str(Path(project_dir).resolve()) if project_dir else os.getcwd()
    started = time.monotonic()
    try:
        proc = subprocess.run(
            list(command),
            cwd=cwd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env=env,
            check=False,
        )
        raw_bytes_data = proc.stdout or b""
        exit_code = int(proc.returncode)
    except FileNotFoundError:
        msg = f"pq-run: command not found: {command[0]}\n"
        raw_bytes_data = msg.encode("utf-8")
        exit_code = 127
    except PermissionError:
        msg = f"pq-run: permission denied: {command[0]}\n"
        raw_bytes_data = msg.encode("utf-8")
        exit_code = 126

    duration_ms = int((time.monotonic() - started) * 1000)
    raw_text = raw_bytes_data.decode("utf-8", errors="replace")
    resolved_profile = detect_profile(command, raw_text) if profile == "auto" else profile
    if resolved_profile not in SUPPORTED_PROFILES:
        resolved_profile = "generic"

    receipt_id = uuid.uuid4().hex[:16]
    log_dir = Path(raw_log_dir).expanduser() if raw_log_dir else default_raw_log_dir()
    log_path = log_dir / f"{receipt_id}.log"
    _write_secure_bytes(log_path, raw_bytes_data)

    distilled_body = distill_output(
        raw_text,
        profile_name=resolved_profile,
        exit_code=exit_code,
        project_dir=cwd,
    )
    tokens_raw = estimate_tokens(raw_text)
    tokens_distilled_body = estimate_tokens(distilled_body)
    tokens_saved = max(0, tokens_raw - tokens_distilled_body)
    pct = int(round((tokens_saved / tokens_raw) * 100.0)) if tokens_raw > 0 else 0

    footer = f"[pq-run: distilled {tokens_raw} -> {tokens_distilled_body} tokens (-{pct}%) | full raw log: {log_path}]\n"
    final_output = (distilled_body.rstrip("\n") + "\n" + footer) if distilled_body.strip() else footer

    final_bytes = final_output.encode("utf-8")
    raw_sha256 = hashlib.sha256(raw_bytes_data).hexdigest()
    distilled_sha256 = hashlib.sha256(final_bytes).hexdigest()

    proj = project_identity(cwd)
    created_at = datetime.now(timezone.utc).isoformat()
    cmd_str = " ".join(command)

    receipt_core = {
        "receipt_id": receipt_id,
        "command": cmd_str,
        "profile": resolved_profile,
        "exit_code": exit_code,
        "raw_bytes": len(raw_bytes_data),
        "distilled_bytes": len(final_bytes),
        "tokens_raw": tokens_raw,
        "tokens_distilled": tokens_distilled_body,
        "tokens_saved": tokens_saved,
        "raw_sha256": raw_sha256,
        "distilled_sha256": distilled_sha256,
    }
    sig_alg, sig_b64 = sign_receipt(receipt_core)

    receipt = BucketAReceipt(
        receipt_id=receipt_id,
        created_at=created_at,
        project_id=proj["id"],
        project_name=proj["name"],
        command=cmd_str,
        profile=resolved_profile,
        exit_code=exit_code,
        raw_bytes=len(raw_bytes_data),
        distilled_bytes=len(final_bytes),
        tokens_raw=tokens_raw,
        tokens_distilled=tokens_distilled_body,
        tokens_saved=tokens_saved,
        raw_sha256=raw_sha256,
        distilled_sha256=distilled_sha256,
        raw_log_path=str(log_path),
        duration_ms=duration_ms,
        signature_alg=sig_alg,
        signature=sig_b64,
        distilled_output=final_output,
    )

    if persist_spool:
        try:
            spool = SpoolDB(spool_path)
            spool.record_receipt(receipt)
            spool.enqueue_event(receipt.to_event())
        except Exception:
            # Never interfere with command output or exit code if spool is read-only/unavailable.
            pass

    return receipt


def _usage_text() -> str:
    profiles = "|".join(SUPPORTED_PROFILES)
    return (
        "usage: pq-run [--profile {" + profiles + "}] [--project-dir DIR] [--json] [--no-spool] [--] <command...>\n\n"
        "Cache-safe, error-preserving output distiller with Bucket-A byte-verified receipts.\n"
        "Examples:\n"
        "  pq-run -- pytest -q\n"
        "  pq-run --profile cargo -- cargo test\n"
        "  pq-run vitest run\n"
    )


def _parse_argv(argv: Sequence[str]) -> Tuple[Dict[str, Any], List[str]]:
    opts: Dict[str, Any] = {
        "profile": "auto",
        "project_dir": None,
        "json": False,
        "spool": None,
        "raw_log_dir": None,
        "no_spool": False,
        "help": False,
    }
    args = list(argv)
    i = 0
    while i < len(args):
        tok = args[i]
        if tok == "--":
            return opts, args[i + 1:]
        if tok in {"-h", "--help"}:
            opts["help"] = True
            return opts, []
        if tok == "--json":
            opts["json"] = True
            i += 1
        elif tok == "--no-spool":
            opts["no_spool"] = True
            i += 1
        elif tok == "--profile" and i + 1 < len(args):
            opts["profile"] = args[i + 1]
            i += 2
        elif tok.startswith("--profile="):
            opts["profile"] = tok.split("=", 1)[1]
            i += 1
        elif tok == "--project-dir" and i + 1 < len(args):
            opts["project_dir"] = args[i + 1]
            i += 2
        elif tok.startswith("--project-dir="):
            opts["project_dir"] = tok.split("=", 1)[1]
            i += 1
        elif tok == "--spool" and i + 1 < len(args):
            opts["spool"] = args[i + 1]
            i += 2
        elif tok.startswith("--spool="):
            opts["spool"] = tok.split("=", 1)[1]
            i += 1
        elif tok == "--raw-log-dir" and i + 1 < len(args):
            opts["raw_log_dir"] = args[i + 1]
            i += 2
        elif tok.startswith("--raw-log-dir="):
            opts["raw_log_dir"] = tok.split("=", 1)[1]
            i += 1
        elif tok.startswith("-"):
            raise ValueError(f"unknown pq-run option: {tok}")
        else:
            return opts, args[i:]
    return opts, []


def main(argv: Sequence[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    try:
        opts, command = _parse_argv(raw_argv)
    except ValueError as exc:
        print(f"error: {exc}\n{_usage_text()}", file=sys.stderr)
        return 2

    if opts["help"] or not command:
        stream = sys.stdout if opts["help"] else sys.stderr
        print(_usage_text(), file=stream)
        return 0 if opts["help"] else 2

    if opts["profile"] not in SUPPORTED_PROFILES:
        print(
            f"error: unsupported profile '{opts['profile']}' (choose from {', '.join(SUPPORTED_PROFILES)})",
            file=sys.stderr,
        )
        return 2

    receipt = run_command_distilled(
        command,
        profile=opts["profile"],
        project_dir=opts["project_dir"],
        spool_path=opts["spool"],
        raw_log_dir=opts["raw_log_dir"],
        persist_spool=not opts["no_spool"],
    )
    if opts["json"]:
        print(json.dumps(receipt.to_dict(include_output=True), indent=2, sort_keys=True))
    else:
        sys.stdout.write(receipt.distilled_output)
        sys.stdout.flush()
    return receipt.exit_code


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
