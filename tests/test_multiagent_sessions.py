"""Comprehensive cross-platform (macOS + Windows) tests for multi-agent discovery,
session-scoped ingestion, folderless General/Scratch handling, hooks/plugins, and
the cross-platform MiniLoopbackBridge.
"""
from __future__ import annotations

import json
import sqlite3
import urllib.error
import urllib.request
from pathlib import Path

from promptyq_client.cli import main as cli_main
from promptyq_client.pq_hooks import (
    check_antigravity_statusline,
    check_hooks_installed,
    install_antigravity_statusline,
    install_hooks,
    uninstall_hooks,
)
from promptyq_client.pq_mini_bridge import MiniLoopbackBridge
from promptyq_client.pq_run import SpoolDB
from promptyq_client.pq_sessions import (
    GENERAL_SCRATCH_PROJECT_ID,
    GENERAL_SCRATCH_PROJECT_NAME,
    classify_workspace,
    decode_cursor_project_slug,
    discover_sessions,
    evaluate_session_local,
    extract_antigravity_human_prompt,
    extract_cursor_human_prompt,
    extract_grok_session_events,
    extract_t3code_session_events,
    is_scratch_workspace,
)


def _seed_t3_db(db_path: Path, workspace_root: str, conv_id: str) -> None:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(db_path)
    con.executescript(
        """
        CREATE TABLE projection_projects (
            project_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            workspace_root TEXT NOT NULL,
            deleted_at TEXT
        );
        CREATE TABLE orchestration_v2_projection_threads (
            thread_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            title TEXT NOT NULL,
            default_provider TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT
        );
        CREATE TABLE orchestration_v2_projection_messages (
            message_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            run_id TEXT,
            role TEXT NOT NULL,
            created_at TEXT NOT NULL,
            payload_json TEXT
        );
        CREATE TABLE orchestration_v2_projection_turn_items (
            turn_item_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            run_id TEXT,
            ordinal INTEGER,
            type TEXT NOT NULL,
            status TEXT,
            updated_at TEXT NOT NULL,
            payload_json TEXT
        );
        """
    )
    con.execute(
        "INSERT INTO projection_projects VALUES (?, ?, ?, NULL)",
        ("proj-1", "demo-repo", workspace_root),
    )
    con.execute(
        "INSERT INTO projection_projects VALUES (?, ?, ?, NULL)",
        ("proj-scratch", "No project", str(db_path.parent.parent / "scratch")),
    )
    con.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL)",
        ("thr-main", "proj-1", "Build agent session picker", "antigravity", "2026-12-28T10:00:00Z", "2026-12-29T12:00:00Z"),
    )
    # Subagent thread and imported Claude thread must be excluded from top-level T3 sessions
    con.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL)",
        ("thread:subagent:abc", "proj-1", "Code Reviewer", "antigravity", "2026-12-29T11:00:00Z", "2026-12-29T11:05:00Z"),
    )
    con.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL)",
        ("import:claudeAgent:old", "proj-1", "Imported Claude", "claudeAgent", "2026-12-29T11:00:00Z", "2026-12-29T11:05:00Z"),
    )
    con.execute(
        "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL)",
        ("thr-scratch", "proj-scratch", "Quick folderless question", "antigravity", "2026-12-29T11:30:00Z", "2026-12-29T11:35:00Z"),
    )
    con.execute(
        "INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)",
        ("m1", "thr-main", "run-1", "user", "2026-12-29T11:50:00Z", json.dumps({"text": "Fix api.py and run pytest -q (token sk-ant-secret12345678901234567890)"})),
    )
    con.execute(
        "INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)",
        ("m2", "thr-main", "run-1", "assistant", "2026-12-29T11:51:00Z", json.dumps({"text": "Updated api.py and verified tests."})),
    )
    con.execute(
        "INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)",
        ("m3", "thr-scratch", "run-s1", "user", "2026-12-29T11:31:00Z", json.dumps({"text": "Explain Python asyncio TaskGroup"})),
    )
    con.execute(
        "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (
            f"turn-item:provider:antigravity:native-item:provider-instance%3Aantigravity%3A{conv_id}%3Atool%3A1",
            "thr-main",
            "run-1",
            1,
            "file_change",
            "completed",
            "2026-12-29T11:50:20Z",
            json.dumps({"fileName": str(Path(workspace_root) / "api.py")}),
        ),
    )
    con.execute(
        "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (
            f"turn-item:provider:antigravity:native-item:provider-instance%3Aantigravity%3A{conv_id}%3Atool%3A2",
            "thr-main",
            "run-1",
            2,
            "command_execution",
            "completed",
            "2026-12-29T11:50:40Z",
            json.dumps({"input": "pytest -q tests/test_api.py", "exitCode": 0, "output": "5 passed"}),
        ),
    )
    con.execute(
        "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (
            f"turn-item:provider:antigravity:native-item:provider-instance%3Aantigravity%3A{conv_id}%3Atool%3A3",
            "thr-main",
            "run-1",
            3,
            "subagent",
            "completed",
            "2026-12-29T11:50:55Z",
            json.dumps({
                "subagentId": "sub-1",
                "title": "Read-Only Code Reviewer",
                "startedAt": "2026-12-29T11:50:42Z",
                "completedAt": "2026-12-29T11:50:55Z",
                "status": "completed",
            }),
        ),
    )
    con.commit()
    con.close()


def test_cross_platform_scratch_classification_and_cursor_slugs(tmp_path: Path) -> None:
    fake_home = tmp_path / "home"
    real_repo = fake_home / "my-cool-repo"
    real_repo.mkdir(parents=True)

    # POSIX & Windows scratch/folderless workspaces map cleanly to canonical general-scratch
    for scratch_path in (
        "",
        "/",
        "C:\\",
        "D:/",
        str(fake_home),
        "/tmp/foo",
        "/private/var/folders/ab/cd/T/x",
        "C:\\Users\\alice\\AppData\\Local\\Temp\\abc",
        "C:\\Users\\alice\\AppData\\Roaming\\Claude\\scratch-workspaces\\id\\scratch-2026-12-29-1234",
        "/Users/dhruv/Library/Application Support/Claude/scratch-workspaces/a/b/scratch-2026-12-29-462e23",
        "/Users/dhruv/.t3/scratch",
        "empty-window",
    ):
        assert is_scratch_workspace(scratch_path, home_dir=fake_home), f"expected scratch: {scratch_path!r}"
        cls = classify_workspace(scratch_path, home_dir=fake_home)
        assert cls["id"] == GENERAL_SCRATCH_PROJECT_ID
        assert cls["name"] == GENERAL_SCRATCH_PROJECT_NAME
        assert cls["is_scratch"] is True

    real_cls = classify_workspace(str(real_repo), home_dir=fake_home)
    assert real_cls["is_scratch"] is False
    assert real_cls["name"] == "my-cool-repo"
    assert real_cls["id"] != GENERAL_SCRATCH_PROJECT_ID

    # Cursor slug decoding works for POSIX hyphenated repos AND Windows drive slugs
    posix_slug = str(real_repo).lstrip("/").replace("/", "-")
    assert decode_cursor_project_slug(posix_slug, home_dir=fake_home) == str(real_repo)
    assert decode_cursor_project_slug("empty-window", home_dir=fake_home) == ""
    win_decoded = decode_cursor_project_slug("C-Users-alice-myrepo", home_dir=fake_home)
    assert win_decoded.startswith("C:\\") and win_decoded.endswith("myrepo")


def test_prompt_wrapper_stripping_for_antigravity_and_cursor() -> None:
    ag_raw = (
        "<USER_REQUEST>\n<t3_code_instructions>long system prompt</t3_code_instructions>\n"
        "<user_request>\nRefactor login flow with CSRF check\n</user_request>"
        "<runtime_info>harness</runtime_info>\n</USER_REQUEST>"
    )
    assert extract_antigravity_human_prompt(ag_raw) == "Refactor login flow with CSRF check"

    cur_raw = "<timestamp>Friday, Aug 14, 2026</timestamp>\n<user_query>\nAdd unit tests for auth.py\n</user_query>"
    assert extract_cursor_human_prompt(cur_raw) == "Add unit tests for auth.py"
    assert extract_cursor_human_prompt("<ide_opened_file>foo.ts</ide_opened_file>") == ""


def test_discover_and_extract_all_seven_agents(tmp_path: Path, monkeypatch) -> None:
    fake_home = tmp_path / "userhome"
    repo_dir = fake_home / "demo-repo"
    repo_dir.mkdir(parents=True)
    # Isolate env overrides so host ~/.claude etc. are never scanned
    for var in (
        "PROMPTYQ_CLAUDE_DIR",
        "PQ_CLAUDE_DIR",
        "PROMPTYQ_CODEX_DIR",
        "PQ_CODEX_DIR",
        "CODEX_HOME",
        "PROMPTYQ_GEMINI_DIR",
        "PQ_GEMINI_DIR",
        "PROMPTYQ_T3_DIR",
        "T3_USERDATA_DIR",
        "PROMPTYQ_ANTIGRAVITY_DIR",
        "PROMPTYQ_CURSOR_DIR",
        "CURSOR_HOME",
        "PROMPTYQ_GROK_DIR",
        "GROK_HOME",
    ):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("PROMPTYQ_HOME", str(fake_home / ".promptyq"))

    # 1. Claude Code (scratch workspace + subagent excluded)
    claude_dir = fake_home / ".claude" / "projects" / "-scratch"
    claude_dir.mkdir(parents=True)
    claude_file = claude_dir / "claude-sess-1.jsonl"
    claude_file.write_text(
        json.dumps({
            "type": "user",
            "sessionId": "claude-sess-1",
            "cwd": str(fake_home / "Library/Application Support/Claude/scratch-workspaces/u/p/scratch-2026-12-29-abc123"),
            "timestamp": "2026-12-29T12:10:00Z",
            "message": {"content": "<pasted_content id=\"x\">Write a FastAPI health check endpoint</pasted_content>"},
        }) + "\n",
        encoding="utf-8",
    )
    sub_claude = claude_dir / "subagents" / "agent-sub.jsonl"
    sub_claude.parent.mkdir(parents=True)
    sub_claude.write_text(
        json.dumps({"type": "user", "sessionId": "sub-only", "message": {"content": "Internal subagent brief"}}) + "\n",
        encoding="utf-8",
    )

    # 2. T3 Code + linked Antigravity ACP brain transcript for token enrichment
    ag_conv_linked = "11111111-2222-3333-4444-555555555555"
    t3_db = fake_home / ".t3" / "userdata" / "statev2.sqlite"
    _seed_t3_db(t3_db, str(repo_dir), ag_conv_linked)
    t3_ag_tr = (
        fake_home
        / ".t3"
        / "userdata"
        / "providers"
        / "antigravity"
        / "hash1"
        / "antigravity-acp"
        / "brain"
        / ag_conv_linked
        / ".system_generated"
        / "logs"
        / "transcript.jsonl"
    )
    t3_ag_tr.parent.mkdir(parents=True)
    t3_ag_tr.write_text(
        json.dumps({
            "step_index": 1,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "created_at": "2026-12-29T11:50:10Z",
            "model": "gemini-4-neon",
            "input_tokens": 12000,
            "cache_read_tokens": 9000,
            "output_tokens": 450,
        }) + "\n",
        encoding="utf-8",
    )

    # 3. Standalone Antigravity CLI (`agy`) + subagent brain (0 USER_INPUT)
    ag_standalone = (
        fake_home
        / ".gemini"
        / "antigravity-cli"
        / "brain"
        / "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        / ".system_generated"
        / "logs"
        / "transcript.jsonl"
    )
    ag_standalone.parent.mkdir(parents=True)
    ag_standalone.write_text(
        "\n".join([
            json.dumps({"step_index": 0, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "content": f"Active Workspaces:\n- {repo_dir}"}),
            json.dumps({"step_index": 1, "source": "USER_EXPLICIT", "type": "USER_INPUT", "created_at": "2026-12-29T12:05:00Z", "content": "<USER_REQUEST>Add retry backoff to client.py</USER_REQUEST>"}),
            json.dumps({"step_index": 2, "source": "MODEL", "type": "PLANNER_RESPONSE", "created_at": "2026-12-29T12:05:05Z", "model": "gemini-4-neon", "input_tokens": 4000, "cache_read_tokens": 2000, "output_tokens": 300, "tool_calls": [{"name": "run_command", "args": {"CommandLine": "pytest -q"}}]}),
            json.dumps({"step_index": 3, "source": "MODEL", "type": "GENERIC", "created_at": "2026-12-29T12:05:08Z", "exit_code": 0, "content": "3 passed"}),
        ]) + "\n",
        encoding="utf-8",
    )
    ag_sub_brain = (
        fake_home / ".gemini" / "antigravity-cli" / "brain" / "sub-brain-only" / ".system_generated" / "logs" / "transcript.jsonl"
    )
    ag_sub_brain.parent.mkdir(parents=True)
    ag_sub_brain.write_text(json.dumps({"step_index": 0, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "content": "subagent"}) + "\n", encoding="utf-8")

    # 4. Codex CLI
    codex_file = fake_home / ".codex" / "sessions" / "2026" / "12" / "29" / "rollout-codex-1.jsonl"
    codex_file.parent.mkdir(parents=True)
    codex_file.write_text(
        "\n".join([
            json.dumps({"type": "session_meta", "payload": {"id": "codex-sess-1", "cwd": str(repo_dir)}}),
            json.dumps({"type": "event_msg", "payload": {"type": "user_message", "message": "Audit SQL queries for injection"}}),
        ]) + "\n",
        encoding="utf-8",
    )

    # 5. Cursor IDE (`agent-transcripts`, excluding `subagents`)
    slug = str(repo_dir).lstrip("/").replace("/", "-")
    cursor_file = fake_home / ".cursor" / "projects" / slug / "agent-transcripts" / "cur-uuid-1" / "cur-uuid-1.jsonl"
    cursor_file.parent.mkdir(parents=True)
    cursor_file.write_text(
        "\n".join([
            json.dumps({"role": "user", "message": {"content": [{"type": "text", "text": "<timestamp>now</timestamp>\n<user_query>\nRefactor auth middleware\n</user_query>"}]}}),
            json.dumps({"role": "assistant", "message": {"content": [{"type": "text", "text": "Done."}, {"type": "tool_use", "name": "StrReplace", "input": {"path": "src/auth.ts"}}, {"type": "tool_use", "name": "Shell", "input": {"command": "npx vitest run"}}]}}),
        ]) + "\n",
        encoding="utf-8",
    )

    # 6. Gemini CLI
    gem_file = fake_home / ".gemini" / "tmp" / "proj1" / "chats" / "session-gem-1.json"
    gem_file.parent.mkdir(parents=True)
    gem_file.write_text(
        json.dumps({
            "sessionId": "gem-sess-1",
            "cwd": str(repo_dir),
            "messages": [{"id": "g1", "type": "user", "content": "Optimize SQLite index on events"}],
        }),
        encoding="utf-8",
    )

    # 7. Grok CLI (`updates.jsonl` + `summary.json` + `signals.json`)
    grok_dir = fake_home / ".grok" / "sessions" / "enc-proj" / "grok-uuid-1"
    grok_dir.mkdir(parents=True)
    (grok_dir / "summary.json").write_text(
        json.dumps({"session_id": "grok-uuid-1", "cwd": str(repo_dir), "title": "Add rate limiter", "model": "grok-code-1"}),
        encoding="utf-8",
    )
    (grok_dir / "updates.jsonl").write_text(
        "\n".join([
            json.dumps({"timestamp": 1767010000, "method": "session/update", "params": {"update": {"sessionUpdate": "user_message_chunk", "content": {"text": "Add rate limiter "}}}}),
            json.dumps({"timestamp": 1767010001, "method": "session/update", "params": {"update": {"sessionUpdate": "user_message_chunk", "content": {"text": "to /login"}}}}),
            json.dumps({"timestamp": 1767010005, "method": "session/update", "params": {"update": {"sessionUpdate": "tool_call", "title": "edit_file", "input": {"path": "auth.py"}}}}),
            json.dumps({"timestamp": 1767010008, "method": "session/update", "params": {"update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "Rate limiter added."}}}}),
        ]) + "\n",
        encoding="utf-8",
    )
    (grok_dir / "signals.json").write_text(json.dumps({"input_tokens": 2200, "output_tokens": 310, "cache_read_tokens": 1100}), encoding="utf-8")

    # Discover across all 7 agents!
    catalog = discover_sessions(days=365, limit=50, home_dir=fake_home)
    agents_by_id = {a["id"]: a for a in catalog["agents"]}
    for aid in ("claude", "t3code", "antigravity", "codex", "cursor", "gemini", "grok"):
        assert agents_by_id[aid]["detected"] is True, f"agent {aid} not detected"
        assert agents_by_id[aid]["session_count"] >= 1, f"agent {aid} has 0 sessions"

    # Verify subagent & imported sessions were NOT leaked, and scratch sessions map to General / Scratch
    sids = {s["session_id"] for s in catalog["sessions"]}
    assert "t3:thr-main" in sids
    assert "t3:thr-scratch" in sids
    assert "t3:thread:subagent:abc" not in sids
    assert "t3:import:claudeAgent:old" not in sids
    assert f"ag:{ag_conv_linked}" not in sids  # linked to T3 -> not duplicated under standalone antigravity!
    assert "ag:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" in sids
    assert "ag:sub-brain-only" not in sids
    assert "cursor:cur-uuid-1" in sids
    assert "grok:grok-uuid-1" in sids

    by_sid = {s["session_id"]: s for s in catalog["sessions"]}
    assert by_sid["claude-sess-1"]["project_id"] == GENERAL_SCRATCH_PROJECT_ID
    assert by_sid["claude-sess-1"]["is_scratch"] is True
    assert "<pasted_content" not in by_sid["claude-sess-1"]["title"]
    assert by_sid["t3:thr-scratch"]["project_id"] == GENERAL_SCRATCH_PROJECT_ID

    # Verify T3 Code extraction enriches Antigravity token usage AND redacts secrets!
    t3_events, t3_meta = extract_t3code_session_events(t3_db, "t3:thr-main", user_id="u1", home_dir=fake_home)
    assert t3_meta["project"]["name"] == "demo-repo"
    types = {e["event_type"] for e in t3_events}
    assert {"prompt_submitted", "response_received", "file_edited", "test_run", "subagent_stopped", "turn_completed"} <= types
    prompt_ev = next(e for e in t3_events if e["event_type"] == "prompt_submitted")
    assert "sk-ant-secret12345678901234567890" not in prompt_ev["payload"]["prompt"]
    turn_ev = next(e for e in t3_events if e["event_type"] == "turn_completed")
    assert turn_ev["payload"]["tokens_in"] == 12000
    assert turn_ev["payload"]["cache_read_tokens"] == 9000

    # Verify Grok extraction coalesces streamed user chunks + signals.json usage
    g_events, g_meta = extract_grok_session_events(grok_dir, user_id="u1", home_dir=fake_home)
    assert g_meta["agent"] == "grok"
    g_prompt = next(e for e in g_events if e["event_type"] == "prompt_submitted")
    assert g_prompt["payload"]["prompt"] == "Add rate limiter to /login"
    assert any(e["event_type"] == "turn_completed" and e["payload"]["tokens_in"] == 2200 for e in g_events)

    # Verify evaluate_session_local spools events for T3, Cursor, Grok, and scratch Claude sessions
    spool = SpoolDB(fake_home / ".promptyq" / "spool.sqlite3")
    res_t3 = evaluate_session_local(agent="t3code", session_id="t3:thr-main", flush=False, home_dir=fake_home, spool=spool)
    assert res_t3["ok"] is True
    assert res_t3["prompts_count"] == 1
    assert res_t3["events_queued"] == len(t3_events)

    res_cur = evaluate_session_local(agent="cursor", session_id="cursor:cur-uuid-1", flush=False, home_dir=fake_home, spool=spool)
    assert res_cur["ok"] is True
    assert res_cur["prompts_count"] == 1

    res_scratch = evaluate_session_local(agent="claude", session_id="claude-sess-1", flush=False, home_dir=fake_home, spool=spool)
    assert res_scratch["ok"] is True
    assert res_scratch["project_id"] == GENERAL_SCRATCH_PROJECT_ID

    # Verify CLI subcommands (`pq agents`, `pq sessions`, `pq evaluate-session`)
    assert cli_main(["agents", "--home-dir", str(fake_home), "--days", "365", "--json"]) == 0
    assert cli_main(["sessions", "--home-dir", str(fake_home), "--days", "365", "--include-agents", "--json"]) == 0
    assert cli_main(["evaluate-session", "--agent", "grok", "--session-id", "grok:grok-uuid-1", "--home-dir", str(fake_home), "--no-flush", "--json"]) == 0


def test_cursor_grok_hooks_and_antigravity_statusline_and_grok_manifest(tmp_path: Path) -> None:
    fake_home = tmp_path / "h"
    fake_home.mkdir()

    res = install_hooks(("cursor", "grok"), home_dir=fake_home, pq_cmd="pq")
    assert res["cursor"]["status"] == "installed"
    assert res["grok"]["status"] == "installed"
    chk = check_hooks_installed(("cursor", "grok"), home_dir=fake_home)
    assert chk["cursor"]["installed"] is True
    assert chk["grok"]["installed"] is True
    cur_doc = json.loads((fake_home / ".cursor" / "hooks.json").read_text(encoding="utf-8"))
    assert cur_doc["version"] == 1
    assert "beforeSubmitPrompt" in cur_doc["hooks"]

    unres = uninstall_hooks(("cursor", "grok"), home_dir=fake_home)
    assert unres["cursor"]["removed"] > 0
    assert unres["grok"]["removed"] > 0

    ag_sl = install_antigravity_statusline(home_dir=fake_home, pq_cmd="pq")
    assert ag_sl["status"] == "installed"
    assert check_antigravity_statusline(home_dir=fake_home)["installed"] is True

    # Verify .grok-plugin/marketplace.json exists and matches package version
    repo_root = Path(__file__).resolve().parents[1]
    grok_mkt = json.loads((repo_root / ".grok-plugin" / "marketplace.json").read_text(encoding="utf-8"))
    assert grok_mkt["name"] == "promptyq"
    assert grok_mkt["plugins"][0]["version"] == "3.4.1"


def test_mini_loopback_bridge_local_sessions_and_csrf(tmp_path: Path, monkeypatch) -> None:
    fake_home = tmp_path / "bridgehome"
    grok_dir = fake_home / ".grok" / "sessions" / "p" / "s1"
    grok_dir.mkdir(parents=True)
    (grok_dir / "summary.json").write_text(json.dumps({"session_id": "s1", "cwd": "", "title": "Bridge test"}), encoding="utf-8")
    (grok_dir / "chat_history.jsonl").write_text(json.dumps({"type": "User", "content": "Hello bridge"}) + "\n", encoding="utf-8")
    monkeypatch.setenv("PROMPTYQ_HOME", str(fake_home / ".promptyq"))

    bridge = MiniLoopbackBridge("https://v3.92-5-14-65.sslip.io", home_dir=fake_home, token="")
    url = bridge.start()
    try:
        # Verify loopback bridge automatically attaches client_version on /mini so Solo Launch Gate returns 200
        with urllib.request.urlopen(f"{url}/api/v3/me/local-sessions?days=365", timeout=5) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert any(s["session_id"] == "grok:s1" for s in data["sessions"])

        # POST without CSRF header must be rejected with 403
        req_no_csrf = urllib.request.Request(
            f"{url}/api/v3/me/local-evaluate-session",
            data=json.dumps({"agent": "grok", "session_id": "grok:s1"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            urllib.request.urlopen(req_no_csrf, timeout=5)
            assert False, "Expected 403 without X-PromptyQ-CSRF header"
        except urllib.error.HTTPError as err:
            assert err.code == 403
        # Proxied POST without CSRF header must ALSO be rejected with 403
        req_proxy_no_csrf = urllib.request.Request(
            f"{url}/api/v3/me/projects/tracking",
            data=json.dumps({"project_id": "p1", "enabled": True}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            urllib.request.urlopen(req_proxy_no_csrf, timeout=5)
            assert False, "Expected 403 on proxied POST without X-PromptyQ-CSRF header"
        except urllib.error.HTTPError as err:
            assert err.code == 403

        # DNS rebinding check: non-loopback Host header rejected with 403
        req_bad_host = urllib.request.Request(
            f"{url}/api/v3/me/local-sessions",
            headers={"Host": "evil.example.com:8765"},
            method="GET",
        )
        try:
            urllib.request.urlopen(req_bad_host, timeout=5)
            assert False, "Expected 403 for non-loopback Host header"
        except urllib.error.HTTPError as err:
            assert err.code == 403
    finally:
        bridge.stop()

    # Deterministic local upstream check: bridge injects client_version on /mini and forces Accept-Encoding: identity
    from http.server import BaseHTTPRequestHandler, HTTPServer
    import threading

    seen: dict = {}

    class _StubUpstream(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_GET(self):
            seen["path"] = self.path
            seen["ae"] = self.headers.get("Accept-Encoding")
            body = b"<html>ok</html>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    upstream = HTTPServer(("127.0.0.1", 0), _StubUpstream)
    u_thread = threading.Thread(target=upstream.serve_forever, daemon=True)
    u_thread.start()
    u_port = upstream.server_address[1]
    bridge2 = MiniLoopbackBridge(f"http://127.0.0.1:{u_port}", home_dir=fake_home, token="")
    url2 = bridge2.start()
    try:
        req_mini = urllib.request.Request(f"{url2}/mini", headers={"Accept-Encoding": "gzip, br"})
        with urllib.request.urlopen(req_mini, timeout=5) as resp:
            assert resp.status == 200
            assert resp.read() == b"<html>ok</html>"
        assert "client_version=" in seen.get("path", "")
        assert seen.get("ae") == "identity"
    finally:
        bridge2.stop()
        upstream.shutdown()
        upstream.server_close()


def test_registry_preserves_evaluated_sessions_and_cursor_hook_mapping(tmp_path: Path, monkeypatch) -> None:
    from promptyq_client.pq_hooks import _canonical_event_type
    from promptyq_client.pq_projects import load_projects_registry, save_projects_registry

    fake_home = tmp_path / "home_reg"
    monkeypatch.setenv("PROMPTYQ_HOME", str(fake_home / ".promptyq"))
    save_projects_registry(
        {
            "opt_in_only": True,
            "active_project_id": "general-scratch",
            "active_session_id": "t3:thr-1",
            "active_agent": "t3code",
            "evaluated_sessions": {
                "t3:thr-1": {
                    "session_id": "t3:thr-1",
                    "agent": "t3code",
                    "project_id": "general-scratch",
                    "project_name": "General / Scratch",
                    "title": "Test thread",
                    "evaluated_at": "2026-12-29T12:00:00Z",
                }
            },
            "projects": {},
        },
        home_dir=fake_home,
    )
    loaded = load_projects_registry(home_dir=fake_home)
    assert loaded.get("active_session_id") == "t3:thr-1"
    assert loaded.get("active_agent") == "t3code"
    assert "t3:thr-1" in (loaded.get("evaluated_sessions") or {})

    assert _canonical_event_type("cursor", "beforeSubmitPrompt") == "prompt_submitted"
    assert _canonical_event_type("cursor", "beforeToolUse") == "tool_started"
    assert _canonical_event_type("cursor", "stop") == "response_received"
    assert _canonical_event_type("cursor", "sessionEnd") == "session_ended"


def _make_t3_db_with_diffs_and_checkpoints(db_path: Path, ws_root: str) -> None:
    from datetime import datetime, timezone

    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    try:
        conn.executescript(
            """
            CREATE TABLE projection_projects (
                project_id TEXT PRIMARY KEY,
                title TEXT,
                workspace_root TEXT
            );
            CREATE TABLE orchestration_v2_projection_threads (
                thread_id TEXT PRIMARY KEY,
                project_id TEXT,
                title TEXT,
                default_provider TEXT,
                created_at TEXT,
                updated_at TEXT,
                deleted_at TEXT
            );
            CREATE TABLE orchestration_v2_projection_messages (
                message_id TEXT PRIMARY KEY,
                thread_id TEXT,
                run_id TEXT,
                role TEXT,
                created_at TEXT,
                payload_json TEXT
            );
            CREATE TABLE orchestration_v2_projection_turn_items (
                turn_item_id TEXT PRIMARY KEY,
                thread_id TEXT,
                run_id TEXT,
                ordinal INTEGER,
                type TEXT,
                status TEXT,
                updated_at TEXT,
                payload_json TEXT
            );
            CREATE TABLE orchestration_v2_projection_checkpoints (
                checkpoint_id TEXT PRIMARY KEY,
                thread_id TEXT,
                run_id TEXT,
                status TEXT,
                captured_at TEXT,
                payload_json TEXT
            );
            """
        )
        now = datetime.now(timezone.utc).isoformat()
        conn.execute(
            "INSERT INTO projection_projects VALUES (?, ?, ?)",
            ("proj-vps", "vps-api", ws_root),
        )
        conn.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL)",
            ("thr-vps-1", "proj-vps", "Harden auth middleware", "antigravity", now, now),
        )
        conn.execute(
            "INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)",
            ("m-1", "thr-vps-1", "run-1", "user", now, json.dumps({"text": "Fix JWT validation in app/auth.py and add tests."})),
        )
        conn.execute(
            "INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)",
            ("m-2", "thr-vps-1", "run-1", "assistant", now, json.dumps({"text": "Updated app/auth.py and verified tests."})),
        )
        raw_diff = (
            f"--- {ws_root}/app/auth.py\n"
            f"+++ {ws_root}/app/auth.py\n"
            "@@ -10,3 +10,5 @@\n"
            " def verify(tok):\n"
            "-    return True\n"
            "+    api_key = 'sk-proj-1234567890abcdefghijklmnop'\n"
            "+    return bool(tok and api_key)\n"
        )
        conn.execute(
            "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "item-fc-1",
                "thr-vps-1",
                "run-1",
                1,
                "file_change",
                "completed",
                now,
                json.dumps({"fileName": f"{ws_root}/app/auth.py", "diffStr": raw_diff}),
            ),
        )
        # Failed edit whose diffStr is an error string (must be skipped cleanly)
        conn.execute(
            "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "item-fc-fail",
                "thr-vps-1",
                "run-1",
                2,
                "file_change",
                "failed",
                now,
                json.dumps({"fileName": f"{ws_root}/app/broken.py", "diffStr": "no edits were applied; target not found"}),
            ),
        )
        # Checkpoint capturing a shell-edited file not in file_change items
        conn.execute(
            "INSERT INTO orchestration_v2_projection_checkpoints VALUES (?, ?, ?, ?, ?, ?)",
            (
                "cp-1",
                "thr-vps-1",
                "run-1",
                "completed",
                now,
                json.dumps({
                    "files": [
                        {"path": "app/auth.py", "kind": "modified", "additions": 2, "deletions": 1},
                        {"path": "scripts/deploy.sh", "kind": "modified", "additions": 4, "deletions": 1},
                    ]
                }),
            ),
        )
        conn.commit()
    finally:
        conn.close()


def test_t3code_extracts_diff_snapshot_and_checkpoints_with_redaction(tmp_path: Path) -> None:
    from promptyq_client.pq_sessions import extract_t3code_session_events

    fake_home = tmp_path / "vps_home"
    ws_root = str(fake_home / "vps-api")
    db_path = fake_home / ".t3" / "userdata" / "statev2.sqlite"
    _make_t3_db_with_diffs_and_checkpoints(db_path, ws_root)

    events, meta = extract_t3code_session_events(
        db_path,
        "t3:thr-vps-1",
        user_id="anon_test",
        home_dir=fake_home,
        host_label="vps-eu",
    )
    assert meta["host_label"] == "vps-eu"

    prompts = [e for e in events if e["event_type"] == "prompt_submitted"]
    assert len(prompts) == 1
    assert prompts[0]["payload"]["host_label"] == "vps-eu"

    # Failed file_change must be skipped
    edited = [e for e in events if e["event_type"] == "file_edited"]
    assert len(edited) == 1
    assert edited[0]["payload"]["file_path"] == "app/auth.py"
    assert edited[0]["payload"]["added"] == 2
    assert edited[0]["payload"]["removed"] == 1

    snaps = [e for e in events if e["event_type"] == "diff_snapshot"]
    assert len(snaps) == 1
    snap_payload = snaps[0]["payload"]
    assert snap_payload["host_label"] == "vps-eu"
    assert "diff --git a/app/auth.py b/app/auth.py" in snap_payload["patch"]
    assert str(fake_home) not in snap_payload["patch"]  # repo-relative only
    assert "sk-proj-1234567890abcdefghijklmnop" not in snap_payload["patch"]  # secret redacted

    files_by_path = {f["path"]: f for f in snap_payload["files"]}
    assert set(files_by_path.keys()) == {"app/auth.py", "scripts/deploy.sh"}
    assert files_by_path["app/auth.py"]["added"] == 2
    assert files_by_path["app/auth.py"]["removed"] == 1
    assert files_by_path["scripts/deploy.sh"]["added"] == 4
    assert files_by_path["scripts/deploy.sh"]["removed"] == 1


def test_pq_link_export_import_and_security_guards(tmp_path: Path, monkeypatch, capsys) -> None:
    import io
    import os
    import sys
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer
    from promptyq_client import cli
    from promptyq_client.pq_hooks import load_config, save_config

    mac_home = tmp_path / "mac_home"
    vps_home = tmp_path / "vps_home"
    mac_home.mkdir()
    vps_home.mkdir()

    # Stub loopback server verifying Bearer token on /me
    class _AuthStub(BaseHTTPRequestHandler):
        def log_message(self, *args):
            return

        def do_GET(self):
            auth = self.headers.get("Authorization") or ""
            if self.path == "/me" and auth == "Bearer pq_tok_shared_12345":
                body = json.dumps({"user": {"id": "anon_shared001"}}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_response(401)
                self.end_headers()

    srv = HTTPServer(("127.0.0.1", 0), _AuthStub)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        base_url = f"http://127.0.0.1:{port}"
        save_config(
            {
                "server_url": base_url,
                "token": "pq_tok_shared_12345",
                "api_token": "pq_tok_shared_12345",
                "device_id": "dev-shared-001",
                "user_id": "anon_shared001",
            },
            path=mac_home / ".promptyq" / "config.json",
        )

        # 1. Export link bundle from Mac
        rc_exp = cli.main(["link", "--export", "--home-dir", str(mac_home)])
        assert rc_exp == 0
        exported = capsys.readouterr().out.strip()
        bundle = json.loads(exported)
        assert bundle["token"] == "pq_tok_shared_12345"
        assert bundle["device_id"] == "dev-shared-001"

        # 2. Import link bundle on VPS via stdin + verify via /me + set host_label
        monkeypatch.setattr(sys, "stdin", io.StringIO(exported))
        rc_imp = cli.main(["link", "--from-stdin", "--label", "vps-1", "--home-dir", str(vps_home), "--json"])
        assert rc_imp == 0
        imp_res = json.loads(capsys.readouterr().out)
        assert imp_res["ok"] is True
        assert imp_res["verified"] is True
        assert imp_res["user_id"] == "anon_shared001"
        assert imp_res["host_label"] == "vps-1"
        assert "pq_tok_shared_12345" not in json.dumps(imp_res)

        vps_cfg_path = vps_home / ".promptyq" / "config.json"
        vps_cfg = load_config(vps_cfg_path)
        assert vps_cfg["api_token"] == "pq_tok_shared_12345"
        assert vps_cfg["device_id"] == "dev-shared-001"
        assert vps_cfg["host_label"] == "vps-1"
        if os.name != "nt":
            assert (vps_cfg_path.stat().st_mode & 0o777) == 0o600

        # 3. Reject invalid token (401) without clobbering existing config
        bad_bundle = json.dumps({"server_url": base_url, "token": "wrong_tok"})
        monkeypatch.setattr(sys, "stdin", io.StringIO(bad_bundle))
        rc_bad = cli.main(["link", "--from-stdin", "--home-dir", str(vps_home)])
        assert rc_bad == 1
        capsys.readouterr()
        assert load_config(vps_cfg_path)["api_token"] == "pq_tok_shared_12345"

        # 4. Refuse insecure remote HTTP URL
        bad_http = json.dumps({"server_url": "http://remote.example.com", "token": "pq_tok_shared_12345"})
        monkeypatch.setattr(sys, "stdin", io.StringIO(bad_http))
        rc_http = cli.main(["link", "--from-stdin", "--offline", "--home-dir", str(vps_home)])
        assert rc_http == 2
        capsys.readouterr()

        # 5. Reject invalid host_label characters
        rc_lbl = cli.main(["link", "--label", "bad label/!", "--home-dir", str(vps_home)])
        assert rc_lbl == 2
        capsys.readouterr()
    finally:
        srv.shutdown()
        srv.server_close()


def test_pq_sync_uploads_t3code_diffs_skips_unchanged_and_retries_on_failure(tmp_path: Path, capsys) -> None:
    import os
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer
    from promptyq_client import cli
    from promptyq_client.pq_hooks import save_config

    vps_home = tmp_path / "vps_sync_home"
    ws_root = str(vps_home / "vps-api")
    db_path = vps_home / ".t3" / "userdata" / "statev2.sqlite"
    _make_t3_db_with_diffs_and_checkpoints(db_path, ws_root)

    received_batches: list = []
    refreshes: list = []
    fail_mode = {"fail": True}

    class _IngestStub(BaseHTTPRequestHandler):
        def log_message(self, *args):
            return

        def do_POST(self):
            ln = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(ln) if ln > 0 else b"{}"
            payload = json.loads(raw.decode("utf-8"))
            if fail_mode["fail"]:
                self.send_response(500)
                self.end_headers()
                return
            if self.path == "/events/batch":
                received_batches.append(payload)
            elif self.path == "/api/v3/me/mini/refresh":
                refreshes.append(payload)
            body = json.dumps({"ok": True}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = HTTPServer(("127.0.0.1", 0), _IngestStub)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        base_url = f"http://127.0.0.1:{port}"
        save_config(
            {
                "server_url": base_url,
                "token": "pq_tok_vps_999",
                "api_token": "pq_tok_vps_999",
                "user_id": "anon_vps001",
                "host_label": "vps-eu",
            },
            path=vps_home / ".promptyq" / "config.json",
        )

        # 1. Server fails -> sync returns non-zero and does NOT save fingerprint (retries next time)
        rc_fail = cli.main(["sync", "--agent", "t3code", "--home-dir", str(vps_home), "--json"])
        assert rc_fail == 1
        fail_res = json.loads(capsys.readouterr().out)
        assert fail_res["ok"] is False
        assert not (vps_home / ".promptyq" / "sync_state.json").exists()

        # 2. Server recovers -> sync uploads prompts + diff_snapshot with host_label and saves 0600 sync_state.json
        fail_mode["fail"] = False
        rc_ok = cli.main(["sync", "--agent", "t3code", "--home-dir", str(vps_home), "--json"])
        assert rc_ok == 0
        ok_res = json.loads(capsys.readouterr().out)
        assert ok_res["ok"] is True
        assert ok_res["synced"] == 1
        assert ok_res["skipped"] == 0
        assert ok_res["host_label"] == "vps-eu"
        assert len(refreshes) == 1

        all_events = [ev for b in received_batches for ev in (b if isinstance(b, list) else (b.get("events") or []))]
        ev_types = {e["event_type"] for e in all_events}
        assert "prompt_submitted" in ev_types
        assert "diff_snapshot" in ev_types
        diff_ev = next(e for e in all_events if e["event_type"] == "diff_snapshot")
        assert "diff --git a/app/auth.py b/app/auth.py" in diff_ev["payload"]["patch"]
        assert diff_ev["payload"]["host_label"] == "vps-eu"

        sync_state_file = vps_home / ".promptyq" / "sync_state.json"
        assert sync_state_file.is_file()
        if os.name != "nt":
            assert (sync_state_file.stat().st_mode & 0o777) == 0o600

        # 3. Second sync skips unchanged session cleanly
        rc_skip = cli.main(["sync", "--agent", "t3code", "--home-dir", str(vps_home), "--json"])
        assert rc_skip == 0
        skip_res = json.loads(capsys.readouterr().out)
        assert skip_res["synced"] == 0
        assert skip_res["skipped"] == 1

        # 4. --force re-syncs cleanly
        rc_force = cli.main(["sync", "--agent", "t3code", "--force", "--home-dir", str(vps_home), "--json"])
        assert rc_force == 0
        force_res = json.loads(capsys.readouterr().out)
        assert force_res["synced"] == 1

        # 5. Insecure remote HTTP URL in config fails fast (exit 2)
        save_config(
            {"server_url": "http://remote.example.com", "token": "pq_tok_vps_999"},
            path=vps_home / ".promptyq" / "config.json",
        )
        rc_bad_http = cli.main(["sync", "--agent", "t3code", "--home-dir", str(vps_home)])
        assert rc_bad_http == 2
        capsys.readouterr()
    finally:
        srv.shutdown()
        srv.server_close()


def test_t3code_diff_edge_cases_security_and_link_auto_provision(tmp_path: Path, monkeypatch, capsys) -> None:
    import io
    import sys
    from promptyq_client import cli
    from promptyq_client.pq_hooks import load_config, save_config
    from promptyq_client.pq_sessions import (
        _normalize_t3code_diff_blocks,
        _relativize_diff_path,
        extract_t3code_session_events,
    )

    # 1. Path relativization: preserves real `a/` and `b/` directories, strips OS home prefixes, rejects traversal
    assert _relativize_diff_path("/repo/a/foo.py", ws_root="/repo") == "a/foo.py"
    assert _relativize_diff_path("/Users/alice/work/proj/app.py", ws_root="") == "work/proj/app.py"
    assert _relativize_diff_path("/repo/../../etc/passwd", ws_root="/repo") == ""
    assert _relativize_diff_path("../../.ssh/id_rsa", ws_root="/repo") == ""
    hdr_only_b = _normalize_t3code_diff_blocks("", "diff --git a/b/file.py b/b/file.py\nnew file mode 100644\n")
    assert len(hdr_only_b) == 1 and hdr_only_b[0]["path"] == "b/file.py"

    # 2. Multi-file diff + added/deleted/renamed + hunk lines starting with `-- ` / `++ `
    multi_diff = (
        "--- /dev/null\n"
        "+++ /Users/alice/repo/a/new.sql\t2026-12-30 12:00:00\n"
        "@@ -0,0 +1,3 @@\n"
        "+-- SQL header comment\n"
        "+++ counter\n"
        "+SELECT 1;\n"
        "--- /Users/alice/repo/old.py\n"
        "+++ /dev/null\n"
        "@@ -1,2 +0,0 @@\n"
        "--- old divider\n"
        "-x = 1\n"
    )
    blocks = _normalize_t3code_diff_blocks("", multi_diff, ws_root="/Users/alice/repo")
    assert len(blocks) == 2
    assert blocks[0]["path"] == "a/new.sql"
    assert blocks[0]["status"] == "added"
    assert blocks[0]["added"] == 3 and blocks[0]["removed"] == 0
    assert blocks[1]["path"] == "old.py"
    assert blocks[1]["status"] == "deleted"
    assert blocks[1]["removed"] == 2 and blocks[1]["added"] == 0
    assert "/Users/alice" not in blocks[0]["patch"]
    assert "/Users/alice" not in blocks[1]["patch"]

    # 3. Binary checkpoint `"-"` counts do not crash and mid-turn edits change diff_snapshot event ID
    fake_home = tmp_path / "edge_home"
    ws_root = str(fake_home / "vps-api")
    db_path = fake_home / ".t3" / "userdata" / "statev2.sqlite"
    _make_t3_db_with_diffs_and_checkpoints(db_path, ws_root)
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            "INSERT INTO orchestration_v2_projection_checkpoints VALUES (?, ?, ?, ?, ?, ?)",
            (
                "cp-bin",
                "thr-vps-1",
                "run-1",
                "completed",
                "2026-12-30T13:00:00Z",
                json.dumps({"files": [{"path": "assets/logo.png", "kind": "added", "additions": "-", "deletions": "-"}]}),
            ),
        )
        conn.commit()
    finally:
        conn.close()

    evs1, _ = extract_t3code_session_events(db_path, "t3:thr-vps-1", user_id="u1", home_dir=fake_home)
    snap1 = next(e for e in evs1 if e["event_type"] == "diff_snapshot")
    assert any(f["path"] == "assets/logo.png" and f["added"] == 0 for f in snap1["payload"]["files"])

    # Add a 2nd file_change in the SAME turn -> must produce a distinct diff_snapshot event ID
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "item-fc-2",
                "thr-vps-1",
                "run-1",
                3,
                "file_change",
                "completed",
                "2026-12-30T13:01:00Z",
                json.dumps({
                    "fileName": f"{ws_root}/app/routes.py",
                    "diffStr": f"--- {ws_root}/app/routes.py\n+++ {ws_root}/app/routes.py\n@@ -1,1 +1,2 @@\n x = 1\n+y = 2\n",
                }),
            ),
        )
        conn.commit()
    finally:
        conn.close()
    evs2, _ = extract_t3code_session_events(db_path, "t3:thr-vps-1", user_id="u1", home_dir=fake_home)
    snap2 = next(e for e in evs2 if e["event_type"] == "diff_snapshot")
    assert snap2["id"] != snap1["id"]

    # 4. `pq link --export` with no pre-existing token calls ensure_anonymous_auth (not undefined NameError)
    fresh_home = tmp_path / "fresh_mac"
    fresh_home.mkdir()
    save_config({"server_url": "https://v3.example.test"}, path=fresh_home / ".promptyq" / "config.json")

    def _fake_anon(srv_url, cfg, **kwargs):
        cfg["token"] = "pq_auto_tok_777"
        cfg["api_token"] = "pq_auto_tok_777"
        cfg["device_id"] = "dev-auto-777"
        cfg["user_id"] = "anon_auto777"
        return {"status": "provisioned", "authenticated": True}

    monkeypatch.setattr(cli, "ensure_anonymous_auth", _fake_anon)
    rc_auto = cli.main(["link", "--export", "--home-dir", str(fresh_home)])
    assert rc_auto == 0
    auto_bundle = json.loads(capsys.readouterr().out.strip())
    assert auto_bundle["token"] == "pq_auto_tok_777"
    assert auto_bundle["device_id"] == "dev-auto-777"

    # 5. Reject control characters / newlines in stdin token and clear stale device_id/label on bare relink
    monkeypatch.setattr(sys, "stdin", io.StringIO("bad\ntoken"))
    assert cli.main(["link", "--from-stdin", "--offline", "--home-dir", str(fresh_home)]) == 2
    capsys.readouterr()

    save_config(
        {
            "server_url": "https://v3.example.test",
            "token": "old_tok",
            "api_token": "old_tok",
            "device_id": "old-dev",
            "user_id": "old-user",
            "host_label": "old-lbl",
        },
        path=fresh_home / ".promptyq" / "config.json",
    )
    monkeypatch.setattr(sys, "stdin", io.StringIO("new_bare_tok_888"))
    assert cli.main(["link", "--from-stdin", "--offline", "--clear-label", "--home-dir", str(fresh_home)]) == 0
    capsys.readouterr()
    relinked = load_config(fresh_home / ".promptyq" / "config.json")
    assert relinked["api_token"] == "new_bare_tok_888"
    assert "device_id" not in relinked
    assert "user_id" not in relinked
    assert "host_label" not in relinked
