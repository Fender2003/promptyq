"""Per-project opt-in registry (`~/.promptyq/projects.json`, mode 0600).

Design invariants:
- Default-safe privacy & focus: once initialized with ``opt_in_only: true``, hooks and
  transcript tailers ONLY emit telemetry for explicitly opted-in projects.
- Backward-compatible with unit tests: when ``projects.json`` does not exist yet (or was
  auto-created solely to record active workspace metadata before ``pq init``),
  ``is_project_enabled`` allows tracking unless explicitly disabled or opted into
  ``opt_in_only`` mode.
- Always records lightweight ``active_project_id`` + ``last_seen_at`` + ``last_agent``
  metadata via ``touch_project_activity`` so the Mini Sidebar / Terminal HUD knows which
  repository you switched into and can offer a 1-click "Activate This Project?" action.
- All writes are atomic (temp file + ``os.replace``) with strict ``0600`` permissions.
"""
from __future__ import annotations

import json
import os
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from .git_snapshot import project_identity
from .pq_run import promptyq_home


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def projects_registry_path(home_dir: str | Path | None = None) -> Path:
    """Return the path to ``projects.json`` (mode 0600)."""
    if home_dir is not None:
        base = Path(home_dir).expanduser()
        if base.name == ".promptyq":
            return base / "projects.json"
        return base / ".promptyq" / "projects.json"
    configured = os.environ.get("PROMPTYQ_PROJECTS_PATH") or os.environ.get("PQ_PROJECTS_PATH")
    if configured:
        return Path(configured).expanduser()
    return promptyq_home() / "projects.json"


def registry_exists(home_dir: str | Path | None = None) -> bool:
    """Return True if ``projects.json`` currently exists on disk."""
    return projects_registry_path(home_dir).is_file()


def _default_registry(*, opt_in_only: bool = True) -> Dict[str, Any]:
    return {
        "opt_in_only": bool(opt_in_only),
        "active_project_id": None,
        "projects": {},
    }


def _normalize_registry(raw: Any) -> Dict[str, Any]:
    if not isinstance(raw, dict):
        return _default_registry(opt_in_only=True)
    opt_in = raw.get("opt_in_only")
    opt_in_bool = True if opt_in is None else bool(opt_in)
    active_raw = raw.get("active_project_id")
    active_id = str(active_raw) if isinstance(active_raw, str) and active_raw.strip() else None

    raw_projects = raw.get("projects")
    projects: Dict[str, Dict[str, Any]] = {}
    if isinstance(raw_projects, dict):
        for pid, entry in raw_projects.items():
            if not isinstance(entry, dict):
                continue
            key = str(entry.get("id") or pid).strip()
            if not key:
                continue
            cleaned: Dict[str, Any] = {
                "id": key,
                "name": str(entry.get("name") or key),
                "path": str(entry.get("path") or ""),
                "enabled": bool(entry.get("enabled", False)),
                "enabled_at": entry.get("enabled_at"),
                "last_seen_at": entry.get("last_seen_at"),
                "last_agent": str(entry.get("last_agent") or ""),
                "import_history": bool(entry.get("import_history", False)),
            }
            if "disabled_at" in entry and entry["disabled_at"]:
                cleaned["disabled_at"] = entry["disabled_at"]
            if "detected_only" in entry:
                cleaned["detected_only"] = bool(entry["detected_only"])
            projects[key] = cleaned

    out: Dict[str, Any] = {
        "opt_in_only": opt_in_bool,
        "active_project_id": active_id,
        "projects": projects,
    }
    if "initialized" in raw:
        out["initialized"] = bool(raw["initialized"])
    active_sid = raw.get("active_session_id")
    if isinstance(active_sid, str) and active_sid.strip():
        out["active_session_id"] = active_sid.strip()
    active_ag = raw.get("active_agent")
    if isinstance(active_ag, str) and active_ag.strip():
        out["active_agent"] = active_ag.strip()
    raw_eval_sessions = raw.get("evaluated_sessions")
    if isinstance(raw_eval_sessions, dict):
        eval_clean: Dict[str, Dict[str, Any]] = {}
        for sid, sdata in raw_eval_sessions.items():
            if not isinstance(sid, str) or not sid.strip() or not isinstance(sdata, dict):
                continue
            eval_clean[sid.strip()] = {
                "session_id": str(sdata.get("session_id") or sid).strip(),
                "agent": str(sdata.get("agent") or ""),
                "project_id": str(sdata.get("project_id") or ""),
                "project_name": str(sdata.get("project_name") or ""),
                "title": str(sdata.get("title") or ""),
                "evaluated_at": str(sdata.get("evaluated_at") or ""),
            }
        if eval_clean:
            out["evaluated_sessions"] = eval_clean
    return out


def load_projects_registry(home_dir: str | Path | None = None) -> Dict[str, Any]:
    """Load ``~/.promptyq/projects.json`` (returns clean defaults if missing or unreadable)."""
    path = projects_registry_path(home_dir)
    if not path.is_file():
        return _default_registry(opt_in_only=True)
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
        return _normalize_registry(parsed)
    except Exception:
        return _default_registry(opt_in_only=True)


def save_projects_registry(data: Dict[str, Any], home_dir: str | Path | None = None) -> Path:
    """Atomically write ``projects.json`` with strict ``0600`` permissions."""
    target = projects_registry_path(home_dir)
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(target.parent, 0o700)
    except OSError:
        pass

    normalized = _normalize_registry(data)
    payload = (json.dumps(normalized, indent=2, sort_keys=True) + "\n").encode("utf-8")

    tmp_name = f".projects.{os.getpid()}.{secrets.token_hex(6)}.tmp"
    tmp_path = target.parent / tmp_name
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


def ensure_projects_registry(
    *,
    opt_in_only: bool = True,
    force_opt_in: Optional[bool] = None,
    home_dir: str | Path | None = None,
) -> Dict[str, Any]:
    """Ensure ``projects.json`` exists on disk (used by ``pq init``)."""
    path = projects_registry_path(home_dir)
    if not path.is_file():
        reg = _default_registry(opt_in_only=opt_in_only)
        reg["initialized"] = True
        save_projects_registry(reg, home_dir=home_dir)
        return reg

    reg = load_projects_registry(home_dir)
    changed = False
    if force_opt_in is not None and reg.get("opt_in_only") != bool(force_opt_in):
        reg["opt_in_only"] = bool(force_opt_in)
        changed = True
    elif not reg.get("initialized", True):
        # Registry was previously auto-created by touch_project_activity before `pq init`.
        reg["opt_in_only"] = bool(opt_in_only)
        reg["initialized"] = True
        changed = True
    if not reg.get("initialized"):
        reg["initialized"] = True
        changed = True
    if changed:
        save_projects_registry(reg, home_dir=home_dir)
    return reg


def _find_marker_decision(cwd: str | Path | None) -> Optional[bool]:
    """Inspect ``.promptyq/disabled`` and ``.promptyq/enabled`` markers up to git root."""
    if not cwd:
        return None
    try:
        cur = Path(cwd).expanduser().resolve()
    except OSError:
        return None
    if cur.is_file():
        cur = cur.parent
    for candidate in (cur, *cur.parents):
        pq_dir = candidate / ".promptyq"
        if (pq_dir / "disabled").exists():
            return False
        enabled_marker = pq_dir / "enabled"
        if enabled_marker.is_file():
            try:
                raw = enabled_marker.read_text(encoding="utf-8", errors="replace").strip()
            except OSError:
                return True
            if raw:
                low = raw.lower()
                if low in {"0", "false"}:
                    return False
                try:
                    parsed = json.loads(raw)
                except json.JSONDecodeError:
                    parsed = None
                if isinstance(parsed, dict) and parsed.get("enabled") is False:
                    return False
            return True
        if enabled_marker.exists():
            return True
        if (candidate / ".git").exists():
            break
    return None


def enable_project(
    project_dir: str | Path,
    *,
    import_history: bool = False,
    home_dir: str | Path | None = None,
    write_marker: bool = False,
) -> Dict[str, Any]:
    """Opt a project into PromptyQ tracking and mark it as active.

    When ``import_history`` is False (default), callers such as ``pq enable`` should
    bookmark existing transcript files for this project to EOF so old history is not
    imported unless the user explicitly opts in.
    """
    root = Path(project_dir).expanduser().resolve()
    proj = project_identity(str(root))
    pid = proj["id"]
    name = proj["name"]

    reg = load_projects_registry(home_dir)
    if not registry_exists(home_dir) or not reg.get("initialized", True):
        reg["opt_in_only"] = True
        reg["initialized"] = True

    projects = reg.setdefault("projects", {})
    existing = projects.get(pid) if isinstance(projects.get(pid), dict) else {}
    inherited_last_agent = str(existing.get("last_agent") or "")
    stale_pids: List[str] = []
    for other_pid, other_entry in list(projects.items()):
        if other_pid == pid or not isinstance(other_entry, dict):
            continue
        other_raw_path = str(other_entry.get("path") or "").strip()
        if not other_raw_path:
            continue
        try:
            other_resolved = Path(other_raw_path).expanduser().resolve()
        except (OSError, RuntimeError, ValueError):
            continue
        if other_resolved == root:
            stale_pids.append(other_pid)
            if not inherited_last_agent and other_entry.get("last_agent"):
                inherited_last_agent = str(other_entry.get("last_agent") or "")
    for stale_pid in stale_pids:
        projects.pop(stale_pid, None)

    now = _iso_now()

    entry: Dict[str, Any] = {
        "id": pid,
        "name": name,
        "path": str(root),
        "enabled": True,
        "enabled_at": now,
        "last_seen_at": now,
        "last_agent": inherited_last_agent,
        "import_history": bool(import_history),
        "detected_only": False,
    }
    projects[pid] = entry
    reg["active_project_id"] = pid
    save_projects_registry(reg, home_dir=home_dir)

    # Clear any stale `.promptyq/disabled` marker in this repo so enable always takes effect.
    disabled_marker = root / ".promptyq" / "disabled"
    if disabled_marker.exists():
        try:
            disabled_marker.unlink()
        except OSError:
            pass

    if write_marker:
        marker_path = root / ".promptyq" / "enabled"
        marker_path.parent.mkdir(parents=True, exist_ok=True)
        marker_path.write_text(
            json.dumps(
                {"enabled": True, "project_id": pid, "name": name, "enabled_at": now},
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

    return dict(entry)


def disable_project(
    project_dir_or_id: str | Path,
    *,
    home_dir: str | Path | None = None,
    write_marker: bool = False,
) -> Dict[str, Any]:
    """Pause PromptyQ tracking for a project (accepts a directory path, project ID, or name)."""
    reg = load_projects_registry(home_dir)
    projects = reg.setdefault("projects", {})

    raw = str(project_dir_or_id).strip()
    pid = ""
    name = ""
    proj_path = ""

    if raw in projects:
        pid = raw
        existing = projects[pid]
        name = str(existing.get("name") or pid)
        proj_path = str(existing.get("path") or "")
    else:
        candidate = Path(raw).expanduser()
        looks_like_path = candidate.exists() or "/" in raw or "\\" in raw or raw in {".", ".."}
        if looks_like_path:
            resolved = candidate.resolve()
            ident = project_identity(str(resolved))
            pid = ident["id"]
            name = ident["name"]
            proj_path = str(resolved)
        else:
            # Try matching by project name in registry
            matched = [p for p in projects.values() if isinstance(p, dict) and p.get("name") == raw]
            if len(matched) == 1:
                pid = str(matched[0]["id"])
                name = str(matched[0].get("name") or pid)
                proj_path = str(matched[0].get("path") or "")
            else:
                pid = raw
                name = raw
                proj_path = ""

    existing = projects.get(pid) if isinstance(projects.get(pid), dict) else {}
    now = _iso_now()
    entry: Dict[str, Any] = {
        "id": pid,
        "name": name or str(existing.get("name") or pid),
        "path": proj_path or str(existing.get("path") or ""),
        "enabled": False,
        "enabled_at": existing.get("enabled_at"),
        "disabled_at": now,
        "last_seen_at": existing.get("last_seen_at") or now,
        "last_agent": str(existing.get("last_agent") or ""),
        "import_history": bool(existing.get("import_history", False)),
        "detected_only": False,
    }
    projects[pid] = entry
    save_projects_registry(reg, home_dir=home_dir)

    if entry["path"]:
        root = Path(entry["path"])
        enabled_marker = root / ".promptyq" / "enabled"
        if enabled_marker.exists():
            try:
                enabled_marker.unlink()
            except OSError:
                pass
        if write_marker and root.is_dir():
            marker_path = root / ".promptyq" / "disabled"
            marker_path.parent.mkdir(parents=True, exist_ok=True)
            marker_path.write_text(
                json.dumps({"project_id": pid, "name": entry["name"], "disabled_at": now}, indent=2) + "\n",
                encoding="utf-8",
            )

    return dict(entry)


def is_project_enabled(
    project_id: str,
    *,
    cwd: str | Path | None = None,
    home_dir: str | Path | None = None,
    default_allow: bool = True,
    registry: Optional[Dict[str, Any]] = None,
) -> bool:
    """Return True if PromptyQ tracking is active for ``project_id``."""
    if os.environ.get("PROMPTYQ_TRACK_ALL") == "1":
        return True

    marker = _find_marker_decision(cwd)
    if marker is not None:
        return marker

    if registry is None:
        if not registry_exists(home_dir):
            return bool(default_allow)
        reg = load_projects_registry(home_dir)
    else:
        reg = registry

    projects = reg.get("projects")
    entry = projects.get(project_id) if isinstance(projects, dict) else None

    if reg.get("opt_in_only", True):
        return bool(isinstance(entry, dict) and entry.get("enabled", False))

    # Track-all mode (or pre-init registry): allow unless explicitly disabled.
    if isinstance(entry, dict):
        if entry.get("detected_only", False) and not entry.get("enabled", False):
            return True
        if "enabled" in entry:
            return bool(entry["enabled"])
    return True


def _seconds_since_iso(ts: Any, now_dt: datetime) -> Optional[float]:
    if not isinstance(ts, str) or not ts.strip():
        return None
    try:
        parsed = datetime.fromisoformat(ts.strip().replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return (now_dt - parsed).total_seconds()
    except ValueError:
        return None


def _is_deeper_subpath(candidate: str, existing: str) -> bool:
    """Return True when ``candidate`` is strictly nested inside ``existing``."""
    if not candidate or not existing:
        return False
    try:
        cand_p = Path(candidate)
        exist_p = Path(existing)
        return cand_p != exist_p and cand_p.is_relative_to(exist_p)
    except (OSError, ValueError):
        return False


def touch_project_activity(
    project_id: str,
    *,
    name: str = "",
    path: str = "",
    agent: str = "",
    home_dir: str | Path | None = None,
) -> None:
    """Record active workspace metadata for Mini Sidebar / HUD auto-detection.

    Safe to call for both tracked and untracked projects: never enables an untracked
    project, and preserves existing opt-in semantics when ``projects.json`` has not
    yet been initialized by ``pq init``.
    """
    if not project_id:
        return
    existed = registry_exists(home_dir)
    if existed:
        reg = load_projects_registry(home_dir)
    else:
        # Auto-created purely for activity tracking before `pq init` / `pq enable`:
        # keep `opt_in_only=False` + `initialized=False` so unconfigured test suites stay green.
        reg = _default_registry(opt_in_only=False)
        reg["initialized"] = False

    projects = reg.setdefault("projects", {})
    existing = projects.get(project_id) if isinstance(projects.get(project_id), dict) else None
    now_dt = datetime.now(timezone.utc)
    now = now_dt.isoformat()

    resolved_path = ""
    if path:
        try:
            resolved_path = str(Path(path).expanduser().resolve())
        except OSError:
            resolved_path = str(path)

    if existing is None:
        projects[project_id] = {
            "id": project_id,
            "name": name or (Path(resolved_path).name if resolved_path else project_id),
            "path": resolved_path,
            "enabled": False,
            "enabled_at": None,
            "last_seen_at": now,
            "last_agent": agent or "",
            "import_history": False,
            "detected_only": True,
        }
    else:
        existing_path = str(existing.get("path") or "")
        next_path = existing_path
        if resolved_path and (not existing_path or not _is_deeper_subpath(resolved_path, existing_path)):
            next_path = resolved_path

        existing_agent = str(existing.get("last_agent") or "")
        next_agent = agent if agent else existing_agent
        next_name = name if name else str(existing.get("name") or project_id)

        # Debounce redundant disk rewrites on busy tool loops (< 30s with unchanged metadata).
        if (
            existed
            and reg.get("active_project_id") == project_id
            and existing_agent == next_agent
            and next_path == existing_path
            and next_name == str(existing.get("name") or project_id)
        ):
            age_s = _seconds_since_iso(existing.get("last_seen_at"), now_dt)
            if age_s is not None and 0.0 <= age_s < 30.0:
                return

        updated = dict(existing)
        updated["name"] = next_name
        updated["path"] = next_path
        updated["last_agent"] = next_agent
        updated["last_seen_at"] = now
        projects[project_id] = updated

    reg["active_project_id"] = project_id
    save_projects_registry(reg, home_dir=home_dir)


def list_tracked_projects(
    home_dir: str | Path | None = None,
    *,
    only_enabled: bool = False,
) -> List[Dict[str, Any]]:
    """Return projects known to the registry, sorted with active & enabled first."""
    reg = load_projects_registry(home_dir)
    active_id = reg.get("active_project_id")
    projects = reg.get("projects") or {}

    items: List[Dict[str, Any]] = []
    for pid, entry in projects.items():
        if not isinstance(entry, dict):
            continue
        if only_enabled and not entry.get("enabled", False):
            continue
        item = dict(entry)
        item["active"] = bool(active_id and pid == active_id)
        items.append(item)

    items.sort(key=lambda p: str(p.get("name") or "").lower())
    items.sort(key=lambda p: str(p.get("last_seen_at") or ""), reverse=True)
    items.sort(key=lambda p: (not bool(p.get("active")), not bool(p.get("enabled"))))
    return items


def get_active_project(home_dir: str | Path | None = None) -> Optional[Dict[str, Any]]:
    """Return the active project record (or most recently seen project, else None)."""
    if not registry_exists(home_dir):
        return None
    reg = load_projects_registry(home_dir)
    projects = reg.get("projects") or {}
    active_id = reg.get("active_project_id")
    if active_id and active_id in projects and isinstance(projects[active_id], dict):
        item = dict(projects[active_id])
        item["active"] = True
        return item
    listed = list_tracked_projects(home_dir)
    return listed[0] if listed else None


def _has_intervening_git_root(cwd_path: Path, ancestor: Path) -> bool:
    """Return True if any directory in ``[cwd_path .. ancestor)`` has its own ``.git``."""
    cur = cwd_path
    while cur != ancestor:
        if (cur / ".git").exists():
            return True
        parent = cur.parent
        if parent == cur:
            break
        cur = parent
    return False


def resolve_project_fast(
    cwd: str | Path,
    *,
    home_dir: str | Path | None = None,
    registry: Optional[Dict[str, Any]] = None,
) -> Dict[str, str]:
    """Resolve ``{id, name}`` for ``cwd``, avoiding ``git`` subprocess forks when cached in ``projects.json``."""
    try:
        cwd_path = Path(cwd).expanduser().resolve()
        resolved = str(cwd_path)
    except OSError:
        resolved = str(cwd)
        cwd_path = Path(resolved)

    reg = registry
    if reg is None and registry_exists(home_dir):
        reg = load_projects_registry(home_dir)
    if isinstance(reg, dict):
        projects = reg.get("projects")
        if isinstance(projects, dict):
            prefix_matches: List[tuple[int, Path, Dict[str, Any]]] = []
            for entry in projects.values():
                if not isinstance(entry, dict) or not entry.get("id"):
                    continue
                raw_ep = str(entry.get("path") or "").strip()
                if not raw_ep:
                    continue
                if raw_ep == resolved:
                    return {"id": str(entry["id"]), "name": str(entry.get("name") or entry["id"])}
                try:
                    entry_path = Path(raw_ep).expanduser().resolve()
                except OSError:
                    entry_path = Path(raw_ep)
                if entry_path == cwd_path:
                    return {"id": str(entry["id"]), "name": str(entry.get("name") or entry["id"])}
                try:
                    if cwd_path.is_relative_to(entry_path):
                        prefix_matches.append((len(entry_path.parts), entry_path, entry))
                except ValueError:
                    continue
            if prefix_matches:
                prefix_matches.sort(key=lambda item: item[0], reverse=True)
                for _depth, entry_path, entry in prefix_matches:
                    if not _has_intervening_git_root(cwd_path, entry_path):
                        return {"id": str(entry["id"]), "name": str(entry.get("name") or entry["id"])}
    return project_identity(resolved)
