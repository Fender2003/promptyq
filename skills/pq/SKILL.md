---
name: pq
description: Show live PromptyQ Craft Score, Efficiency, 5 Core Habits, and Project Mastery for the current repository via `pq score`.
argument-hint: "[score|on|off|status|flush|mini|projects]"
---

# PromptyQ Live Score (`/pq`)

Show live engineering craft metrics and control per-repository tracking using the local `pq` thin client.

## Instructions

1. If no arguments (or `score`) are provided, run:
   ```bash
   pq score
   ```
   Present the Craft Score, Efficiency (waste + KV cache %), 5 Core Habits, Project Mastery (`AI-Assisted`, `Verified Solo`, `14d Survival`, `Turns to Green`), and any Context Polluted warning cleanly.
2. If the user passes a control subcommand:
   - `on` / `enable` -> run `pq enable .` (strict per-repo opt-in)
   - `off` / `disable` -> run `pq disable .`
   - `status` -> run `pq status`
   - `flush` -> run `pq flush`
   - `mini` -> run `pq mini`
   - `projects` -> run `pq projects`
3. If `pq` is not installed yet, share the 1-command installer:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/Fender2003/promptyq/main/install.sh | bash
   ```
