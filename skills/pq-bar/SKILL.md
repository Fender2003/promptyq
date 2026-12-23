---
name: pq-bar
description: Switch the live PromptyQ Claude Code status bar mode (`off`, `lite`, `compact`, `full`) using `pq bar`.
argument-hint: "[off|lite|compact|full]"
---

# PromptyQ Live Bar (`/pq-bar`)

Configure the PonyTail-style live status bar displayed natively in Claude Code via `statusLine`.

## Modes

- **`off`** — Hide the PromptyQ status bar (`pq statusline` outputs nothing).
- **`lite`** — Ultra-crisp 1-line strip (`PQ 67 · Eff 75 · ✓`).
- **`compact`** *(default)* — Balanced 1-line strip (`PQ repo · Craft 67 · Eff 75 · Cache 99% · ✓ clean · 2t`).
- **`full`** — PonyTail 2-line detail strip with Craft, Efficiency, Cache %, Solo Mastery, all 5 Core Habits, and Turns to Green.

## Instructions

1. If no argument is supplied, run `pq bar` to show the active mode and live preview.
2. If the user passes `off`, `lite`, `compact`, or `full`, run:
   ```bash
   pq bar <mode>
   ```
3. Return the updated mode and preview concisely.
