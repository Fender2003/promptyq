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


def test_zero_conversation_wire_contract_strips_replies_outputs_code_and_patches(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import subprocess
    from promptyq_client.pq_hooks import process_hook_event

    home = tmp_path / "home"
    home.mkdir()
    repo = tmp_path / "project-helios"
    repo.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=str(repo), check=True)
    subprocess.run(["git", "config", "user.email", "dev@example.com"], cwd=str(repo), check=True)
    subprocess.run(["git", "config", "user.name", "Dev"], cwd=str(repo), check=True)
    (repo / "app.py").write_text("x = 1\n", encoding="utf-8")
    subprocess.run(["git", "add", "app.py"], cwd=str(repo), check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=str(repo), check=True)

    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("PROMPTYQ_HOME", str(home / ".promptyq"))
    monkeypatch.delenv("PROMPTIQ_CAPTURE_DIFFS", raising=False)
    monkeypatch.delenv("PROMPTYQ_SEND_PROMPT_TEXT", raising=False)
    enable_project(repo, home_dir=home)

    spool = SpoolDB(home / ".promptyq" / "spool.sqlite3")
    secret_biz = "George_Private_Helios_Plan"
    secret_code = "def tharp_labs_secret(): return 123456"
    secret_reply = "Here is the confidential Helios schema for George."
    secret_output = f"{secret_biz} 4 passed in 0.2s"

    # 1) Prompt hook: drops selection_text, sets has_selection=True and prompt_dedup_hash
    ev_prompt, _ = process_hook_event(
        {
            "hook_event_name": "UserPromptSubmit",
            "session_id": "sess-priv",
            "cwd": str(repo),
            "prompt": "Update app.py and run pytest",
            "selection_text": secret_code,
        },
        agent="claude",
        spool=spool,
        sync=False,
        home_dir=home,
    )
    assert "selection_text" not in ev_prompt["payload"]
    assert ev_prompt["payload"].get("has_selection") is True
    assert ev_prompt["payload"].get("prompt_dedup_hash")

    # 2) Edit + Bash tool hooks: strips code bodies, raw command args, and tool_response_preview
    ev_edit, _ = process_hook_event(
        {
            "hook_event_name": "PreToolUse",
            "session_id": "sess-priv",
            "cwd": str(repo),
            "tool_name": "Edit",
            "tool_use_id": "tu-e1",
            "tool_input": {"file_path": "app.py", "old_string": "x = 1", "new_string": secret_code},
        },
        agent="claude",
        spool=spool,
        sync=False,
        home_dir=home,
    )
    assert secret_code not in json.dumps(ev_edit)
    assert ev_edit["payload"]["tool_input"]["lines_added"] == 1
    assert ev_edit["payload"]["tool_input"]["lines_removed"] == 1

    ev_bash_post, _ = process_hook_event(
        {
            "hook_event_name": "PostToolUse",
            "session_id": "sess-priv",
            "cwd": str(repo),
            "tool_name": "Bash",
            "tool_use_id": "tu-b1",
            "tool_input": {"command": f"pytest -q tests/test_app.py -k {secret_biz}"},
            "tool_response": {"stdout": secret_output, "exit_code": 0},
        },
        agent="claude",
        spool=spool,
        sync=False,
        home_dir=home,
    )
    assert "tool_response_preview" not in ev_bash_post["payload"]
    assert secret_biz not in json.dumps(ev_bash_post)
    assert ev_bash_post["payload"]["command"] == "pytest"
    assert ev_bash_post["payload"]["is_test_command"] is True
    assert ev_bash_post["payload"]["test_passed"] is True
    assert ev_bash_post["payload"]["output_bytes"] == len(secret_output.encode("utf-8"))

    # 3) Modify tracked file and fire Stop hook -> diff_snapshot sends stats + hunk_hashes ONLY (NO patch!)
    #    and response_received sends response_stats ONLY (NO assistant_text!)
    (repo / "app.py").write_text(f"{secret_code}\n", encoding="utf-8")
    ev_stop, _ = process_hook_event(
        {
            "hook_event_name": "Stop",
            "session_id": "sess-priv",
            "cwd": str(repo),
            "last_assistant_message": secret_reply,
        },
        agent="claude",
        spool=spool,
        sync=False,
        home_dir=home,
    )
    assert "assistant_text" not in ev_stop["payload"]
    assert "text" not in ev_stop["payload"]
    assert secret_reply not in json.dumps(ev_stop)
    assert ev_stop["payload"]["response_stats"]["char_count"] == len(secret_reply)

    queued = spool.fetch_events(limit=50)
    diffs = [e for e in queued if e["event_type"] == "diff_snapshot"]
    assert len(diffs) == 1
    assert "patch" not in diffs[0]["payload"]
    assert secret_code not in json.dumps(diffs[0])
    assert "app.py" in diffs[0]["payload"]["hunk_hashes"]

    # 4) PROMPTYQ_SEND_PROMPT_TEXT=0 omits prompt text on wire as well
    monkeypatch.setenv("PROMPTYQ_SEND_PROMPT_TEXT", "0")
    ev_zero_wire, _ = process_hook_event(
        {
            "hook_event_name": "UserPromptSubmit",
            "session_id": "sess-priv-2",
            "cwd": str(repo),
            "prompt": f"Secret wire prompt {secret_biz}",
        },
        agent="claude",
        spool=spool,
        sync=False,
        home_dir=home,
    )
    assert "text" not in ev_zero_wire["payload"]
    assert "prompt_text" not in ev_zero_wire["payload"]
    assert secret_biz not in json.dumps(ev_zero_wire)
    assert ev_zero_wire["payload"]["text_stripped"] is True

    # 5) Claude transcript tailer also drops replies, tool outputs, edit code bodies, and selection_text
    monkeypatch.delenv("PROMPTYQ_SEND_PROMPT_TEXT", raising=False)
    claude_dir = home / ".claude" / "projects" / "-Users-test-helios"
    claude_dir.mkdir(parents=True)
    transcript = claude_dir / "sess-tail-priv.jsonl"
    transcript.write_text(
        "\n".join(
            [
                json.dumps(
                    {
                        "type": "user",
                        "sessionId": "sess-tail-priv",
                        "cwd": str(repo),
                        "timestamp": "2026-12-31T10:00:00.000Z",
                        "message": {
                            "role": "user",
                            "content": f"<ide_selection>app.py:1-2\n{secret_code}</ide_selection>\nCheck app.py",
                        },
                    }
                ),
                json.dumps(
                    {
                        "type": "assistant",
                        "sessionId": "sess-tail-priv",
                        "cwd": str(repo),
                        "timestamp": "2026-12-31T10:00:02.000Z",
                        "message": {
                            "id": "msg_p1",
                            "role": "assistant",
                            "model": "claude-opus-4-6",
                            "content": [
                                {"type": "text", "text": secret_reply},
                                {
                                    "type": "tool_use",
                                    "id": "tu_t1",
                                    "name": "Edit",
                                    "input": {"file_path": "app.py", "old_string": "x=1", "new_string": secret_code},
                                },
                            ],
                            "usage": {"input_tokens": 100, "cache_read_input_tokens": 800, "output_tokens": 50},
                        },
                    }
                ),
                json.dumps(
                    {
                        "type": "user",
                        "sessionId": "sess-tail-priv",
                        "cwd": str(repo),
                        "timestamp": "2026-12-31T10:00:03.000Z",
                        "message": {
                            "role": "user",
                            "content": [{"type": "tool_result", "tool_use_id": "tu_t1", "content": secret_output, "is_error": False}],
                        },
                    }
                ),
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    odb = TailerOffsetDB(home / ".promptyq" / "tailer_offsets.sqlite3")
    spool_t = SpoolDB(home / ".promptyq" / "spool_tail.sqlite3")
    tail_once(
        claude_dir=home / ".claude" / "projects",
        agents=["claude"],
        offset_db=odb,
        spool=spool_t,
        flush=False,
        only_enabled_projects=True,
        home_dir=home,
    )
    tailed_dump = json.dumps(spool_t.fetch_events(limit=50))
    for forbidden in (secret_reply, secret_code, secret_output, "assistant_text", "tool_response_preview", "old_string", "new_string", "selection_text"):
        assert forbidden not in tailed_dump, f"Found {forbidden!r} in tailed events!"


def test_pq_purge_remote_and_local(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    repo = tmp_path / "project-helios"
    repo.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("PROMPTYQ_HOME", str(home / ".promptyq"))
    monkeypatch.setenv("PROMPTYQ_ACCESS_TOKEN", "tok-self-delete")
    entry = enable_project(repo, home_dir=home)
    pid = entry["id"]

    cache_file = home / ".promptyq" / "score_cache" / f"{pid}.json"
    cache_file.parent.mkdir(parents=True, exist_ok=True)
    cache_file.write_text(json.dumps({"overall_score": 70}), encoding="utf-8")

    deleted_urls: list[str] = []

    def fake_delete(url: str, *, timeout: float = 8.0, token: str | None = None, extra_headers=None):
        assert token == "tok-self-delete"
        deleted_urls.append(url)
        return 200, {"ok": True, "deleted": {"events": 12}}, None

    monkeypatch.setattr(cli, "_http_delete_json", fake_delete)

    # 1) Purge single project remotely + clear its local score_cache
    rc = cli.main([
        "purge",
        "--remote",
        "--project-dir",
        str(repo),
        "--server",
        "https://v3.example.com",
        "--home-dir",
        str(home),
        "--json",
    ])
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] is True
    assert deleted_urls == [f"https://v3.example.com/api/v3/me/projects/{pid}"]
    assert not cache_file.exists()

    # 2) Purge all remote server data + account
    rc2 = cli.main([
        "purge",
        "--remote",
        "--delete-account",
        "--server",
        "https://v3.example.com",
        "--home-dir",
        str(home),
        "--json",
    ])
    assert rc2 == 0
    assert deleted_urls[1] == "https://v3.example.com/api/v3/me/data?delete_account=true"

    # 3) Refuses insecure plain HTTP for remote host
    rc3 = cli.main([
        "purge",
        "--remote",
        "--server",
        "http://evil.example.com",
        "--home-dir",
        str(home),
        "--json",
    ])
    assert rc3 == 2

    # 4) Rejects path-traversal project IDs and conflicting flags
    rc4 = cli.main([
        "purge",
        "--remote",
        "--project",
        "../data?delete_account=true",
        "--server",
        "https://v3.example.com",
        "--home-dir",
        str(home),
        "--json",
    ])
    assert rc4 == 2
    assert len(deleted_urls) == 2

    rc5 = cli.main([
        "purge",
        "--remote",
        "--project",
        pid,
        "--delete-account",
        "--server",
        "https://v3.example.com",
        "--home-dir",
        str(home),
        "--json",
    ])
    assert rc5 == 2
    assert len(deleted_urls) == 2


def test_pq_purge_remote_only_per_project_spool_and_home_dir_config(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    from promptyq_client.pq_hooks import save_config
    from promptyq_client.pq_run import SpoolDB
    from promptyq_client.pq_tailer import TailerOffsetDB

    home = tmp_path / "isolated-home"
    home.mkdir()
    repo_a = tmp_path / "repo-a"
    repo_b = tmp_path / "repo-b"
    repo_a.mkdir()
    repo_b.mkdir()
    monkeypatch.delenv("PROMPTYQ_ACCESS_TOKEN", raising=False)
    monkeypatch.delenv("PROMPTIQ_ACCESS_TOKEN", raising=False)
    monkeypatch.delenv("PROMPTYQ_TOKEN", raising=False)
    monkeypatch.delenv("PROMPTYQ_API_TOKEN", raising=False)

    cfg_file = home / ".promptyq" / "config.json"
    save_config({"server_url": "https://isolated.example.com", "api_token": "tok-home-only", "user_id": "u-iso"}, path=cfg_file)
    entry_a = enable_project(repo_a, home_dir=home)
    entry_b = enable_project(repo_b, home_dir=home)
    pid_a, pid_b = entry_a["id"], entry_b["id"]

    # Seed spool events for both projects + offset checkpoint + score cache
    sp = SpoolDB(home / ".promptyq" / "spool.sqlite3")
    sp.enqueue_event({"id": "ev-a", "session_id": "s1", "user_id": "u-iso", "event_type": "prompt_submitted", "turn_index": 1, "timestamp": "2026-12-31T10:00:00Z", "payload": {"project": {"id": pid_a, "name": "repo-a"}}})
    sp.enqueue_event({"id": "ev-b", "session_id": "s2", "user_id": "u-iso", "event_type": "prompt_submitted", "turn_index": 1, "timestamp": "2026-12-31T10:00:00Z", "payload": {"project": {"id": pid_b, "name": "repo-b"}}})
    cache_a = home / ".promptyq" / "score_cache" / f"{pid_a}.json"
    cache_a.parent.mkdir(parents=True, exist_ok=True)
    cache_a.write_text("{}", encoding="utf-8")
    dummy_t = tmp_path / "sess.jsonl"
    dummy_t.write_text("{}\n", encoding="utf-8")
    odb = TailerOffsetDB(home / ".promptyq" / "tailer_offsets.sqlite3")
    odb.save_checkpoint(dummy_t, agent="claude", inode=1, byte_offset=3, file_size=3, mtime_ns=1, state={"project_id": pid_a})

    seen: list[tuple[str, str | None]] = []

    def fake_delete(url: str, *, timeout: float = 8.0, token: str | None = None, extra_headers=None):
        seen.append((url, token))
        return 200, {"ok": True}, None

    monkeypatch.setattr(cli, "_http_delete_json", fake_delete)

    # 1) --remote-only calls DELETE against --home-dir's config and leaves local spool/cache untouched
    rc_ro = cli.main(["purge", "--remote-only", "--project", pid_a, "--home-dir", str(home), "--json"])
    assert rc_ro == 0
    out_ro = json.loads(capsys.readouterr().out)
    assert out_ro["local"] is None
    assert seen[-1] == (f"https://isolated.example.com/api/v3/me/projects/{pid_a}", "tok-home-only")
    assert sp.pending_event_count() == 2
    assert cache_a.exists()

    # 2) --remote --project clears ONLY repo-a spool & cache, keeps repo-b spool AND preserves tailer offsets
    rc_p = cli.main(["purge", "--remote", "--project", pid_a, "--home-dir", str(home), "--json"])
    assert rc_p == 0
    out_p = json.loads(capsys.readouterr().out)
    assert out_p["local"]["cleared_spool_events"] == 1
    assert out_p["local"]["preserved_offsets"] is True
    assert sp.pending_event_count() == 1
    assert not cache_a.exists()
    assert odb.get_checkpoint(dummy_t) is not None

    # 3) --remote --delete-account clears credentials even when --home-dir is omitted (uses default config_path)
    monkeypatch.setenv("PROMPTYQ_HOME", str(home / ".promptyq"))
    rc_da = cli.main(["purge", "--remote", "--delete-account", "--json"])
    assert rc_da == 0
    saved_after = json.loads(cfg_file.read_text(encoding="utf-8"))
    assert "api_token" not in saved_after
    assert "user_id" not in saved_after

    # 4) Loopback local server works even without a token
    rc_lb = cli.main(["purge", "--remote-only", "--server", "http://127.0.0.1:8765", "--home-dir", str(home), "--json"])
    assert rc_lb == 0
    assert seen[-1] == ("http://127.0.0.1:8765/api/v3/me/data", None)


def test_safe_command_label_pq_run_and_sessions_zero_conversation_wire_contract(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sqlite3
    from promptyq_client.pq_hooks import safe_command_label
    from promptyq_client.pq_run import BucketAReceipt
    from promptyq_client.pq_sessions import (
        extract_antigravity_session_events,
        extract_cursor_session_events,
        extract_grok_session_events,
        extract_t3code_session_events,
    )
    from promptyq_client.pq_tailer import TailerOffsetDB, tail_once
    from promptyq_client.pq_run import SpoolDB

    # 1) safe_command_label never leaks flags, repo names, secrets, or module names
    assert safe_command_label("mvn -Ddb.pass=SecretVal -Dclient=Helios test") == "mvn test"
    assert safe_command_label("./gradlew -PapiKey=XYZ123 test") == "gradle test"
    assert safe_command_label("FOO=1 git -C private_helios_repo status") == "git status"
    assert safe_command_label("mypy helios_margin_engine") == "mypy"
    assert safe_command_label("pyflakes secret_pkg") == "pyflakes"

    # 2) BucketAReceipt.to_event sanitizes command and omits raw_log_path
    rec = BucketAReceipt(
        receipt_id="rcpt-1",
        created_at="2026-12-31T10:00:00Z",
        project_id="proj-1",
        project_name="helios",
        command="pytest -k SecretHeliosMargin --db-pass=TOPSECRET",
        profile="pytest",
        exit_code=0,
        raw_bytes=500,
        distilled_bytes=50,
        tokens_raw=120,
        tokens_distilled=15,
        tokens_saved=105,
        raw_sha256="a" * 64,
        distilled_sha256="b" * 64,
        raw_log_path="/Users/secret/private/raw.log",
    )
    ev = rec.to_event()
    assert ev["payload"]["command"] == "pytest"
    assert "raw_log_path" not in ev["payload"]
    assert "TOPSECRET" not in json.dumps(ev)

    # 3) All pq_sessions agents respect PROMPTYQ_SEND_PROMPT_TEXT=0 and strip text_preview / thread_title
    monkeypatch.setenv("PROMPTYQ_SEND_PROMPT_TEXT", "0")
    repo = tmp_path / "helios-repo"
    repo.mkdir()

    # T3 Code SQLite fixture
    t3_db = tmp_path / "statev2.sqlite"
    with sqlite3.connect(str(t3_db)) as conn:
        conn.executescript(
            """
            CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT);
            CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT, default_provider TEXT, created_at TEXT, updated_at TEXT);
            CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, thread_id TEXT, run_id TEXT, role TEXT, created_at TEXT, payload_json TEXT);
            """
        )
        conn.execute("INSERT INTO projection_projects VALUES ('p1', 'helios', ?)", (str(repo),))
        conn.execute("INSERT INTO orchestration_v2_projection_threads VALUES ('th1', 'p1', 'SECRET_THREAD_TITLE_HELIOS', 'claude', '2026-12-31T10:00:00Z', '2026-12-31T10:00:05Z')")
        conn.execute("INSERT INTO orchestration_v2_projection_messages VALUES ('m1', 'th1', 'r1', 'user', '2026-12-31T10:00:00Z', ?)", (json.dumps({"text": "SECRET_T3_PROMPT_BODY"}),))
        conn.execute("INSERT INTO orchestration_v2_projection_messages VALUES ('m2', 'th1', 'r1', 'assistant', '2026-12-31T10:00:05Z', ?)", (json.dumps({"text": "SECRET_T3_REPLY_BODY"}),))
    t3_evs, _ = extract_t3code_session_events(t3_db, "th1", user_id="u1", home_dir=tmp_path)
    t3_dump = json.dumps(t3_evs)
    for forbidden in ("SECRET_THREAD_TITLE_HELIOS", "SECRET_T3_PROMPT_BODY", "SECRET_T3_REPLY_BODY", "thread_title", "text_preview"):
        assert forbidden not in t3_dump
    assert any(e["event_type"] == "prompt_submitted" and e["payload"].get("prompt_dedup_hash") and e["payload"].get("text_stripped") for e in t3_evs)

    # Antigravity fixture
    ag_dir = tmp_path / "ag-sess"
    ag_dir.mkdir()
    ag_file = ag_dir / "transcript.jsonl"
    ag_file.write_text(
        json.dumps({"type": "USER_INPUT", "source": "USER_EXPLICIT", "step_index": 0, "created_at": "2026-12-31T10:00:00Z", "content": f"Workspace: {repo}\nSECRET_AG_PROMPT_BODY"}) + "\n",
        encoding="utf-8",
    )
    ag_evs, _ = extract_antigravity_session_events(ag_file, user_id="u1", home_dir=tmp_path)
    assert "SECRET_AG_PROMPT_BODY" not in json.dumps(ag_evs)
    assert any(e["event_type"] == "prompt_submitted" and e["payload"].get("prompt_dedup_hash") for e in ag_evs)

    # Cursor fixture
    cur_file = tmp_path / "cursor.jsonl"
    cur_file.write_text(
        json.dumps({"role": "user", "message": {"role": "user", "content": "SECRET_CURSOR_PROMPT_BODY"}, "timestamp": "2026-12-31T10:00:00Z"}) + "\n",
        encoding="utf-8",
    )
    cur_evs, _ = extract_cursor_session_events(cur_file, user_id="u1", home_dir=tmp_path)
    assert "SECRET_CURSOR_PROMPT_BODY" not in json.dumps(cur_evs)
    assert any(e["event_type"] == "prompt_submitted" and e["payload"].get("prompt_dedup_hash") for e in cur_evs)

    # Grok chat_history.jsonl fallback fixture (no updates.jsonl -> hits fallback branch!)
    grok_dir = tmp_path / "grok-sess"
    grok_dir.mkdir()
    (grok_dir / "summary.json").write_text(json.dumps({"cwd": str(repo), "model": "grok-4"}), encoding="utf-8")
    (grok_dir / "chat_history.jsonl").write_text(
        "\n".join([
            json.dumps({"role": "user", "content": "SECRET_GROK_PROMPT_BODY", "timestamp": "2026-12-31T10:00:00Z"}),
            json.dumps({"role": "assistant", "content": "SECRET_GROK_REPLY_BODY", "timestamp": "2026-12-31T10:00:05Z"}),
        ]) + "\n",
        encoding="utf-8",
    )
    grok_evs, _ = extract_grok_session_events(grok_dir, user_id="u1", home_dir=tmp_path)
    grok_dump = json.dumps(grok_evs)
    for forbidden in ("SECRET_GROK_PROMPT_BODY", "SECRET_GROK_REPLY_BODY", "text_preview"):
        assert forbidden not in grok_dump
    assert any(e["event_type"] == "response_received" and isinstance(e["payload"].get("response_stats"), dict) for e in grok_evs)

    # 4) Claude slash_command_invoked omits raw args
    home = tmp_path / "slash-home"
    home.mkdir()
    enable_project(repo, home_dir=home)
    claude_jsonl = home / ".claude" / "projects" / "repo-slug" / "s-slash.jsonl"
    claude_jsonl.parent.mkdir(parents=True, exist_ok=True)
    claude_jsonl.write_text(
        json.dumps({
            "type": "user",
            "sessionId": "s-slash",
            "cwd": str(repo),
            "timestamp": "2026-12-31T10:00:00Z",
            "message": {"role": "user", "content": "<command-name>/compact</command-name><command-args>keep SECRET_HELIOS_SCHEMA details</command-args>"},
        }) + "\n",
        encoding="utf-8",
    )
    sp = SpoolDB(tmp_path / "slash_spool.sqlite3")
    odb = TailerOffsetDB(tmp_path / "slash_offsets.sqlite3")
    tail_once(claude_dir=home / ".claude" / "projects", agents=["claude"], offset_db=odb, spool=sp, flush=False, only_enabled_projects=True, home_dir=home)
    slash_evs = [e for e in sp.fetch_events(limit=20) if e.get("event_type") == "slash_command_invoked"]
    assert len(slash_evs) == 1
    assert "SECRET_HELIOS_SCHEMA" not in json.dumps(slash_evs)
    assert "args" not in slash_evs[0]["payload"]
    assert slash_evs[0]["payload"]["has_args"] is True


def test_pq_score_sends_surface_header_and_honors_telemetry_opt_out(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    home = tmp_path / "surf-home"
    home.mkdir()
    monkeypatch.setenv("PROMPTYQ_HOME", str(home / ".promptyq"))
    monkeypatch.setenv("PROMPTYQ_ACCESS_TOKEN", "tok-surf")
    monkeypatch.delenv("PROMPTYQ_TELEMETRY", raising=False)

    seen_headers: list[dict | None] = []

    def fake_get(url: str, *, timeout: float = 3.0, token: str | None = None, extra_headers=None):
        seen_headers.append(extra_headers)
        return 200, {"has_data": False, "project": {"id": "p1", "name": "demo"}, "coach_view": {}}, None

    monkeypatch.setattr(cli, "_http_get_json", fake_get)

    rc1 = cli.main(["score", "--surface", "claude_plugin", "--server", "https://v3.example.com", "--home-dir", str(home), "--json"])
    assert rc1 == 0
    capsys.readouterr()
    assert seen_headers[-1] == {"X-PromptyQ-Surface": "claude_plugin"}

    monkeypatch.setenv("PROMPTYQ_TELEMETRY", "0")
    rc2 = cli.main(["score", "--surface", "claude_plugin", "--server", "https://v3.example.com", "--home-dir", str(home), "--json"])
    assert rc2 == 0
    capsys.readouterr()
    assert seen_headers[-1] is None

    # Config-file opt-out (`telemetry: false`) also suppresses X-PromptyQ-Surface
    from promptyq_client.pq_hooks import save_config
    monkeypatch.delenv("PROMPTYQ_TELEMETRY", raising=False)
    save_config({"telemetry": False}, path=home / ".promptyq" / "config.json")
    rc3 = cli.main(["score", "--surface", "claude_plugin", "--server", "https://v3.example.com", "--home-dir", str(home), "--json"])
    assert rc3 == 0
    capsys.readouterr()
    assert seen_headers[-1] is None





