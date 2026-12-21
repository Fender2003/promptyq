// PromptyQ chat webview. Shows the conversation only; tool activity collapses into a status line.
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const messages = $("messages");
  const prompt = $("prompt");
  const send = $("send");
  const status = $("status");
  const statusText = $("statusText");
  const spinner = status.querySelector(".spinner");
  const stopBtn = $("stopBtn");
  const providerSelect = $("provider");
  let turn = null; // { answer, steps, stepsList, stepCount, actions, live }
  let busy = false;
  // What the composer offers for this agent (from the extension's {type:"controls"}).
  let controls = { stop: false, steer: "none", followUp: "queue" };
  let otherMode = false; // Cmd/Ctrl+Shift+Enter: the follow-up mode the setting does not pick

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // --- minimal, injection-safe markdown (DOM nodes only, never innerHTML) ---------------------
  function inline(parent, text) {
    const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[[^\]]+\]\([^)\s]+\))/g;
    let last = 0;
    for (const match of text.matchAll(pattern)) {
      if (match.index > last) parent.appendChild(document.createTextNode(text.slice(last, match.index)));
      const token = match[0];
      if (token.startsWith("`")) {
        parent.appendChild(el("code", "", token.slice(1, -1)));
      } else if (token.startsWith("**")) {
        parent.appendChild(el("strong", "", token.slice(2, -2)));
      } else {
        const [, label, url] = token.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
        if (/^https?:\/\//.test(url)) {
          const a = el("a", "", label);
          a.href = url;
          parent.appendChild(a);
        } else {
          parent.appendChild(el("code", "", label)); // local file links can't be opened from a webview
        }
      }
      last = match.index + token.length;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  /** Plain text with `code` spans (error and notice bubbles): text nodes only, never HTML. */
  function codeText(parent, text) {
    String(text).split(/(`[^`\n]+`)/).forEach((part) => {
      if (!part) return;
      if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) parent.appendChild(el("code", "", part.slice(1, -1)));
      else parent.appendChild(document.createTextNode(part));
    });
    return parent;
  }

  function markdown(text) {
    const root = el("div", "md");
    const lines = text.replace(/\r/g, "").split("\n");
    let list = null;
    let para = null;
    const closeBlocks = () => { list = null; para = null; };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fence = line.match(/^```(\w*)/);
      if (fence) {
        const code = [];
        for (i++; i < lines.length && !lines[i].startsWith("```"); i++) code.push(lines[i]);
        const pre = el("pre");
        pre.appendChild(el("code", "", code.join("\n")));
        root.appendChild(pre);
        closeBlocks();
        continue;
      }
      const heading = line.match(/^(#{1,4})\s+(.*)$/);
      const bullet = line.match(/^\s*[-*]\s+(.*)$/);
      const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
      if (heading) {
        const h = el("h" + Math.min(heading[1].length + 2, 6));
        inline(h, heading[2]);
        root.appendChild(h);
        closeBlocks();
      } else if (bullet || numbered) {
        const tag = bullet ? "ul" : "ol";
        if (!list || list.tagName.toLowerCase() !== tag) {
          list = el(tag);
          root.appendChild(list);
        }
        const li = el("li");
        inline(li, (bullet || numbered)[1]);
        list.appendChild(li);
        para = null;
      } else if (!line.trim()) {
        closeBlocks();
      } else {
        if (!para) {
          para = el("p");
          root.appendChild(para);
          list = null;
        } else {
          para.appendChild(document.createTextNode(" "));
        }
        inline(para, line.trim());
      }
    }
    return root;
  }

  // --- conversation ----------------------------------------------------------------------------
  function scroll() {
    messages.scrollTop = messages.scrollHeight;
  }

  /** Codex and Claude take follow-ups while they work (queued or steered); other agents only between turns. */
  function canFollowUp() {
    return controls.steer !== "none";
  }

  function setRunning(running, label) {
    busy = running;
    // A conversation never moves between agents, and switching mid-turn would cut the turn off.
    providerSelect.disabled = running;
    providerSelect.title = running ? "Stop the running turn (or wait for it) to switch agents" : "Agent (each agent keeps its own chats)";
    const followUps = running && canFollowUp();
    status.hidden = !running;
    send.disabled = running && !followUps;
    prompt.disabled = running && !followUps;
    stopBtn.hidden = !(running && controls.stop);
    stopBtn.disabled = false;
    spinner.hidden = !stopBtn.hidden;
    const steerFirst = controls.followUp === "steer";
    send.textContent = followUps ? (steerFirst ? "Steer" : "Queue") : "Send";
    send.title = followUps
      ? `${steerFirst ? "Add to the running turn" : "Send when the agent finishes"} (Enter). ${steerFirst ? "Queue instead" : "Steer instead"}: Cmd/Ctrl+Shift+Enter`
      : "";
    if (label) statusText.textContent = label;
    lockSettings();
    if (!running) prompt.focus();
  }

  function stop() {
    if (!busy || !controls.stop || stopBtn.disabled) return;
    stopBtn.disabled = true;
    statusText.textContent = "Stopping…";
    vscode.postMessage({ type: "stop" });
  }

  function userMessage(text, attachments) {
    const user = el("div", "msg user");
    if (text) user.appendChild(el("div", "bubble", text));
    if (attachments && attachments.length) {
      const list = el("div", "chips sent");
      for (const item of attachments) list.appendChild(chip(item));
      user.appendChild(list);
    }
    messages.appendChild(user);
  }

  function startTurn(text, attachments) {
    userMessage(text, attachments);
    agentTurn();
  }

  /** The agent's part of the running turn (also re-created when the view is re-shown mid-turn). */
  function agentTurn() {
    const wrap = el("div", "msg agent");
    const steps = el("details", "steps");
    steps.hidden = true;
    const summary = el("summary", "", "");
    steps.appendChild(summary);
    const stepsList = el("div", "steps-list");
    steps.appendChild(stepsList);
    const answer = el("div", "bubble");
    wrap.appendChild(steps);
    wrap.appendChild(answer);
    messages.appendChild(wrap);
    turn = { answer, answerText: "", steps, summary, stepsList, stepCount: 0, actions: 0, live: null };
    setRunning(true, "Working…");
    scroll();
  }

  function countStep() {
    turn.stepCount += 1;
    turn.steps.hidden = false;
    turn.summary.textContent = `${turn.stepCount} step${turn.stepCount === 1 ? "" : "s"}`;
  }

  function addStep(node) {
    turn.stepsList.appendChild(node);
    countStep();
  }

  // Only the latest message is "the answer"; earlier ones were progress updates. Each message reserves
  // its place in the steps list when it arrives, so steps stay in chronological order.
  function beginMessage() {
    turn.prev = turn.answerText ? { text: turn.answerText, slot: turn.slot } : null;
    if (turn.answerText) {
      turn.slot.replaceChildren(markdown(turn.answerText));
      turn.slot.hidden = false;
      countStep();
    }
    turn.slot = el("div", "step-message");
    turn.slot.hidden = true;
    turn.stepsList.appendChild(turn.slot);
    turn.answerText = "";
  }

  function onAssistant(text) {
    if (!turn) startTurn("");
    if (turn.live) turn.live = null; // the final text of the message that was streaming
    else beginMessage();
    turn.answerText = text;
    turn.answer.replaceChildren(markdown(text));
    scroll();
  }

  /** Live text: appended per message and rendered at most once per frame until the final message replaces it. */
  let liveFrame = 0;
  function onDelta(itemId, text) {
    if (!turn || typeof text !== "string") return;
    if (!turn.live || turn.live.id !== itemId) {
      if (turn.live) settleLive();
      beginMessage();
      turn.live = { id: itemId, text: "" };
    }
    turn.live.text += text;
    if (liveFrame) return;
    liveFrame = requestAnimationFrame(() => {
      liveFrame = 0;
      if (!turn || !turn.live) return;
      turn.answer.replaceChildren(markdown(turn.live.text));
      scroll();
    });
  }

  /** A streamed message that got no final text (stopped, or superseded) keeps what arrived. */
  function settleLive() {
    turn.answerText = turn.live.text;
    turn.live = null;
    turn.answer.replaceChildren(markdown(turn.answerText));
  }

  function onActivity(label, parent) {
    if (!turn) return;
    turn.actions += 1;
    if (typeof parent === "string" && parent) {
      const group = subagentGroup(parent, "");
      group.list.appendChild(el("div", "step-activity", label));
      group.count += 1;
      if (!group.done) group.state.textContent = `running · ${group.count} step${group.count === 1 ? "" : "s"}`;
      statusText.textContent = `Working… ${group.label ? `${group.label}: ` : ""}${label}`;
      return;
    }
    addStep(el("div", "step-activity", label));
    statusText.textContent = `Working… ${label}`;
  }

  /** A subagent's collapsible group in the running turn (its own steps go inside). */
  function subagentGroup(id, label) {
    if (!turn.subagents) turn.subagents = new Map();
    let group = turn.subagents.get(id);
    if (!group) {
      const details = el("details", "subagent");
      const summary = el("summary");
      const title = el("span", "subagent-title", label || "Subagent");
      const state = el("span", "subagent-state muted", "running…");
      summary.appendChild(title);
      summary.appendChild(state);
      const list = el("div", "subagent-steps");
      details.appendChild(summary);
      details.appendChild(list);
      addStep(details);
      group = { details, title, state, list, count: 0, label: label || "", done: false };
      turn.subagents.set(id, group);
    } else if (label && !group.label) {
      group.label = label;
      group.title.textContent = label;
    }
    return group;
  }

  function onSubagent(id, label, done) {
    if (!turn || typeof id !== "string") return;
    const group = subagentGroup(id, label);
    if (done) {
      group.done = true;
      group.details.classList.add("done");
      group.state.textContent = `done · ${group.count} step${group.count === 1 ? "" : "s"}`;
    } else {
      statusText.textContent = `Working… ${group.label}`;
    }
  }

  /** An informational line (e.g. the conversation was compacted): a step of the turn, or a line of its own. */
  function onInfo(text) {
    if (turn) {
      addStep(el("div", "step-activity", text));
      turn.info = text;
      statusText.textContent = text;
    } else {
      messages.appendChild(el("div", "info-line muted", text));
    }
    scroll();
  }

  function onError(text) {
    const node = codeText(el("div", "bubble error"), text);
    (turn ? turn.answer.parentElement : messages).appendChild(node);
    scroll();
  }

  function onTurnDone() {
    if (turn && turn.live) settleLive();
    if (turn && todoItems.length && turn.todosShown) addStep(todoList(todoItems, "step-todos"));
    if (turn && !turn.answerText) {
      if (turn.answer.parentElement.querySelector(".error")) turn.answer.hidden = true;
      else turn.answer.replaceChildren(el("span", "muted", turn.info || "(no answer)"));
    }
    turn = null;
    todosEl.hidden = true; // pinned only while the agent works; a snapshot stays in the turn's steps
    setRunning(false);
  }

  /**
   * A follow-up was sent: it starts the next turn (a steer splits the running one; a message still streaming
   * moves to the new part so it shows once). `idle`: the agent already finished, so only the message is shown.
   */
  function onUserTurn(text, idle) {
    let carried = null;
    if (turn && !idle) {
      carried = turn.live;
      if (carried) {
        // Give the earlier part its answer back (beginMessage had moved it into the steps).
        turn.live = null;
        turn.slot.remove();
        if (turn.prev) {
          turn.prev.slot.remove();
          turn.stepCount -= 1;
          turn.summary.textContent = `${turn.stepCount} step${turn.stepCount === 1 ? "" : "s"}`;
          turn.steps.hidden = turn.stepCount === 0;
          turn.answerText = turn.prev.text;
          turn.answer.replaceChildren(markdown(turn.answerText));
        }
      }
      if (!turn.answerText) turn.answer.hidden = true;
      turn = null;
    }
    messages.querySelector(".empty")?.remove();
    messages.querySelector(".resume-note")?.remove();
    if (idle) {
      userMessage(text, []);
      scroll();
      return;
    }
    startTurn(text);
    if (carried) {
      beginMessage();
      turn.live = carried;
      turn.answer.replaceChildren(markdown(carried.text));
    }
  }

  function onStopped() {
    if (turn) addStep(el("div", "step-activity", "(stopped)"));
  }

  // --- follow-up queue, permission mode, usage -------------------------------------------------
  const queueEl = $("queue");
  function renderQueue(items) {
    queueEl.replaceChildren(...items.map((text, index) => {
      const node = el("span", "chip queued");
      node.title = `Queued: ${text}`;
      node.appendChild(el("span", "chip-icon", "⏳"));
      node.appendChild(el("span", "chip-name", text));
      const remove = el("button", "chip-remove", "×");
      remove.type = "button";
      remove.title = "Remove from the queue";
      remove.setAttribute("aria-label", "Remove queued message");
      remove.addEventListener("click", () => vscode.postMessage({ type: "removeQueued", index, text }));
      node.appendChild(remove);
      return node;
    }));
    queueEl.hidden = items.length === 0;
  }

  const MODE_LABELS = {
    default: "Manual",
    acceptEdits: "Edit automatically",
    plan: "Plan",
    auto: "Auto",
    bypassPermissions: "Bypass permissions",
    dontAsk: "Don't ask",
    // Codex: plan mode and its permission profiles, with Codex's own names
    ":read-only": "Read Only",
    ":workspace": "Default",
    ":danger-full-access": "Full Access"
  };
  const MODE_TIPS = {
    claude: {
      default: "Claude asks before editing files and running commands",
      acceptEdits: "Claude edits files without asking; commands still need your OK",
      plan: "Claude explores and proposes a plan before changing anything",
      auto: "Claude decides when it needs to ask",
      bypassPermissions: "Claude never asks (use with care)"
    },
    codex: {
      plan: "Codex chats its way to a plan before changing anything",
      ":read-only": "Codex can read files in the current workspace. Approval is required to edit files or access the internet.",
      ":workspace": "Codex can read and edit files in the current workspace and run commands. Approval is required to access the internet or edit other files.",
      ":danger-full-access": "Codex can edit files outside this workspace and access the internet without asking for approval. Exercise caution when using."
    }
  };
  const modeSelect = $("permissionMode");
  function renderControls(msg) {
    controls = {
      stop: msg.stop === true,
      steer: typeof msg.steer === "string" ? msg.steer : "none",
      followUp: msg.followUp === "steer" ? "steer" : "queue"
    };
    const modes = Array.isArray(msg.permissionModes) ? msg.permissionModes : null;
    modeSelect.hidden = !modes;
    if (modes) {
      const current = typeof msg.permissionMode === "string" ? msg.permissionMode : "";
      const values = current && !modes.includes(current) ? [...modes, current] : modes;
      const tips = MODE_TIPS[providerSelect.value] || {};
      const options = values.map((mode) => {
        const option = el("option", "", MODE_LABELS[mode] || mode);
        option.value = mode;
        if (tips[mode]) option.title = tips[mode];
        return option;
      });
      if (!current) {
        const option = el("option", "", `${providerSelect.value === "codex" ? "Codex" : "Claude"}'s default mode`);
        option.value = "";
        options.unshift(option);
      }
      modeSelect.replaceChildren(...options);
      modeSelect.value = current;
    } else {
      modeSelect.replaceChildren();
    }
    setRunning(busy);
  }
  modeSelect.addEventListener("change", () => {
    if (modeSelect.value) vscode.postMessage({ type: "permissionMode", mode: modeSelect.value });
  });

  const usageEl = $("usage");
  const number = (n) => Math.round(n).toLocaleString();
  function renderUsage(usage) {
    const parts = [];
    const tips = [];
    if (usage && typeof usage.contextTokens === "number") {
      parts.push(typeof usage.contextPercent === "number" ? `Context ${usage.contextPercent}%` : `Context ${number(usage.contextTokens)} tokens`);
      tips.push(`Context: ${number(usage.contextTokens)}${typeof usage.contextWindow === "number" ? ` of ${number(usage.contextWindow)}` : ""} tokens`);
    } else if (usage && typeof usage.contextPercent === "number") {
      parts.push(`Context ${usage.contextPercent}%`);
    }
    for (const limit of (usage && Array.isArray(usage.limits) ? usage.limits : [])) {
      if (typeof limit.usedPercent !== "number") continue;
      const label = String(limit.label || "Limit");
      parts.push(`${label === "Weekly limit" ? "Weekly" : label} ${Math.round(limit.usedPercent)}%`);
      tips.push(`${label}: ${Math.round(limit.usedPercent)}% used${typeof limit.resetsAt === "number" ? `, resets ${new Date(limit.resetsAt * 1000).toLocaleString()}` : ""}`);
    }
    if (usage && typeof usage.costUsd === "number" && usage.costUsd > 0) {
      parts.push(`$${usage.costUsd.toFixed(2)}`);
      tips.push(`Cost reported by Claude Code: $${usage.costUsd.toFixed(4)}`);
    }
    usageEl.textContent = parts.join(" · ");
    usageEl.title = tips.join("\n");
    usageEl.hidden = parts.length === 0;
  }

  // --- task list ---------------------------------------------------------------------------------
  const todosEl = $("todos");
  let todoItems = [];
  const TODO_MARKS = { pending: "○", in_progress: "◐", completed: "✓" };
  const TODO_STATES = { pending: "pending", in_progress: "in progress", completed: "done" };

  function todoList(items, className) {
    const box = el("div", className);
    const done = items.filter((item) => item.status === "completed").length;
    box.appendChild(el("div", "todos-head", `Tasks · ${done}/${items.length} done`));
    for (const item of items) {
      const status = TODO_MARKS[item.status] ? item.status : "pending";
      const row = el("div", `todo ${status}`);
      const mark = el("span", "todo-mark", TODO_MARKS[status]);
      mark.setAttribute("aria-label", TODO_STATES[status]);
      row.appendChild(mark);
      row.appendChild(el("span", "todo-text", String(item.text || "")));
      box.appendChild(row);
    }
    return box;
  }

  function renderTodos(items) {
    todoItems = Array.isArray(items) ? items.filter((item) => item && typeof item === "object") : [];
    todosEl.replaceChildren(...(todoItems.length ? Array.from(todoList(todoItems, "").childNodes) : []));
    todosEl.hidden = !(busy && todoItems.length);
    if (turn && todoItems.length) turn.todosShown = true;
  }

  // --- model / effort pickers and slash commands ---------------------------------------------------
  let settings = { provider: "codex", models: [], model: "", efforts: [], effort: "", commands: [], live: true };
  const modelSelect = $("model");
  const effortSelect = $("effort");
  const EFFORT_NAMES = { claude: "effort", codex: "reasoning" };
  const cap = (text) => String(text).charAt(0).toUpperCase() + String(text).slice(1);

  function option(value, label, title) {
    const node = el("option", "", label);
    node.value = value;
    if (title) node.title = title;
    return node;
  }

  function renderSettings(msg) {
    settings = {
      provider: typeof msg.provider === "string" ? msg.provider : providerSelect.value,
      models: Array.isArray(msg.models) ? msg.models : [],
      model: typeof msg.model === "string" ? msg.model : "",
      activeModel: typeof msg.activeModel === "string" ? msg.activeModel : "",
      efforts: Array.isArray(msg.efforts) ? msg.efforts : [],
      effort: typeof msg.effort === "string" ? msg.effort : "",
      commands: Array.isArray(msg.commands) ? msg.commands : [],
      live: msg.live !== false
    };
    const models = settings.models;
    modelSelect.hidden = models.length === 0;
    const options = [];
    const hasDefaultEntry = models.some((m) => m.id === "default");
    if (!hasDefaultEntry) {
      const fallback = models.find((m) => m.isDefault);
      options.push(option("", `Default model${fallback ? ` (${fallback.label})` : ""}`, "The agent's own default model"));
    }
    for (const m of models) options.push(option(m.id, m.label || m.id, m.description || ""));
    const current = settings.model || (hasDefaultEntry ? "default" : "");
    if (current && !models.some((m) => m.id === current)) options.push(option(current, current));
    modelSelect.replaceChildren(...options);
    modelSelect.value = current;
    const effortName = EFFORT_NAMES[settings.provider] || "effort";
    effortSelect.hidden = settings.efforts.length === 0;
    effortSelect.setAttribute("aria-label", cap(effortName));
    effortSelect.replaceChildren(
      option("", `Default ${effortName}`),
      ...settings.efforts.map((level) => option(level, `${cap(level)} ${effortName}`))
    );
    effortSelect.value = settings.efforts.includes(settings.effort) ? settings.effort : "";
    lockSettings();
    if (!slashMenu.hidden) updateSlashMenu();
  }

  /** Agents that read model / effort / mode only when a message starts get their pickers locked during a turn. */
  function lockSettings() {
    const locked = busy && settings.live === false;
    const why = "Codex applies this when a message starts: change it after this turn.";
    const effortName = EFFORT_NAMES[settings.provider] || "effort";
    modelSelect.disabled = locked;
    effortSelect.disabled = locked;
    modeSelect.disabled = locked;
    modelSelect.title = locked ? why : `Model${settings.activeModel ? ` (in use: ${settings.activeModel})` : ""}`;
    effortSelect.title = locked ? why : `${cap(effortName)} level for this model`;
    modeSelect.title = locked ? why : "How the agent works and asks for permission";
  }

  modelSelect.addEventListener("change", () => vscode.postMessage({ type: "model", model: modelSelect.value }));
  effortSelect.addEventListener("change", () => vscode.postMessage({ type: "effort", effort: effortSelect.value }));

  const slashMenu = $("slashMenu");
  let slashItems = [];
  let slashIndex = 0;

  function commandFor(text) {
    const match = String(text).trim().match(/^\/([\w:.-]+)(?:\s|$)/);
    return match ? settings.commands.find((c) => c.name === match[1]) : undefined;
  }

  /** The menu shows while the first word being typed is a "/command". */
  function updateSlashMenu() {
    const match = prompt.value.match(/^\/([\w:.-]*)$/);
    if (!match || !settings.commands.length) {
      closeSlashMenu();
      return;
    }
    const query = match[1].toLowerCase();
    const starts = settings.commands.filter((c) => c.name.toLowerCase().startsWith(query));
    const contains = settings.commands.filter((c) => !starts.includes(c) && c.name.toLowerCase().includes(query));
    slashItems = [...starts, ...contains].slice(0, 50);
    if (!slashItems.length) {
      closeSlashMenu();
      return;
    }
    slashIndex = Math.min(slashIndex, slashItems.length - 1);
    slashMenu.replaceChildren(...slashItems.map((command, index) => {
      const row = el("div", `slash-item${index === slashIndex ? " active" : ""}`);
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", index === slashIndex ? "true" : "false");
      row.appendChild(el("span", "slash-name", `/${command.name}`));
      if (command.argumentHint) row.appendChild(el("span", "slash-hint muted", command.argumentHint));
      if (command.description) row.appendChild(el("span", "slash-desc muted", command.description));
      row.title = command.description || "";
      row.addEventListener("mousedown", (event) => {
        event.preventDefault(); // keep the focus in the composer
        acceptSlash(index, false);
      });
      return row;
    }));
    slashMenu.hidden = false;
    slashMenu.querySelector(".active")?.scrollIntoView?.({ block: "nearest" });
  }

  function closeSlashMenu() {
    slashMenu.hidden = true;
    slashMenu.replaceChildren();
    slashItems = [];
    slashIndex = 0;
  }

  /** Completes the command; `run`: Enter on a command that takes no arguments sends it right away. */
  function acceptSlash(index, run) {
    const command = slashItems[index];
    if (!command) return;
    closeSlashMenu();
    if (run && !command.argumentHint) {
      prompt.value = `/${command.name}`;
      $("composer").requestSubmit();
      return;
    }
    prompt.value = `/${command.name} `;
    prompt.focus();
  }

  prompt.addEventListener("input", () => {
    slashIndex = 0;
    updateSlashMenu();
  });
  prompt.addEventListener("blur", () => setTimeout(closeSlashMenu, 100));

  // --- approval cards (Codex permission requests) ------------------------------------------------
  const openCards = new Map(); // requestId -> { root, prompt }

  function enumValues(schema) {
    if (!schema || typeof schema !== "object") return null;
    if (Array.isArray(schema.enum)) return schema.enum.map(String);
    const variants = schema.oneOf || schema.anyOf;
    if (Array.isArray(variants) && variants.length) {
      return variants.map((v) => String(typeof v === "object" && v !== null ? (v.const ?? v.title ?? v.enum?.[0]) : v));
    }
    return null;
  }

  function fieldValue(field) {
    if (field.schema && field.schema.type === "boolean") return field.input.checked;
    if (field.schema && (field.schema.type === "number" || field.schema.type === "integer") && field.input.value !== "") {
      return Number(field.input.value);
    }
    return field.input.value;
  }

  /** Builds one card. Everything is DOM + textContent: agent text never becomes HTML. */
  function approvalCard(prompt) {
    const card = el("div", "approval");
    card.appendChild(el("div", "approval-title", prompt.title || "Codex is asking for approval"));
    if (prompt.reason) card.appendChild(el("div", "muted", prompt.reason));
    if (prompt.message) card.appendChild(el("div", "", prompt.message));
    if (prompt.command) {
      const pre = el("pre", "approval-cmd");
      pre.appendChild(el("code", "", prompt.command));
      card.appendChild(pre);
    }
    if (prompt.cwd) card.appendChild(el("div", "muted", `in ${prompt.cwd}`));
    if (prompt.kind === "plan") {
      const plan = el("div", "approval-plan");
      plan.appendChild(prompt.plan ? markdown(prompt.plan) : el("span", "muted", "(Claude sent no plan text)"));
      card.appendChild(plan);
    }
    if (Array.isArray(prompt.files)) {
      for (const file of prompt.files) {
        const det = el("details", "approval-file");
        det.appendChild(el("summary", "", `${file.path} (${file.kind})`));
        if (file.diff) {
          const pre = el("pre", "approval-diff");
          pre.appendChild(el("code", "", file.diff));
          det.appendChild(pre);
        }
        card.appendChild(det);
      }
    }
    if (prompt.kind === "permissions" && prompt.permissions != null) {
      const pre = el("pre", "approval-cmd");
      pre.appendChild(el("code", "", JSON.stringify(prompt.permissions, null, 2)));
      card.appendChild(pre);
    }
    const questions = [];
    if (Array.isArray(prompt.questions)) {
      for (const q of prompt.questions) {
        const box = el("div", "approval-q");
        if (q.header) box.appendChild(el("div", "approval-q-head", q.header));
        box.appendChild(el("div", "", q.question));
        const radios = [];
        if (Array.isArray(q.options)) {
          for (const opt of q.options) {
            const label = el("label", "approval-opt");
            const radio = el("input");
            radio.type = q.multiSelect ? "checkbox" : "radio";
            radio.name = `q-${prompt.requestId}-${q.id}`;
            radio.value = opt.label;
            label.appendChild(radio);
            const text = el("span");
            text.appendChild(el("div", "", opt.label));
            if (opt.description) text.appendChild(el("div", "muted", opt.description));
            label.appendChild(text);
            box.appendChild(label);
            radios.push(radio);
          }
        }
        let free = null;
        if (q.isOther || !q.options) {
          free = el("input", "approval-text");
          free.type = q.isSecret ? "password" : "text";
          free.placeholder = q.isSecret ? "Secret answer" : "Other…";
          box.appendChild(free);
        }
        card.appendChild(box);
        questions.push({
          id: q.id,
          collect: () => [
            ...radios.filter((r) => r.checked).map((r) => r.value),
            ...(free && free.value.trim() ? [free.value] : [])
          ]
        });
      }
    }
    const formFields = [];
    if (prompt.form && prompt.form.schema && typeof prompt.form.schema === "object" && prompt.form.schema.properties) {
      if (prompt.form.message) card.appendChild(el("div", "", prompt.form.message));
      const required = new Set(Array.isArray(prompt.form.schema.required) ? prompt.form.schema.required : []);
      for (const [name, schema] of Object.entries(prompt.form.schema.properties)) {
        const row = el("label", "approval-field");
        row.appendChild(el("span", "muted", name + (required.has(name) ? " *" : "")));
        const values = enumValues(schema);
        let input;
        if (values) {
          input = el("select");
          for (const value of values) {
            const option = el("option", "", value);
            option.value = value;
            input.appendChild(option);
          }
        } else {
          input = el("input");
          input.type = schema.type === "boolean" ? "checkbox" : schema.type === "number" || schema.type === "integer" ? "number" : "text";
        }
        row.appendChild(input);
        card.appendChild(row);
        formFields.push({ name, schema, input });
      }
    }
    let feedback = null;
    if (prompt.feedback && Array.isArray(prompt.feedback.optionIds)) {
      feedback = el("input", "approval-text");
      feedback.type = "text";
      feedback.placeholder = prompt.feedback.placeholder || "";
      card.appendChild(feedback);
    }
    const optionsRow = el("div", "approval-options");
    if (prompt.kind === "mcpUrl" && typeof prompt.url === "string" && /^https?:\/\//i.test(prompt.url)) {
      const open = el("button", "ghost approval-link", `Open link`);
      open.title = prompt.url;
      open.addEventListener("click", () => vscode.postMessage({ type: "openExternal", url: prompt.url }));
      optionsRow.appendChild(open);
    }
    const buttons = [];
    for (const opt of Array.isArray(prompt.options) ? prompt.options : []) {
      const btn = el("button", opt.tone === "primary" ? "" : opt.tone === "danger" ? "ghost danger" : "ghost", opt.label);
      btn.addEventListener("click", () => {
        const answers = {};
        for (const question of questions) answers[question.id] = question.collect();
        const content = {};
        for (const field of formFields) content[field.name] = fieldValue(field);
        vscode.postMessage({
          type: "approvalAnswer",
          requestId: prompt.requestId,
          optionId: opt.id,
          ...(questions.length ? { answers } : {}),
          ...(formFields.length ? { content } : {}),
          ...(feedback && prompt.feedback.optionIds.includes(opt.id) && feedback.value.trim() ? { feedback: feedback.value } : {})
        });
        for (const node of card.querySelectorAll("button, input, select")) node.disabled = true;
      });
      optionsRow.appendChild(btn);
      buttons.push(btn);
    }
    card.appendChild(optionsRow);
    return card;
  }

  function onApproval(prompt) {
    if (!prompt || typeof prompt.requestId !== "string") return;
    const wrap = el("div", "msg agent");
    const card = approvalCard(prompt);
    wrap.appendChild(card);
    messages.appendChild(wrap);
    openCards.set(prompt.requestId, { root: card, prompt });
    scroll();
  }

  function onApprovalResolved(requestId, label, decision) {
    const entry = openCards.get(requestId);
    if (!entry) return;
    openCards.delete(requestId);
    const option = Array.isArray(entry.prompt.options) && decision ? entry.prompt.options.find((o) => o.id === decision) : undefined;
    entry.root.classList.add("answered");
    for (const node of entry.root.querySelectorAll("button, input, select")) node.disabled = true;
    entry.root.appendChild(el("div", "muted approval-result", option ? option.label : label));
    scroll();
  }

  // --- history -------------------------------------------------------------------------------
  const historyPanel = $("historyPanel");
  const chatTitle = $("chatTitle");

  function ago(iso) {
    const s = (Date.now() - Date.parse(iso)) / 1000;
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    if (s < 86400 * 30) return `${Math.round(s / 86400)} d ago`;
    return new Date(iso).toLocaleDateString();
  }

  const PROVIDER_NAMES = { codex: "Codex", claude: "Claude Code", gemini: "Gemini CLI" };

  function renderHistory(msg) {
    const list = $("historyList");
    const agent = PROVIDER_NAMES[msg.provider] || msg.provider || "";
    $("historyHeading").textContent = agent ? `${agent} chats in this project` : "Chats in this project";
    $("showArchived").checked = msg.includeArchived;
    if (!msg.chats.length) {
      list.replaceChildren(el("div", "muted empty-history", agent ? `No earlier ${agent} chats yet.` : "No earlier chats yet."));
    } else {
      list.replaceChildren(...msg.chats.map((chat) => {
        const row = el("div", "history-item" + (chat.id === msg.currentId ? " current" : ""));
        const open = el("button", "history-open");
        open.appendChild(el("div", "history-title", chat.title));
        open.appendChild(el("div", "muted", `${ago(chat.updatedAt)} · ${chat.messageCount} messages${chat.archived ? " · archived" : ""}`));
        open.addEventListener("click", () => {
          historyPanel.hidden = true;
          vscode.postMessage({ type: "openChat", id: chat.id });
        });
        const del = el("button", "ghost history-delete", "×");
        del.title = "Remove from history (recorded events are kept)";
        del.addEventListener("click", () => vscode.postMessage({ type: "deleteChat", id: chat.id, includeArchived: $("showArchived").checked }));
        row.appendChild(open);
        row.appendChild(del);
        return row;
      }));
    }
    historyPanel.hidden = false;
  }

  function renderLoaded(msg) {
    providerSelect.value = msg.provider;
    historyPanel.hidden = true; // it listed the chats of the agent shown before
    chatTitle.textContent = msg.title;
    chatTitle.hidden = false;
    messages.replaceChildren();
    turn = null;
    clearChips(); // the extension forgot the offered paths too
    for (const m of msg.messages) {
      if (m.role === "user") {
        userMessage(m.text, Array.isArray(m.attachments) ? m.attachments : []);
        continue;
      }
      const wrap = el("div", "msg agent");
      if (m.role === "error") {
        wrap.appendChild(codeText(el("div", "bubble error"), m.text));
      } else {
        if (m.steps && m.steps.length) {
          const steps = el("details", "steps");
          steps.appendChild(el("summary", "", `${m.steps.length} step${m.steps.length === 1 ? "" : "s"}`));
          const listEl = el("div", "steps-list");
          for (const step of m.steps) listEl.appendChild(el("div", "step-activity", step));
          steps.appendChild(listEl);
          wrap.appendChild(steps);
        }
        const answer = el("div", "bubble");
        answer.appendChild(markdown(m.text));
        wrap.appendChild(answer);
      }
      messages.appendChild(wrap);
    }
    if (msg.running) {
      // Re-shown while a turn runs: keep the composer, Stop and the agent picker in the running state.
      agentTurn();
    } else {
      if (!msg.messages.length) messages.appendChild(el("div", "empty muted", "This chat is empty."));
      messages.appendChild(el("div", "resume-note muted", "Continue where you left off: your next message goes to the same conversation."));
      setRunning(false);
    }
    scroll();
  }

  // --- attachments -----------------------------------------------------------------------------
  // The extension owns every path: it opens the picker, stores pasted/dropped data privately and checks
  // workspace drops, then answers with {type:"attachments"}. The webview only shows and returns those paths.
  const MAX_ATTACHMENTS = 10;
  const MAX_BYTES = 20 * 1024 * 1024;
  const chips = $("attachments");
  let pending = []; // [{ path, name, kind, preview? }]
  let reading = 0; // pasted/dropped files still being read

  function chip(item, onRemove) {
    const node = el("span", onRemove ? "chip" : "chip readonly");
    node.title = item.name;
    if (onRemove && item.preview) {
      const img = el("img", "chip-thumb");
      img.alt = "";
      img.src = item.preview;
      node.appendChild(img);
    } else {
      node.appendChild(el("span", "chip-icon", onRemove && item.kind === "image" ? "🖼" : "📎"));
    }
    node.appendChild(el("span", "chip-name", item.name));
    if (onRemove) {
      const remove = el("button", "chip-remove", "×");
      remove.type = "button";
      remove.title = `Remove ${item.name}`;
      remove.setAttribute("aria-label", `Remove ${item.name}`);
      remove.addEventListener("click", onRemove);
      node.appendChild(remove);
    }
    return node;
  }

  function renderChips() {
    chips.replaceChildren(...pending.map((item) => chip(item, () => {
      pending = pending.filter((p) => p !== item);
      renderChips();
    })));
    chips.hidden = pending.length === 0;
  }

  function clearChips() {
    pending = [];
    renderChips();
  }

  function notice(text) {
    messages.appendChild(codeText(el("div", "bubble error notice"), text));
    scroll();
  }

  function tooMany() {
    notice(`You can attach up to ${MAX_ATTACHMENTS} files per message.`);
  }

  function addAttachments(items) {
    let dropped = false;
    for (const item of items) {
      if (!item || typeof item.path !== "string" || pending.some((p) => p.path === item.path)) continue;
      if (pending.length >= MAX_ATTACHMENTS) {
        dropped = true;
        continue;
      }
      const preview = typeof item.preview === "string" && /^(https|vscode-resource|vscode-webview-resource):/.test(item.preview) ? item.preview : undefined;
      pending.push({ path: item.path, name: String(item.name || "file"), kind: item.kind === "image" ? "image" : "file", preview });
    }
    if (dropped) tooMany();
    renderChips();
  }

  const IMAGE_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
  function pastedName(file) {
    if (file.name && file.name !== "image.png") return file.name;
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
    return `pasted-image-${stamp}.${IMAGE_EXT[file.type] || "png"}`;
  }

  /** Files without a path (OS drop, clipboard) are read here and stored by the extension. */
  function readFiles(files, pasted) {
    for (const file of files) {
      const name = pasted ? pastedName(file) : file.name || "attachment";
      if (pending.length + reading >= MAX_ATTACHMENTS) {
        tooMany();
        return;
      }
      if (file.size > MAX_BYTES) {
        notice(`“${name}” is larger than 20 MB and can't be attached.`);
        continue;
      }
      reading += 1;
      const reader = new FileReader();
      reader.addEventListener("load", () => {
        reading -= 1;
        const result = String(reader.result || "");
        vscode.postMessage({ type: "attachData", name, data: result.slice(result.indexOf(",") + 1) });
      });
      reader.addEventListener("error", () => {
        reading -= 1;
        notice(`Could not read “${name}” (folders can't be attached).`);
      });
      reader.readAsDataURL(file);
    }
  }

  function droppedUris(dataTransfer) {
    const raw = dataTransfer.getData("text/uri-list") || dataTransfer.getData("application/vnd.code.uri-list") || "";
    if (raw.trim().startsWith("[")) {
      try {
        const list = JSON.parse(raw);
        return Array.isArray(list) ? list.filter((u) => typeof u === "string") : [];
      } catch {
        return [];
      }
    }
    return raw.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  }

  $("attach").addEventListener("click", () => vscode.postMessage({ type: "pickAttachments" }));
  prompt.addEventListener("paste", (event) => {
    const files = Array.from((event.clipboardData && event.clipboardData.files) || []);
    if (!files.length) return; // plain text paste
    event.preventDefault();
    readFiles(files, true);
  });
  const composer = $("composer");
  const isFileDrag = (event) => {
    const types = Array.from((event.dataTransfer && event.dataTransfer.types) || []);
    return types.includes("Files") || types.includes("text/uri-list") || types.includes("application/vnd.code.uri-list");
  };
  window.addEventListener("dragover", (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    composer.classList.add("dragging");
  });
  window.addEventListener("dragleave", (event) => {
    if (!event.relatedTarget) composer.classList.remove("dragging");
  });
  window.addEventListener("drop", (event) => {
    composer.classList.remove("dragging");
    if (!isFileDrag(event)) return;
    event.preventDefault();
    const files = Array.from(event.dataTransfer.files || []);
    if (files.length) {
      readFiles(files, false);
      return;
    }
    const uris = droppedUris(event.dataTransfer);
    if (uris.length > MAX_ATTACHMENTS - pending.length) tooMany();
    const room = uris.slice(0, Math.max(0, MAX_ATTACHMENTS - pending.length));
    if (room.length) vscode.postMessage({ type: "attachUris", uris: room });
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg.type === "assistant") onAssistant(msg.text);
    else if (msg.type === "attachments") addAttachments(Array.isArray(msg.items) ? msg.items : []);
    else if (msg.type === "attachError") notice(msg.text);
    else if (msg.type === "restoreAttachments") {
      // The send failed before reaching the agent: give back the text (unless something new was typed) and chips.
      if (!prompt.value.trim() && typeof msg.text === "string") prompt.value = msg.text;
      addAttachments(Array.isArray(msg.items) ? msg.items : []);
    }
    else if (msg.type === "activity") onActivity(msg.label, msg.parent);
    else if (msg.type === "subagent") onSubagent(msg.id, msg.label, msg.done === true);
    else if (msg.type === "todos") renderTodos(msg.items);
    else if (msg.type === "info") onInfo(String(msg.text || ""));
    else if (msg.type === "agentSettings") renderSettings(msg);
    else if (msg.type === "approval") onApproval(msg.prompt);
    else if (msg.type === "approvalResolved") onApprovalResolved(msg.requestId, msg.label, msg.decision);
    else if (msg.type === "error") onError(msg.text);
    else if (msg.type === "turnDone") onTurnDone();
    else if (msg.type === "delta") onDelta(msg.itemId, msg.text);
    else if (msg.type === "usage") renderUsage(msg.usage);
    else if (msg.type === "controls") renderControls(msg);
    else if (msg.type === "queue") renderQueue(Array.isArray(msg.items) ? msg.items : []);
    else if (msg.type === "stopped") onStopped();
    else if (msg.type === "userTurn") onUserTurn(msg.text, msg.idle === true);
    else if (msg.type === "notice") notice(msg.text);
    else if (msg.type === "restoreText" && typeof msg.text === "string" && msg.text) {
      prompt.value = prompt.value.trim() ? `${prompt.value.replace(/\s+$/, "")}\n\n${msg.text}` : msg.text;
    }
    else if (msg.type === "history") renderHistory(msg);
    else if (msg.type === "provider" && typeof msg.provider === "string") providerSelect.value = msg.provider; // a switch was refused
    else if (msg.type === "load") { openCards.clear(); renderUsage(null); renderTodos([]); closeSlashMenu(); renderLoaded(msg); }
    else if (msg.type === "reset") {
      openCards.clear();
      renderUsage(null);
      renderTodos([]);
      closeSlashMenu();
      messages.replaceChildren(el("div", "empty muted", "Pick an agent and ask anything about this workspace. Earlier chats are under History."));
      providerSelect.value = msg.provider;
      chatTitle.hidden = true;
      historyPanel.hidden = true;
      turn = null;
      clearChips(); // the extension forgot the offered paths too
      setRunning(false);
    } else if (msg.type === "setup") {
      renderSetup(msg);
    }
  });

  let setupAction = null;
  function renderSetup(msg) {
    $("recording").textContent = !msg.signedIn
      ? "Not signed in to PromptyQ."
      : msg.recording ? "● This session is recorded by PromptyQ." : "Recording is off.";
    // Username = the part of the account email before "@"; the full email shows on hover.
    $("account").hidden = !(msg.signedIn && msg.email);
    $("accountName").textContent = msg.email ? msg.email.split("@")[0] : "";
    $("account").title = msg.email ? `Signed in as ${msg.email}` : "";
    $("tools").hidden = !msg.signedIn;
    $("openAdmin").hidden = !msg.canOpenAdmin;
    const step = !msg.signedIn
      ? { text: "Sign in to PromptyQ to get daily feedback on how you build with AI agents.", button: "Sign in", action: "signIn" }
      : !msg.recording
        ? { text: "You're signed in. Turn on recording so PromptyQ can evaluate your work (you'll see exactly what is collected first).", button: "Turn on recording", action: "enableCapture" }
        : null;
    $("setup").hidden = !step;
    setupAction = step && step.action;
    if (step) {
      $("setupText").textContent = step.text;
      $("setupAction").textContent = step.button;
    }
  }
  for (const [id, page] of [["openDashboard", "dashboard"], ["openAdmin", "admin"], ["openSettings", "settings"]]) {
    $(id).addEventListener("click", () => vscode.postMessage({ type: "open", page }));
  }
  $("signOutBtn").addEventListener("click", () => vscode.postMessage({ type: "signOut" }));
  $("setupAction").addEventListener("click", () => {
    if (setupAction) vscode.postMessage({ type: setupAction });
  });

  $("composer").addEventListener("submit", (event) => {
    event.preventDefault();
    closeSlashMenu();
    const text = prompt.value.trim();
    const other = otherMode;
    otherMode = false;
    const command = commandFor(text);
    if (command && command.action === "newChat") {
      // e.g. /clear: a fresh conversation (like the agent's own), never sent as a message
      if (busy) {
        notice("Stop the running turn (or wait for it to finish) before starting a new chat.");
        return;
      }
      prompt.value = "";
      vscode.postMessage({ type: "newChat" });
      return;
    }
    if (busy) {
      // While the agent works: queue or steer (the setting's choice on Enter, the other one with Cmd/Ctrl+Shift+Enter).
      if (!text || !canFollowUp()) return;
      const steer = (controls.followUp === "steer") !== other;
      vscode.postMessage({ type: "followUp", text, mode: steer ? "steer" : "queue" });
      prompt.value = "";
      return;
    }
    if ((!text && !pending.length) || send.disabled) return;
    messages.querySelector(".empty")?.remove();
    messages.querySelector(".resume-note")?.remove();
    historyPanel.hidden = true;
    const attachments = pending.map(({ path, name, kind }) => ({ path, name, kind }));
    startTurn(text, attachments);
    vscode.postMessage({ type: "prompt", text, attachments });
    prompt.value = "";
    pending = [];
    renderChips();
  });
  prompt.addEventListener("keydown", (event) => {
    if (!slashMenu.hidden && slashItems.length && !event.isComposing) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        slashIndex = (slashIndex + (event.key === "ArrowDown" ? 1 : slashItems.length - 1)) % slashItems.length;
        updateSlashMenu();
        return;
      }
      if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
        event.preventDefault();
        acceptSlash(slashIndex, event.key === "Enter");
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation(); // closes the menu only; Esc again stops the turn
        closeSlashMenu();
        return;
      }
    }
    if (event.key === "Enter" && event.shiftKey && (event.metaKey || event.ctrlKey) && !event.isComposing) {
      event.preventDefault();
      otherMode = true;
      $("composer").requestSubmit();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      $("composer").requestSubmit();
    }
  });
  stopBtn.addEventListener("click", stop);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && busy && controls.stop && !event.isComposing) {
      event.preventDefault();
      stop();
    }
  });
  providerSelect.addEventListener("change", (event) => vscode.postMessage({ type: "provider", provider: event.target.value }));
  $("newChat").addEventListener("click", () => vscode.postMessage({ type: "newChat" }));
  $("historyBtn").addEventListener("click", () => {
    if (!historyPanel.hidden) {
      historyPanel.hidden = true;
      return;
    }
    vscode.postMessage({ type: "history", includeArchived: $("showArchived").checked });
  });
  $("closeHistory").addEventListener("click", () => { historyPanel.hidden = true; });
  $("showArchived").addEventListener("change", (event) => vscode.postMessage({ type: "history", includeArchived: event.target.checked }));
  vscode.postMessage({ type: "ready" });
})();
