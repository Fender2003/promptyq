# PromptyQ Documentation (`promptyq-client` v3.4.4)

> **Live Web Docs & Interactive Reference:** [https://v3.92-5-14-65.sslip.io/docs](https://v3.92-5-14-65.sslip.io/docs)

**PromptyQ** is a calm, privacy-first coaching and telemetry thin client for AI-assisted engineering across **Claude Code**, **T3 Code**, **Antigravity (`agy` / IDE)**, **Codex CLI**, **Cursor**, **Gemini CLI**, **Grok CLI (`grok-build`)**, and **VS Code / Windsurf**. Everything that reads your repository, git working tree, or local agent transcripts lives in this MIT-licensed, zero-dependency Python 3.10+ repository.

---

## 1. Quickstart (macOS, Linux & Windows)

### macOS & Linux (`install.sh` — Zero `sudo`)

```bash
curl -fsSL https://raw.githubusercontent.com/Fender2003/promptyq/main/install.sh | bash
```

- **Zero-App / Headless / SSH install** (skip compiling `PromptyQ.app` on macOS):
  ```bash
  curl -fsSL https://raw.githubusercontent.com/Fender2003/promptyq/main/install.sh | bash -s -- --no-app
  ```
- **Custom or self-hosted server**:
  ```bash
  curl -fsSL https://raw.githubusercontent.com/Fender2003/promptyq/main/install.sh | bash -s -- --server https://your-server.example.com
  ```

### Windows PowerShell (`install.ps1` — Zero Admin)

Works in Windows PowerShell 5.1+ and PowerShell 7+ (`pwsh`) with Python 3.10+ and Git:

```powershell
irm https://raw.githubusercontent.com/Fender2003/promptyq/main/install.ps1 | iex
```

### Opt In Your First Repository

PromptyQ enforces **strict per-repository opt-in**. No repository is tracked until you run `pq enable` inside it:

```bash
cd ~/code/my-project
pq enable          # Opts in & imports the last 14 days of local transcripts
pq score           # View live Craft Score, Efficiency, 5 Core Habits & Project Mastery
```

Pass `--fresh` to start at zero today (bookmarking older transcripts at EOF), or `--import-history` to import full local history.

---

## 2. PonyTail-Style Live Bars & HUDs

PromptyQ gives you ambient, low-noise feedback right inside the terminal or editor where you already prompt — with zero Electron overhead and `<10ms` local-cache rendering.

### Claude Code: Native `statusLine`, `pq bar` & Claude Code Plugin

`pq init` automatically wires Claude Code's native `statusLine` to `pq statusline` (without touching any custom `statusLine` you already configured). Switch bar density live with `pq bar`:

```bash
pq bar             # Show current bar mode + live preview
pq bar lite        # PQ 67 · Eff 75 · ✓
pq bar compact     # PQ wayfarer · Craft 67 · Eff 75 · Cache 99% · ✓ clean · 2t
pq bar full        # 2-line PonyTail Detail Strip with all 5 Core Habits + Solo Mastery
pq bar off         # Hide bar completely (`pq statusline` outputs nothing)
```

Example **`full`** 2-line PonyTail Detail Strip:

```text
PQ wayfarer │ Craft 67/100 │ Eff 75/100 (Cache 99%) │ ✓ clean
Habits      │ Clarity 80 · Plan 54 · Test 65 · Sec 67 · Context 57 │ Solo 48% · 2.0t green
```

#### Native Claude Desktop & Claude Code Plugin (AbovePrompt Band + Capu)

Install PromptyQ directly inside Claude Desktop or Claude Code via the official plugin marketplace:

```text
/plugin marketplace add Fender2003/promptyq
/plugin install promptyq@promptyq
```

The plugin renders the **AbovePrompt Band** directly above your prompt composer (coexisting cleanly with other plugins):

- **`Off` | `Live`** — pause or resume tracking for the active repository.
- **`Capu ▴` / `Capu ▾`** *(Claude Desktop only, persisted)* — collapse or expand **Capu**, the zero-dependency 2-bone IK white-headed capuchin companion on a transparent `720×112` branch rail above the band. Capu stays completely calm at rest (zero continuous looping distraction), reacts to your live score tier both facially at rest and with tier-matched actions on manual **Refresh** (**Bad `< 55` or polluted:** worried face, temple sweat drop, alarmed jump-hops, branch-slip save, facepalm, fire dash & error vignettes; **Okay `55–79`:** **11,172** smooth non-repeating over/under-branch moves and dev micro-scenes like `git` rebase, `:wq`, `LGTM`, diff magnifier, mini-laptop, espresso mug, rubber duck, lo-fi headphones, KV-cache crystal; **Good `>= 80`:** sleek mini shades, gold sparkle, vine-vault fist-pump, trapeze salute, victory cheer hop, tail trapeze & rocket/trophy/confetti vignettes), and curls up on the bark or in an under-branch leaf hammock when `Off`.
- **`Refresh`** — runs `pq flush`, fetches fresh scores, and triggers Capu's next move (skipped while Capu is collapsed or `Off`).
- **`▴` / `▾`** — collapse between the 1-line compact strip and full 4-KPI + 5-Habit card.

Both the plugin (`skills/`) and `pq init` (`~/.claude/commands/`) also expose three slash commands inside Claude Code:

| Slash Command | Action |
| --- | --- |
| `/pq` | Show live Craft Score, Efficiency, 5 Core Habits & Project Mastery (`pq score`), or run `/pq on`, `/pq off`, `/pq status`, `/pq mini` |
| `/pq-bar [off\|lite\|compact\|full]` | Switch or preview the live Claude Code status bar mode (`pq bar`) |
| `/pq-audit` | Audit Context Polluted status, efficiency waste/cache %, lowest habit, and active domain gaps (`pq score --json`) |

### Codex CLI & Gemini CLI: Interactive Split-Pane HUD (`pq watch`) & `pq tmux`

Open a compact 4–7 line terminal split below **Codex CLI**, **Gemini CLI**, or **Claude Code** (tmux, Ghostty, iTerm2, Warp, Windows Terminal, VS Code integrated terminal, or over SSH):

```bash
pq watch                    # Live Nordic-blue PonyTail split-pane HUD (refreshes every 4s)
pq watch --mode lite        # Ultra-compact 4-line strip
pq watch --mode full        # Full 5-Habit bars + Project Mastery + Active Domains
pq watch --interval 5       # Custom refresh cadence in seconds
pq watch --once             # Render a single snapshot frame and exit 0
```

**Interactive hotkeys inside `pq watch`** (zero curses, pure Python stdlib on macOS, Linux & Windows):

- `1` — Switch to **lite** mode
- `2` — Switch to **compact** mode
- `3` — Switch to **full** mode
- `r` — Refresh immediately from server
- `c` — Copy `/compact` to OS clipboard (`pbcopy`, `wl-copy`/`xclip`/`xsel`, or Windows `clip`)
- `q` or `Ctrl+C` — Exit cleanly and restore cursor & terminal state

#### Permanent `tmux` Status Bar (`pq tmux`)

Put your live Craft Score and Context Health directly into your tmux status bar across every agent pane:

```bash
pq tmux               # Print ready-to-paste ~/.tmux.conf snippet
pq tmux --install     # Idempotently append the managed PromptyQ block to ~/.tmux.conf
tmux source-file ~/.tmux.conf
```

Snippet added:

```tmux
set -g status-interval 5
set -g status-right-length 100
set -g status-right '#(pq statusline --plain)'
```

### T3 Code, Antigravity, Cursor, Grok CLI & Cross-Platform Side Panel (macOS & Windows)

- **Recents & Agent → Session Selector (`PromptyQ.app` on macOS, `pq mini` on Windows/Linux, and IDE Sidebar):** Styled in Claude Code's warm charcoal palette. Click the top header pill in the Side Panel to browse **Recents** across all agents (5 sessions at a time with smooth scroll pagination) or filter by any detected coding agent (**Claude Code**, **T3 Code**, **Antigravity**, **Codex CLI**, **Cursor**, **Gemini CLI**, **Grok CLI**) and click any session to evaluate on demand — including **folderless / scratch chats** mapped cleanly to `General / Scratch`.
- **T3 Code + Antigravity ACP:** Reads `~/.t3/userdata/statev2.sqlite` strictly read-only (`mode=ro`) and automatically enriches T3 turns backed by Antigravity ACP with exact input/output/KV-cache token metrics from the linked `transcript.jsonl`. Standalone Antigravity (`agy` / IDE) sessions are discovered without duplicating T3-linked brains, and `pq init` wires `agy`'s native `statusLine` (`~/.gemini/antigravity-cli/settings.json`).
- **Cursor & Grok CLI (`grok-build`):** `pq init` supports Cursor hooks (`~/.cursor/hooks.json`) and Grok CLI hooks (`~/.grok/hooks/promptyq.json`) plus the native `.grok-plugin/marketplace.json` plugin manifest.
- **Windows Side Panel (`pq mini`):** On Windows (and Linux), `pq mini` starts a loopback-only (`127.0.0.1`) same-origin bridge (`MiniLoopbackBridge`) and opens a slim Edge/Chrome `--app` side window so local Agent → Session discovery and 1-click evaluation work identically to native macOS `PromptyQ.app` with strict CSP intact.
- **VS Code / Cursor / Antigravity / Windsurf Extension (`vscode-extension/`):** Native sidebar extension (`promptyq.promptyq-vscode`) includes the Agent → Session drawer alongside passive IDE diagnostics.

---

## 3. Understanding Your PromptyQ Metrics

### Craft Score (`0–100`) & 5 Core Habits

Your rolling **Craft Score** synthesizes five observable engineering habits from your real prompting and verification loop:

1. **Prompt Clarity** — Specific file/symbol anchors (`@file`), concrete constraints, and clear acceptance criteria instead of vague retries.
2. **Plan & Scope** — Scoping multi-file changes before editing, avoiding unrequested churn, and keeping diffs bounded.
3. **Testing & Debug** — Running targeted tests, feeding real stack traces/exit codes back (ideally via `pq run`), and verifying green builds before moving on.
4. **Security & Quality** — Avoiding secret leaks, keeping instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`) lean, and maintaining clean hygiene.
5. **Token & Context** — Protecting prompt cache locality, avoiding bloated tool output, and compacting or resetting threads before context degrades.

### Efficiency

- **Efficiency Score (`0–100`)** — Composite score reflecting token hygiene and cache reuse.
- **Waste %** — Share of context consumed by redundant retries, oversized raw test logs, or polluted turns.
- **KV Cache Hit %** — Prompt-prefix cache reuse rate across agent turns (higher = faster, cheaper responses).
- **Tokens Saved (`pq run`)** — Exact tokens removed by the error-preserving `pq-run` output distiller while keeping every traceback, failing assertion, and `file:line` anchor intact.

### Project Mastery (4 Core Signals)

1. **AI-Assisted (%)** — Share of repository architecture and modules actively built or navigated with AI assistance.
2. **Verified Solo (%)** — Share of concepts and domains verified independently (demonstrating real ownership beyond copy-paste).
3. **14d Survival (%)** — Percentage of shipped changes that survive 14 days without quick revert or bug-fix thrash.
4. **Turns to Green (`t`)** — Average number of prompt turns required to reach a passing verification state (lower is sharper).

### Active Domains & Context Polluted Alerts

- **Active Domains** — Technology and architecture packs detected from your active work (e.g., Auth, SQL/Migrations, Testing, Concurrency), highlighting open knowledge gaps.
- **Context Polluted (`⚠ /compact`)** — Triggered when a long thread accumulates conflicting errors, thrash loops, or stale state. Press `c` in `pq watch` (or type `/compact` in Claude Code / start a fresh chat in Codex/Gemini) to reset cleanly.

---

## 4. Full CLI Reference (`pq`)

| Command | Description |
| --- | --- |
| `pq init [--server <url>] [--local] [--agents claude,codex,gemini,cursor,grok]` | Install hooks, `/pq` + `/pq-bar` + `/pq-audit` commands, Claude & Antigravity `statusLine`, save server URL, and provision zero-signup anonymous auth |
| `pq agents [--days 30] [--json]` | Detect installed/active coding agents (Claude, T3 Code, Antigravity, Codex, Cursor, Gemini, Grok) |
| `pq sessions [--agent <id>] [--days 90] [--limit 80] [--json]` | List recent local sessions across detected agents, including `General / Scratch` folderless chats |
| `pq evaluate-session --session-id <id> [--agent <id>] [--json]` | Ingest, redact, upload, and immediately score one selected session on demand |
| `pq enable [path] [--fresh \| --import-history] [--json]` | Opt a repository into tracking (imports last 14 days by default; `--fresh` bookmarks at EOF) |
| `pq disable [path]` | Pause tracking for a repository |
| `pq score [--project <id>] [--days 14] [--json]` | Print live Craft Score, Efficiency, 5 Core Habits, Project Mastery, Active Domains, and Context Polluted alerts |
| `pq watch [--mode lite\|compact\|full] [--interval 4] [--once]` | Launch the interactive cross-platform PonyTail split-pane HUD (`1/2/3/r/c/q`) |
| `pq bar [off\|lite\|compact\|full] [--json]` | Show or persist the live status bar mode in `~/.promptyq/config.json` (`0600`) |
| `pq statusline [--mode ...] [--detail] [--plain] [--ansi]` | Fast (`<10ms`), zero-blocking local-cache status line for Claude Code & tmux |
| `pq tmux [--install \| --uninstall]` | Print or idempotently install the `~/.tmux.conf` live status bar block |
| `pq run -- <command>` | Execute a test/build command through `pq-run` (error-preserving output distiller + signed local raw log receipt) |
| `pq tail [--once \| --watch] [--flush]` | Tail local Claude Code, Codex CLI, and Gemini CLI JSONL transcripts and flush redacted events |
| `pq flush [--clear]` | Upload buffered redacted events from `~/.promptyq/spool.sqlite3` (or clear local spool) |
| `pq projects [--enabled-only]` | List opted-in and detected repositories |
| `pq status` | Show client version, server `/healthz`, latest version check, hooks, spool depth, and tracked repos |
| `pq mini [--bridge] [--port <n>] [--session <id>] [--no-open]` | Launch native `PromptyQ.app` on macOS or loopback-bridged Edge/Chrome side window on Windows/Linux with Agent → Session picker |
| `pq login [--server <url>] [--token <tok>]` | Open browser sign-in or store a bearer token in `~/.promptyq/config.json` (`0600`) |
| `pq config [show\|get\|set\|set-url\|unset]` | Read or write `~/.promptyq/config.json` (`0600`) |
| `pq telemetry [status\|on\|off]` | Show or toggle optional install/client telemetry (GDPR opt-out) |
| `pq purge [--remote \| --remote-only] [--project <id> \| --project-dir <dir>] [--delete-account]` | Clear local spool/cache and/or permanently delete your remote server data (single project, all data, or account) |
| `pq update [--check] [--yes]` | Check server semver and safely fast-forward update `~/.promptyq/app` |
| `pq doctor` | Diagnose hooks, `0600` permissions, endpoint security, server reachability, spool, and git identity |

### Uninstall & Full Local Purge

**macOS & Linux:**

```bash
~/.promptyq/app/install.sh --uninstall          # Remove symlinks, hooks, and PromptyQ.app (keeps ~/.promptyq data)
~/.promptyq/app/install.sh --uninstall --purge  # Also delete ~/.promptyq config, registry, cache, and SQLite spool
```

**Windows PowerShell:**

```powershell
& "$env:USERPROFILE\.promptyq\app\install.ps1" -Uninstall
& "$env:USERPROFILE\.promptyq\app\install.ps1" -Uninstall -Purge
```

---

## 5. Privacy, Security & GDPR Opt-Out

Every single privacy boundary is enforced **locally** in this open-source repository before any byte leaves your machine:

- **Zero-Conversation Client Wire Contract**: Assistant replies, tool/command outputs, file edit bodies (`old_string`/`new_string`/`content`), editor selections (`selection_text`), raw shell command arguments, and raw source-code diff patches are stripped **locally before spooling or uploading**. Only structured numeric/boolean metrics (`response_stats`, `output_bytes`, `is_test_command`, `passed`/`failed`, file paths, line counts, and one-way SHA-256 `hunk_hashes`) are sent.
- **Diff Stats Default (`PROMPTIQ_CAPTURE_DIFFS=stats`)**: Git diff snapshots default to file line-change statistics and one-way SHA-256 hunk hashes — zero source-code patch lines leave your machine unless you explicitly opt in (`PROMPTIQ_CAPTURE_DIFFS=patch`).
- **Strict Zero-Prompt-Wire Mode (`PROMPTYQ_SEND_PROMPT_TEXT=0`)**: Set `PROMPTYQ_SEND_PROMPT_TEXT=0` to strip user prompt text locally before upload as well, sending only one-way `prompt_dedup_hash`, word count, and structural signals. On the server, raw prompt prose is never written to SQLite — numeric/boolean craft signals are extracted transiently in RAM and raw text is discarded.
- **Self-Service Remote Deletion (`pq purge --remote`)**: Permanently delete one project (`pq purge --remote --project-dir .`), all your remote telemetry (`pq purge --remote`), or your entire remote account (`pq purge --remote --delete-account`) directly from the CLI.
- **Strict Per-Repo Opt-In**: `~/.promptyq/projects.json` (`0600`) defaults to `opt_in_only: true`. Unregistered folders are ignored by both live hooks and the transcript tailer.
- **Local Secret Redaction**: API keys (`sk-...`, `AKIA...`, `ghp_...`, `AIza...`, `xox...`), bearer tokens, URL credentials, and PEM private keys are scrubbed before spooling or uploading.
- **Pixel-Free Image Metadata**: Base64 and local image attachments are reduced to header metadata (`mime`, `bytes`, `width`, `height`, `intent_hint`). Raw pixels are never stored or uploaded.
- **Transport & File Permissions**: Remote endpoints strictly require `https://` (plain `http://` is restricted to `127.0.0.1` / `localhost` / `::1`). Config, project registry, score cache, SQLite spool, and offsets are written atomically with mode `0600`.
- **GDPR Telemetry Opt-Out**: Disable optional install/client metadata (`install_method`, `client_version`, `os`) at any time via:
  ```bash
  pq telemetry off
  # or per-shell environment variable:
  export PROMPTYQ_TELEMETRY=0
  ```
  When opted out, PromptyQ omits client metadata fields and sends `DNT: 1`.

---

## Support & Contact

- **Web Docs:** [https://v3.92-5-14-65.sslip.io/docs](https://v3.92-5-14-65.sslip.io/docs)
- **Issues & Source:** [https://github.com/Fender2003/promptyq](https://github.com/Fender2003/promptyq)
- **Email / Security & Privacy Inquiries:** [thakkardhruv033@gmail.com](mailto:thakkardhruv033@gmail.com)
