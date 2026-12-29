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
