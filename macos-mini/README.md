# PromptyQ Mini — Native macOS Floating Collapsible Sidebar

A ~2 MB native **Swift + AppKit + WKWebView** utility (zero Electron, zero runtime dependencies) that floats cleanly beside **Claude Code, Codex CLI, Gemini CLI, T3 Code, Cursor, VS Code, Ghostty, or iTerm2** — even over full-screen Spaces — without stealing focus.

## 3-Step Quick Start (macOS 13+)

### 1. Build the `.app` (and optional `.dmg`)
Requires only Apple's built-in Xcode Command Line Tools (`xcode-select --install`):

```bash
./scripts/build-mac-mini.sh
```

To also package a shareable `PromptyQ-Mini.dmg`:

```bash
./scripts/build-mac-mini.sh --dmg
```

### 2. Launch PromptyQ Mini

```bash
open "macos-mini/dist/PromptyQ Mini.app"
```

Drag `PromptyQ Mini.app` into `/Applications` (and optionally add it under **System Settings → General → Login Items** to launch automatically on login).

### 3. Use Global Hotkey & Auto-Project Sync

- **`⌘⇧P`** — Smoothly slide the **332px** right-edge drawer in or out from anywhere on macOS.
- **`»` / `«`** (or menu bar **`PQ` → Collapse / Expand Edge Rail**) — Collapse into a minimal **44px** edge rail showing your live 5-hr quota multiplier and active project.
- **Auto-Project Switching** — Watches `~/.promptyq/projects.json` via native `kqueue` (`DispatchSource`). Whenever a Claude Code, Codex CLI, Gemini CLI, or Cursor hook updates `active_project_id`, the sidebar switches automatically to that repository.
- **Security & Persistent Auth** — Sign in once inside the drawer (persistent `WKWebsiteDataStore` HttpOnly session cookie). Server URLs are strictly restricted to `https://` or loopback `http://127.0.0.1` / `http://localhost`, and external links open in your default macOS browser.
