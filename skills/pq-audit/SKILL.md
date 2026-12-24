---
name: pq-audit
description: Check current Context Polluted status, active domain gaps, and top engineering habit to improve via `pq score --json`.
argument-hint: "[--days 14]"
---

# PromptyQ Thread & Domain Audit (`/pq-audit`)

Run a fast diagnostic audit on the current repository's prompt health, token efficiency, and domain mastery gaps.

## Instructions

1. Run:
   ```bash
   pq score --json
   ```
2. Parse the JSON response and report four concise sections:
   - **Context Health**: Check `coach_view.thread_health.context_polluted` and `coach_view.thread_health.status` (`clean`, `watch`, `drifting`, or `polluted`). If `polluted` or `watch`, highlight `thread_health.alert` and advise running `/compact` or starting a fresh session.
   - **Efficiency & Craft**: Summarize `coach_view.overall_score`, `coach_view.efficiency_score`, `coach_view.waste_pct`, and `coach_view.kv_cache_hit_pct`.
   - **Top Habit to Improve**: Identify the lowest-scoring habit in `coach_view.categories` (`Prompt Clarity`, `Plan & Scope`, `Testing & Debug`, `Security & Quality`, `Token & Context`) alongside `coach_view.next_focus.text`.
   - **Active Domain Gaps**: List any entries in `active_domains` with `gap_count > 0` and propose one focused verification or refactor action.
