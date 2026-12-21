# Changelog

## 1.1.0

- **Model, effort, mode and slash-command controls**: PromptyQ now asks your installed Codex and Claude Code CLIs what models, effort/reasoning levels, modes and slash commands they offer. Pick a model, effort/reasoning level and permission or **Plan** mode right under the prompt box (model and effort choices are remembered per agent per workspace; Claude switches model and effort live, while Codex applies changes on the next turn). Type `/` to autocomplete and run slash commands (Claude's commands plus Codex `/compact`, `/review` and `/new`).
- **Live streaming, Stop, queue/steer and usage meter**: Codex and Claude Code replies now stream live in the chat. Stop a running turn any time with the **Stop** button or `Esc` while keeping the partial reply. While an agent is working, send a follow-up to queue or steer (`promptyq.followUpBehavior`, default `queue`; `Cmd/Ctrl+Shift+Enter` does the other — Codex steers natively, Claude Code stops and continues with your message). A usage meter in the composer bar shows context usage (plus plan limits for Codex and session cost for Claude Code).
- **In-chat approvals, plan reviews, tasks and subagents**: Codex now runs via `codex app-server` and Claude Code as a persistent session, showing approval cards for commands, file edits, permissions, questions and MCP prompts directly in the chat and recording your decisions. Both Claude Code and Codex **Plan** modes show an interactive plan-approval card, live task lists appear while an agent works, Claude subagent work is grouped cleanly, and context compaction is shown inline.
- **Separate agent histories & clearer Claude Code errors**: Codex, Claude Code and Gemini keep separate chat histories in **History**; switching agents restores that agent's last chat (switching is disabled while a turn is running, and chats running in one view are protected from being edited or deleted in another). Claude Code now gives a single actionable `claude auth login` message when not signed in, an install/`PATH` hint if the CLI is missing, and no longer fails a turn on recovered or subagent errors.
- **Reliable browser sign-in to the right window**: On desktop VS Code, **PromptyQ: Sign In** now uses a temporary local loopback callback (`127.0.0.1`) instead of an OS-routed `vscode://` link, so sign-in always returns to the exact VS Code window that started it (even with multiple windows or editors open). Remote/web hosts keep `vscode://`, and `promptyq.signInCallback` (`auto`, `loopback`, `uri`) overrides the behaviour.

## 1.0.9

- Privacy: known secret patterns are now redacted at every nesting level before upload (agent tool inputs, command output, tool blocks), not only in top-level fields.
- Faster offline event buffer: uploads read only the events they send, and confirmed events are cleaned up incrementally instead of rewriting the whole file.
- Several open VS Code windows can share the buffer safely (a shared lock; a stale lock from a crashed window is cleared after 30 s).

## 1.0.8

- Uploads are more robust: one invalid event no longer blocks the queue; oversized batches are split; a proxy error never deletes events.
- Far fewer compiler/lint "diagnostics" events (only errors and warnings, only when they change, at most every 10 s).
- Works with the server's faster report refresh (about every 30 minutes).
- Fixed a rare race that could lose a chat from History right after startup.

## 1.0.7

- **Attachments**: add files and images to a prompt with the paperclip, by pasting screenshots, or by
  Shift + drag & drop (from Finder or the Explorer). Up to 10 per message; chips can be removed before sending.
  Images go to Codex as real image inputs; other files (and everything for Claude Code / Gemini) are passed by path.
  Files outside the workspace are copied into a private folder first, so agents never get access to whole folders.
  Only names/sizes are recorded, never file contents.

## 1.0.6

- Sign-out door icon next to your username under the prompt box, always visible (the title-bar icon only shows on hover).

## 1.0.5

- Sign-out door icon in the PromptyQ panel's title bar (shown while signed in, asks before signing out).
- Redesigned web pages: interactive dashboard (score ring, trend chart, skills radar, activity calendar,
  day details), admin page and account settings in the same clean style; subtle indigo colours.

## 1.0.4

- Your username is shown next to the icons under the prompt box (full email on hover).
- Redesigned sign-in / create-account page (tabs, password confirmation, show/hide password, dark mode).
- A folder inside an unrelated git repository (for example a home folder that is a git repo) is now recorded as
  its own project, and only that folder's changes are captured.

## 1.0.3

- Icons under the prompt box: **Dashboard**, **Admin** (personal accounts only; team members' admin uses a
  separate login) and **Settings**. Dashboard and Settings open already signed in.
- The panel shows which account you're signed in as.
- New **Settings** page: account details and password change.
- If the server signs you out (for example after a password change), PromptyQ tells you and offers to sign in again.

## 1.0.2

- **Sign in with your browser**: ‘PromptyQ: Sign In’ opens the PromptyQ sign-in page (sign in or create an
  account there) and returns you to VS Code signed in, like Codex. No password typed into VS Code.
- **No command palette needed**: on first launch PromptyQ opens its sidebar and shows a welcome with
  **Sign In**; the chat shows a setup card with **Sign in** / **Turn on recording** buttons until both are done.
- Turning recording on or off takes effect immediately (no reload).
- Finds Codex automatically, including the copy bundled with OpenAI's ChatGPT extension after it updates
  (a stale `codexPath` no longer breaks the chat).
- ‘PromptyQ: Sign In with Email and Password’ remains as a fallback.

## 1.0.1

- Uses the default hosted PromptyQ server, so signing in no longer asks for a server address.
- Marketplace page links to the dashboard and privacy policy.

## 1.0.0

First public release.

- Agent chat for Codex, Claude Code and Gemini CLI, with per-project chat history and resume.
- Daily project reports across all chats: ten scored dimensions, open items that carry over until fixed,
  optional daily AI review.
- Personal accounts and teams (admin adds members; each admin sees only their own team).
- Capture only after explicit consent; secrets redacted locally; uploads only over HTTPS.
- Sign in / sign out, enable / disable capture.
- No native dependencies: one package for macOS, Windows and Linux.
