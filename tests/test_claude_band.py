"""Tests for the Claude Desktop / Claude Code AbovePrompt Band plugin,
upgraded statusline (stdin JSON, ANSI in pipe, watch status, enriched score cache),
and PromptyQ slash-command exclusion in pq_tailer.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from promptyq_client import cli
from promptyq_client.pq_projects import enable_project
from promptyq_client.pq_run import SpoolDB
from promptyq_client.pq_tailer import TailerOffsetDB, tail_once


REPO_ROOT = Path(__file__).resolve().parent.parent


def test_plugin_manifest_wires_claude_band_module() -> None:
    plugin_json = json.loads((REPO_ROOT / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))
    marketplace_json = json.loads((REPO_ROOT / ".claude-plugin" / "marketplace.json").read_text(encoding="utf-8"))
    band_hook = json.loads((REPO_ROOT / "hooks" / "claude-band.json").read_text(encoding="utf-8"))

    assert plugin_json["name"] == "promptyq"
    assert "./hooks/claude-band.json" in plugin_json["hooks"]
    assert plugin_json["types"] == "./hooks/band/types.d.ts"
    assert marketplace_json["plugins"][0]["version"] == plugin_json["version"]
    assert band_hook == {"hooks": {}, "modules": ["./band/register.tsx"]}

    for rel in (
        "hooks/band/types.d.ts",
        "hooks/band/metrics.ts",
        "hooks/band/capu-types.ts",
        "hooks/band/capu-stances.ts",
        "hooks/band/capu-maneuvers.ts",
        "hooks/band/capu-vignettes.ts",
        "hooks/band/capu-render.ts",
        "hooks/band/capu.ts",
        "hooks/band/register.tsx",
    ):
        target = REPO_ROOT / rel
        assert target.is_file(), f"Missing plugin band file: {rel}"

    reg_src = (REPO_ROOT / "hooks" / "band" / "register.tsx").read_text(encoding="utf-8")
    assert "on('ui.render', { component: 'AbovePrompt' }" in reg_src
    assert "e.surface === 'desktop'" in reg_src
    assert "buildBandSvg(" in reg_src
    assert "buildCapuRailSvg(" in reg_src
    assert 'label="Refresh"' in reg_src
    assert 'key="pq-capu-toggle"' in reg_src
    assert "'Capu ▴'" in reg_src and "'Capu ▾'" in reg_src
    assert 'b.capuVisible' in reg_src
    assert 'label="▾"' in reg_src and 'label="▴"' in reg_src
    for removed in ('label="Score"', 'label="Audit"', 'label="App"', 'label="Compact"', 'label="Details"'):
        assert removed not in reg_src


def test_score_cache_persists_band_fields_and_watch_status_renders_drifting(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    repo = tmp_path / "wayfarer"
    repo.mkdir()

    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("PROMPTYQ_HOME", str(home / ".promptyq"))
    monkeypatch.setenv("PROMPTYQ_SCORE_REFRESH_ACTIVE", "1")
    monkeypatch.setattr(cli, "_use_ascii_symbols", lambda: False)

    entry = enable_project(repo, home_dir=home)
    pid = entry["id"]

    payload = {
        "project": {"id": pid, "name": "wayfarer"},
        "coach_view": {
            "overall_score": 67,
            "efficiency_score": 70,
            "kv_cache_hit_pct": 100,
            "waste_pct": 2,
            "categories": [
                {"label": "Prompt Clarity", "score": 57},
                {"label": "Plan & Scope", "score": 72},
                {"label": "Testing & Debug", "score": 77},
                {"label": "Security & Quality", "score": 76},
                {"label": "Token & Context", "score": 70},
            ],
            "thread_health": {
                "status": "watch",
                "context_polluted": False,
                "context_pct": 92,
                "avg_turns_to_green": 2.0,
            },
            "next_focus": {"label": "Name exact file and function"},
        },
        "active_domains": [
            {"domain": "frontend", "gap_count": 2},
            {"domain": "auth", "gap_count": 0},
        ],
        "mastery": {"assisted_pct": 59, "indep_pct": None, "survival_14d_pct": None},
    }
    saved_path = cli._save_score_cache(pid, payload, home_dir=home)
    assert saved_path is not None
    cached = json.loads(saved_path.read_text(encoding="utf-8"))
    assert cached["thread_status"] == "watch"
    assert cached["context_polluted"] is False
    assert cached["context_pct"] == 92
    assert "next_focus" not in cached
    assert cached["domain_gaps"] == 2

    # `watch` must render drifting warning, never `✓ clean`
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(home), "--plain"]) == 0
    out_plain = capsys.readouterr().out.strip()
    assert "⚠ drifting" in out_plain
    assert "✓ clean" not in out_plain

    # Claude Code pipe stdin JSON resolves project_dir AND enables ANSI color automatically
    monkeypatch.delenv("NO_COLOR", raising=False)
    monkeypatch.setattr(cli, "_read_statusline_stdin_context", lambda: {"workspace": {"current_dir": str(repo)}})
    assert cli.main(["statusline", "--home-dir", str(home)]) == 0
    out_ansi = capsys.readouterr().out
    assert "\x1b[" in out_ansi
    assert "wayfarer" in out_ansi


def test_claude_tailer_excludes_promptyq_slash_commands_from_prompt_submitted(tmp_path: Path) -> None:
    home = tmp_path / "home"
    home.mkdir()
    repo = tmp_path / "wayfarer"
    repo.mkdir()
    entry = enable_project(repo, home_dir=home)

    claude_dir = home / ".claude" / "projects" / "-tmp-wayfarer"
    claude_dir.mkdir(parents=True)
    transcript = claude_dir / "sess-band.jsonl"

    records = [
        {
            "type": "user",
            "uuid": "u1",
            "timestamp": "2026-12-24T12:00:00Z",
            "cwd": str(repo),
            "message": {"role": "user", "content": "<command-name>/pq-audit</command-name>"},
        },
        {
            "type": "user",
            "uuid": "u2",
            "timestamp": "2026-12-24T12:00:05Z",
            "cwd": str(repo),
            "message": {"role": "user", "content": "/pq"},
        },
        {
            "type": "user",
            "uuid": "u3",
            "timestamp": "2026-12-24T12:00:10Z",
            "cwd": str(repo),
            "message": {"role": "user", "content": "/promptyq:pq-bar full"},
        },
        {
            "type": "user",
            "uuid": "u4",
            "timestamp": "2026-12-24T12:00:20Z",
            "cwd": str(repo),
            "message": {
                "role": "user",
                "content": "Update tests/test_planner.py to cover day grouping edge cases and run pytest.",
            },
        },
    ]
    transcript.write_text("\n".join(json.dumps(r) for r in records) + "\n", encoding="utf-8")

    spool = SpoolDB(home / ".promptyq" / "spool.sqlite3")
    odb = TailerOffsetDB(home / ".promptyq" / "tailer_offsets.sqlite3")
    tail_once(
        claude_dir=str(home / ".claude" / "projects"),
        codex_dir=str(home / ".codex" / "sessions"),
        gemini_dir=str(home / ".gemini" / "tmp"),
        offset_db=odb,
        spool=spool,
        flush=False,
        project_id_filter=entry["id"],
        home_dir=home,
    )

    events = spool.fetch_events(limit=100)
    prompts = [ev for ev in events if ev.get("event_type") == "prompt_submitted"]
    slashes = [ev for ev in events if ev.get("event_type") == "slash_command_invoked"]

    assert len(prompts) == 1
    assert "test_planner.py" in prompts[0]["payload"]["text"]
    slash_cmds = {ev["payload"]["slash_command"] for ev in slashes}
    assert {"/pq-audit", "/pq", "/promptyq:pq-bar"}.issubset(slash_cmds)


def test_statusline_stdin_never_blocks_on_unclosed_pipe_and_watch_renders_watch_status(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import os
    import sys
    import time

    # 1) Unclosed pipe with JSON payload must return immediately without blocking
    r_fd, w_fd = os.pipe()
    try:
        os.write(w_fd, b'{"workspace":{"current_dir":"/tmp/demo-repo"}}\n')
        # Intentionally leave w_fd OPEN to verify non-blocking read
        with os.fdopen(r_fd, "r", encoding="utf-8", closefd=True) as fake_stdin:
            monkeypatch.setattr(sys, "stdin", fake_stdin)
            t0 = time.monotonic()
            ctx = cli._read_statusline_stdin_context(deadline_sec=0.05)
            elapsed = time.monotonic() - t0
        assert ctx == {"workspace": {"current_dir": "/tmp/demo-repo"}}
        assert elapsed < 0.25
    finally:
        os.close(w_fd)

    # 2) Idle unclosed pipe (0 bytes) must return {} quickly without blocking
    r_fd2, w_fd2 = os.pipe()
    try:
        with os.fdopen(r_fd2, "r", encoding="utf-8", closefd=True) as fake_stdin2:
            monkeypatch.setattr(sys, "stdin", fake_stdin2)
            t0 = time.monotonic()
            ctx2 = cli._read_statusline_stdin_context(deadline_sec=0.03)
            elapsed2 = time.monotonic() - t0
        assert ctx2 == {}
        assert elapsed2 < 0.25
    finally:
        os.close(w_fd2)

    # 3) `pq watch` TUI maps thread_health.status == "watch" to drifting, not clean
    frame = cli._render_watch_frame(
        {
            "project": {"id": "p1", "name": "wayfarer"},
            "coach_view": {
                "overall_score": 67,
                "efficiency_score": 70,
                "kv_cache_hit_pct": 100,
                "waste_pct": 2,
                "thread_health": {"status": "watch", "context_polluted": False},
            },
            "mastery": {"assisted_pct": 59},
        },
        mode="compact",
        color=False,
        ascii_only=False,
    )
    assert "⚠ drifting" in frame
    assert "✓ clean" not in frame


def test_pq_enable_async_backfill_resets_nested_subfolder_offsets(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    repo = tmp_path / "rl-project"
    sub = repo / "rl-project"
    sub.mkdir(parents=True)

    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("PROMPTYQ_HOME", str(home / ".promptyq"))

    offsets_db_path = home / ".promptyq" / "tailer_offsets.sqlite3"
    odb = TailerOffsetDB(offsets_db_path)
    nested_transcript = tmp_path / "nested.jsonl"
    nested_transcript.write_text("{}\n", encoding="utf-8")
    odb.save_checkpoint(
        nested_transcript,
        agent="claude",
        inode=1234,
        byte_offset=500,
        file_size=500,
        mtime_ns=1,
        state={"project_id": "different_nested_pid", "cwd": str(sub), "session_id": "s-nested"},
    )
    assert odb.get_checkpoint(nested_transcript) is not None

    rc = cli.main([
        "enable",
        str(repo),
        "--async-backfill",
        "--home-dir",
        str(home),
        "--offsets-db",
        str(offsets_db_path),
        "--json",
    ])
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out["backfill_deferred"] is True
    assert out["reset_files"] == 1
    assert out["events_ingested"] == 0
    assert odb.get_checkpoint(nested_transcript) is None

    swift_src = (REPO_ROOT / "macos-mini" / "Sources" / "main.swift").read_text(encoding="utf-8")
    assert '"--async-backfill"' in swift_src
    assert "onLocalTailSynced" in swift_src
    assert 'case "syncRemoteTracking":' in swift_src


def test_claude_tailer_and_hooks_pin_session_project_across_nested_git_repo(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import subprocess
    from promptyq_client.pq_hooks import make_shared_event_id, process_hook_event

    home = tmp_path / "home"
    home.mkdir()
    parent_ws = tmp_path / "quantum"
    nested_git = parent_ws / "hc_lab_quantum_2"
    nested_git.mkdir(parents=True)
    subprocess.run(["git", "init", "-q"], cwd=str(nested_git), check=True)

    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("PROMPTYQ_HOME", str(home / ".promptyq"))

    # Enable BOTH parent non-git workspace and nested git repo
    parent_entry = enable_project(parent_ws, home_dir=home)
    nested_entry = enable_project(nested_git, home_dir=home)
    assert parent_entry["id"] != nested_entry["id"]

    # 1) Hook IDE wrapper stripping matches tailer clean prompt hash
    raw_hook_prompt = "<ide_opened_file>The user opened setup_check.py</ide_opened_file>\nRun setup_check.py and verify shots."
    clean_prompt = "Run setup_check.py and verify shots."
    assert make_shared_event_id("claude", "s-ide", "prompt_submitted", turn_index=1, text=raw_hook_prompt) == (
        make_shared_event_id("claude", "s-ide", "prompt_submitted", turn_index=1, text=clean_prompt)
    )

    # 2) Live hooks keep a session started in `quantum` pinned to `quantum` even when cwd enters `hc_lab_quantum_2`
    spool = SpoolDB(home / ".promptyq" / "spool.sqlite3")
    ev1, _ = process_hook_event(
        {
            "hook_event_name": "UserPromptSubmit",
            "session_id": "sess-pin-1",
            "cwd": str(parent_ws),
            "prompt": clean_prompt,
        },
        agent="claude",
        spool=spool,
        sync=False,
        home_dir=home,
    )
    ev2, _ = process_hook_event(
        {
            "hook_event_name": "UserPromptSubmit",
            "session_id": "sess-pin-1",
            "cwd": str(nested_git),
            "prompt": "next",
        },
        agent="claude",
        spool=spool,
        sync=False,
        home_dir=home,
    )
    assert ev1["payload"]["project"]["id"] == parent_entry["id"]
    assert ev2["payload"]["project"]["id"] == parent_entry["id"]

    # 3) Claude transcript tailer also pins session_root_cwd across nested git subdirectory
    claude_dir = home / ".claude" / "projects" / "-Users-test-quantum"
    claude_dir.mkdir(parents=True)
    transcript = claude_dir / "sess-tail-pin.jsonl"
    transcript.write_text(
        "\n".join(
            [
                json.dumps(
                    {
                        "type": "user",
                        "sessionId": "sess-tail-pin",
                        "cwd": str(parent_ws),
                        "timestamp": "2026-12-30T16:50:13.000Z",
                        "message": {"role": "user", "content": clean_prompt},
                    }
                ),
                json.dumps(
                    {
                        "type": "assistant",
                        "sessionId": "sess-tail-pin",
                        "cwd": str(nested_git),
                        "timestamp": "2026-12-30T16:50:18.000Z",
                        "message": {
                            "id": "msg_pin_1",
                            "role": "assistant",
                            "model": "claude-opus-4-6",
                            "content": [{"type": "text", "text": "Verified."}],
                            "usage": {"input_tokens": 100, "cache_read_input_tokens": 900, "output_tokens": 50},
                        },
                    }
                ),
                json.dumps(
                    {
                        "type": "user",
                        "sessionId": "sess-tail-pin",
                        "cwd": str(nested_git),
                        "timestamp": "2026-12-31T10:20:57.000Z",
                        "message": {"role": "user", "content": "Explain Task 2"},
                    }
                ),
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    odb = TailerOffsetDB(home / ".promptyq" / "tailer_offsets.sqlite3")
    spool2 = SpoolDB(home / ".promptyq" / "spool2.sqlite3")
    tail_once(
        claude_dir=home / ".claude" / "projects",
        agents=["claude"],
        offset_db=odb,
        spool=spool2,
        flush=False,
        only_enabled_projects=True,
        home_dir=home,
    )
    queued = spool2.fetch_events(limit=50)
    prompts = [e for e in queued if e["event_type"] == "prompt_submitted"]
    assert len(prompts) == 2
    assert all(e["payload"]["project"]["id"] == parent_entry["id"] for e in prompts)
    cp = odb.get_checkpoint(transcript)
    assert cp is not None
    assert cp["state"]["session_root_cwd"] == str(parent_ws)

    # 4) Untracked parent directory (e.g. $HOME) MUST NOT hijack an enabled child repo!
    untracked_parent = tmp_path / "untracked_home"
    tracked_child = untracked_parent / "tracked_repo"
    tracked_child.mkdir(parents=True)
    subprocess.run(["git", "init", "-q"], cwd=str(tracked_child), check=True)
    child_entry = enable_project(tracked_child, home_dir=home)

    transcript_home = claude_dir / "sess-from-home.jsonl"
    transcript_home.write_text(
        "\n".join(
            [
                json.dumps(
                    {
                        "type": "user",
                        "sessionId": "sess-from-home",
                        "cwd": str(untracked_parent),
                        "timestamp": "2026-12-31T11:00:00.000Z",
                        "message": {"role": "user", "content": "cd into tracked_repo"},
                    }
                ),
                json.dumps(
                    {
                        "type": "user",
                        "sessionId": "sess-from-home",
                        "cwd": str(tracked_child),
                        "timestamp": "2026-12-31T11:01:00.000Z",
                        "message": {"role": "user", "content": "Fix bug in app.py and run pytest"},
                    }
                ),
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    spool3 = SpoolDB(home / ".promptyq" / "spool3.sqlite3")
    tail_once(
        claude_dir=home / ".claude" / "projects",
        agents=["claude"],
        offset_db=odb,
        spool=spool3,
        flush=False,
        only_enabled_projects=True,
        home_dir=home,
    )
    child_prompts = [e for e in spool3.fetch_events(limit=50) if e["event_type"] == "prompt_submitted"]
    assert len(child_prompts) == 1
    assert child_prompts[0]["payload"]["project"]["id"] == child_entry["id"]


def test_pq_score_flush_and_session_flags(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    repo = tmp_path / "quantum"
    repo.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("PROMPTYQ_HOME", str(home / ".promptyq"))
    entry = enable_project(repo, home_dir=home)
    pid = entry["id"]

    call_order: list[str] = []
    seen_urls: list[str] = []

    def fake_tail_once(**kwargs):
        call_order.append("tail_once")
        assert kwargs["flush"] is True
        assert kwargs["only_enabled_projects"] is True
        assert kwargs["project_id_filter"] == pid
        return None

    def fake_http_get_json(url: str, *, timeout: float = 6.0, token: str | None = None):
        call_order.append("http_get")
        seen_urls.append(url)
        return (
            200,
            {
                "project": {"id": pid, "name": "quantum"},
                "coach_view": {
                    "overall_score": 62,
                    "efficiency_score": 74,
                    "kv_cache_hit_pct": 100,
                    "waste_pct": 0,
                    "categories": [{"label": "Prompt Clarity", "score": 70}],
                },
                "mastery": {"assisted_pct": 62, "indep_pct": None, "survival_14d_pct": None},
            },
            None,
        )

    monkeypatch.setattr(cli, "tail_once", fake_tail_once)
    monkeypatch.setattr(cli, "_http_get_json", fake_http_get_json)

    # 1) `--flush` runs incremental tail+flush BEFORE calling /api/v3/me/mini and saves score_cache
    rc = cli.main([
        "score",
        "--flush",
        "--json",
        "--project-dir",
        str(repo),
        "--server",
        "http://127.0.0.1:8765",
        "--home-dir",
        str(home),
    ])
    assert rc == 0
    assert call_order == ["tail_once", "http_get"]
    assert f"project_id={pid}" in seen_urls[0]
    out = json.loads(capsys.readouterr().out)
    assert out["coach_view"]["overall_score"] == 62
    cache_file = home / ".promptyq" / "score_cache" / f"{pid}.json"
    assert cache_file.is_file()

    # 2) `--session` forwards session_id query param and does NOT overwrite project-level score_cache
    cache_file.write_text(json.dumps({"overall_score": 99, "updated_at": 12345}), encoding="utf-8")
    rc2 = cli.main([
        "score",
        "--session",
        "sess-abc-123",
        "--json",
        "--project-dir",
        str(repo),
        "--server",
        "http://127.0.0.1:8765",
        "--home-dir",
        str(home),
    ])
    assert rc2 == 0
    assert "session_id=sess-abc-123" in seen_urls[1]
    assert json.loads(cache_file.read_text(encoding="utf-8"))["overall_score"] == 99


def test_hooks_opt_in_zero_spool_write_and_root_disable_honored(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import subprocess
    from promptyq_client.pq_hooks import make_shared_event_id, process_hook_event
    from promptyq_client.pq_projects import disable_project

    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("PROMPTYQ_HOME", str(home / ".promptyq"))

    # 1) Once opt-in registry exists, an untracked repo with spool=None must NEVER create spool.sqlite3 on disk
    tracked_other = tmp_path / "other_tracked_repo"
    tracked_other.mkdir()
    enable_project(tracked_other, home_dir=home)
    untracked = tmp_path / "untracked_repo"
    untracked.mkdir()
    spool_path = home / ".promptyq" / "spool.sqlite3"
    assert not spool_path.exists()
    ev_skip, _ = process_hook_event(
        {
            "hook_event_name": "UserPromptSubmit",
            "session_id": "sess-untracked",
            "cwd": str(untracked),
            "prompt": "hello",
        },
        agent="claude",
        spool=None,
        sync=False,
        home_dir=home,
    )
    assert ev_skip.get("skipped") is True
    assert not spool_path.exists()

    # 2) make_shared_event_id handles empty and wrapper-only inputs cleanly without collapsing
    id_empty = make_shared_event_id("claude", "s1", "prompt_submitted", turn_index=1, text="")
    id_wrap_only = make_shared_event_id(
        "claude", "s1", "prompt_submitted", turn_index=1, text="<ide_opened_file>foo.py</ide_opened_file>"
    )
    assert id_empty != id_wrap_only

    # 3) Disabling a pinned parent workspace mid-session immediately stops tracking even inside enabled child git repo
    parent_ws = tmp_path / "quantum"
    nested_git = parent_ws / "hc_lab_quantum_2"
    nested_git.mkdir(parents=True)
    subprocess.run(["git", "init", "-q"], cwd=str(nested_git), check=True)
    parent_entry = enable_project(parent_ws, home_dir=home)
    enable_project(nested_git, home_dir=home)

    ev_ok, _ = process_hook_event(
        {
            "hook_event_name": "UserPromptSubmit",
            "session_id": "sess-disable-mid",
            "cwd": str(parent_ws),
            "prompt": "Start lab",
        },
        agent="claude",
        spool=None,
        sync=False,
        home_dir=home,
    )
    assert ev_ok.get("skipped") is not True
    assert ev_ok["payload"]["project"]["id"] == parent_entry["id"]

    # Now disable the parent workspace while nested_git remains enabled
    disable_project(parent_ws, home_dir=home)
    ev_after_disable, _ = process_hook_event(
        {
            "hook_event_name": "UserPromptSubmit",
            "session_id": "sess-disable-mid",
            "cwd": str(nested_git),
            "prompt": "Continue inside child",
        },
        agent="claude",
        spool=None,
        sync=False,
        home_dir=home,
    )
    assert ev_after_disable.get("skipped") is True
    assert ev_after_disable["payload"]["project"]["id"] == parent_entry["id"]


