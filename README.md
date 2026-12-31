# PromptyQ Thin Client (`promptyq-client`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-3776AB.svg)](pyproject.toml)
[![Docs](https://img.shields.io/badge/Docs-DOCS.md-2563EB.svg)](DOCS.md)

**PromptyQ Thin Client** is the auditable, **MIT-licensed open-source local client** for [PromptyQ](https://github.com/Fender2003/promptyq) — working across **macOS, Linux, and Windows** with **zero external Python runtime dependencies** (pure Python 3.10+ standard library).

> **Documentation:** Read the full local guide in **[DOCS.md](DOCS.md)** or browse the live web docs at **[https://v3.92-5-14-65.sslip.io/docs](https://v3.92-5-14-65.sslip.io/docs)**.

> **Open-Core Architecture:** This repository contains **only** the auditable local client layer — CLI (`pq`, `pq-run`), multi-agent session discovery & hooks (**Claude Code**, **T3 Code**, **Antigravity**, **Codex CLI**, **Cursor**, **Gemini CLI**, **Grok CLI**), native Claude Code plugin (`.claude-plugin/` + `skills/`), Grok CLI plugin manifest (`.grok-plugin/`), PonyTail-style live bars (`pq bar`, `pq statusline`, `pq watch`, `pq tmux`), cross-platform loopback side-panel bridge (`pq_mini_bridge.py`), local transcript tailer, client-side secret redaction, native macOS `PromptyQ.app` floating drawer (`macos-mini/`), and the VS Code / Cursor / Antigravity / Windsurf extension (`vscode-extension/`). The hosted evaluation & coaching engine is operated separately and is proprietary.

---

## Privacy & Security Guarantees (Auditable Locally)

Every line of code that touches your machine, git working tree, or local agent transcripts lives right here:

- **Strict Per-Repository Opt-In (`~/.promptyq/projects.json`, mode `0600`)**: Hooks and transcript tailing ignore every repository until you explicitly run `pq enable` inside it.
- **Zero Conversations, Outputs, or Code Patches Uploaded**: Before leaving your machine, the client drops assistant replies, command/tool outputs, raw file edit bodies (`old_string`/`new_string`/`content`), editor selections, arbitrary shell command args, and raw diff patches (`PROMPTIQ_CAPTURE_DIFFS=stats` by default — sending only file line counts and one-way hunk SHA-256 hashes). User prompts are scored transiently in memory on the server and never stored as conversation text in the database (or set `PROMPTYQ_SEND_PROMPT_TEXT=0` to strip prompt text on the wire as well).
- **1-Command Self-Service Deletion (`pq purge --remote`)**: Delete all remote server data for one repo (`pq purge --remote --project-dir .`) or your entire device (`pq purge --remote --delete-account`) immediately — no need to email anyone.
- **Local Secret Redaction Before Spooling**: API keys (`sk-...`, `AKIA...`, `ghp_...`, `AIza...`, `xox...`), bearer tokens, URL passwords, and PEM private keys are scrubbed locally before events are written to `~/.promptyq/spool.sqlite3` or uploaded.
- **Pixel-Free Image Metadata**: Raw image pixels and base64 blobs are stripped locally — only header metadata (`mime`, `bytes`, `width`, `height`, `intent_hint`) is kept.
- **Transport Enforcement**: Remote uploads strictly require `https://` (plain `http://` is permitted only for local loopback).
- **Owner-Only Permissions (`0600`)**: Config, project registry, score cache, SQLite spool, tailer offsets, and raw `pq-run` logs are created with mode `0600`.
- **Zero External Python Dependencies**: `promptyq_client` uses only the Python 3.10+ standard library, installing in ~2 seconds with no ML or web-server packages.

---

## 1-Command Install (Zero Admin / Zero `sudo`)

### macOS & Linux (`install.sh`)

```bash
curl -fsSL https://raw.githubusercontent.com/Fender2003/promptyq/main/install.sh | bash
```

To point at a custom or self-hosted PromptyQ server immediately (or skip compiling `PromptyQ.app` with `--no-app`):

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

### Claude Desktop & Claude Code Plugin (Optional · Live AbovePrompt Bar + Capu)

Install alongside the CLI so Craft, Efficiency, 5 Core Habits, and score-reactive Capu render directly above your Claude prompt:

```bash
claude plugin marketplace add Fender2003/promptyq && claude plugin install promptyq@promptyq
```

Or run inside Claude chat (then restart Claude Desktop to load):

```text
/plugin marketplace add Fender2003/promptyq
/plugin install promptyq@promptyq
```

---

## Agent → Session Selector & Multi-Agent Support (macOS & Windows)

Instead of manually picking repository folders first, the **Side Panel** (macOS `PromptyQ.app`, Windows/Linux `pq mini`, and VS Code / Cursor / Antigravity IDE sidebar) uses a warm Claude Code charcoal palette, opens to a clean **Recents** tab across all detected agents (showing 5 sessions at a time with smooth scroll pagination), and lets you click any session to evaluate it immediately — including **folderless / scratch chats** (grouped cleanly under `General / Scratch`):

| Agent | Session Discovery (macOS & Windows) | Native Plugin / Bar UI |
| --- | --- | --- |
| **Claude Code / Desktop** | `~/.claude/projects/**/*.jsonl` (excludes subagent briefs; handles scratch workspaces) | Native AbovePrompt Band + Capu plugin (`.claude-plugin/`) & `statusLine` |
| **T3 Code** | `~/.t3/userdata/statev2.sqlite` (read-only) + Antigravity ACP token/cache enrichment | Cross-platform Side Panel (`pq mini` / `PromptyQ.app`) |
| **Antigravity (`agy` / IDE)** | `~/.gemini/antigravity*/brain/*/transcript.jsonl` | Native `agy` CLI `statusLine` (`pq statusline --agent antigravity`) & IDE sidebar |
| **Codex CLI** | `~/.codex/sessions/**/rollout-*.jsonl` & `archived_sessions/` | Hooks (`~/.codex/hooks.json`) + `pq watch` / `pq tmux` |
| **Cursor** | `~/.cursor/projects/<slug>/agent-transcripts/<uuid>/*.jsonl` (handles `empty-window`) | Hooks (`~/.cursor/hooks.json`) + IDE sidebar extension (`vscode-extension/`) |
| **Gemini CLI** | `~/.gemini/tmp/**/chats/session-*.json(l)` | Hooks (`~/.gemini/settings.json`) + `pq watch` / `pq tmux` |
| **Grok CLI (`grok-build`)** | `~/.grok/sessions/*/*/{updates,chat_history}.jsonl` | Plugin manifest (`.grok-plugin/`) + hooks (`~/.grok/hooks/promptyq.json`) |

```bash
# Detect installed agents and list recent sessions across all 7 agents
pq agents
pq sessions --days 30

# Evaluate a specific session directly (works for T3 Code, Cursor, Antigravity, Grok, and scratch chats)
pq evaluate-session --agent t3code --session-id <session_id>

# Launch Side Panel (native PromptyQ.app on macOS, loopback app window on Windows/Linux)
pq mini
```

---

## Live PonyTail Bars, Interactive HUD & Claude Code Plugin

### Claude Code Live Bar (`pq bar`) & Native Plugin

Switch Claude Code's native `statusLine` density anytime (`<10ms` zero-blocking local cache):

```bash
pq bar lite       # PQ 67 · Eff 75 · ✓
pq bar compact    # PQ wayfarer · Craft 67 · Eff 75 · Cache 99% · ✓ clean · 2t
pq bar full       # 2-line PonyTail detail strip with all 5 Core Habits + Solo Mastery
pq bar off        # Hide statusLine cleanly
```

Or install PromptyQ directly as a native Claude Desktop & Claude Code plugin for the **AbovePrompt Band**, `/pq`, `/pq-bar`, and `/pq-audit`:

```bash
claude plugin marketplace add Fender2003/promptyq && claude plugin install promptyq@promptyq
```

Or inside Claude chat:

```text
/plugin marketplace add Fender2003/promptyq
/plugin install promptyq@promptyq
```

Inside Claude Desktop and Claude Code, the **AbovePrompt Band** displays live Craft Score, Efficiency, Context Health, Project Mastery, and 5 Core Habits directly above your prompt input:
- **`Off` / `Live`** — pause or enable tracking for the current repository.
- **`Capu ▴` / `Capu ▾`** *(Claude Desktop)* — collapse or expand **Capu**, the animated white-headed capuchin companion perched and hanging along a transparent branch rail above the band. Capu stays calm at rest, reacts to your live score tier on manual **Refresh** and at rest (**Bad `< 55` / polluted:** worried face, temple sweat drop, startled jump-hops, branch-slip save, facepalm & prod-fire vignettes; **Okay `55–79`:** 11,172 non-repeating over/under-branch scenes and dev vignettes; **Good `>= 80`:** dark mini shades, vine vault fist-pump, trapeze salute, victory cheer hop & rocket/trophy/confetti vignettes), and naps on the branch or in an under-branch leaf hammock when `Off`.
- **`Refresh`** — flush local transcripts, sync live scores, and advance Capu to its next scene.
- **`▴` / `▾`** — collapse between the 1-line compact strip and full 4-column + 5-habit grid.

### Codex CLI, Gemini CLI & SSH Split-Pane HUD (`pq watch` & `pq tmux`)

Drop a sleek 4–7 line interactive HUD into any terminal split (macOS, Linux, Windows, SSH):

```bash
pq watch              # Interactive keys: [1] lite [2] compact [3] full [r] refresh [c] copy /compact [q] quit
pq watch --once       # Render a single snapshot frame and exit 0
pq tmux --install     # Add live `#(pq statusline --plain)` right into ~/.tmux.conf
```

---

## Quick Start (macOS, Linux & Windows)

```bash
# 1. Opt in a specific repository (imports last 14 days by default; pass --fresh to start from 0)
cd ~/code/my-project
pq enable

# 2. View live Craft Score, Efficiency, 5 Core Habits & Project Mastery right in your terminal
pq score

# 3. Switch live Claude Code status bar density or launch the split-pane HUD
pq bar full
pq watch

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

Full documentation with metric explanations and agent setup lives in **[DOCS.md](DOCS.md)** and **[https://v3.92-5-14-65.sslip.io/docs](https://v3.92-5-14-65.sslip.io/docs)**.

| Command | Description |
| --- | --- |
| `pq init [--server <url>] [--agents claude,codex,gemini,cursor,grok]` | Install hooks, `/pq` + `/pq-bar` + `/pq-audit` commands, Claude & Antigravity `statusLine`, and save server URL |
| `pq agents [--days 30] [--json]` | Detect installed/active coding agents (Claude, T3 Code, Antigravity, Codex, Cursor, Gemini, Grok) |
| `pq sessions [--agent <id>] [--days 90] [--limit 80] [--json]` | List recent sessions across detected agents, including `General / Scratch` folderless chats |
| `pq evaluate-session --session-id <id> [--agent <id>] [--json]` | Ingest, redact, upload, and immediately score one selected session on demand |
| `pq enable [path] [--fresh \| --import-history] [--json]` | Opt a repository into tracking (imports last 14 days by default; `--fresh` bookmarks at EOF) |
| `pq disable [path]` | Pause tracking for a repository |
| `pq score [--project <id>] [--days 14] [--json]` | Display live Craft Score, Efficiency, 5 Core Habits, Project Mastery & Context Polluted alerts |
| `pq watch [--mode lite\|compact\|full] [--interval 4] [--once]` | Interactive cross-platform PonyTail split-pane HUD (`1/2/3/r/c/q`) for Claude Code, Codex CLI & Gemini CLI |
| `pq bar [off\|lite\|compact\|full] [--json]` | Show or persist the live status bar mode in `~/.promptyq/config.json` (`0600`) |
| `pq statusline [--mode ...] [--detail] [--plain] [--ansi]` | Fast (`<10ms`) local-cache status line for Claude Code & tmux |
| `pq tmux [--install \| --uninstall]` | Print or install the `~/.tmux.conf` live PromptyQ status bar block |
| `pq projects` | List tracked and detected repositories |
| `pq status` | Show client version, server `/healthz` & `/api/v3/client/version`, hooks, spool depth, and repos |
| `pq login [--server <url>] [--token <tok>]` | Open browser sign-in or save bearer token in `~/.promptyq/config.json` (`0600`) |
| `pq tail [--once \| --watch] [--flush]` | Tail local Claude Code, Codex CLI, and Gemini CLI JSONL transcripts |
| `pq flush [--clear]` | Flush buffered redacted events from `~/.promptyq/spool.sqlite3` to server (or clear spool) |
| `pq run -- <cmd>` | Run a command through `pq-run` (error-preserving output distiller + raw log receipt) |
| `pq hook <agent> <event>` | Failsafe agent hook entrypoint (reads stdin JSON, always exits `0`) |
| `pq mini [--bridge] [--port <n>] [--session <id>]` | Launch native `PromptyQ.app` on macOS or loopback-bridged side window on Windows/Linux with Agent → Session picker |
| `pq update [--check] [--server <url>] [--yes]` | Compare semver against `<server_url>/api/v3/client/version` and run safe local fast-forward update |
| `pq config [show\|get\|set\|unset]` | Read/write `~/.promptyq/config.json` (`0600`) |
| `pq telemetry [status\|on\|off]` | Show or toggle optional client/install telemetry (GDPR opt-out) |
| `pq purge [--remote \| --remote-only] [--project <id> \| --project-dir <dir>] [--delete-account]` | Clear local spool/cache and/or permanently delete your remote server data (single project, all data, or account) |
| `pq doctor` | Run diagnostics across hooks, permissions, server reachability, spool, and git identity |

---

## Repository Layout

- `promptyq_client/` — Pure Python 3.10+ stdlib thin client (`cli.py`, `pq_sessions.py`, `pq_mini_bridge.py`, `pq_hooks.py`, `pq_tailer.py`, `pq_run.py`, `pq_projects.py`, `git_snapshot.py`, `bootstrap_app.py`)
- `.claude-plugin/`, `hooks/band/`, & `skills/` — Native Claude Desktop & Claude Code plugin manifest (`plugin.json`, `marketplace.json`), AbovePrompt Band + Capu companion SVG/SMIL engine (`hooks/band/`), and `/pq`, `/pq-bar`, `/pq-audit` skills
- `.grok-plugin/` — Native Grok CLI (`grok-build`) plugin marketplace manifest (`marketplace.json`)
- `macos-mini/` — Native Swift/AppKit/WKWebView floating collapsible sidebar (`PromptyQ.app`, ~2 MB, zero Electron)
- `vscode-extension/` — Passive IDE LSP bridge & Cockpit HUD extension (`promptyq.promptyq-vscode`)
- `DOCS.md` — Comprehensive public documentation (also hosted at [https://v3.92-5-14-65.sslip.io/docs](https://v3.92-5-14-65.sslip.io/docs))
- `scripts/build-mac-mini.sh` — Local macOS `.app` / `.dmg` builder using Apple `swiftc`
- `scripts/generate_app_icon.py` — Pure-Python midnight-blue Q-Aperture `.icns` & `.png` icon generator
- `install.sh` — 1-command macOS & Linux thin-client installer
- `install.ps1` — 1-command Windows PowerShell thin-client installer
- `tests/` — Unit tests & strict open-core IP-boundary verification

---

## License

MIT License — see [LICENSE](LICENSE).
