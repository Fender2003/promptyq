# PromptyQ Thin Client (`promptyq-client`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-3776AB.svg)](pyproject.toml)

**PromptyQ Thin Client** is the auditable, **MIT-licensed open-source local client** for [PromptyQ](https://github.com/Fender2003/promptyq) — working across **macOS, Linux, and Windows** with **zero external Python runtime dependencies** (pure Python 3.10+ standard library).

> **Open-Core Architecture:** This repository contains **only** the auditable local client layer — CLI (`pq`, `pq-run`), Claude Code / Codex CLI / Gemini CLI hook shims, local transcript tailer, client-side secret redaction, native macOS `PromptyQ.app` floating drawer (`macos-mini/`), and the VS Code extension (`vscode-extension/`). The hosted evaluation & coaching engine is operated separately and is proprietary.

---

## Privacy & Security Guarantees (Auditable Locally)

Every line of code that touches your machine, git working tree, or local agent transcripts lives right here:

- **Strict Per-Repository Opt-In (`~/.promptyq/projects.json`, mode `0600`)**: Hooks and transcript tailing ignore every repository until you explicitly run `pq enable` inside it.
- **Local Secret Redaction Before Spooling**: API keys (`sk-...`, `AKIA...`, `ghp_...`, `AIza...`, `xox...`), bearer tokens, URL passwords, and PEM private keys are scrubbed locally before events are written to `~/.promptyq/spool.sqlite3` or uploaded.
- **Pixel-Free Image Metadata**: Raw image pixels and base64 blobs are stripped locally — only header metadata (`mime`, `bytes`, `width`, `height`, `intent_hint`) is kept.
- **Transport Enforcement**: Remote uploads strictly require `https://` (plain `http://` is permitted only for local loopback).
- **Owner-Only Permissions (`0600`)**: Config, project registry, SQLite spool, tailer offsets, and raw `pq-run` logs are created with mode `0600`.
- **Zero External Python Dependencies**: `promptyq_client` uses only the Python 3.10+ standard library, installing in ~2 seconds with no ML or web-server packages.

---

## 1-Command Install (Zero Admin / Zero `sudo`)

### macOS & Linux (`install.sh`)

```bash
curl -fsSL https://raw.githubusercontent.com/Fender2003/promptyq/main/install.sh | bash
```

To point at a custom or self-hosted PromptyQ server immediately:

```bash
curl -fsSL https://raw.githubusercontent.com/Fender2003/promptyq/main/install.sh | bash -s -- --server https://your-server.example.com
```

What `install.sh` does:
1. Clones `https://github.com/Fender2003/promptyq.git` into `~/.promptyq/app` (override with `--dir`).
2. Installs `promptyq-client` into an isolated `~/.promptyq/venv` (pure stdlib — ~2 seconds).
3. Symlinks `pq` and `pq-run` into `~/.local/bin` and `~/.promptyq/bin`.
4. Compiles native `PromptyQ.app` locally on macOS (if Xcode Command Line Tools are installed; skip with `--no-app`).
5. Runs `pq init` to wire Claude Code, Codex CLI, and Gemini CLI hooks in strict per-repo opt-in mode with zero-signup anonymous auth.

Uninstall cleanly at any time:

```bash
~/.promptyq/app/install.sh --uninstall
# Add --purge to also delete ~/.promptyq config, registry, and SQLite spool:
~/.promptyq/app/install.sh --uninstall --purge
```

### Windows PowerShell (`install.ps1`)

Works in Windows PowerShell 5.1+ and PowerShell 7+ (`pwsh`) with **zero admin privileges** (requires Python 3.10+ and Git):

```powershell
irm https://raw.githubusercontent.com/Fender2003/promptyq/main/install.ps1 | iex
```

Or download and run with options:

```powershell
.\install.ps1 -Server https://your-server.example.com
# Uninstall (add -Purge to also delete %USERPROFILE%\.promptyq local data):
.\install.ps1 -Uninstall
```

What `install.ps1` does:
1. Detects Python 3.10+ (`py -3`, `python3`, `python`).
2. Clones or fast-forward updates `https://github.com/Fender2003/promptyq.git` into `%USERPROFILE%\.promptyq\app` (preserving any existing configured `server_url` on upgrade).
3. Writes `%USERPROFILE%\.local\bin\pq.cmd` and `%USERPROFILE%\.local\bin\pq-run.cmd` shims and adds `%USERPROFILE%\.local\bin` to your User `PATH` idempotently.
4. Runs `pq init` to provision zero-signup anonymous auth and install Claude Code, Codex CLI, and Gemini CLI hooks.

---

## Quick Start (macOS, Linux & Windows)

```bash
# 1. Opt in a specific repository (existing history is bookmarked at EOF by default)
cd ~/code/my-project
pq enable

# 2. View live Craft Score, Efficiency, 5 Core Habits & Project Mastery right in your terminal
pq score

# 3. Inspect client version, server health, hooks, spool depth, and tracked repos
pq status

# 4. Run verbose test/build commands through the error-preserving output distiller
pq run -- pytest -q
# (or invoke `pq-run -- pytest -q` directly)

# 5. Tail local Claude Code, Codex CLI, and Gemini CLI transcripts & flush redacted events
pq tail --once --flush

# 6. Open the floating PromptyQ.app drawer (macOS) or pass --json to `pq score` for scripts
pq mini
pq score --json

# 7. Check for client updates or apply a safe local fast-forward update
pq update --check
pq update
```

---

## CLI Reference (`pq`)

| Command | Description |
| --- | --- |
| `pq init [--server <url>] [--agents claude,codex,gemini]` | Install hooks, `/pq` agent skills, Claude `statusLine`, and save server URL |
| `pq enable [path] [--json]` | Opt a repository into tracking (bookmarks existing history to EOF unless `--import-history`) |
| `pq disable [path]` | Pause tracking for a repository |
| `pq score [--project <id>] [--days 7] [--json]` | Display live Craft Score, Efficiency, 5 Core Habits, Project Mastery & Context Polluted alerts in any terminal (macOS, Linux, Windows) |
| `pq projects` | List tracked and detected repositories |
| `pq status` | Show client version, server `/healthz` & `/api/v3/client/version`, hooks, spool depth, and repos |
| `pq login [--server <url>] [--token <tok>]` | Open browser sign-in or save bearer token in `~/.promptyq/config.json` (`0600`) |
| `pq tail [--once \| --watch] [--flush]` | Tail local Claude Code, Codex CLI, and Gemini CLI JSONL transcripts |
| `pq flush [--clear]` | Flush buffered redacted events from `~/.promptyq/spool.sqlite3` to server (or clear spool) |
| `pq run -- <cmd>` | Run a command through `pq-run` (error-preserving output distiller + raw log receipt) |
| `pq hook <agent> <event>` | Failsafe agent hook entrypoint (reads stdin JSON, always exits `0`) |
| `pq mini` | Launch native `PromptyQ.app` on macOS or open `<server_url>/mini?project=<id>` |
| `pq update [--check] [--server <url>] [--yes]` | Compare semver against `<server_url>/api/v3/client/version` and run safe local fast-forward update |
| `pq config [show\|get\|set\|unset]` | Read/write `~/.promptyq/config.json` (`0600`) |
| `pq telemetry [status\|on\|off]` | Show or toggle optional client/install telemetry (GDPR opt-out) |
| `pq doctor` | Run diagnostics across hooks, permissions, server reachability, spool, and git identity |

---

## Repository Layout

- `promptyq_client/` — Pure Python 3.10+ stdlib thin client (`cli.py`, `pq_hooks.py`, `pq_tailer.py`, `pq_run.py`, `pq_projects.py`, `git_snapshot.py`, `bootstrap_app.py`)
- `macos-mini/` — Native Swift/AppKit/WKWebView floating collapsible sidebar (`PromptyQ.app`, ~2 MB, zero Electron)
- `vscode-extension/` — Passive IDE LSP bridge & Cockpit HUD extension (`promptyq.promptyq-vscode`)
- `scripts/build-mac-mini.sh` — Local macOS `.app` / `.dmg` builder using Apple `swiftc`
- `scripts/generate_app_icon.py` — Pure-Python midnight-blue Q-Aperture `.icns` & `.png` icon generator
- `install.sh` — 1-command macOS & Linux thin-client installer
- `install.ps1` — 1-command Windows PowerShell thin-client installer
- `tests/` — Unit tests & strict open-core IP-boundary verification

---

## License

MIT License — see [LICENSE](LICENSE).
