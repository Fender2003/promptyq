/* PromptyQ v3.3 VS Code / Cursor Collapsible Mini-Sidebar Script (media/mini.js)
 * Strict CSP compliance: zero unsafe HTML sinks, zero inline handlers — safe DOM APIs only.
 * Aligned 1-to-1 with /mini streamlined Side Panel:
 *   Dual Hero (Craft Score + Efficiency) · 5 Core Habits · Project Mastery & Active Domains.
 */
(function () {
  "use strict";

  const vscode = acquireVsCodeApi();

  const DEFAULT_CATEGORIES = [
    { key: "prompt_clarity", label: "Prompt Clarity", score: null, tone: "none", reason: "" },
    { key: "plan_scope", label: "Plan & Scope", score: null, tone: "none", reason: "" },
    { key: "testing_debug", label: "Testing & Debug", score: null, tone: "none", reason: "" },
    { key: "security_quality", label: "Security & Quality", score: null, tone: "none", reason: "" },
    { key: "token_context", label: "Token & Context", score: null, tone: "none", reason: "" }
  ];

  const DOMAIN_SHORT_NAMES = {
    auth_identity: "Auth",
    crypto_secrets: "Crypto",
    sql_persistence: "SQL",
    payments_ledgers: "Payments",
    http_apis_webhooks: "HTTP",
    concurrency_async: "Async",
    algorithms_perf: "Perf",
    caching_distributed: "Caching",
    frontend_dom_security: "Frontend",
    file_os_cli: "File & OS",
    testing_verification: "Testing",
    llm_ai_engineering: "AI Eng",
    infra_containers_ci: "Infra",
    data_pipelines_etl: "Data",
    observability_sre: "SRE",
    search_vector_retrieval: "Search",
    networking_tls_proxy: "Network",
    supply_chain_deps: "Deps"
  };

  const el = {
    projectTitle: document.getElementById("projectTitle"),
    liveDot: document.getElementById("liveDot"),
    projectSub: document.getElementById("projectSub"),
    sessionsToggleBtn: document.getElementById("sessionsToggleBtn"),
    sessionPickerDrawer: document.getElementById("sessionPickerDrawer"),
    rescanSessionsBtn: document.getElementById("rescanSessionsBtn"),
    agentChipsRow: document.getElementById("agentChipsRow"),
    sessionsList: document.getElementById("sessionsList"),
    clearSessionBtn: document.getElementById("clearSessionBtn"),
    refreshBtn: document.getElementById("refreshBtn"),
    noticeBar: document.getElementById("noticeBar"),
    optInView: document.getElementById("optInView"),
    optInAgent: document.getElementById("optInAgent"),
    optInHeading: document.getElementById("optInHeading"),
    importHistoryChk: document.getElementById("importHistoryChk"),
    activateBtn: document.getElementById("activateBtn"),
    optInSignInBtn: document.getElementById("optInSignInBtn"),
    trackedView: document.getElementById("trackedView"),
    overallDelta: document.getElementById("overallDelta"),
    overallScoreValue: document.getElementById("overallScoreValue"),
    overallScoreDenom: document.getElementById("overallScoreDenom"),
    craftCaption: document.getElementById("craftCaption"),
    effScoreValue: document.getElementById("effScoreValue"),
    effScoreDenom: document.getElementById("effScoreDenom"),
    effCaption: document.getElementById("effCaption"),
    overallEmptyHint: document.getElementById("overallEmptyHint"),
    threadHealthBanner: document.getElementById("threadHealthBanner"),
    threadHealthLabel: document.getElementById("threadHealthLabel"),
    threadHealthAlert: document.getElementById("threadHealthAlert"),
    copyCompactBtn: document.getElementById("copyCompactBtn"),
    categoriesList: document.getElementById("categoriesList"),
    projectMasteryCard: document.getElementById("projectMasteryCard"),
    masteryAssistedVal: document.getElementById("masteryAssistedVal"),
    masteryAssistedFill: document.getElementById("masteryAssistedFill"),
    masteryIndepVal: document.getElementById("masteryIndepVal"),
    masteryIndepFill: document.getElementById("masteryIndepFill"),
    masterySurvivalVal: document.getElementById("masterySurvivalVal"),
    masterySurvivalFill: document.getElementById("masterySurvivalFill"),
    masteryTurnsVal: document.getElementById("masteryTurnsVal"),
    masteryTurnsFill: document.getElementById("masteryTurnsFill"),
    masteryDetail: document.getElementById("mastery-detail"),
    activeDomainsList: document.getElementById("activeDomainsList"),
    activeDomainsEmpty: document.getElementById("activeDomainsEmpty"),
    miniFooter: document.getElementById("miniFooter"),
    pauseBtn: document.getElementById("pauseBtn"),
    signInBtn: document.getElementById("signInBtn")
  };

  let expandedCategoryKey = null;
  let expandedMasteryKey = null;
  let lastMasteryCtx = null;
  let masteryClicksWired = false;
  let refreshResetTimer = null;
  let currentActionCmd = "";
  let copyResetTimer = null;
  let sessionDrawerOpen = false;
  let selectedAgentFilter = "recents";
  let visibleSessionLimit = 5;
  let sessionScrollWired = false;
  let lastRenderedState = null;

  function renderSessionPicker(state) {
    if (!el.sessionPickerDrawer || !el.agentChipsRow || !el.sessionsList) return;
    el.sessionPickerDrawer.hidden = !sessionDrawerOpen;
    if (el.sessionsToggleBtn) {
      el.sessionsToggleBtn.setAttribute("aria-expanded", sessionDrawerOpen ? "true" : "false");
      el.sessionsToggleBtn.textContent = sessionDrawerOpen ? "\u25b4" : "\u25be";
    }
    if (!sessionDrawerOpen) {
      visibleSessionLimit = 5;
      return;
    }

    const sessions = Array.isArray(state.availableSessions) ? state.availableSessions : [];
    const agents = Array.isArray(state.detectedAgents)
      ? state.detectedAgents.filter(function (a) { return a && a.session_count > 0; })
      : [];
    if (selectedAgentFilter !== "recents" && !agents.some(function (a) { return a.id === selectedAgentFilter; })) {
      selectedAgentFilter = "recents";
    }

    clearNode(el.agentChipsRow);
    const recentsChip = document.createElement("button");
    recentsChip.type = "button";
    recentsChip.className = "mini-agent-chip" + (selectedAgentFilter === "recents" ? " is-active" : "");
    recentsChip.textContent = "Recents";
    recentsChip.addEventListener("click", function () {
      selectedAgentFilter = "recents";
      visibleSessionLimit = 5;
      if (lastRenderedState) renderSessionPicker(lastRenderedState);
    });
    el.agentChipsRow.appendChild(recentsChip);

    agents.forEach(function (ag) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "mini-agent-chip" + (selectedAgentFilter === ag.id ? " is-active" : "");
      chip.textContent = ag.short_label || ag.label || ag.id;
      chip.addEventListener("click", function () {
        selectedAgentFilter = ag.id;
        visibleSessionLimit = 5;
        if (lastRenderedState) renderSessionPicker(lastRenderedState);
      });
      el.agentChipsRow.appendChild(chip);
    });

    const filtered = selectedAgentFilter === "recents"
      ? sessions
      : sessions.filter(function (s) { return String(s.agent || "").toLowerCase() === selectedAgentFilter; });

    if (!sessionScrollWired) {
      sessionScrollWired = true;
      el.sessionsList.addEventListener("scroll", function () {
        if (!lastRenderedState) return;
        const all = Array.isArray(lastRenderedState.availableSessions) ? lastRenderedState.availableSessions : [];
        const curFiltered = selectedAgentFilter === "recents"
          ? all
          : all.filter(function (s) { return String(s.agent || "").toLowerCase() === selectedAgentFilter; });
        if (
          visibleSessionLimit < curFiltered.length &&
          el.sessionsList.scrollTop + el.sessionsList.clientHeight >= el.sessionsList.scrollHeight - 24
        ) {
          const prevTop = el.sessionsList.scrollTop;
          visibleSessionLimit = Math.min(curFiltered.length, visibleSessionLimit + 5);
          renderSessionPicker(lastRenderedState);
          el.sessionsList.scrollTop = prevTop;
        }
      });
    }

    clearNode(el.sessionsList);
    if (filtered.length === 0) {
      const empty = document.createElement("p");
      empty.className = "mini-hint";
      empty.textContent = "No recent local sessions detected.";
      el.sessionsList.appendChild(empty);
    } else {
      const pageSlice = filtered.slice(0, Math.max(5, visibleSessionLimit));
      pageSlice.forEach(function (s) {
        const btn = document.createElement("button");
        btn.type = "button";
        const isActive = state.selectedSessionId && s.session_id === state.selectedSessionId;
        btn.className = "mini-session-row" + (isActive ? " is-active" : "");
        const title = document.createElement("span");
        title.className = "mini-session-title";
        title.textContent = s.title || s.session_id;
        const meta = document.createElement("span");
        meta.className = "mini-session-meta";
        const projLabel = s.project_name === "General / Scratch" ? "Scratch" : (s.project_name || "Scratch");
        const prefix = selectedAgentFilter === "recents" ? ((s.agent_label || s.agent) + " \u00b7 ") : "";
        meta.textContent = prefix + projLabel + " \u00b7 " + (s.prompt_count || 0) + "p";
        btn.appendChild(title);
        btn.appendChild(meta);
        btn.addEventListener("click", function () {
          sessionDrawerOpen = false;
          visibleSessionLimit = 5;
          vscode.postMessage({
            type: "selectSession",
            agent: s.agent,
            sessionId: s.session_id,
            sourcePath: s.source_path || "",
            projectId: s.project_id || "",
            projectName: s.project_name || "",
            title: s.title || s.session_id
          });
        });
        el.sessionsList.appendChild(btn);
      });
      const remaining = filtered.length - pageSlice.length;
      if (remaining > 0) {
        const moreBtn = document.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "mini-session-load-more";
        moreBtn.textContent = "Load more (" + remaining + " more)";
        moreBtn.addEventListener("click", function () {
          const prevTop = el.sessionsList.scrollTop;
          visibleSessionLimit = Math.min(filtered.length, visibleSessionLimit + 5);
          renderSessionPicker(state);
          el.sessionsList.scrollTop = prevTop;
        });
        el.sessionsList.appendChild(moreBtn);
      }
    }

    if (el.clearSessionBtn) {
      el.clearSessionBtn.hidden = !state.selectedSessionId;
    }
  }

  function clearNode(node) {
    if (!node) return;
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function isFiniteNum(val) {
    return typeof val === "number" && Number.isFinite(val);
  }

  function clampPct(val) {
    if (!isFiniteNum(val)) return 0;
    return Math.max(0, Math.min(100, Math.round(val)));
  }

  function formatTokens(n) {
    if (!isFiniteNum(n)) return "0";
    const abs = Math.abs(n);
    if (abs >= 1e6) {
      return (n / 1e6).toFixed(2).replace(/\.00$/, "") + "M";
    }
    if (abs >= 1e3) {
      return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
    }
    return String(Math.round(n));
  }

  function scoreTone(score, explicitTone) {
    if (explicitTone === "good" || explicitTone === "mid" || explicitTone === "low" || explicitTone === "none") {
      return explicitTone;
    }
    if (explicitTone === "empty") return "none";
    if (!isFiniteNum(score)) return "none";
    if (score >= 80) return "good";
    if (score >= 65) return "mid";
    return "low";
  }

  function shortDomainName(dom) {
    if (!dom || typeof dom !== "object") return "Domain";
    const pid = String(dom.pack_id || "").trim().toLowerCase();
    if (pid && Object.prototype.hasOwnProperty.call(DOMAIN_SHORT_NAMES, pid)) {
      return DOMAIN_SHORT_NAMES[pid];
    }
    const raw = String(dom.name || dom.pack_id || "Domain").trim();
    if (!raw) return "Domain";
    if (raw.length <= 14) return raw;
    const head = raw.split(/\s*[&,\u00b7/]\s*/)[0].trim();
    return head || raw.slice(0, 14);
  }

  function formatDomainChip(dom) {
    const name = shortDomainName(dom);
    const fullName = String((dom && (dom.name || dom.pack_id)) || name).trim();
    const status = String((dom && dom.status) || "").trim().toLowerCase();
    const gaps = dom && isFiniteNum(dom.gap_count) ? Math.max(0, Math.round(dom.gap_count)) : 0;

    if (gaps > 0 || status === "gap") {
      const gapSuffix = gaps > 0 ? gaps + (gaps === 1 ? " gap" : " gaps") : "gap";
      return {
        label: name + " \u00b7 " + gapSuffix,
        tone: "low",
        title: fullName + " \u00b7 " + gapSuffix
      };
    }
    if (status === "rusty") {
      return {
        label: name + " \u00b7 rusty",
        tone: "low",
        title: fullName + " \u00b7 rusty (needs refresh)"
      };
    }
    if (status === "mastered" || status === "pass") {
      return {
        label: name + " \u00b7 pass",
        tone: "good",
        title: fullName + " \u00b7 verified mastery"
      };
    }
    if (status === "active") {
      return {
        label: name + " \u00b7 active",
        tone: "mid",
        title: fullName + " \u00b7 active in this repo"
      };
    }
    if (status === "silent_carry") {
      return {
        label: name,
        tone: "mid",
        title: fullName + " \u00b7 AI-assisted (not yet verified solo)"
      };
    }
    return {
      label: name,
      tone: "mid",
      title: fullName
    };
  }

  function buildEfficiencyCaption(coach) {
    const wastePct = isFiniteNum(coach.waste_pct) ? clampPct(coach.waste_pct) : 0;
    const cachePct = isFiniteNum(coach.kv_cache_hit_pct) ? coach.kv_cache_hit_pct : null;
    const saved = isFiniteNum(coach.tokens_saved) ? Math.max(0, Math.round(coach.tokens_saved)) : 0;
    const observed = isFiniteNum(coach.observed_tokens) ? Math.max(0, Math.round(coach.observed_tokens)) : 0;
    const wasteEstOnly = Boolean(coach.waste_estimated_only || (observed === 0 && wastePct > 0));
    const wasteText = wasteEstOnly ? "~" + wastePct + "% est. waste" : wastePct + "% waste";

    if (wastePct > 0 && cachePct !== null) {
      return wasteText + " \u00b7 " + cachePct.toFixed(1) + "% cache";
    }
    if (wastePct > 0) {
      return wasteText + (saved > 0 ? " \u00b7 " + formatTokens(saved) + " saved" : "");
    }
    if (saved > 0) {
      return formatTokens(saved) + " saved" + (cachePct !== null ? " \u00b7 " + cachePct.toFixed(1) + "% cache" : "");
    }
    if (cachePct !== null) {
      return cachePct.toFixed(1) + "% cache \u00b7 Low waste";
    }
    if (observed > 0) {
      return formatTokens(observed) + " observed";
    }
    return "Observed live";
  }

  function setRefreshing(active) {
    if (refreshResetTimer) {
      clearTimeout(refreshResetTimer);
      refreshResetTimer = null;
    }
    if (!el.refreshBtn) return;
    el.refreshBtn.classList.toggle("is-spinning", Boolean(active));
    el.refreshBtn.setAttribute("aria-busy", active ? "true" : "false");
    if (active) {
      refreshResetTimer = setTimeout(function () {
        refreshResetTimer = null;
        if (el.refreshBtn) {
          el.refreshBtn.classList.remove("is-spinning");
          el.refreshBtn.setAttribute("aria-busy", "false");
        }
      }, 6000);
    }
  }

  function buildCraftCaption(coach) {
    const winDays = isFiniteNum(coach.window_days) && coach.window_days > 0 ? Math.round(coach.window_days) : 7;
    const promptsTotal = isFiniteNum(coach.prompts_total) ? Math.max(0, Math.round(coach.prompts_total)) : 0;
    const promptsToday = isFiniteNum(coach.prompts_today) ? Math.max(0, Math.round(coach.prompts_today)) : 0;
    if (promptsTotal > 0 && promptsToday > 0) {
      const word = promptsTotal === 1 ? "prompt" : "prompts";
      return promptsTotal + " " + word + " \u00b7 " + promptsToday + " today";
    }
    if (promptsTotal > 0) {
      const word = promptsTotal === 1 ? "prompt" : "prompts";
      return promptsTotal + " " + word + " \u00b7 " + winDays + "d";
    }
    return promptsToday + " today \u00b7 " + winDays + "d";
  }

  function renderDualHero(coach, signedIn) {
    const craftScore = isFiniteNum(coach.overall_score) ? clampPct(coach.overall_score) : null;
    const craftDelta = isFiniteNum(coach.overall_delta) ? Math.round(coach.overall_delta) : null;
    const craftTone = scoreTone(craftScore);
    const winDays = isFiniteNum(coach.window_days) && coach.window_days > 0 ? Math.round(coach.window_days) : 7;

    if (el.overallScoreValue) {
      el.overallScoreValue.textContent = craftScore !== null ? String(craftScore) : "\u2014";
      el.overallScoreValue.className = "mini-score-num tone-" + craftTone;
    }
    if (el.overallScoreDenom) {
      el.overallScoreDenom.hidden = craftScore === null;
    }
    if (el.overallDelta) {
      if (craftScore === null || craftDelta === null) {
        el.overallDelta.hidden = true;
      } else {
        el.overallDelta.hidden = false;
        el.overallDelta.textContent = craftDelta > 0 ? "+" + craftDelta : (craftDelta < 0 ? String(craftDelta) : "\u00b10");
        el.overallDelta.className = "mini-delta " + (craftDelta > 0 ? "is-up" : (craftDelta < 0 ? "is-down" : "is-flat"));
        el.overallDelta.title = "Change vs previous scored period";
      }
    }
    if (el.craftCaption) {
      const cap = buildCraftCaption(coach);
      el.craftCaption.textContent = cap;
      el.craftCaption.title = "Rolling " + winDays + "-day Craft Score \u00b7 " + cap;
    }

    const effScore = isFiniteNum(coach.efficiency_score) ? clampPct(coach.efficiency_score) : null;
    const effTone = scoreTone(effScore, coach.efficiency_tone);
    const effCap = buildEfficiencyCaption(coach);

    if (el.effScoreValue) {
      el.effScoreValue.textContent = effScore !== null ? String(effScore) : "\u2014";
      el.effScoreValue.className = "mini-score-num tone-" + effTone;
    }
    if (el.effScoreDenom) {
      el.effScoreDenom.hidden = effScore === null;
    }
    if (el.effCaption) {
      el.effCaption.textContent = effCap;
      el.effCaption.title = effCap;
    }

    if (el.overallEmptyHint) {
      if (craftScore !== null || effScore !== null) {
        el.overallEmptyHint.hidden = true;
      } else {
        el.overallEmptyHint.hidden = false;
        el.overallEmptyHint.textContent = signedIn
          ? "Send a prompt in this repo, then click \u21bb to score craft & efficiency."
          : "Sign in to sync live craft & token efficiency scores.";
      }
    }
  }

  function renderThreadHealth(threadHealth) {
    const th = threadHealth && typeof threadHealth === "object" ? threadHealth : null;
    const status = th ? String(th.status || "").trim().toLowerCase() : "";
    const alertText = th && typeof th.alert === "string" ? th.alert.trim() : "";
    const visible = (status === "polluted" || status === "watch") && alertText.length > 0;

    if (!visible) {
      if (copyResetTimer) {
        clearTimeout(copyResetTimer);
        copyResetTimer = null;
      }
      currentActionCmd = "";
      if (el.threadHealthBanner) {
        el.threadHealthBanner.hidden = true;
        el.threadHealthBanner.className = "mini-thread-alert";
      }
      if (el.threadHealthAlert) {
        el.threadHealthAlert.textContent = "";
      }
      if (el.copyCompactBtn) {
        el.copyCompactBtn.hidden = true;
        if (el.copyCompactBtn.dataset) {
          el.copyCompactBtn.dataset.actionCmd = "";
        }
      }
      return;
    }

    const labelText =
      (th && typeof th.label === "string" && th.label.trim()) ||
      (status === "polluted" ? "Context polluted" : "Context drifting");
    const actionCmd = th && typeof th.action_cmd === "string" ? th.action_cmd.trim() : "";
    const prevActionCmd =
      (el.copyCompactBtn && el.copyCompactBtn.dataset && el.copyCompactBtn.dataset.actionCmd) ||
      currentActionCmd;
    const keepCopiedLabel = Boolean(copyResetTimer && actionCmd && prevActionCmd === actionCmd);

    if (copyResetTimer && !keepCopiedLabel) {
      clearTimeout(copyResetTimer);
      copyResetTimer = null;
    }
    currentActionCmd = actionCmd;

    if (el.threadHealthBanner) {
      el.threadHealthBanner.hidden = false;
      el.threadHealthBanner.className = "mini-thread-alert is-" + status;
      el.threadHealthBanner.setAttribute("aria-label", labelText);
    }
    if (el.threadHealthLabel) {
      el.threadHealthLabel.textContent = labelText;
    }
    if (el.threadHealthAlert) {
      el.threadHealthAlert.textContent = alertText;
    }
    if (el.copyCompactBtn) {
      el.copyCompactBtn.hidden = !actionCmd;
      if (el.copyCompactBtn.dataset) {
        el.copyCompactBtn.dataset.actionCmd = actionCmd;
      }
      if (actionCmd) {
        if (!keepCopiedLabel) {
          el.copyCompactBtn.textContent = "Copy " + actionCmd;
        }
        el.copyCompactBtn.title = "Copy " + actionCmd + " to clipboard";
      }
    }
  }

  function renderCategories(categories) {
    if (!el.categoriesList) return;
    clearNode(el.categoriesList);

    const list = Array.isArray(categories) && categories.length > 0 ? categories : DEFAULT_CATEGORIES;

    for (let i = 0; i < list.length; i += 1) {
      const cat = list[i] || {};
      const key = String(cat.key || "cat_" + i);
      const label = String(cat.label || key);
      const score = isFiniteNum(cat.score) ? clampPct(cat.score) : null;
      const tone = scoreTone(score, cat.tone);
      const reason = String(cat.reason || "").trim() || "No scored prompts for this category yet.";
      const isOpen = expandedCategoryKey === key;

      const item = document.createElement("div");
      item.className = "mini-cat-item";

      const rowBtn = document.createElement("button");
      rowBtn.type = "button";
      rowBtn.className = "mini-cat-row" + (isOpen ? " is-open" : "");
      rowBtn.setAttribute("aria-expanded", isOpen ? "true" : "false");

      const top = document.createElement("div");
      top.className = "mini-cat-top";

      const left = document.createElement("span");
      left.className = "mini-cat-left";

      const chev = document.createElement("span");
      chev.className = "mini-cat-chev";
      chev.setAttribute("aria-hidden", "true");
      chev.textContent = isOpen ? "\u25be" : "\u25b8";

      const labelEl = document.createElement("span");
      labelEl.className = "mini-cat-label";
      labelEl.textContent = label;

      left.appendChild(chev);
      left.appendChild(labelEl);

      const scoreEl = document.createElement("span");
      scoreEl.className = "mini-cat-score tone-" + tone;
      scoreEl.textContent = score !== null ? String(score) : "\u2014";

      top.appendChild(left);
      top.appendChild(scoreEl);

      const track = document.createElement("div");
      track.className = "mini-track mini-track-sm";

      const fill = document.createElement("div");
      fill.className = "mini-fill tone-" + tone;
      fill.style.width = (score !== null ? score : 0) + "%";
      track.appendChild(fill);

      rowBtn.appendChild(top);
      rowBtn.appendChild(track);

      const reasonEl = document.createElement("div");
      reasonEl.className = "mini-cat-reason tone-" + tone;
      reasonEl.textContent = reason;
      reasonEl.hidden = !isOpen;

      rowBtn.addEventListener("click", function () {
        expandedCategoryKey = expandedCategoryKey === key ? null : key;
        renderCategories(list);
      });

      item.appendChild(rowBtn);
      item.appendChild(reasonEl);
      el.categoriesList.appendChild(item);
    }
  }

  function applyMasteryTooltip(valNode, tooltip) {
    if (!valNode || !tooltip) return;
    valNode.title = tooltip;
    if (valNode.parentNode) {
      valNode.parentNode.title = tooltip;
    }
  }

  function applyMasteryMetric(valNode, fillNode, rawPct, tooltip) {
    const pct = isFiniteNum(rawPct) ? clampPct(rawPct) : null;
    const tone = scoreTone(pct);
    if (valNode) {
      valNode.textContent = pct !== null ? pct + "%" : "\u2014";
      valNode.className = "mini-mastery-val tone-" + tone;
    }
    if (fillNode) {
      fillNode.className = "mini-fill tone-" + tone;
      fillNode.style.width = (pct !== null ? pct : 0) + "%";
    }
    applyMasteryTooltip(valNode, tooltip);
  }

  function applyTurnsToGreenMetric(valNode, fillNode, rawTurns, tooltip) {
    const valid = isFiniteNum(rawTurns) && rawTurns >= 0;
    let text = "\u2014";
    let tone = "none";
    let fillPct = 0;
    if (valid) {
      text = rawTurns.toFixed(1) + "t";
      if (rawTurns <= 2.0) {
        tone = "good";
        fillPct = 90;
      } else if (rawTurns <= 3.5) {
        tone = "mid";
        fillPct = 65;
      } else {
        tone = "low";
        fillPct = 35;
      }
    }
    if (valNode) {
      valNode.textContent = text;
      valNode.className = "mini-mastery-val tone-" + tone;
    }
    if (fillNode) {
      fillNode.className = "mini-fill tone-" + tone;
      fillNode.style.width = fillPct + "%";
    }
    applyMasteryTooltip(valNode, tooltip);
  }

  const MASTERY_FALLBACK_WHAT = {
    assisted: "Measures shipping quality with AI assistance across your prompts, test passes, and quality checks.",
    indep: "Tracks engineering ownership you verified yourself via diff reviews, explicit constraints, or spotters.",
    survival_14d: "Share of AI-authored lines that remain intact without rework after 7\u201314 days of edits.",
    turns_to_green: "Average prompts from edit request to a passing test run (pytest, vitest, cargo test, go test)."
  };

  function masteryCellForVal(valNode) {
    if (!valNode || !valNode.parentNode) return null;
    return valNode.parentNode;
  }

  function resolveMasteryDetail(key, ctx) {
    if (!ctx) return null;
    const details = ctx.details && typeof ctx.details === "object" ? ctx.details : {};
    const entry = details[key] && typeof details[key] === "object" ? details[key] : null;
    const backendWhat = entry && typeof entry.what === "string" ? entry.what.trim() : "";
    const backendWhy = entry && typeof entry.why === "string" ? entry.why.trim() : "";
    const what = backendWhat || MASTERY_FALLBACK_WHAT[key] || "";
    let why = backendWhy;
    const winDays = ctx.winDays;

    if (key === "assisted") {
      const pct = isFiniteNum(ctx.assisted) ? clampPct(ctx.assisted) : null;
      const tone = scoreTone(pct);
      if (!why) {
        if (pct === null) {
          why = "No scored AI-assisted sessions in this repo over the last " + winDays + "d yet.";
        } else if (pct >= 80) {
          why = "Averaged " + pct + "% over the last " + winDays + "d \u2014 clear prompts and clean verification runs.";
        } else if (pct >= 65) {
          why = "Averaged " + pct + "% over the last " + winDays + "d \u2014 solid shipping quality with room to tighten scope or tests.";
        } else {
          why = "Averaged " + pct + "% over the last " + winDays + "d \u2014 vague prompts, retries, or unverified edits lowered this score.";
        }
      }
      return { key, label: "AI-Assisted", scoreText: pct !== null ? pct + "%" : "\u2014", tone, what, why };
    }

    if (key === "indep") {
      const pct = isFiniteNum(ctx.indep) ? clampPct(ctx.indep) : null;
      const tone = scoreTone(pct);
      if (!why) {
        if (pct === null) {
          why = "Not yet measured \u2014 unlocks after verified diff reviews, explicit constraints, or spotters (never guessed).";
        } else if (pct >= 80) {
          why = "Currently " + pct + "% over " + winDays + "d \u2014 consistent hands-on diff reviews and explicit invariant checks.";
        } else if (pct >= 65) {
          why = "Currently " + pct + "% over " + winDays + "d \u2014 partial solo verification; review diffs or answer spotters to lift it.";
        } else {
          why = "Currently " + pct + "% over " + winDays + "d \u2014 most recent edits were AI-carried without verified solo checks yet.";
        }
      }
      return { key, label: "Verified Solo", scoreText: pct !== null ? pct + "%" : "\u2014", tone, what, why };
    }

    if (key === "survival_14d") {
      const pct = isFiniteNum(ctx.survival) ? clampPct(ctx.survival) : null;
      const tone = scoreTone(pct);
      if (!why) {
        if (pct === null) {
          why = "Waiting for aged hunks \u2014 populates automatically once AI-authored lines in this repo age 7+ days.";
        } else if (pct >= 80) {
          why = pct + "% of aged AI-authored lines survived intact \u2014 durable patches with low follow-up churn.";
        } else if (pct >= 65) {
          why = pct + "% of aged AI-authored lines survived \u2014 moderate follow-up edits on recent patches.";
        } else {
          why = pct + "% of aged AI-authored lines survived \u2014 frequent rewrites or reverts lowered durability.";
        }
      }
      return { key, label: "14d Survival", scoreText: pct !== null ? pct + "%" : "\u2014", tone, what, why };
    }

    if (key === "turns_to_green") {
      const valid = isFiniteNum(ctx.avgTurns) && ctx.avgTurns >= 0;
      let text = "\u2014";
      let tone = "none";
      if (valid) {
        text = ctx.avgTurns.toFixed(1) + "t";
        tone = ctx.avgTurns <= 2.0 ? "good" : ctx.avgTurns <= 3.5 ? "mid" : "low";
      }
      if (!why) {
        if (!valid) {
          why = "No passing test runs detected in the last " + winDays + "d yet \u2014 run tests after edits to track convergence.";
        } else if (ctx.avgTurns <= 2.0) {
          why = "Averaging " + ctx.avgTurns.toFixed(1) + " turns to green over " + winDays + "d \u2014 fast convergence with minimal retries.";
        } else if (ctx.avgTurns <= 3.5) {
          why = "Averaging " + ctx.avgTurns.toFixed(1) + " turns to green over " + winDays + "d \u2014 steady convergence; tighter repro steps can shave turns.";
        } else {
          why = "Averaging " + ctx.avgTurns.toFixed(1) + " turns to green over " + winDays + "d \u2014 multi-turn fix loops are slowing convergence.";
        }
      }
      return { key, label: "Turns to Green", scoreText: text, tone, what, why };
    }

    return null;
  }

  function renderMasteryDetail() {
    const cellEntries = [
      ["assisted", masteryCellForVal(el.masteryAssistedVal)],
      ["indep", masteryCellForVal(el.masteryIndepVal)],
      ["survival_14d", masteryCellForVal(el.masterySurvivalVal)],
      ["turns_to_green", masteryCellForVal(el.masteryTurnsVal)]
    ];
    for (let i = 0; i < cellEntries.length; i += 1) {
      const key = cellEntries[i][0];
      const cell = cellEntries[i][1];
      if (!cell) continue;
      const active = expandedMasteryKey === key;
      if (cell.classList && typeof cell.classList.toggle === "function") {
        cell.classList.toggle("is-active", active);
      } else {
        cell.className = "mini-mastery-cell" + (active ? " is-active" : "");
      }
      if (typeof cell.setAttribute === "function") {
        cell.setAttribute("aria-expanded", active ? "true" : "false");
        cell.setAttribute("data-mastery-key", key);
      }
    }

    const detailNode = el.masteryDetail || (typeof document.getElementById === "function" ? document.getElementById("mastery-detail") : null);
    if (!detailNode) return;
    clearNode(detailNode);

    if (!expandedMasteryKey || !lastMasteryCtx) {
      detailNode.hidden = true;
      detailNode.className = "mini-mastery-detail";
      return;
    }

    const info = resolveMasteryDetail(expandedMasteryKey, lastMasteryCtx);
    if (!info) {
      detailNode.hidden = true;
      detailNode.className = "mini-mastery-detail";
      return;
    }

    detailNode.hidden = false;
    detailNode.className = "mini-mastery-detail tone-" + info.tone;
    if (typeof detailNode.setAttribute === "function") {
      detailNode.setAttribute("data-mastery-detail", info.key);
    }

    const head = document.createElement("div");
    head.className = "mini-mastery-detail-head";
    const titleEl = document.createElement("span");
    titleEl.className = "mini-mastery-detail-title";
    titleEl.textContent = info.label;
    const scoreEl = document.createElement("span");
    scoreEl.className = "mini-mastery-detail-score tone-" + info.tone;
    scoreEl.textContent = info.scoreText;
    head.appendChild(titleEl);
    head.appendChild(scoreEl);

    const whatLine = document.createElement("p");
    whatLine.className = "mini-mastery-detail-line";
    const whatK = document.createElement("span");
    whatK.className = "mini-mastery-detail-k";
    whatK.textContent = "What it measures: ";
    const whatV = document.createElement("span");
    whatV.className = "mini-mastery-detail-v";
    whatV.textContent = info.what;
    whatLine.appendChild(whatK);
    whatLine.appendChild(whatV);

    const whyLine = document.createElement("p");
    whyLine.className = "mini-mastery-detail-line";
    const whyK = document.createElement("span");
    whyK.className = "mini-mastery-detail-k";
    whyK.textContent = "Why this score: ";
    const whyV = document.createElement("span");
    whyV.className = "mini-mastery-detail-v";
    whyV.textContent = info.why;
    whyLine.appendChild(whyK);
    whyLine.appendChild(whyV);

    detailNode.appendChild(head);
    detailNode.appendChild(whatLine);
    detailNode.appendChild(whyLine);
  }

  function wireMasteryClicks() {
    if (masteryClicksWired) return;
    masteryClicksWired = true;
    const cellEntries = [
      ["assisted", masteryCellForVal(el.masteryAssistedVal)],
      ["indep", masteryCellForVal(el.masteryIndepVal)],
      ["survival_14d", masteryCellForVal(el.masterySurvivalVal)],
      ["turns_to_green", masteryCellForVal(el.masteryTurnsVal)]
    ];
    for (let i = 0; i < cellEntries.length; i += 1) {
      const key = cellEntries[i][0];
      const cell = cellEntries[i][1];
      if (!cell || typeof cell.addEventListener !== "function") continue;
      cell.addEventListener("click", function () {
        expandedMasteryKey = expandedMasteryKey === key ? null : key;
        renderMasteryDetail();
      });
    }
  }

  function renderProjectMastery(mastery, activeDomains, threadHealth, windowDays) {
    const m = mastery && typeof mastery === "object" ? mastery : {};
    const assisted = isFiniteNum(m.assistedPct) ? m.assistedPct : (isFiniteNum(m.assisted_pct) ? m.assisted_pct : null);
    const indep = isFiniteNum(m.indepPct) ? m.indepPct : (isFiniteNum(m.indep_pct) ? m.indep_pct : null);
    const survival = isFiniteNum(m.survival14dPct) ? m.survival14dPct : (isFiniteNum(m.survival_14d_pct) ? m.survival_14d_pct : null);
    const avgTurns = threadHealth && isFiniteNum(threadHealth.avg_turns_to_green) ? threadHealth.avg_turns_to_green : null;
    const winDays = isFiniteNum(windowDays) && windowDays > 0 ? Math.round(windowDays) : 7;

    if (el.projectMasteryCard && typeof el.projectMasteryCard.querySelector === "function") {
      const head = el.projectMasteryCard.querySelector(".mini-card-head");
      if (head) {
        let hint = head.querySelector(".mini-card-hint");
        if (!hint) {
          hint = document.createElement("span");
          hint.className = "mini-card-hint";
          head.appendChild(hint);
        }
        hint.textContent = "Click for why \u00b7 " + winDays + "d";
        hint.title = "Rolling " + winDays + "-day window \u2014 click any metric for details";
      }
    }

    applyMasteryMetric(
      el.masteryAssistedVal,
      el.masteryAssistedFill,
      assisted,
      "Shipping quality with AI assistance across this project."
    );
    applyMasteryMetric(
      el.masteryIndepVal,
      el.masteryIndepFill,
      indep,
      "Unlocks after verified diff reviews, explicit constraints, or spotters \u2014 never guessed."
    );
    applyMasteryMetric(
      el.masterySurvivalVal,
      el.masterySurvivalFill,
      survival,
      "Tracks AI-authored lines surviving 7\u201314 days of edits; populates once hunks age 7+ days."
    );
    applyTurnsToGreenMetric(
      el.masteryTurnsVal,
      el.masteryTurnsFill,
      avgTurns,
      "Average prompts until a passing test run (pytest, vitest, cargo test, go test)."
    );

    lastMasteryCtx = {
      assisted,
      indep,
      survival,
      avgTurns,
      winDays,
      details: m.details && typeof m.details === "object" ? m.details : null
    };
    wireMasteryClicks();
    renderMasteryDetail();

    const domains = Array.isArray(activeDomains) ? activeDomains.slice(0, 6) : [];
    if (el.activeDomainsList) {
      clearNode(el.activeDomainsList);
      if (domains.length === 0) {
        el.activeDomainsList.hidden = true;
      } else {
        el.activeDomainsList.hidden = false;
        for (let i = 0; i < domains.length; i += 1) {
          const info = formatDomainChip(domains[i]);
          const chip = document.createElement("span");
          chip.className = "mini-domain-chip tone-" + info.tone;
          chip.textContent = info.label;
          chip.title = info.title;
          el.activeDomainsList.appendChild(chip);
        }
      }
    }
    if (el.activeDomainsEmpty) {
      el.activeDomainsEmpty.hidden = domains.length > 0;
    }
  }

  function render(state) {
    setRefreshing(false);
    if (!state) return;
    lastRenderedState = state;
    renderSessionPicker(state);

    const tracked = Boolean(state.tracked);
    const coach = state.coachView || {
      overall_score: null,
      overall_delta: null,
      efficiency_score: null,
      efficiency_tone: "none",
      waste_pct: 0,
      estimated_waste_tokens: 0,
      observed_tokens: 0,
      kv_cache_hit_pct: null,
      tokens_saved: 0,
      prompts_today: 0,
      prompts_total: 0,
      has_prompts: false,
      categories: DEFAULT_CATEGORIES
    };
    const agent = String(state.agent || "Passive IDE");
    const promptsToday = isFiniteNum(coach.prompts_today) ? Math.max(0, Math.round(coach.prompts_today)) : 0;

    if (el.projectTitle) {
      el.projectTitle.textContent = state.projectName || "Workspace";
    }
    if (el.liveDot) {
      el.liveDot.hidden = !tracked;
    }
    if (el.projectSub) {
      if (tracked) {
        const word = promptsToday === 1 ? "prompt" : "prompts";
        el.projectSub.textContent = agent + " \u00b7 " + promptsToday + " " + word + " today";
      } else {
        el.projectSub.textContent = agent + " \u00b7 Paused";
      }
    }

    if (el.noticeBar) {
      if (state.notice && state.notice.text) {
        el.noticeBar.hidden = false;
        el.noticeBar.className = "mini-notice tone-" + String(state.notice.tone || "info");
        el.noticeBar.textContent = String(state.notice.text);
      } else {
        el.noticeBar.hidden = true;
      }
    }

    if (el.optInView) el.optInView.hidden = tracked;
    if (el.trackedView) el.trackedView.hidden = !tracked;
    if (el.pauseBtn) el.pauseBtn.hidden = !tracked;
    if (el.signInBtn) el.signInBtn.hidden = Boolean(state.signedIn);
    if (el.miniFooter) el.miniFooter.hidden = !tracked && Boolean(state.signedIn);
    if (el.optInSignInBtn) el.optInSignInBtn.hidden = Boolean(state.signedIn);

    if (!tracked) {
      if (el.optInHeading) {
        el.optInHeading.textContent = "Activate PromptyQ for " + (state.projectName || "this workspace") + "?";
      }
      if (el.optInAgent) {
        el.optInAgent.textContent = agent;
      }
      return;
    }

    renderDualHero(coach, Boolean(state.signedIn));
    renderThreadHealth(coach.thread_health);
    renderCategories(coach.categories);
    renderProjectMastery(state.mastery, state.activeDomains, coach.thread_health, coach.window_days);
  }

  /* Event Wiring */
  el.sessionsToggleBtn?.addEventListener("click", function () {
    sessionDrawerOpen = !sessionDrawerOpen;
    visibleSessionLimit = 5;
    if (sessionDrawerOpen) {
      vscode.postMessage({ type: "listAgentsAndSessions" });
    }
    if (lastRenderedState) {
      renderSessionPicker(lastRenderedState);
    } else if (el.sessionPickerDrawer) {
      el.sessionPickerDrawer.hidden = !sessionDrawerOpen;
    }
  });
  el.rescanSessionsBtn?.addEventListener("click", function () {
    vscode.postMessage({ type: "listAgentsAndSessions" });
  });
  el.clearSessionBtn?.addEventListener("click", function () {
    sessionDrawerOpen = false;
    visibleSessionLimit = 5;
    vscode.postMessage({ type: "clearSession" });
  });
  el.refreshBtn?.addEventListener("click", function () {
    setRefreshing(true);
    vscode.postMessage({ type: "refresh" });
  });
  el.copyCompactBtn?.addEventListener("click", function () {
    if (!currentActionCmd) return;
    const cmd = currentActionCmd;
    vscode.postMessage({ type: "copyText", text: cmd });
    if (copyResetTimer) {
      clearTimeout(copyResetTimer);
    }
    el.copyCompactBtn.textContent = "Copied";
    copyResetTimer = setTimeout(function () {
      copyResetTimer = null;
      if (el.copyCompactBtn && currentActionCmd) {
        el.copyCompactBtn.textContent = "Copy " + currentActionCmd;
      }
    }, 1400);
  });
  el.signInBtn?.addEventListener("click", function () {
    vscode.postMessage({ type: "signIn" });
  });
  el.optInSignInBtn?.addEventListener("click", function () {
    vscode.postMessage({ type: "signIn" });
  });
  el.activateBtn?.addEventListener("click", function () {
    vscode.postMessage({
      type: "toggleTracking",
      enabled: true,
      importHistory: Boolean(el.importHistoryChk && el.importHistoryChk.checked)
    });
  });
  el.pauseBtn?.addEventListener("click", function () {
    vscode.postMessage({ type: "toggleTracking", enabled: false, importHistory: false });
  });

  window.addEventListener("message", function (event) {
    const msg = event.data;
    if (msg && msg.type === "state") {
      try {
        render(msg.state);
      } catch (_err) {
        setRefreshing(false);
      }
    }
  });

  vscode.postMessage({ type: "ready" });
})();
