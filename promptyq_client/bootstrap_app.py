#!/usr/bin/env python3
"""First-launch zero-terminal bootstrap for PromptyQ.app (.dmg installs).

Pure Python 3.10+ stdlib only. Bundled inside `PromptyQ.app/Contents/Resources/client/`
and invoked asynchronously by `PromptyQ.app` on first launch when `~/.promptyq/config.json`
is missing or lacks an `api_token`.

Responsibilities (all idempotent & failsafe — never fails noisily if offline):
  1. Ensure `~/.promptyq` (0700) and strict opt-in `projects.json` exist.
  2. Provision a zero-signup anonymous device token via `POST /api/v3/auth/anonymous`
     (`install_method="dmg"`, honoring GDPR `PROMPTYQ_TELEMETRY=0` / `telemetry: false`).
  3. Install lightweight `~/.promptyq/bin/pq` and `~/.local/bin/pq` shims pointing at
     the bundled client if not already installed.
  4. Wire Claude Code, Codex CLI, and Gemini CLI hooks, skills, and statusLine.
  5. Start a single detached background tailer (`tail --watch --flush`) guarded by
     `~/.promptyq/tailer.pid`.
"""
from __future__ import annotations

import argparse
import os
import shlex
import subprocess
import sys
from pathlib import Path
from typing import List, Optional

# Ensure bundled `promptyq_client` package is importable regardless of cwd/PYTHONPATH.
_HERE = Path(__file__).resolve()
for _cand in (_HERE.parent, _HERE.parent.parent):
    if (_cand / "promptyq_client").is_dir() and str(_cand) not in sys.path:
        sys.path.insert(0, str(_cand))

from promptyq_client.cli import DEFAULT_HOSTED_SERVER_URL, ensure_anonymous_auth  # noqa: E402
from promptyq_client.pq_hooks import (  # noqa: E402
    AGENT_HOOK_EVENTS,
    install_agent_skills,
    install_claude_statusline,
    install_hooks,
    is_safe_endpoint,
    load_config,
    save_config,
)
from promptyq_client.pq_projects import ensure_projects_registry  # noqa: E402
from promptyq_client.pq_run import promptyq_home  # noqa: E402


def _client_root() -> Path:
    here = Path(__file__).resolve()
    if (here.parent / "promptyq_client").is_dir():
        return here.parent
    if (here.parent.parent / "promptyq_client").is_dir():
        return here.parent.parent
    return here.parent


def _write_pq_shim(target_path: Path, client_root: Path, python_exe: str) -> Optional[Path]:
    """Create a lightweight executable `pq` wrapper pointing at the bundled client."""
    try:
        if target_path.is_symlink():
            try:
                if target_path.resolve().is_file() and os.access(target_path, os.X_OK):
                    return target_path
            except OSError:
                pass
        elif target_path.is_file() and os.access(target_path, os.X_OK):
            return target_path

        target_path.parent.mkdir(parents=True, exist_ok=True)
        q_root = shlex.quote(str(client_root))
        q_py = shlex.quote(str(python_exe))
        script = (
            "#!/usr/bin/env bash\n"
            "# Managed by PromptyQ.app first-launch bootstrap\n"
            f"export PYTHONPATH={q_root}${{PYTHONPATH:+:$PYTHONPATH}}\n"
            f"exec {q_py} -m promptyq_client.cli \"$@\"\n"
        )
        target_path.write_text(script, encoding="utf-8")
        os.chmod(target_path, 0o755)
        return target_path
    except OSError:
        return None


def _is_pid_running(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _start_background_tailer(client_root: Path, pq_home: Path, server_url: str) -> bool:
    """Launch a single detached `pq tail --watch --flush` process if not already running."""
    pid_file = pq_home / "tailer.pid"
    try:
        if pid_file.is_file():
            existing_pid = int(pid_file.read_text(encoding="utf-8").strip())
            if _is_pid_running(existing_pid):
                return False
    except Exception:
        pass

    env = dict(os.environ)
    env["PROMPTYQ_HOME"] = str(pq_home)
    existing_pp = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = f"{client_root}:{existing_pp}" if existing_pp else str(client_root)

    try:
        log_path = pq_home / "pq-tailer.log"
        with open(log_path, "ab") as log_fp:
            proc = subprocess.Popen(
                [
                    sys.executable,
                    "-m",
                    "promptyq_client.cli",
                    "tail",
                    "--watch",
                    "--flush",
                    "--server",
                    server_url,
                ],
                stdin=subprocess.DEVNULL,
                stdout=log_fp,
                stderr=log_fp,
                env=env,
                start_new_session=True,
                close_fds=True,
            )
        pid_file.write_text(f"{proc.pid}\n", encoding="utf-8")
        return True
    except Exception:
        return False


def run_bootstrap(
    *,
    server_url: str = DEFAULT_HOSTED_SERVER_URL,
    install_method: str = "dmg",
    home_dir: Optional[Path] = None,
    start_tailer: bool = True,
) -> dict:
    """Execute idempotent first-launch setup; never raises on offline or IO errors."""
    home = home_dir.expanduser().resolve() if home_dir is not None else Path.home()
    pq_home = promptyq_home() if home_dir is None else (home / ".promptyq")
    client_root = _client_root()

    target_server = (server_url or DEFAULT_HOSTED_SERVER_URL).strip().rstrip("/")
    if not is_safe_endpoint(target_server):
        target_server = DEFAULT_HOSTED_SERVER_URL

    try:
        pq_home.mkdir(parents=True, exist_ok=True)
        os.chmod(pq_home, 0o700)
    except OSError:
        pass

    cfg_file = (pq_home / "config.json") if home_dir is not None else None
    cfg = load_config(cfg_file)
    if not str(cfg.get("server_url") or "").strip():
        cfg["server_url"] = target_server
        try:
            save_config(cfg, path=cfg_file)
        except OSError:
            pass
    else:
        existing_srv = str(cfg["server_url"]).strip().rstrip("/")
        if is_safe_endpoint(existing_srv):
            target_server = existing_srv

    anon_res = {"status": "offline_skipped", "authenticated": False}
    try:
        anon_res = ensure_anonymous_auth(
            target_server,
            cfg,
            install_method=install_method,
            timeout=5.0,
            save=True,
            config_file=cfg_file,
        )
    except Exception:
        pass

    try:
        ensure_projects_registry(opt_in_only=True, home_dir=home_dir)
    except Exception:
        pass

    pq_shim = _write_pq_shim(pq_home / "bin" / "pq", client_root, sys.executable)
    _write_pq_shim(home / ".local" / "bin" / "pq", client_root, sys.executable)
    pq_cmd = str(pq_shim) if pq_shim is not None else f"{sys.executable} -m promptyq_client.cli"

    agents = list(AGENT_HOOK_EVENTS.keys())
    try:
        install_hooks(agents, home_dir=home_dir, pq_cmd=pq_cmd)
    except Exception:
        pass
    try:
        install_agent_skills(agents, home_dir=home_dir)
    except Exception:
        pass
    try:
        install_claude_statusline(home_dir=home_dir, pq_cmd=pq_cmd)
    except Exception:
        pass

    tailer_started = False
    if start_tailer:
        tailer_started = _start_background_tailer(client_root, pq_home, target_server)

    return {
        "server_url": target_server,
        "install_method": install_method,
        "anonymous_auth": anon_res,
        "pq_cmd": pq_cmd,
        "tailer_started": tailer_started,
    }


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="PromptyQ.app first-launch zero-terminal bootstrap."
    )
    parser.add_argument(
        "--server",
        default=DEFAULT_HOSTED_SERVER_URL,
        help="PromptyQ server URL.",
    )
    parser.add_argument(
        "--method",
        default="dmg",
        help="Install method tag for anonymous bootstrap (default: dmg).",
    )
    parser.add_argument(
        "--home-dir",
        default=None,
        help="Optional home directory override (for testing).",
    )
    parser.add_argument(
        "--no-tailer",
        action="store_true",
        help="Skip spawning the background transcript tailer.",
    )
    args = parser.parse_args(argv)
    try:
        run_bootstrap(
            server_url=args.server,
            install_method=args.method,
            home_dir=Path(args.home_dir) if args.home_dir else None,
            start_tailer=not bool(args.no_tailer),
        )
    except Exception:
        pass
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
