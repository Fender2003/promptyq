import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  AGENT_CONTROLS, AgentRegistry, ClaudeAdapter, CodexAdapter, claudeOptionsFrom, codexOptionsFrom, probeClaudeOptions, probeCodexOptions,
  CLAUDE_FALLBACK_MODELS, CODEX_COMMANDS, CODEX_FALLBACK_MODES,
  type AdapterUiUpdate, type AgentAdapter, type AgentControls, type AgentEvent, type AgentOptions, type AgentProvider, type ApprovalPrompt,
  type PromptOptions, type ResumeState
} from "../src/agents";
import type { Attachment } from "../src/attachments";
import { ChatSession, mementoPrefs, parseSlashCommand, type AgentPrefs, type ChatUiMessage } from "../src/chat";
import { OpenChats, type ChatHistoryStore, type ChatRecord } from "../src/history";
import { AppServerProcess, appSpawn, flush } from "./fakes";

type Json = Record<string, unknown>;
const tick = async (n = 3) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
};

// --- fakes -------------------------------------------------------------------------------------------------------

/** A `claude` stream-json process: answers control requests through `controls`, lines pushed with `line()`. */
class ClaudeProc {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly sent: Json[] = [];
  killed = false;
  readonly controls = new Map<string, (request: Json) => { response?: Json; error?: string } | undefined>();
  private readonly listeners: Record<string, (...args: unknown[]) => void> = {};

  constructor() {
    this.controls.set("initialize", () => ({ response: { commands: [] } }));
    this.controls.set("get_context_usage", () => undefined);
  }

  readonly stdin = {
    write: (data: string): boolean => {
      for (const line of data.split("\n")) {
        if (!line.trim()) continue;
        const message = JSON.parse(line) as Json;
        this.sent.push(message);
        if (message.type === "control_request") this.answer(message);
      }
      return true;
    },
    end: () => undefined
  };

  once(event: string, listener: (...args: unknown[]) => void): this {
    this.listeners[event] = listener;
    return this;
  }

  kill(): void {
    this.killed = true;
    this.listeners.close?.(143);
  }

  line(message: Json): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  requests(subtype: string): Json[] {
    return this.sent.filter((m) => m.type === "control_request" && (m.request as Json).subtype === subtype).map((m) => m.request as Json);
  }

  users(): string[] {
    return this.sent.filter((m) => m.type === "user").map((m) => ((m.message as Json).content as Json[]).map((c) => c.text).join(""));
  }

  result(extra: Json = {}): void {
    this.line({ type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0, usage: {}, ...extra });
  }

  private answer(message: Json): void {
    const request = message.request as Json;
    const handler = this.controls.get(String(request.subtype));
    const reply = handler ? handler(request) : { response: {} };
    if (!reply) return;
    setImmediate(() => this.line({
      type: "control_response",
      response: reply.error !== undefined
        ? { subtype: "error", request_id: message.request_id, error: reply.error }
        : { subtype: "success", request_id: message.request_id, response: reply.response ?? {} }
    }));
  }
}

function claudeHarness(setup?: (proc: ClaudeProc) => void) {
  const calls: Array<{ command: string; args: string[] }> = [];
  const procs: ClaudeProc[] = [];
  const spawn = (command: string, args: string[]) => {
    calls.push({ command, args });
    const proc = new ClaudeProc();
    setup?.(proc);
    procs.push(proc);
    return proc;
  };
  const adapter = new ClaudeAdapter("/work", spawn, "claude");
  const events: AgentEvent[] = [];
  const ui: AdapterUiUpdate[] = [];
  adapter.onEvent((e) => events.push(e));
  adapter.onUi((u) => ui.push(u));
  return { adapter, calls, procs, events, ui, proc: () => procs.at(-1)! };
}

function codexHarness(setup?: (proc: AppServerProcess) => void) {
  const { calls, procs, spawn } = appSpawn();
  const adapter = new CodexAdapter("/w", (command, args, options) => {
    const proc = spawn(command, args, options);
    setup?.(proc);
    return proc;
  });
  const events: AgentEvent[] = [];
  const ui: AdapterUiUpdate[] = [];
  adapter.onEvent((e) => events.push(e));
  adapter.onUi((u) => ui.push(u));
  return { adapter, calls, procs, events, ui, proc: () => procs[0] };
}

const prompts = (events: AgentEvent[]) => events.filter((e) => e.type === "prompt_submitted").map((e) => e.payload);
const turnCompleted = (status: string, turnId = "turn-1") => ({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: turnId, status } } });
const assistant = (content: Json[], parent: string | null = null) => ({ type: "assistant", message: { role: "assistant", content }, parent_tool_use_id: parent });
const toolResult = (id: string, content: unknown, extra: Json = {}, parent: string | null = null) =>
  ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] }, parent_tool_use_id: parent, ...extra });

// Real shapes from Claude Code 2.1.197 (initialize control response) and Codex 0.171 (model/list etc.).
const CLAUDE_INIT = {
  commands: [
    { name: "compact", description: "Clear conversation history but keep a summary in context", argumentHint: "<optional custom summarization instructions>" },
    { name: "clear", description: "Clear conversation history and free up context", argumentHint: "" },
    { name: "review", description: "Review a pull request", argumentHint: "" }
  ],
  models: [
    { value: "default", resolvedModel: "claude-sonnet-5", displayName: "Default (recommended)", description: "Sonnet 5", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { value: "opus[1m]", displayName: "Opus", description: "Opus 4.8 with 1M context", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { value: "haiku", displayName: "Haiku", description: "Haiku 4.5 · Fastest for quick answers" }
  ],
  agents: [{ name: "Explore" }]
};
const CODEX_MODELS = {
  data: [
    { id: "gpt-6-luna", model: "gpt-6-luna", displayName: "GPT-6-Luna", description: "Fast", hidden: false, isDefault: true, defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }, { reasoningEffort: "medium", description: "" }, { reasoningEffort: "high", description: "" }] },
    { id: "gpt-5.6-terra", model: "gpt-5.6-terra", displayName: "GPT-5.6-Terra", description: "", hidden: false, isDefault: false, defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "" }, { reasoningEffort: "ultra", description: "" }] },
    { id: "secret", model: "secret", displayName: "Hidden", hidden: true, isDefault: false, supportedReasoningEfforts: [] }
  ],
  nextCursor: null
};
const CODEX_COLLAB = { data: [{ name: "Plan", mode: "plan", model: null, reasoning_effort: "medium" }, { name: "Default", mode: "default", model: null, reasoning_effort: null }] };
const CODEX_PROFILES = { data: [{ id: ":read-only", description: null, allowed: true }, { id: ":workspace", description: null, allowed: true }, { id: ":danger-full-access", description: null, allowed: false }], nextCursor: null };

// --- option parsing and probes -------------------------------------------------------------------------------

describe("agent options", () => {
  it("reads Claude's models (with effort levels only where supported) and commands; /clear becomes New chat", () => {
    const options = claudeOptionsFrom(CLAUDE_INIT);
    expect(options.models).toEqual([
      { id: "default", label: "Default (recommended)", description: "Sonnet 5", efforts: ["low", "medium", "high", "xhigh", "max"], isDefault: true },
      { id: "opus[1m]", label: "Opus", description: "Opus 4.8 with 1M context", efforts: ["low", "medium", "high", "xhigh", "max"] },
      { id: "haiku", label: "Haiku", description: "Haiku 4.5 · Fastest for quick answers" }
    ]);
    expect(options.commands.map((c) => [c.name, c.action])).toEqual([["compact", undefined], ["clear", "newChat"], ["review", undefined]]);
    expect(options.commands[0].argumentHint).toBe("<optional custom summarization instructions>");
  });

  it("reads Codex's visible models, plan mode and allowed permission profiles", () => {
    const options = codexOptionsFrom(CODEX_MODELS, CODEX_COLLAB, CODEX_PROFILES);
    expect(options.models).toEqual([
      { id: "gpt-6-luna", label: "GPT-6-Luna", description: "Fast", efforts: ["low", "medium", "high"], defaultEffort: "medium", isDefault: true },
      { id: "gpt-5.6-terra", label: "GPT-5.6-Terra", efforts: ["medium", "ultra"], defaultEffort: "medium" }
    ]);
    expect(options.modes).toEqual(["plan", ":read-only", ":workspace"]);
    expect(options.commands).toEqual(CODEX_COMMANDS);
    expect(codexOptionsFrom(undefined, undefined, undefined).modes).toEqual(CODEX_FALLBACK_MODES);
  });

  it("probes Claude with a session-less process that is only initialized, then kills it", async () => {
    const procs: ClaudeProc[] = [];
    const calls: string[][] = [];
    const options = await probeClaudeOptions((_c, args) => {
      calls.push(args);
      const proc = new ClaudeProc();
      proc.controls.set("initialize", () => ({ response: CLAUDE_INIT }));
      procs.push(proc);
      return proc;
    }, "claude", "/w");
    expect(calls[0]).toContain("--no-session-persistence");
    expect(calls[0].some((a) => a.startsWith("--session-id") || a.startsWith("--resume"))).toBe(false);
    expect(procs[0].sent.map((m) => m.type)).toEqual(["control_request"]);
    expect(procs[0].killed).toBe(true);
    expect(options.models.map((m) => m.id)).toEqual(["default", "opus[1m]", "haiku"]);
    expect(options.commands.map((c) => c.name)).toEqual(["compact", "clear", "review"]);
  });

  it("falls back to Claude's model aliases when Claude doesn't answer in time", async () => {
    const proc = new ClaudeProc();
    proc.controls.set("initialize", () => undefined);
    const options = await probeClaudeOptions(() => proc, "claude", "/w", 30);
    expect(options).toEqual({ models: CLAUDE_FALLBACK_MODELS, commands: [] });
    expect(proc.killed).toBe(true);
  });

  it("probes Codex's app-server for models, collaboration modes and permission profiles", async () => {
    const { procs, spawn, calls } = appSpawn();
    const options = await probeCodexOptions((command, args, opts) => {
      const proc = spawn(command, args, opts);
      proc.responders.set("model/list", () => ({ result: CODEX_MODELS }));
      proc.responders.set("collaborationMode/list", () => ({ result: CODEX_COLLAB }));
      proc.responders.set("permissionProfile/list", () => ({ result: CODEX_PROFILES }));
      return proc;
    }, "codex", "/w", "1.2.3");
    expect(calls[0].args).toEqual(["app-server"]);
    expect(procs[0].sent.map((m) => m.method)).toEqual(["initialize", "model/list", "collaborationMode/list", "permissionProfile/list", "initialized"]);
    expect(procs[0].calls("permissionProfile/list")[0].params).toEqual({ cwd: "/w" });
    expect(options.models.map((m) => m.id)).toEqual(["gpt-6-luna", "gpt-5.6-terra"]);
    expect(options.modes).toEqual(["plan", ":read-only", ":workspace"]);
  });

  it("the registry asks each agent once, and again after a failed probe", async () => {
    let spawns = 0;
    const registry = new AgentRegistry("/w", "codex", undefined, "1", ((command: string) => {
      spawns++;
      const proc = new ClaudeProc();
      if (command === "claude") proc.controls.set("initialize", () => ({ response: CLAUDE_INIT }));
      return proc;
    }) as never);
    const first = await registry.describe("claude");
    expect(await registry.describe("claude")).toBe(first);
    expect(spawns).toBe(1);
    expect((await registry.describe("gemini")).models).toEqual([]);
    expect(spawns).toBe(1);
  });

  it("parses /commands at the start of a prompt only when the agent has them", () => {
    const commands = claudeOptionsFrom(CLAUDE_INIT).commands;
    expect(parseSlashCommand("/compact keep the API notes", commands)).toEqual({ command: commands[0], args: "keep the API notes" });
    expect(parseSlashCommand("  /clear ", commands)?.command.action).toBe("newChat");
    expect(parseSlashCommand("/unknown", commands)).toBeUndefined();
    expect(parseSlashCommand("please /compact", commands)).toBeUndefined();
  });

  it("keeps per-agent preferences in a memento, dropping malformed values", async () => {
    const store = new Map<string, unknown>();
    const memento = { get: <T>(key: string) => store.get(key) as T | undefined, update: async (key: string, value: unknown) => { store.set(key, value); } };
    const prefs = mementoPrefs(memento);
    expect(prefs.get("claude")).toEqual({});
    await prefs.set("claude", { model: "opus[1m]", effort: "high" });
    expect(prefs.get("claude")).toEqual({ model: "opus[1m]", effort: "high" });
    expect(prefs.get("codex")).toEqual({});
    store.set("promptyq.agentPrefs.codex", { model: 7, effort: "" });
    expect(prefs.get("codex")).toEqual({});
  });
});

// --- Claude ------------------------------------------------------------------------------------------------------

describe("Claude model and effort", () => {
  it("passes --model / --effort at spawn and records the choice with the prompt", async () => {
    const { adapter, calls, events } = claudeHarness();
    await adapter.setModel("opus[1m]");
    await adapter.setEffort("high");
    await adapter.sendPrompt("go", [], { slashCommand: undefined });
    expect(calls[0].args).toEqual(expect.arrayContaining(["--model=opus[1m]", "--effort=high"]));
    expect(prompts(events)[0]).toMatchObject({ text: "go", model_choice: "opus[1m]", effort: "high", permission_mode: null });
  });

  it("'default' means no --model flag", async () => {
    const { adapter, calls, events } = claudeHarness();
    await adapter.setModel("default");
    await adapter.sendPrompt("go");
    expect(calls[0].args.some((a) => a.startsWith("--model"))).toBe(false);
    expect(prompts(events)[0]).toMatchObject({ model_choice: null, effort: null });
  });

  it("switches live while the process runs: set_model and apply_flag_settings effortLevel", async () => {
    const { adapter, proc, events } = claudeHarness();
    await adapter.sendPrompt("one");
    await adapter.setModel("haiku");
    await adapter.setEffort("max");
    await adapter.setEffort(undefined);
    await adapter.setModel(undefined);
    expect(proc().requests("set_model")).toEqual([{ subtype: "set_model", model: "haiku" }, { subtype: "set_model", model: "default" }]);
    expect(proc().requests("apply_flag_settings")).toEqual([
      { subtype: "apply_flag_settings", settings: { effortLevel: "max" } },
      { subtype: "apply_flag_settings", settings: { effortLevel: null } }
    ]);
    proc().result({ result: "ok" });
    await tick();
    await adapter.setModel("opus[1m]");
    await adapter.sendPrompt("two");
    expect(prompts(events)[1]).toMatchObject({ model_choice: "opus[1m]", effort: null });
  });

  it("a refused live switch rejects and keeps the previous choice", async () => {
    const { adapter, proc, events } = claudeHarness((p) => p.controls.set("set_model", () => ({ error: "no such model" })));
    await adapter.sendPrompt("one");
    await expect(adapter.setModel("bogus")).rejects.toThrow(/no such model/);
    proc().result();
    await tick();
    await adapter.sendPrompt("two");
    expect(prompts(events)[1].model_choice).toBeNull();
  });

  it("reports models and commands from initialize, and the active model and slash commands from system/init", async () => {
    const { adapter, proc, ui } = claudeHarness((p) => p.controls.set("initialize", () => ({ response: CLAUDE_INIT })));
    await adapter.sendPrompt("hi");
    await tick();
    const options = ui.find((u) => u.kind === "options") as Extract<AdapterUiUpdate, { kind: "options" }>;
    expect(options.options.models?.map((m) => m.id)).toEqual(["default", "opus[1m]", "haiku"]);
    proc().line({ type: "system", subtype: "init", model: "claude-sonnet-5", permissionMode: "default", slash_commands: ["compact", "clear", "my-skill"] });
    await tick();
    expect(ui).toContainEqual({ kind: "model", model: "claude-sonnet-5" });
    const fromInit = ui.filter((u) => u.kind === "options").at(-1) as Extract<AdapterUiUpdate, { kind: "options" }>;
    expect(fromInit.options.commands?.map((c) => c.name)).toEqual(["compact", "clear", "my-skill"]);
  });
});

describe("Claude task list, subagents, compaction and slash commands", () => {
  it("builds the task list from TaskCreate / TaskUpdate results (main agent only)", async () => {
    const { adapter, proc, ui } = claudeHarness();
    await adapter.sendPrompt("do it");
    proc().line(assistant([{ type: "tool_use", id: "c1", name: "TaskCreate", input: { subject: "Count files", description: "x", activeForm: "Counting files" } }]));
    proc().line(toolResult("c1", "Task #1 created successfully: Count files", { tool_use_result: { task: { id: "1", subject: "Count files" } } }));
    proc().line(assistant([{ type: "tool_use", id: "c2", name: "TaskCreate", input: { subject: "Say hi" } }]));
    proc().line(toolResult("c2", "Task #2 created successfully: Say hi"));
    proc().line(assistant([{ type: "tool_use", id: "u1", name: "TaskUpdate", input: { taskId: "1", status: "in_progress" } }]));
    proc().line(assistant([{ type: "tool_use", id: "s1", name: "TaskCreate", input: { subject: "subagent's own" } }], "agent-1"));
    proc().line(toolResult("s1", "Task #9 created", {}, "agent-1"));
    proc().line(assistant([{ type: "tool_use", id: "u2", name: "TaskUpdate", input: { taskId: "2", status: "deleted" } }]));
    await tick();
    const lists = ui.filter((u) => u.kind === "todos").map((u) => (u as Extract<AdapterUiUpdate, { kind: "todos" }>).items);
    expect(lists).toEqual([
      [{ text: "Count files", status: "pending" }],
      [{ text: "Count files", status: "pending" }, { text: "Say hi", status: "pending" }],
      [{ text: "Count files", status: "in_progress" }, { text: "Say hi", status: "pending" }],
      [{ text: "Count files", status: "in_progress" }]
    ]);
  });

  it("replaces the list on TodoWrite", async () => {
    const { adapter, proc, ui } = claudeHarness();
    await adapter.sendPrompt("do it");
    proc().line(assistant([{ type: "tool_use", id: "t", name: "TodoWrite", input: { todos: [{ content: "a", status: "completed", activeForm: "A" }, { content: "b", status: "in_progress" }] } }]));
    await tick();
    expect(ui.filter((u) => u.kind === "todos").at(-1)).toEqual({ kind: "todos", items: [{ text: "a", status: "completed" }, { text: "b", status: "in_progress" }] });
  });

  it("opens a subagent group for Agent tool calls; nested work carries parent_tool_use_id and is not the answer", async () => {
    const { adapter, proc, ui, events } = claudeHarness();
    await adapter.sendPrompt("count");
    proc().line(assistant([{ type: "tool_use", id: "ag", name: "Agent", input: { subagent_type: "Explore", description: "Count files", prompt: "..." } }]));
    proc().line(assistant([{ type: "tool_use", id: "b1", name: "Bash", input: { command: "ls" } }], "ag"));
    proc().line(toolResult("b1", "3", {}, "ag"));
    proc().line(assistant([{ type: "text", text: "There are 3 files." }], "ag"));
    proc().line(toolResult("ag", [{ type: "text", text: "3 files" }]));
    proc().line(assistant([{ type: "text", text: "Done: 3 files." }]));
    proc().result({ result: "Done: 3 files." });
    await tick();
    expect(ui.filter((u) => u.kind === "subagent")).toEqual([
      { kind: "subagent", id: "ag", label: "Explore: Count files" },
      { kind: "subagent", id: "ag", label: "", done: true }
    ]);
    const nested = events.filter((e) => e.payload.parent_tool_use_id === "ag").map((e) => e.type);
    expect(nested).toEqual(["tool_started", "command_started", "tool_completed", "command_completed", "response_received"]);
    expect(events.filter((e) => e.type === "response_received" && !e.payload.parent_tool_use_id).map((e) => e.payload.text)).toEqual(["Done: 3 files."]);
  });

  it("announces compaction with token sizes and re-reads the context usage", async () => {
    const { adapter, proc, ui } = claudeHarness((p) => p.controls.set("get_context_usage", () => ({ response: { totalTokens: 1543, maxTokens: 200000 } })));
    await adapter.sendPrompt("/compact", [], { slashCommand: "compact" });
    proc().line({ type: "system", subtype: "status", status: "compacting" });
    proc().line({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 34199, post_tokens: 1543 } });
    await tick(6);
    expect(ui).toContainEqual({ kind: "info", text: "Conversation compacted (34,199 → 1,543 tokens)." });
    expect(ui).toContainEqual({ kind: "usage", usage: { contextTokens: 1543, contextWindow: 200000, contextPercent: 1 } });
  });

  it("a slash command's local output is its answer, and its name is recorded", async () => {
    const { adapter, proc, events } = claudeHarness();
    await adapter.sendPrompt("/context", [], { slashCommand: "context" });
    proc().line({ type: "user", message: { role: "user", content: "<local-command-stdout>Context: 12k tokens</local-command-stdout>" }, isReplay: true });
    proc().result({ result: "" });
    await tick();
    expect(prompts(events)[0]).toMatchObject({ text: "/context", slash_command: "context" });
    expect(events.filter((e) => e.type === "response_received").map((e) => e.payload.text)).toEqual(["Context: 12k tokens"]);
    // An ordinary prompt never turns such output into an answer.
    await adapter.sendPrompt("hi");
    proc().line({ type: "user", message: { role: "user", content: "<local-command-stdout>Set model to haiku</local-command-stdout>" }, isReplay: true });
    proc().result({ result: "" });
    await tick();
    expect(events.filter((e) => e.type === "response_received")).toHaveLength(1);
    expect(prompts(events)[1].slash_command).toBeUndefined();
  });
});

// --- Codex -------------------------------------------------------------------------------------------------------

describe("Codex model, effort and modes", () => {
  it("sends nothing extra until the developer picks; then model, effort, permissions and plan mode go with turn/start", async () => {
    const { adapter, proc, events, ui } = codexHarness();
    expect(adapter.liveSettings).toBe(false);
    await adapter.sendPrompt("one");
    await flush();
    const first = proc().calls("turn/start")[0].params as Json;
    expect(Object.keys(first).sort()).toEqual(["input", "threadId"]);
    expect(prompts(events)[0]).toMatchObject({ model_choice: null, effort: null, permission_mode: null, collaboration_mode: null });
    expect(ui).toContainEqual({ kind: "model", model: "gpt-test" });
    proc().send(turnCompleted("completed"));
    await flush();

    await adapter.setModel("gpt-5.6-terra");
    await adapter.setEffort("ultra");
    await adapter.setPermissionMode(":read-only");
    await adapter.setPermissionMode("plan");
    expect(ui.filter((u) => u.kind === "mode")).toEqual([{ kind: "mode", mode: ":read-only" }, { kind: "mode", mode: "plan" }]);
    await adapter.sendPrompt("two");
    await flush();
    expect(proc().calls("turn/start")[1].params).toMatchObject({
      model: "gpt-5.6-terra",
      effort: "ultra",
      permissions: ":read-only",
      approvalPolicy: "on-request",
      collaborationMode: { mode: "plan", settings: { model: "gpt-5.6-terra", reasoning_effort: "ultra", developer_instructions: null } }
    });
    const second = events.filter((e) => e.type === "prompt_submitted")[1];
    expect(second.payload).toMatchObject({ model_choice: "gpt-5.6-terra", effort: "ultra", permission_mode: ":read-only", collaboration_mode: "plan" });
    expect(second.model).toBe("gpt-5.6-terra");
    proc().send(turnCompleted("completed", "turn-2"));
    await flush();

    // Leaving plan mode sends the default collaboration mode; full access never asks.
    await adapter.setPermissionMode(":danger-full-access");
    await adapter.sendPrompt("three");
    await flush();
    expect(proc().calls("turn/start")[2].params).toMatchObject({
      permissions: ":danger-full-access", approvalPolicy: "never", collaborationMode: { mode: "default" }
    });
  });

  it("offers Codex's own 'Implement this plan?' after a plan-mode turn; implementing leaves plan mode and sends its message", async () => {
    const { adapter, proc, events, ui } = codexHarness();
    await adapter.setPermissionMode(":workspace");
    await adapter.setPermissionMode("plan");
    await adapter.sendPrompt("plan the change");
    await flush();
    proc().send({ method: "item/started", params: { turnId: "turn-1", item: { type: "plan", id: "p1", text: "" } } });
    proc().send({ method: "item/completed", params: { turnId: "turn-1", item: { type: "plan", id: "p1", text: "## Plan\n1. Add file\n" } } });
    proc().send(turnCompleted("completed"));
    await flush();
    expect(events.filter((e) => e.type === "response_received").map((e) => e.payload.text)).toEqual(["## Plan\n1. Add file"]);
    const card = events.find((e) => e.type === "permission_request")!.payload.prompt as ApprovalPrompt;
    expect(card).toMatchObject({ kind: "plan", title: "Implement this plan?" });
    expect(card.options.map((o) => o.label)).toEqual(["Yes, implement this plan", "No, stay in Plan mode"]);
    const order = events.map((e) => e.type);
    expect(order.indexOf("permission_request")).toBeLessThan(order.indexOf("turn_completed"));

    adapter.answerApproval(card.requestId, { optionId: "planImplement" });
    expect(events.at(-1)).toMatchObject({ type: "permission_decision", payload: { method: "plan/implement", decision: "planImplement", scope: "once" } });
    expect(ui.slice(-2)).toEqual([{ kind: "mode", mode: ":workspace" }, { kind: "followUp", text: "Implement the plan." }]);
    await adapter.sendPrompt("Implement the plan.");
    await flush();
    expect(proc().calls("turn/start")[1].params).toMatchObject({ collaborationMode: { mode: "default" }, permissions: ":workspace" });
    adapter.answerApproval(card.requestId, { optionId: "planImplement" }); // answered already: ignored
    expect(ui.filter((u) => u.kind === "followUp")).toHaveLength(1);
  });

  it("'stay in Plan mode' with feedback sends the feedback; without it sends nothing; no card outside plan mode", async () => {
    const { adapter, proc, events, ui } = codexHarness();
    await adapter.setPermissionMode("plan");
    await adapter.sendPrompt("plan");
    await flush();
    proc().send({ method: "item/completed", params: { turnId: "turn-1", item: { type: "plan", id: "p1", text: "1. x" } } });
    proc().send(turnCompleted("completed"));
    await flush();
    const card = events.find((e) => e.type === "permission_request")!.payload.prompt as ApprovalPrompt;
    adapter.answerApproval(card.requestId, { optionId: "planKeep", feedback: "  also add tests " });
    expect(ui.at(-1)).toEqual({ kind: "followUp", text: "also add tests" });
    expect(events.at(-1)?.payload).toMatchObject({ decision: "planKeep", with_feedback: true });

    await adapter.sendPrompt("again");
    await flush();
    proc().send({ method: "item/completed", params: { turnId: "turn-1", item: { type: "plan", id: "p2", text: "2. y" } } });
    proc().send(turnCompleted("completed"));
    await flush();
    const second = events.filter((e) => e.type === "permission_request").at(-1)!.payload.prompt as ApprovalPrompt;
    const before = ui.length;
    adapter.answerApproval(second.requestId, { optionId: "planKeep" });
    expect(ui.length).toBe(before);

    await adapter.setPermissionMode(":workspace");
    await adapter.sendPrompt("normal");
    await flush();
    proc().send({ method: "item/completed", params: { turnId: "turn-1", item: { type: "plan", id: "p3", text: "3. z" } } });
    proc().send(turnCompleted("completed"));
    await flush();
    expect(events.filter((e) => e.type === "permission_request")).toHaveLength(2);
  });

  it("an open plan card is abandoned when Codex goes away", async () => {
    const { adapter, proc, events } = codexHarness();
    await adapter.setPermissionMode("plan");
    await adapter.sendPrompt("plan");
    await flush();
    proc().send({ method: "item/completed", params: { turnId: "turn-1", item: { type: "plan", id: "p1", text: "1. x" } } });
    proc().send(turnCompleted("completed"));
    await flush();
    await adapter.disconnect();
    expect(events.at(-1)?.payload).toMatchObject({ method: "plan/implement", decision: "abandoned" });
  });

  it("turns turn/plan/updated into the task list", async () => {
    const { adapter, proc, ui } = codexHarness();
    await adapter.sendPrompt("work");
    await flush();
    proc().send({ method: "turn/plan/updated", params: { threadId: "thread-1", turnId: "turn-1", explanation: null, plan: [
      { step: "Read code", status: "completed" }, { step: "Edit", status: "inProgress" }, { step: "Test", status: "pending" }
    ] } });
    await flush();
    expect(ui.filter((u) => u.kind === "todos").at(-1)).toEqual({ kind: "todos", items: [
      { text: "Read code", status: "completed" }, { text: "Edit", status: "in_progress" }, { text: "Test", status: "pending" }
    ] });
  });
});

describe("Codex native slash commands", () => {
  it("/compact needs a conversation, then runs thread/compact/start as its own turn and announces the compaction", async () => {
    const { adapter, proc, events, ui } = codexHarness();
    await expect(adapter.runCommand("compact", "")).rejects.toThrow(/no Codex conversation/);
    await adapter.sendPrompt("hello");
    await flush();
    proc().send(turnCompleted("completed"));
    await flush();
    await adapter.runCommand("compact", "");
    await flush();
    expect(proc().calls("thread/compact/start")[0].params).toEqual({ threadId: "thread-1" });
    expect(prompts(events).at(-1)).toMatchObject({ text: "/compact", slash_command: "compact" });
    await expect(adapter.sendPrompt("too early")).rejects.toThrow(/already processing/);
    proc().send({ method: "turn/started", params: { turn: { id: "turn-c" } } });
    proc().send({ method: "item/completed", params: { turnId: "turn-c", item: { type: "contextCompaction", id: "c" } } });
    proc().send(turnCompleted("completed", "turn-c"));
    await flush();
    expect(ui).toContainEqual({ kind: "info", text: "Codex compacted the conversation to free up context." });
    expect(events.at(-1)?.type).toBe("turn_completed");
  });

  it("/review reviews uncommitted changes (or the given instructions) inline; the review text is the answer", async () => {
    const { adapter, proc, events } = codexHarness();
    await adapter.runCommand("review", "");
    await flush();
    expect(proc().calls("thread/start")).toHaveLength(1); // a new chat gets its thread first
    expect(proc().calls("review/start")[0].params).toEqual({ threadId: "thread-1", target: { type: "uncommittedChanges" }, delivery: "inline" });
    proc().send({ method: "item/completed", params: { turnId: "turn-1", item: { type: "exitedReviewMode", id: "r", review: "Looks good. One nit." } } });
    proc().send(turnCompleted("completed"));
    await flush();
    expect(events.filter((e) => e.type === "response_received").map((e) => e.payload.text)).toEqual(["Looks good. One nit."]);
    await adapter.runCommand("review", "focus on security");
    await flush();
    expect(proc().calls("review/start")[1].params).toMatchObject({ target: { type: "custom", instructions: "focus on security" } });
  });

  it("a command Codex refuses ends the turn with an error", async () => {
    const { adapter, events } = codexHarness((p) => p.responders.set("review/start", () => ({ error: { code: 1, message: "not a git repo" } })));
    await adapter.runCommand("review", "");
    await flush();
    expect(events.slice(-2).map((e) => [e.type, e.payload.message ?? e.payload.command_failed])).toEqual([["error", "not a git repo"], ["turn_completed", true]]);
  });
});

// --- ChatSession -------------------------------------------------------------------------------------------------

/** A scripted adapter that records settings calls. */
class SettingsAdapter implements AgentAdapter {
  readonly capabilities = { prompts: true, responses: true, streaming: true, toolCalls: true, fileChanges: true, permissions: true, acceptance: false };
  readonly controls: AgentControls;
  readonly liveSettings: boolean;
  listener?: (event: AgentEvent) => void;
  ui?: (update: AdapterUiUpdate) => void;
  readonly calls: string[] = [];
  readonly prompts: Array<{ text: string; options?: PromptOptions }> = [];
  failModel = false;
  constructor(readonly provider: AgentProvider) {
    this.controls = AGENT_CONTROLS[provider];
    this.liveSettings = provider !== "codex";
  }
  async connect(): Promise<void> {}
  async sendPrompt(text: string, _attachments?: Attachment[], options?: PromptOptions): Promise<void> { this.prompts.push({ text, ...(options ? { options } : {}) }); }
  async disconnect(): Promise<void> {}
  onEvent(listener: (event: AgentEvent) => void): void { this.listener = listener; }
  onUi(listener: (update: AdapterUiUpdate) => void): void { this.ui = listener; }
  resumeState(): ResumeState { return { sessionId: "s" }; }
  answerApproval(): void {}
  async setModel(model: string | undefined): Promise<void> {
    if (this.failModel) throw new Error("refused");
    this.calls.push(`model:${model ?? ""}`);
  }
  async setEffort(effort: string | undefined): Promise<void> { this.calls.push(`effort:${effort ?? ""}`); }
  async setPermissionMode(mode: string): Promise<void> { this.calls.push(`mode:${mode}`); }
  async runCommand(name: string, args: string): Promise<void> { this.calls.push(`run:${name}:${args}`); }
  emit(type: AgentEvent["type"], payload: Json = {}): void {
    this.listener?.({ id: String(Math.random()), sessionId: "s", provider: this.provider, type, timestamp: "", payload });
  }
}

function chatSetup(options: { prefs?: Partial<Record<AgentProvider, AgentPrefs>>; describe?: Partial<Record<AgentProvider, AgentOptions>> } = {}) {
  const adapters: SettingsAdapter[] = [];
  const saved: Array<[AgentProvider, AgentPrefs]> = [];
  const registry = {
    create: (provider: AgentProvider) => {
      const adapter = new SettingsAdapter(provider);
      adapters.push(adapter);
      return adapter;
    },
    describe: async (provider: AgentProvider) => options.describe?.[provider] ?? { models: [], commands: [] }
  };
  const ui: ChatUiMessage[] = [];
  const records: ChatRecord[] = [];
  const history = {
    create: (provider: AgentProvider, title: string): ChatRecord => {
      const record: ChatRecord = { id: `c${records.length}`, provider, title, createdAt: "", updatedAt: "", messages: [] };
      records.push(record);
      return record;
    },
    save: async () => undefined, list: async () => [], get: async () => undefined, remove: async () => undefined,
    lastChat: async () => undefined, setLastChat: async () => undefined, openChats: new OpenChats()
  } as unknown as ChatHistoryStore;
  const port = {
    current: () => ({ signedIn: true, recording: true, canOpenAdmin: false }),
    onChange: () => ({ dispose: () => undefined }),
    signIn: () => undefined, enableCapture: () => undefined, open: () => undefined, signOut: () => undefined,
    agentPrefs: {
      get: (provider: AgentProvider) => options.prefs?.[provider] ?? {},
      set: (provider: AgentProvider, prefs: AgentPrefs) => { saved.push([provider, prefs]); }
    }
  };
  const chat = new ChatSession(registry as never, () => undefined, (m) => ui.push(m), port, history);
  const of = <T extends ChatUiMessage["type"]>(type: T) => ui.filter((m) => m.type === type) as Array<Extract<ChatUiMessage, { type: T }>>;
  return { chat, adapters, ui, of, saved, records, adapter: () => adapters.at(-1)! };
}

const CLAUDE_OPTIONS = claudeOptionsFrom(CLAUDE_INIT);
const CODEX_OPTIONS = codexOptionsFrom(CODEX_MODELS, CODEX_COLLAB, CODEX_PROFILES);

describe("ChatSession model / effort pickers", () => {
  it("posts each agent's models, efforts and commands once known; Codex's modes join the mode picker", async () => {
    const { chat, of } = chatSetup({ describe: { claude: CLAUDE_OPTIONS, codex: CODEX_OPTIONS } });
    await chat.handle({ type: "ready" });
    await flush();
    const codex = of("agentSettings").at(-1)!;
    expect(codex).toMatchObject({ provider: "codex", model: "", effort: "", efforts: ["low", "medium", "high"], live: false });
    expect(codex.commands.map((c) => c.name)).toEqual(["compact", "review", "new"]);
    expect(of("controls").at(-1)?.permissionModes).toEqual(["plan", ":read-only", ":workspace"]);

    await chat.handle({ type: "provider", provider: "claude" });
    await flush();
    const claude = of("agentSettings").at(-1)!;
    expect(claude).toMatchObject({ provider: "claude", live: true, efforts: ["low", "medium", "high", "xhigh", "max"] });
    expect(claude.models.map((m) => m.id)).toEqual(["default", "opus[1m]", "haiku"]);
    expect(of("controls").at(-1)?.permissionModes).toEqual(["default", "acceptEdits", "plan", "auto", "bypassPermissions"]);
  });

  it("remembers the choice per agent, applies it to a new agent, and drops an effort the new model lacks", async () => {
    const { chat, of, saved, adapter } = chatSetup({ describe: { claude: CLAUDE_OPTIONS }, prefs: { claude: { model: "opus[1m]", effort: "xhigh" } } });
    await chat.handle({ type: "provider", provider: "claude" });
    await flush();
    expect(of("agentSettings").at(-1)).toMatchObject({ model: "opus[1m]", effort: "xhigh" });
    await chat.handle({ type: "prompt", text: "hi" });
    expect(adapter().calls).toEqual(["model:opus[1m]", "effort:xhigh"]);

    await chat.handle({ type: "model", model: "haiku" }); // Haiku has no effort levels
    expect(adapter().calls.slice(-2)).toEqual(["model:haiku", "effort:"]);
    expect(saved.at(-1)).toEqual(["claude", { model: "haiku", effort: undefined }]);
    expect(of("agentSettings").at(-1)).toMatchObject({ model: "haiku", efforts: [], effort: "" });

    await chat.handle({ type: "effort", effort: "max" }); // not offered for Haiku: ignored
    expect(adapter().calls.at(-1)).toBe("effort:");
    await chat.handle({ type: "model", model: "gpt-unknown" }); // not offered: ignored
    expect(adapter().calls.at(-1)).toBe("effort:");
  });

  it("a refused switch keeps the old choice and says so", async () => {
    const { chat, of, saved, adapter } = chatSetup({ describe: { claude: CLAUDE_OPTIONS } });
    await chat.handle({ type: "provider", provider: "claude" });
    await flush();
    await chat.handle({ type: "prompt", text: "hi" });
    adapter().failModel = true;
    await chat.handle({ type: "model", model: "haiku" });
    expect(saved).toEqual([]);
    expect(of("notice").at(-1)?.text).toMatch(/Claude did not switch models: refused/);
    expect(of("agentSettings").at(-1)?.model).toBe("");
  });

  it("Codex pickers are locked while a turn runs (applied when a message starts)", async () => {
    const { chat, adapter, saved } = chatSetup({ describe: { codex: CODEX_OPTIONS } });
    await chat.handle({ type: "ready" });
    await flush();
    await chat.handle({ type: "prompt", text: "work" });
    await chat.handle({ type: "model", model: "gpt-5.6-terra" });
    await chat.handle({ type: "permissionMode", mode: "plan" });
    expect(adapter().calls).toEqual([]);
    expect(saved).toEqual([]);
    adapter().emit("turn_completed");
    await chat.handle({ type: "model", model: "gpt-5.6-terra" });
    await chat.handle({ type: "permissionMode", mode: "plan" });
    expect(adapter().calls).toEqual(["model:gpt-5.6-terra", "mode:plan"]);
  });

  it("shows the agent's active model", async () => {
    const { chat, of, adapter } = chatSetup({ describe: { claude: CLAUDE_OPTIONS } });
    await chat.handle({ type: "provider", provider: "claude" });
    await chat.handle({ type: "prompt", text: "hi" });
    adapter().ui?.({ kind: "model", model: "claude-sonnet-5" });
    expect(of("agentSettings").at(-1)?.activeModel).toBe("claude-sonnet-5");
  });
});

describe("ChatSession slash commands", () => {
  it("sends Claude's commands as the prompt with their name; /clear starts a new chat without sending", async () => {
    const { chat, adapter, of, adapters } = chatSetup({ describe: { claude: CLAUDE_OPTIONS } });
    await chat.handle({ type: "provider", provider: "claude" });
    await flush();
    await chat.handle({ type: "prompt", text: "/compact keep the API notes" });
    expect(adapter().prompts).toEqual([{ text: "/compact keep the API notes", options: { slashCommand: "compact" } }]);
    adapter().emit("turn_completed");
    await chat.handle({ type: "prompt", text: "plain words" });
    expect(adapter().prompts.at(-1)).toEqual({ text: "plain words" });
    adapter().emit("turn_completed");
    const resets = of("reset").length;
    await chat.handle({ type: "prompt", text: "/clear" });
    expect(of("reset").length).toBe(resets + 1);
    expect(adapters[0].prompts).toHaveLength(2);
  });

  it("runs Codex's native commands through the adapter; queued while busy, never steered", async () => {
    const { chat, adapter } = chatSetup({ describe: { codex: CODEX_OPTIONS } });
    await chat.handle({ type: "ready" });
    await flush();
    await chat.handle({ type: "prompt", text: "/review focus on auth" });
    expect(adapter().calls).toEqual(["run:review:focus on auth"]);
    expect(adapter().prompts).toEqual([]);
    adapter().emit("turn_completed");
    await chat.handle({ type: "prompt", text: "work" });
    await chat.handle({ type: "followUp", text: "/compact", mode: "steer" });
    expect(adapter().calls).toEqual(["run:review:focus on auth"]);
    adapter().emit("turn_completed");
    await flush();
    expect(adapter().calls).toEqual(["run:review:focus on auth", "run:compact:"]);
  });
});

describe("ChatSession task list, subagents and info lines", () => {
  it("forwards todos and subagent groups; nested steps stay out of the history; a task summary is saved", async () => {
    const { chat, adapter, of, records } = chatSetup({ describe: { claude: CLAUDE_OPTIONS } });
    await chat.handle({ type: "provider", provider: "claude" });
    await chat.handle({ type: "prompt", text: "count" });
    adapter().ui?.({ kind: "todos", items: [{ text: "Count", status: "in_progress" }] });
    adapter().ui?.({ kind: "subagent", id: "ag", label: "Explore: Count files" });
    adapter().emit("command_completed", { command: "ls", parent_tool_use_id: "ag" });
    adapter().emit("response_received", { text: "3 files", parent_tool_use_id: "ag" });
    adapter().emit("tool_completed", { tool: { type: "tool_result", tool_use_id: "ag" } });
    adapter().ui?.({ kind: "subagent", id: "ag", label: "", done: true });
    adapter().ui?.({ kind: "todos", items: [{ text: "Count", status: "completed" }] });
    adapter().ui?.({ kind: "info", text: "Conversation compacted." });
    adapter().emit("response_received", { text: "There are 3 files." });
    adapter().emit("turn_completed");
    expect(of("todos").map((m) => m.items[0].status)).toEqual(["in_progress", "completed"]);
    expect(of("subagent")).toEqual([{ type: "subagent", id: "ag", label: "Explore: Count files" }, { type: "subagent", id: "ag", label: "", done: true }]);
    expect(of("activity")).toEqual([{ type: "activity", label: "Ran ls", parent: "ag" }, { type: "activity", label: "3 files", parent: "ag" }]);
    expect(of("assistant").map((m) => m.text)).toEqual(["There are 3 files."]);
    expect(of("info")).toEqual([{ type: "info", text: "Conversation compacted." }]);
    const answer = records[0].messages.find((m) => m.role === "assistant")!;
    expect(answer.steps).toEqual(["Subagent Explore: Count files", "Conversation compacted.", "Tasks: 1 of 1 done"]);
  });

  it("sends the agent's follow-up (Codex 'Implement the plan.') as the next message", async () => {
    const { chat, adapter, of } = chatSetup({ describe: { codex: CODEX_OPTIONS } });
    await chat.handle({ type: "ready" });
    await chat.handle({ type: "prompt", text: "plan it" });
    adapter().emit("turn_completed");
    adapter().ui?.({ kind: "mode", mode: ":workspace" });
    adapter().ui?.({ kind: "followUp", text: "Implement the plan." });
    await flush();
    expect(adapter().prompts.map((p) => p.text)).toEqual(["plan it", "Implement the plan."]);
    expect(of("userTurn").at(-1)).toMatchObject({ text: "Implement the plan." });
  });
});

describe("Capture keeps only the new metadata", () => {
  it("prompt_submitted records model_choice/effort/modes/slash_command names but never todo contents", async () => {
    const { adapter, proc, events } = claudeHarness();
    await adapter.setEffort("low");
    await adapter.sendPrompt("/review 12", [], { slashCommand: "review" });
    proc().line(assistant([{ type: "tool_use", id: "c1", name: "TaskCreate", input: { subject: "secret plan" } }]));
    proc().line(toolResult("c1", "Task #1 created"));
    await tick();
    const payload = prompts(events)[0];
    expect(payload).toEqual({ provider: "claude", text: "/review 12", permission_mode: null, model_choice: null, effort: "low", slash_command: "review", ...(payload.turn_id ? { turn_id: payload.turn_id } : {}) });
    // The task list is UI-only: no event carries it beyond the tool call Claude made.
    expect(events.filter((e) => JSON.stringify(e.payload).includes("todos"))).toEqual([]);
  });
});
