"""Project identity and side-effect-free working-tree snapshots via git.

Snapshots use a throwaway index (GIT_INDEX_FILE) + ``git write-tree``, so the user's
staging area, branches and working tree are never modified; untracked (non-ignored)
files are included. Only blob/tree objects are written to .git/objects (gc'd normally).
"""
from __future__ import annotations

import hashlib
import os
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

GIT_TIMEOUT_S = 4.0
MAX_PATCH_BYTES = 120_000
PATCH_EXCLUDES = [
    ":(exclude)package-lock.json", ":(exclude)yarn.lock", ":(exclude)pnpm-lock.yaml", ":(exclude)poetry.lock",
    ":(exclude)Cargo.lock", ":(exclude)go.sum", ":(exclude)uv.lock", ":(exclude)*.min.js", ":(exclude)*.map",
]


def _git(cwd: str, *args: str, env: Optional[Dict[str, str]] = None) -> Optional[str]:
    try:
        result = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, timeout=GIT_TIMEOUT_S,
                                env={**os.environ, **(env or {})}, check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    return result.stdout if result.returncode == 0 else None


def normalize_remote(url: str) -> str:
    url = url.strip()
    url = re.sub(r"^[a-z+]+://", "", url)
    url = re.sub(r"^[^@/]+@", "", url)
    url = url.replace(":", "/", 1) if re.match(r"^[^/]+:[^/]", url) else url
    url = re.sub(r"\.git$", "", url.rstrip("/"))
    host, _, path = url.partition("/")
    return f"{host.lower()}/{path}"


def _scope(cwd: str) -> Tuple[Optional[str], str, Optional[str]]:
    """(repo root, origin remote, folder prefix). The prefix is set when the opened folder stands alone inside an
    unrelated enclosing repo (a git repo in the home directory, or any enclosing repo without a remote): then the
    folder is the project and snapshots/diffs cover only it. Mirrors GitWorkspace.scope() in vscode-extension/src/git.ts."""
    root = (_git(cwd, "rev-parse", "--show-toplevel") or "").strip()
    if not root:
        return None, "", None
    remote = (_git(root, "config", "--get", "remote.origin.url") or "").strip()
    folder, top = Path(cwd).resolve(), Path(root).resolve()
    if folder != top and (top == Path.home().resolve() or not remote):
        return root, "", folder.relative_to(top).as_posix()
    return root, remote, None


def project_identity(cwd: str) -> Dict[str, str]:
    root, remote, prefix = _scope(cwd)
    if remote:
        key = normalize_remote(remote)
        name = key.rsplit("/", 1)[-1]
    else:
        key = str(Path(cwd if prefix or not root else root).resolve())
        name = Path(key).name or key
    return {"id": hashlib.sha256(key.encode()).hexdigest()[:16], "name": name}


def snapshot_tree(cwd: str) -> Optional[str]:
    root, _, prefix = _scope(cwd)
    if not root:
        return None
    with tempfile.TemporaryDirectory(prefix="promptiq-") as tmp:
        env = {"GIT_INDEX_FILE": os.path.join(tmp, "index")}
        if _git(root, "rev-parse", "--verify", "-q", "HEAD") is not None:
            _git(root, "read-tree", "HEAD", env=env)
        if _git(root, "add", "-A", "--", prefix or ".", env=env) is None:
            return None
        tree = _git(root, "write-tree", env=env)
    return tree.strip() if tree else None


def _hunk_hashes_from_patch(patch: str) -> Dict[str, List[str]]:
    """Compute one-way per-file SHA-256 hunk hashes from a unified diff (zero source code retained)."""
    if not patch:
        return {}
    out: Dict[str, List[str]] = {}
    cur_file = ""
    cur_hunk: List[str] = []

    def _flush() -> None:
        if cur_file and cur_hunk:
            h = hashlib.sha256("\n".join(cur_hunk).encode("utf-8", errors="ignore")).hexdigest()[:24]
            out.setdefault(cur_file, []).append(h)

    for line in patch.splitlines():
        if line.startswith("+++ "):
            _flush()
            cur_hunk = []
            path = line[4:].strip()
            if path.startswith("b/"):
                path = path[2:]
            cur_file = "" if path == "/dev/null" else path
        elif line.startswith("@@ "):
            _flush()
            cur_hunk = []
        elif cur_file and (line.startswith("+") or line.startswith("-")) and not line.startswith(("+++", "---")):
            cur_hunk.append(line)
    _flush()
    return {k: v[:50] for k, v in list(out.items())[:100]}


def diff_payload(cwd: str, base: str, head: str, max_patch_bytes: int = MAX_PATCH_BYTES, include_patch: bool = False) -> Optional[Dict[str, Any]]:
    root, _, prefix = _scope(cwd)
    if not root or base == head:
        return None
    scope = [f"--relative={prefix}"] if prefix else []
    numstat = _git(root, "diff", "--numstat", "--no-renames", *scope, base, head) or ""
    statuses = _git(root, "diff", "--name-status", "--no-renames", *scope, base, head) or ""
    status_map = {"A": "added", "D": "deleted", "M": "modified"}
    status_by_path = {}
    for line in statuses.splitlines():
        parts = line.split("\t")
        if len(parts) >= 2:
            status_by_path[parts[-1]] = status_map.get(parts[0][:1], "modified")
    files: List[Dict[str, Any]] = []
    for line in numstat.splitlines():
        parts = line.split("\t")
        if len(parts) == 3:
            added, removed, path = parts
            files.append({"path": path, "added": int(added) if added.isdigit() else 0, "removed": int(removed) if removed.isdigit() else 0,
                          "status": status_by_path.get(path, "modified"), "binary": added == "-"})
    if not files:
        return None
    payload: Dict[str, Any] = {"base": base, "head": head, "files": files, "truncated": False}
    raw_patch = _git(root, "diff", "-U1", "--no-color", "--no-ext-diff", "--no-renames", *scope, base, head, "--", ".", *PATCH_EXCLUDES) or ""
    hunk_hashes = _hunk_hashes_from_patch(raw_patch)
    if hunk_hashes:
        payload["hunk_hashes"] = hunk_hashes
    if include_patch:
        patch = raw_patch
        if len(patch.encode()) > max_patch_bytes:
            patch = patch.encode()[:max_patch_bytes].decode(errors="ignore")
            patch = patch[: patch.rfind("\n") + 1]
            payload["truncated"] = True
        payload["patch"] = patch
    return payload
