(function () {
  "use strict";

  const vscode = acquireVsCodeApi();

  const el = {
    projectSubtitle: document.getElementById("projectSubtitle"),
    modeBadge: document.getElementById("modeBadge"),
    refreshBtn: document.getElementById("refreshBtn"),
    compileGuardrailBtn: document.getElementById("compileGuardrailBtn"),
    noticeBar: document.getElementById("noticeBar"),
    suppressionBanner: document.getElementById("suppressionBanner"),
    suppressionList: document.getElementById("suppressionList"),
    suppressionCompileBtn: document.getElementById("suppressionCompileBtn"),
    suppressionDismissBtn: document.getElementById("suppressionDismissBtn"),
    kpiQuota: document.getElementById("kpiQuota"),
    kpiSource: document.getElementById("kpiSource"),
    kpiTokens: document.getElementById("kpiTokens"),
    kpiRuns: document.getElementById("kpiRuns"),
    kpiBytes: document.getElementById("kpiBytes"),
    kpiSpinLocks: document.getElementById("kpiSpinLocks"),
    clarityTitle: document.getElementById("clarityTitle"),
    clarityMeta: document.getElementById("clarityMeta"),
    clarityJumpBtn: document.getElementById("clarityJumpBtn"),
    clarityEmpty: document.getElementById("clarityEmpty"),
    clarityBody: document.getElementById("clarityBody"),
    clarityWhat: document.getElementById("clarityWhat"),
    clarityRisks: document.getElementById("clarityRisks"),
    clarityOneThing: document.getElementById("clarityOneThing"),
    spotterSection: document.getElementById("spotterSection"),
    spotterTitle: document.getElementById("spotterTitle"),
    spotterStartBtn: document.getElementById("spotterStartBtn"),
    spotterDismissBtn: document.getElementById("spotterDismissBtn"),
    spotterCollapsedNote: document.getElementById("spotterCollapsedNote"),
    spotterBody: document.getElementById("spotterBody"),
    spotterPrompt: document.getElementById("spotterPrompt"),
    spotterCode: document.getElementById("spotterCode"),
    spotterResult: document.getElementById("spotterResult"),
    agentHooksList: document.getElementById("agentHooksList"),
    runPqInitBtn: document.getElementById("runPqInitBtn"),
    accountStatus: document.getElementById("accountStatus"),
    signInBtn: document.getElementById("signInBtn"),
    enableCaptureBtn: document.getElementById("enableCaptureBtn"),
    copyReceiptBtn: document.getElementById("copyReceiptBtn"),
    openDashboardBtn: document.getElementById("openDashboardBtn")
  };

  let currentState = null;
  let spotterExpanded = false;
  let expandedProbeId = null;

  function formatTokens(n) {
    const val = Math.max(0, Math.round(Number(n) || 0));
    if (val < 1000) return String(val);
    if (val < 10000) {
      const k = Math.round((val / 1000) * 10) / 10;
      return (Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1)) + "k";
    }
    if (val < 1000000) return Math.round(val / 1000) + "k";
    return (Math.round((val / 1000000) * 100) / 100) + "M";
  }

  function formatBytes(n) {
    const val = Math.max(0, Number(n) || 0);
    if (val < 1024) return Math.round(val) + " B";
    if (val < 1024 * 1024) return Math.round(val / 1024) + " KB";
    return (val / (1024 * 1024)).toFixed(1) + " MB";
  }

  function clearNode(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function renderSuppressionAlerts(alerts) {
    if (!Array.isArray(alerts) || alerts.length === 0) {
      el.suppressionBanner.hidden = true;
      clearNode(el.suppressionList);
      return;
    }
    el.suppressionBanner.hidden = false;
    clearNode(el.suppressionList);
    for (const alert of alerts.slice(0, 3)) {
      const row = document.createElement("div");
      row.className = "suppression-item";

      const msg = document.createElement("div");
      msg.textContent = alert.message || "Suppression directive detected.";
      row.appendChild(msg);

      const delta = alert.diagnostics_delta || {};
      const meta = document.createElement("div");
      meta.className = "suppression-meta";
      meta.textContent =
        (alert.file_path || "") +
        " · errors " +
        (delta.errors_before ?? "?") +
        " → " +
        (delta.errors_after ?? "?") +
        (Array.isArray(alert.directives) && alert.directives.length ? " · " + alert.directives.join(", ") : "");
      row.appendChild(meta);

      el.suppressionList.appendChild(row);
    }
  }

  function renderClarityCard(card) {
    if (!card) {
      el.clarityTitle.textContent = "Plain-English Clarity Card";
      el.clarityMeta.hidden = true;
      el.clarityJumpBtn.hidden = true;
      el.clarityBody.hidden = true;
      el.clarityEmpty.hidden = false;
      return;
    }
    el.clarityTitle.textContent = card.title || "Plain-English Clarity Card";
    el.clarityMeta.textContent =
      (card.changedLines || 0) + " lines · " + (card.filesCount || 1) + " file" + ((card.filesCount || 1) === 1 ? "" : "s");
    el.clarityMeta.hidden = false;
    el.clarityJumpBtn.hidden = !card.filePath;
    el.clarityJumpBtn.textContent = card.filePath ? "Open " + card.filePath + ":" + (card.lineStart || 1) : "Open file";
    el.clarityEmpty.hidden = true;
    el.clarityBody.hidden = false;
    el.clarityWhat.textContent = card.whatChanged || "";
    clearNode(el.clarityRisks);
    const risks = Array.isArray(card.hiddenAssumptionsRisks) ? card.hiddenAssumptionsRisks : [];
    for (const risk of risks) {
      const li = document.createElement("li");
      li.textContent = risk;
      el.clarityRisks.appendChild(li);
    }
    el.clarityOneThing.textContent = card.oneThingToCheck || "";
  }

  function renderSpotter(probe, grade) {
    if (!probe) {
      el.spotterSection.hidden = true;
      spotterExpanded = false;
      expandedProbeId = null;
      return;
    }
    if (expandedProbeId !== probe.id) {
      expandedProbeId = probe.id;
      spotterExpanded = Boolean(grade && grade.probeId === probe.id);
    }
    el.spotterSection.hidden = false;
    el.spotterTitle.textContent = probe.title || "15s Diff Spotter";
    el.spotterStartBtn.hidden = spotterExpanded;
    el.spotterCollapsedNote.hidden = spotterExpanded;
    el.spotterBody.hidden = !spotterExpanded;

    if (!spotterExpanded) {
      return;
    }

    el.spotterPrompt.textContent = probe.prompt || "Click the line carrying the highest risk:";
    clearNode(el.spotterCode);
    const lines = Array.isArray(probe.lines) ? probe.lines : [];
    const activeGrade = grade && grade.probeId === probe.id ? grade : null;

    for (const item of lines) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "code-row";
      btn.dataset.lineNo = String(item.line_no);
      btn.setAttribute("role", "option");

      if (activeGrade) {
        btn.disabled = true;
        if (item.line_no === activeGrade.targetLineNo) {
          btn.classList.add("is-correct");
        } else if (item.line_no === activeGrade.selectedLine) {
          btn.classList.add("is-wrong");
        }
      }

      const ln = document.createElement("span");
      ln.className = "code-lineno";
      ln.textContent = String(item.line_no);
      const code = document.createElement("span");
      code.className = "code-text";
      code.textContent = item.code || "";

      btn.appendChild(ln);
      btn.appendChild(code);
      btn.addEventListener("click", function () {
        vscode.postMessage({ type: "answerProbe", probeId: probe.id, selectedLine: item.line_no });
      });
      el.spotterCode.appendChild(btn);
    }

    if (activeGrade) {
      el.spotterResult.hidden = false;
      el.spotterResult.dataset.passed = activeGrade.passed ? "true" : "false";
      clearNode(el.spotterResult);

      const head = document.createElement("div");
      head.className = "spotter-result-head";
      head.textContent = activeGrade.feedback || (activeGrade.passed ? "Correct!" : "Keep sharpening!");
      el.spotterResult.appendChild(head);

      if (activeGrade.remediation) {
        const rem = document.createElement("div");
        rem.textContent = "Next step: " + activeGrade.remediation;
        el.spotterResult.appendChild(rem);
      }

      if (probe.filePath) {
        const jump = document.createElement("button");
        jump.type = "button";
        jump.className = "btn btn-small btn-ghost";
        jump.textContent = "Open " + probe.filePath + ":" + activeGrade.targetLineNo;
        jump.addEventListener("click", function () {
          vscode.postMessage({ type: "openFile", filePath: probe.filePath, line: activeGrade.targetLineNo });
        });
        el.spotterResult.appendChild(jump);
      }
    } else {
      el.spotterResult.hidden = true;
      clearNode(el.spotterResult);
    }
  }

  function renderAgentHooks(hooks) {
    clearNode(el.agentHooksList);
    if (!Array.isArray(hooks)) return;
    for (const hook of hooks) {
      const card = document.createElement("div");
      card.className = "hook-row";
      card.title = hook.configPath || "";

      const left = document.createElement("div");
      const nameRow = document.createElement("div");
      nameRow.className = "hook-name";
      const dot = document.createElement("span");
      dot.className =
        "status-dot " +
        (hook.status === "connected" ? "dot-ok" : hook.status === "partial" ? "dot-warn" : "dot-off");
      const name = document.createElement("span");
      name.textContent = hook.label || hook.agent;
      nameRow.appendChild(dot);
      nameRow.appendChild(name);

      const detail = document.createElement("div");
      detail.className = "hook-detail";
      detail.textContent =
        hook.status === "connected"
          ? "Connected (" + hook.installedEvents.length + "/" + hook.expectedEvents + " hooks)"
          : hook.status === "partial"
            ? "Partial (" + hook.installedEvents.length + "/" + hook.expectedEvents + " hooks)"
            : "Not configured";

      left.appendChild(nameRow);
      left.appendChild(detail);
      card.appendChild(left);
      el.agentHooksList.appendChild(card);
    }
  }

  function render(state) {
    currentState = state;

    const projectLabel = state.projectName ? state.projectName + (state.projectId ? " · " + state.projectId : "") : "Workspace";
    el.projectSubtitle.textContent = projectLabel;
    el.modeBadge.textContent = state.mode === "full" ? "Full Mode" : "Passive Mode";

    if (state.notice && state.notice.text) {
      el.noticeBar.hidden = false;
      el.noticeBar.dataset.tone = state.notice.tone || "info";
      el.noticeBar.textContent = state.notice.text;
    } else {
      el.noticeBar.hidden = true;
      el.noticeBar.textContent = "";
    }

    const stats = state.stats || {};
    el.kpiQuota.textContent = (Math.max(1, Number(stats.quotaMultiplier) || 1)).toFixed(2) + "×";
    el.kpiSource.textContent =
      stats.source === "remote"
        ? "Synced with server"
        : stats.source === "spool"
          ? "Local spool.sqlite3"
          : stats.source === "cache"
            ? "Local stats cache"
            : "Passive · Ready";
    el.kpiTokens.textContent = formatTokens(stats.tokensSaved || 0);
    el.kpiRuns.textContent = (stats.pqRunCount || 0) + " distilled run" + ((stats.pqRunCount || 0) === 1 ? "" : "s");
    el.kpiBytes.textContent = formatBytes(stats.bucketAVerifiedBytes || 0);
    el.kpiSpinLocks.textContent = String(stats.spinLocksPrevented || 0);

    renderSuppressionAlerts(state.suppressionAlerts);
    renderClarityCard(state.clarityCard);
    renderSpotter(state.diffSpotter, state.probeGrade);
    renderAgentHooks(state.agentHooks);

    if (state.signedIn) {
      el.accountStatus.textContent = (state.email ? state.email : "Signed in") + (state.recording ? " · Recording active" : " · Recording paused");
    } else {
      el.accountStatus.textContent = "Local passive mode (sign in to sync cockpit & daily coaching)";
    }
    el.signInBtn.hidden = Boolean(state.signedIn);
    el.enableCaptureBtn.hidden = Boolean(state.recording);
  }

  el.refreshBtn.addEventListener("click", function () {
    vscode.postMessage({ type: "refresh" });
  });
  el.compileGuardrailBtn.addEventListener("click", function () {
    vscode.postMessage({ type: "compileGuardrail" });
  });
  el.suppressionCompileBtn.addEventListener("click", function () {
    vscode.postMessage({ type: "compileGuardrail" });
  });
  el.suppressionDismissBtn.addEventListener("click", function () {
    vscode.postMessage({ type: "dismissSuppression" });
  });
  el.clarityJumpBtn.addEventListener("click", function () {
    if (currentState && currentState.clarityCard && currentState.clarityCard.filePath) {
      vscode.postMessage({
        type: "openFile",
        filePath: currentState.clarityCard.filePath,
        line: currentState.clarityCard.lineStart || 1
      });
    }
  });
  el.spotterStartBtn.addEventListener("click", function () {
    spotterExpanded = true;
    if (currentState) {
      renderSpotter(currentState.diffSpotter, currentState.probeGrade);
    }
  });
  el.spotterDismissBtn.addEventListener("click", function () {
    vscode.postMessage({ type: "dismissProbe" });
  });
  el.runPqInitBtn.addEventListener("click", function () {
    vscode.postMessage({ type: "runPqInit" });
  });
  el.copyReceiptBtn.addEventListener("click", function () {
    vscode.postMessage({ type: "copyReceipt" });
  });
  el.openDashboardBtn.addEventListener("click", function () {
    vscode.postMessage({ type: "openDashboard" });
  });
  el.signInBtn.addEventListener("click", function () {
    vscode.postMessage({ type: "signIn" });
  });
  el.enableCaptureBtn.addEventListener("click", function () {
    vscode.postMessage({ type: "enableCapture" });
  });

  window.addEventListener("message", function (event) {
    const msg = event.data;
    if (msg && msg.type === "state" && msg.state) {
      render(msg.state);
    }
  });

  vscode.postMessage({ type: "ready" });
})();
