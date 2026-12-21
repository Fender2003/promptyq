import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeAdapter, CodexAdapter, type AdapterUiUpdate, type AgentEvent, type ApprovalPrompt } from "../src/agents";
import { AppServerProcess, appSpawn, flush } from "./fakes";

/** Lets readline deliver lines pushed to a fake stdout (not affected by fake timers). */
const tick = async (n = 3) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
};

function codexHarness(setup?: (proc: AppServerProcess) => void) {
  const { calls, procs, spawn } = appSpawn();
  const wrapped = (command: string, args: string[], options: { cwd?: string }) => {
    const proc = spawn(command, args, options);
    setup?.(proc);
    return proc;
  };
  const adapter = new CodexAdapter("/w", wrapped);
  const events: AgentEvent[] = [];
  const ui: AdapterUiUpdate[] = [];
  adapter.onEvent((e) => events.push(e));
  adapter.onUi((u) => ui.push(u));
  return { adapter, calls, procs, events, ui, proc: () => procs[0] };
}

const turnCompleted = (status: string, turnId = "turn-1") => ({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: turnId, status } } });

describe("Codex controls", () => {
  it("advertises stop + native steer and no permission modes", () => {
    expect(new CodexAdapter("/w").controls).toEqual({ stop: true, steer: "native" });
  });

  it("interrupt sends turn/interrupt for the running turn; the turn ends with interrupted: true", async () => {
    const { adapter, events, proc } = codexHarness();
    await adapter.interrupt(); // idle: nothing to stop, and no process is started for it
    await adapter.sendPrompt("long task");
    await flush();
    await adapter.interrupt();
    expect(proc().calls("turn/interrupt").map((m) => m.params)).toEqual([{ threadId: "thread-1", turnId: "turn-1" }]);

    proc().send(turnCompleted("interrupted"));
    await flush();
    const done = events.filter((e) => e.type === "turn_completed");
    expect(done).toHaveLength(1);
    expect(done[0].payload.interrupted).toBe(true);
    expect(events.some((e) => e.type === "error")).toBe(false);

    await adapter.interrupt(); // idle again
    expect(proc().calls("turn/interrupt")).toHaveLength(1);
  });

  it("Stop before the turn id is known interrupts as soon as Codex reports the turn", async () => {
    const { adapter, events, proc } = codexHarness((p) => p.responders.set("turn/start", () => undefined));
    await adapter.sendPrompt("go");
    await flush();
    await adapter.interrupt();
    expect(proc().calls("turn/interrupt")).toEqual([]);

    proc().send({ method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-7", status: "inProgress" } } });
    await flush();
    expect(proc().calls("turn/interrupt").map((m) => m.params)).toEqual([{ threadId: "thread-1", turnId: "turn-7" }]);

    proc().send(turnCompleted("interrupted", "turn-7"));
    await flush();
    expect(events.find((e) => e.type === "turn_completed")?.payload.interrupted).toBe(true);
  });

  it("Stop before the turn/start response also works when the response is what reveals the turn id", async () => {
    let answer: (() => void) | undefined;
    const { adapter, proc } = codexHarness((p) => p.responders.set("turn/start", () => {
      answer = () => { const id = p.calls("turn/start")[0].id; p.send({ id, result: { turn: { id: "turn-late" } } }); };
      return undefined;
    }));
    await adapter.sendPrompt("go");
    await flush();
    await adapter.interrupt();
    expect(proc().calls("turn/interrupt")).toEqual([]);
    answer?.();
    await flush();
    expect(proc().calls("turn/interrupt").map((m) => m.params)).toEqual([{ threadId: "thread-1", turnId: "turn-late" }]);
  });

  it("forwards item/agentMessage/delta as UI-only deltas (never as capture events)", async () => {
    const { adapter, events, ui, proc } = codexHarness();
    await adapter.sendPrompt("explain");
    await flush();
    const before = events.length;
    proc().send({ method: "item/agentMessage/delta", params: { threadId: "thread-1", turnId: "turn-1", itemId: "msg-1", delta: "Hel" } });
    proc().send({ method: "item/agentMessage/delta", params: { threadId: "thread-1", turnId: "turn-1", itemId: "msg-1", delta: "lo" } });
    proc().send({ method: "item/agentMessage/delta", params: { threadId: "thread-1", turnId: "turn-1", itemId: "msg-1", delta: "" } });
    await flush();
    expect(ui.filter((u) => u.kind === "delta")).toEqual([
      { kind: "delta", itemId: "msg-1", text: "Hel" },
      { kind: "delta", itemId: "msg-1", text: "lo" }
    ]);
    expect(events.length).toBe(before);
  });

  it("steer sends turn/steer with the active turn id and records prompt_submitted delivery: steer", async () => {
    const { adapter, events, proc } = codexHarness((p) => p.responders.set("turn/steer", () => ({ result: { turnId: "turn-1" } })));
    expect(await adapter.steer("too early")).toBe(false); // nothing running
    await adapter.sendPrompt("build it");
    await flush();
    expect(await adapter.steer("use sqlite instead")).toBe(true);
    expect(proc().calls("turn/steer").map((m) => m.params)).toEqual([{
      threadId: "thread-1",
      input: [{ type: "text", text: "use sqlite instead", text_elements: [] }],
      expectedTurnId: "turn-1"
    }]);
    const prompts = events.filter((e) => e.type === "prompt_submitted");
    expect(prompts.map((e) => e.payload.delivery)).toEqual([undefined, "steer"]);
    expect(prompts[1].payload.text).toBe("use sqlite instead");
    expect(prompts[1].turnId).toBe("turn-1");
  });

  it("steer resolves false (and records nothing) when Codex refuses or the turn id is not known yet", async () => {
    const refused = codexHarness((p) => p.responders.set("turn/steer", () => ({ error: { code: -32600, message: "expectedTurnId mismatch" } })));
    await refused.adapter.sendPrompt("go");
    await flush();
    expect(await refused.adapter.steer("x")).toBe(false);
    expect(refused.events.filter((e) => e.type === "prompt_submitted")).toHaveLength(1);
    expect(refused.events.some((e) => e.type === "error")).toBe(false);

    const early = codexHarness((p) => p.responders.set("turn/start", () => undefined));
    await early.adapter.sendPrompt("go");
    await flush();
    expect(await early.adapter.steer("x")).toBe(false);
    expect(early.proc().calls("turn/steer")).toEqual([]);
  });

  it("reports context fill and plan limits as usage; rate-limit updates are sparse merges", async () => {
    const { adapter, ui, proc } = codexHarness((p) => p.responders.set("account/rateLimits/read", () => ({
      result: { rateLimits: {
        primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1_900_000_000 },
        secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1_900_500_000 },
        planType: "plus"
      } }
    })));
    await adapter.connect();
    await flush();
    const usage = () => ui.filter((u): u is Extract<AdapterUiUpdate, { kind: "usage" }> => u.kind === "usage").map((u) => u.usage);
    expect(proc().calls("account/rateLimits/read")[0].params).toEqual({ excludeResetCreditDetails: true });
    expect(usage().at(-1)).toEqual({ limits: [
      { label: "5h limit", usedPercent: 40, resetsAt: 1_900_000_000 },
      { label: "Weekly limit", usedPercent: 12, resetsAt: 1_900_500_000 }
    ] });

    await adapter.sendPrompt("hi");
    await flush();
    const breakdown = (total: number) => ({ totalTokens: total, inputTokens: total - 10, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 });
    proc().send({ method: "thread/tokenUsage/updated", params: { threadId: "thread-1", turnId: "turn-1", tokenUsage: { total: breakdown(90_000), last: breakdown(23_000), modelContextWindow: 100_000 } } });
    await flush();
    expect(usage().at(-1)).toMatchObject({ contextTokens: 23_000, contextWindow: 100_000, contextPercent: 23 });

    // Sparse: only the primary window changes; the weekly one is kept.
    proc().send({ method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: 1_900_000_100 } } } });
    await flush();
    expect(usage().at(-1)?.limits).toEqual([
      { label: "5h limit", usedPercent: 55, resetsAt: 1_900_000_100 },
      { label: "Weekly limit", usedPercent: 12, resetsAt: 1_900_500_000 }
    ]);
    expect(usage().at(-1)?.contextPercent).toBe(23);

    // An identical update is not re-posted.
    const count = usage().length;
    proc().send({ method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: 1_900_000_100 } } } });
    await flush();
    expect(usage()).toHaveLength(count);

    // Unknown window: tokens only, no percent.
    proc().send({ method: "thread/tokenUsage/updated", params: { threadId: "thread-1", turnId: "turn-1", tokenUsage: { total: breakdown(1), last: breakdown(5_000), modelContextWindow: null } } });
    await flush();
    expect(usage().at(-1)?.contextTokens).toBe(5_000);
    expect(usage().at(-1)?.contextWindow).toBeUndefined();
    expect(usage().at(-1)?.contextPercent).toBeUndefined();
  });

  it("labels limit windows by duration (hours, days, minutes, weekly)", async () => {
    const { adapter, ui } = codexHarness((p) => p.responders.set("account/rateLimits/read", () => ({
      result: { rateLimits: { primary: { usedPercent: 1, windowDurationMins: 43200 }, secondary: { usedPercent: 2, windowDurationMins: 90 } } }
    })));
    await adapter.connect();
    await flush();
    const last = ui.filter((u) => u.kind === "usage").at(-1) as Extract<AdapterUiUpdate, { kind: "usage" }>;
    expect(last.usage.limits).toEqual([{ label: "30d limit", usedPercent: 1 }, { label: "90m limit", usedPercent: 2 }]);

    const other = codexHarness((p) => p.responders.set("account/rateLimits/read", () => ({
      result: { rateLimits: { primary: { usedPercent: 3, windowDurationMins: 120 }, secondary: null } }
    })));
    await other.adapter.connect();
    await flush();
    expect((other.ui.at(-1) as Extract<AdapterUiUpdate, { kind: "usage" }>).usage.limits).toEqual([{ label: "2h limit", usedPercent: 3 }]);
  });

  it("an account without plan limits (error reply) posts no usage and breaks nothing", async () => {
    const { adapter, ui, events } = codexHarness((p) => p.responders.set("account/rateLimits/read", () => ({ error: { code: -32600, message: "no plan" } })));
    await adapter.sendPrompt("hi");
    await flush();
    expect(ui.filter((u) => u.kind === "usage")).toEqual([]);
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  it("turn_completed carries numeric context_usage (no limits) and omits it when none arrived", async () => {
    const plain = codexHarness();
    await plain.adapter.sendPrompt("hi");
    await flush();
    plain.proc().send(turnCompleted("completed"));
    await flush();
    const first = plain.events.find((e) => e.type === "turn_completed")!;
    expect(first.payload).not.toHaveProperty("context_usage");
    expect(first.payload).not.toHaveProperty("usage");
    expect(first.payload).not.toHaveProperty("interrupted");
    // Rate limits are read again after each turn.
    expect(plain.proc().calls("account/rateLimits/read")).toHaveLength(2);

    const { adapter, events, proc } = codexHarness((p) => p.responders.set("account/rateLimits/read", () => ({
      result: { rateLimits: { primary: { usedPercent: 40, windowDurationMins: 300 } } }
    })));
    await adapter.sendPrompt("hi");
    await flush();
    proc().send({ method: "thread/tokenUsage/updated", params: { threadId: "thread-1", turnId: "turn-1", tokenUsage: { last: { totalTokens: 1_000 }, total: { totalTokens: 1_000 }, modelContextWindow: 4_000 } } });
    proc().send(turnCompleted("completed"));
    await flush();
    const payload = events.find((e) => e.type === "turn_completed")!.payload;
    expect(payload.context_usage).toEqual({ contextTokens: 1_000, contextWindow: 4_000, contextPercent: 25 });
    // Not `usage`: the engine reads token counts from `usage`, and these are context-window numbers.
    expect(payload).not.toHaveProperty("usage");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Claude Code (long-lived stream-json process)
// ---------------------------------------------------------------------------------------------------------------

type Json = Record<string, unknown>;

/**
 * A fake long-lived `claude --input-format stream-json` process. Records every stdin message; answers our
 * control requests through `controls` (subtype -> reply; undefined = silent); `line()` pushes stdout messages.
 */
class ClaudeProc {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly sent: Json[] = [];
  killed = false;
  readonly controls = new Map<string, (request: Json) => { response?: Json; error?: string } | undefined>();
  private readonly listeners: Record<string, (...args: unknown[]) => void> = {};

  constructor() {
    this.controls.set("initialize", () => ({ response: { commands: [] } }));
    this.controls.set("interrupt", () => ({ response: {} }));
    this.controls.set("set_permission_mode", () => ({ response: {} }));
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
  }

  line(message: Json): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  finish(code: number | null): void {
    this.listeners.close?.(code);
  }

  requests(subtype: string): Json[] {
    return this.sent.filter((m) => m.type === "control_request" && (m.request as Json).subtype === subtype).map((m) => m.request as Json);
  }

  users(): string[] {
    return this.sent.filter((m) => m.type === "user").map((m) => ((m.message as Json).content as Json[]).map((c) => c.text).join(""));
  }

  responses(): Json[] {
    return this.sent.filter((m) => m.type === "control_response").map((m) => m.response as Json);
  }

  /** Asks PromptyQ something (can_use_tool or another subtype). */
  ask(requestId: string, request: Json): void {
    this.line({ type: "control_request", request_id: requestId, request });
  }

  result(extra: Json = {}): void {
    this.line({ type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0, usage: {}, ...extra });
  }

  private answer(message: Json): void {
    const request = message.request as Json;
    const reply = this.controls.get(String(request.subtype))?.(request) ?? (this.controls.has(String(request.subtype)) ? undefined : { response: {} });
    if (!reply) return;
    const requestId = message.request_id;
    setImmediate(() => this.line({
      type: "control_response",
      response: reply.error !== undefined
        ? { subtype: "error", request_id: requestId, error: reply.error }
        : { subtype: "success", request_id: requestId, response: reply.response ?? {} }
    }));
  }
}

function claudeHarness(resume?: { sessionId: string }, setup?: (proc: ClaudeProc) => void) {
  const calls: Array<{ command: string; args: string[]; cwd?: string }> = [];
  const procs: ClaudeProc[] = [];
  const spawn = (command: string, args: string[], options: { cwd?: string }) => {
    calls.push({ command, args, cwd: options?.cwd });
    const proc = new ClaudeProc();
    setup?.(proc);
    procs.push(proc);
    return proc;
  };
  const adapter = new ClaudeAdapter("/work/proj", spawn, "claude", resume);
  const events: AgentEvent[] = [];
  const ui: AdapterUiUpdate[] = [];
  adapter.onEvent((e) => events.push(e));
  adapter.onUi((u) => ui.push(u));
  return { adapter, calls, procs, events, ui, proc: () => procs.at(-1)! };
}

const STREAM_FLAGS = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--permission-prompt-tool=stdio"];
const cards = (events: AgentEvent[]) => events.filter((e) => e.type === "permission_request").map((e) => e.payload.prompt as ApprovalPrompt);
const decisions = (events: AgentEvent[]) => events.filter((e) => e.type === "permission_decision").map((e) => e.payload);

describe("Claude spawn and stdin", () => {
  it("starts one long-lived process: --session-id for a new chat, prompt over stdin, initialize first", async () => {
    const { adapter, calls, procs, events } = claudeHarness();
    const id = adapter.resumeState().sessionId;
    await adapter.sendPrompt("explain the repo");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: "claude", cwd: "/work/proj" });
    expect(calls[0].args).toEqual([...STREAM_FLAGS, "--include-partial-messages", `--session-id=${id}`]);
    expect(calls[0].args.join(" ")).not.toContain("explain");
    expect(procs[0].sent[0]).toMatchObject({ type: "control_request", request: { subtype: "initialize" } });
    expect(procs[0].sent[1]).toEqual({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "explain the repo" }] },
      parent_tool_use_id: null,
      session_id: id
    });
    expect(events.map((e) => e.type)).toEqual(["session_started", "prompt_submitted"]);

    procs[0].result({ result: "It is a recipe app." });
    await tick();
    await adapter.sendPrompt("and the tests?");
    expect(calls).toHaveLength(1); // same process for the next turn
    expect(procs[0].users()).toEqual(["explain the repo", "and the tests?"]);
  });

  it("resumes a stored chat with --resume and never emits session_started again", async () => {
    const { adapter, calls, events } = claudeHarness({ sessionId: "sess-9" });
    await adapter.sendPrompt("next day");
    expect(calls[0].args).toEqual([...STREAM_FLAGS, "--resume=sess-9", "--include-partial-messages"]);
    expect(events.map((e) => e.type)).toEqual(["prompt_submitted"]);
    expect(adapter.resumeState()).toEqual({ sessionId: "sess-9" });
  });

  it("passes --permission-mode only when the developer picked a mode before the process started", async () => {
    const none = claudeHarness();
    await none.adapter.sendPrompt("x");
    expect(none.calls[0].args.some((a) => a.startsWith("--permission-mode"))).toBe(false);

    const picked = claudeHarness();
    await picked.adapter.setPermissionMode("plan");
    expect(picked.procs).toHaveLength(0); // remembering a mode starts nothing
    expect(picked.ui).toEqual([{ kind: "mode", mode: "plan" }]);
    await picked.adapter.sendPrompt("plan the feature");
    expect(picked.calls[0].args).toContain("--permission-mode=plan");
    expect(picked.proc().requests("set_permission_mode")).toEqual([]);
    const submitted = picked.events.find((e) => e.type === "prompt_submitted")!;
    expect(submitted.payload.permission_mode).toBe("plan");
  });

  it("restarts between turns with --resume when a prompt needs an --add-dir the process lacks", async () => {
    const { adapter, calls, procs } = claudeHarness();
    const id = adapter.resumeState().sessionId;
    await adapter.sendPrompt("first");
    procs[0].result();
    await tick();
    await adapter.sendPrompt("look", [{ path: "/outside/a/b.txt", name: "b.txt", kind: "file" }]);
    expect(procs[0].killed).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1].args).toEqual([...STREAM_FLAGS, `--resume=${id}`, "--include-partial-messages", "--add-dir=/outside/a"]);
    expect(procs[1].users()).toEqual(["look\n\nAttached files:\n- /outside/a/b.txt"]);
    expect(procs[0].users()).toEqual(["first"]);

    // A late close of the old process is ignored (no error, no turn_completed for the new turn).
    procs[0].finish(143);
    procs[1].result();
    await tick();
    // The same folder again needs no restart; a new one keeps the old ones too.
    await adapter.sendPrompt("again", [{ path: "/outside/a/c.txt", name: "c.txt", kind: "file" }]);
    expect(calls).toHaveLength(2);
    procs[1].result();
    await tick();
    await adapter.sendPrompt("more", [{ path: "/other/d.txt", name: "d.txt", kind: "file" }]);
    expect(calls).toHaveLength(3);
    expect(calls[2].args).toEqual(expect.arrayContaining(["--add-dir=/outside/a", "--add-dir=/other", `--resume=${id}`]));
  });

  it("refuses a second prompt while a turn runs", async () => {
    const { adapter } = claudeHarness();
    await adapter.sendPrompt("one");
    await expect(adapter.sendPrompt("two")).rejects.toThrow(/already processing/);
  });
});

describe("Claude streaming, results and usage", () => {
  it("forwards text deltas of the main conversation keyed by message id", async () => {
    const { adapter, proc, ui, events } = claudeHarness();
    await adapter.sendPrompt("hi");
    const before = events.length;
    proc().line({ type: "stream_event", event: { type: "message_start", message: { id: "msg_1" } }, parent_tool_use_id: null });
    proc().line({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } }, parent_tool_use_id: null });
    proc().line({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{" } }, parent_tool_use_id: null });
    proc().line({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } }, parent_tool_use_id: null });
    // Subagent output is not streamed.
    proc().line({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "SUB" } }, parent_tool_use_id: "toolu_1" });
    proc().line({ type: "stream_event", event: { type: "message_start", message: { id: "msg_2" } }, parent_tool_use_id: null });
    proc().line({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Next" } }, parent_tool_use_id: null });
    await tick();
    expect(ui).toEqual([
      { kind: "delta", itemId: "msg_1", text: "Hel" },
      { kind: "delta", itemId: "msg_1", text: "lo" },
      { kind: "delta", itemId: "msg_2", text: "Next" }
    ]);
    expect(events.length).toBe(before); // UI-only
  });

  it("uses a counter item id when no message_start was seen", async () => {
    const { adapter, proc, ui } = claudeHarness();
    await adapter.sendPrompt("hi");
    proc().line({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } }, parent_tool_use_id: null });
    await tick();
    expect(ui).toHaveLength(1);
    expect((ui[0] as { itemId: string }).itemId).toMatch(/^claude-\d+$/);
  });

  it("result ends the turn (turn_completed without interrupted), then reads context usage and cost", async () => {
    const { adapter, proc, ui, events } = claudeHarness(undefined, (p) => p.controls.set("get_context_usage", () => ({
      response: { totalTokens: 46_000, maxTokens: 200_000, percentage: 23, model: "claude-sonnet" }
    })));
    await adapter.sendPrompt("hi");
    proc().line({ type: "system", subtype: "init", session_id: adapter.resumeState().sessionId, model: "claude-sonnet", permissionMode: "default" });
    proc().result({ result: "Done.", total_cost_usd: 0.04, modelUsage: { "claude-sonnet": { contextWindow: 200_000 } } });
    await tick(5);
    const done = events.filter((e) => e.type === "turn_completed");
    expect(done).toHaveLength(1);
    expect(done[0].payload).not.toHaveProperty("interrupted");
    expect(done[0].payload).not.toHaveProperty("usage");
    expect(events.find((e) => e.type === "response_received")?.payload.text).toBe("Done.");
    expect(proc().requests("get_context_usage")).toEqual([{ subtype: "get_context_usage", detail: "summary" }]);
    expect(ui.filter((u) => u.kind === "usage")).toEqual([{ kind: "usage", usage: { contextTokens: 46_000, contextWindow: 200_000, contextPercent: 23, costUsd: 0.04 } }]);
  });

  it("falls back to the result's contextWindow, hides a zero cost, and posts nothing without data", async () => {
    const fallback = claudeHarness(undefined, (p) => p.controls.set("get_context_usage", () => ({ response: { totalTokens: 50_000 } })));
    await fallback.adapter.sendPrompt("hi");
    fallback.proc().result({ total_cost_usd: 0, modelUsage: { m: { contextWindow: 100_000 } } });
    await tick(5);
    expect(fallback.ui.filter((u) => u.kind === "usage")).toEqual([{ kind: "usage", usage: { contextTokens: 50_000, contextWindow: 100_000, contextPercent: 50 } }]);

    const empty = claudeHarness(undefined, (p) => p.controls.set("get_context_usage", () => ({ error: "unsupported" })));
    await empty.adapter.sendPrompt("hi");
    empty.proc().result({ total_cost_usd: 0 });
    await tick(5);
    expect(empty.ui.filter((u) => u.kind === "usage")).toEqual([]);
  });

  it("an error result reports an error and still ends the turn", async () => {
    const { adapter, proc, events } = claudeHarness();
    await adapter.sendPrompt("hi");
    proc().result({ is_error: true, subtype: "error_during_execution", result: "API overloaded" });
    await tick();
    expect(events.filter((e) => e.type === "error").map((e) => e.payload.message)).toEqual(["API overloaded"]);
    expect(events.filter((e) => e.type === "turn_completed")).toHaveLength(1);
  });
});

describe("Claude stop and steer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("advertises stop, interrupt-and-send steer and the five offered permission modes", () => {
    expect(new ClaudeAdapter("/w").controls).toEqual({
      stop: true,
      steer: "interrupt-and-send",
      permissionModes: ["default", "acceptEdits", "plan", "auto", "bypassPermissions"]
    });
  });

  it("interrupt sends the interrupt control request; the following result is turn_completed interrupted: true", async () => {
    const { adapter, proc, events } = claudeHarness();
    await adapter.interrupt(); // idle, no process: nothing happens
    await adapter.sendPrompt("long task");
    await adapter.interrupt();
    expect(proc().requests("interrupt")).toEqual([{ subtype: "interrupt" }]);
    proc().result({ is_error: true, subtype: "error_during_execution", result: "Request was aborted." });
    await tick();
    const done = events.filter((e) => e.type === "turn_completed");
    expect(done).toHaveLength(1);
    expect(done[0].payload.interrupted).toBe(true);
    expect(events.some((e) => e.type === "error")).toBe(false); // the abort is not an error

    // The next turn is a normal one again.
    await adapter.sendPrompt("next");
    proc().result();
    await tick();
    expect(events.filter((e) => e.type === "turn_completed")[1].payload).not.toHaveProperty("interrupted");
    await adapter.interrupt(); // idle again
    expect(proc().requests("interrupt")).toHaveLength(1);
  });

  it("has no adapter-level steer: ChatSession queues the steer and interrupts (interrupt-and-send)", () => {
    const claude = new ClaudeAdapter("/w");
    expect((claude as { steer?: unknown }).steer).toBeUndefined();
    expect(claude.controls.steer).toBe("interrupt-and-send");
  });
});

describe("Claude permission modes", () => {
  it("sends set_permission_mode while the process runs and reports the mode Claude confirms", async () => {
    const { adapter, proc, ui, events } = claudeHarness();
    await adapter.sendPrompt("hi");
    proc().line({ type: "system", subtype: "init", session_id: adapter.resumeState().sessionId, permissionMode: "default", model: "m" });
    await tick();
    expect(ui.filter((u) => u.kind === "mode")).toEqual([{ kind: "mode", mode: "default" }]);
    await adapter.setPermissionMode("acceptEdits");
    expect(proc().requests("set_permission_mode")).toEqual([{ subtype: "set_permission_mode", mode: "acceptEdits" }]);
    expect(ui.at(-1)).toEqual({ kind: "mode", mode: "acceptEdits" });
    proc().result();
    await tick();
    await adapter.sendPrompt("next");
    expect(events.filter((e) => e.type === "prompt_submitted").map((e) => e.payload.permission_mode)).toEqual([null, "acceptEdits"]);
  });

  it("prompt_submitted carries the mode Claude reported (null before it is known)", async () => {
    const { adapter, proc, events } = claudeHarness();
    await adapter.sendPrompt("one");
    proc().line({ type: "system", subtype: "init", permissionMode: "plan" });
    proc().result();
    await tick();
    await adapter.sendPrompt("two");
    expect(events.filter((e) => e.type === "prompt_submitted").map((e) => e.payload.permission_mode)).toEqual([null, "plan"]);
  });

  it("a refused live switch throws (mode unchanged); bypass restarts the process with it before the next prompt", async () => {
    const { adapter, calls, procs, ui } = claudeHarness(undefined, (p) => p.controls.set("set_permission_mode", () => ({ error: "Cannot set permission mode" })));
    const id = adapter.resumeState().sessionId;
    await adapter.sendPrompt("hi");
    procs[0].result();
    await tick();
    await expect(adapter.setPermissionMode("auto")).rejects.toThrow(/Cannot set permission mode/);
    expect(ui.filter((u) => u.kind === "mode")).toEqual([]);

    await adapter.setPermissionMode("bypassPermissions");
    expect(ui.at(-1)).toEqual({ kind: "mode", mode: "bypassPermissions" });
    expect(calls).toHaveLength(1);
    await adapter.sendPrompt("go");
    expect(procs[0].killed).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1].args).toEqual(expect.arrayContaining([`--resume=${id}`, "--permission-mode=bypassPermissions"]));
    expect(procs[1].users()).toEqual(["go"]);
  });
});

describe("Claude permission modes after a refused switch", () => {
  // Regression test for a bug found in testing round 1.
  it("a refused live switch does not become --permission-mode on a later restart", async () => {
    const { adapter, calls, procs } = claudeHarness(undefined, (p) => p.controls.set("set_permission_mode", () => ({ error: "Cannot set permission mode" })));
    await adapter.sendPrompt("hi");
    procs[0].line({ type: "system", subtype: "init", permissionMode: "default" });
    procs[0].result();
    await tick();
    await expect(adapter.setPermissionMode("auto")).rejects.toThrow();
    // A restart for a new --add-dir must keep the mode Claude is actually in, not the refused one.
    await adapter.sendPrompt("look", [{ path: "/outside/a.txt", name: "a.txt", kind: "file" }]);
    expect(calls).toHaveLength(2);
    expect(calls[1].args).not.toContain("--permission-mode=auto");
  });
});

describe("Claude approvals (can_use_tool)", () => {
  const bash = (extra: Json = {}): Json => ({
    subtype: "can_use_tool",
    tool_name: "Bash",
    input: { command: "npm test", description: "Run tests" },
    tool_use_id: "toolu_1",
    ...extra
  });

  async function opened(request: Json, setup?: (proc: ClaudeProc) => void) {
    const h = claudeHarness(undefined, setup);
    await h.adapter.sendPrompt("go");
    h.proc().ask("req-1", request);
    await tick();
    return h;
  }

  it("shows Claude's card with Yes / don't ask again (only with suggestions) / No / No + feedback", async () => {
    const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }], behavior: "allow", destination: "localSettings" }];
    const { events } = await opened(bash({
      permission_suggestions: suggestions,
      title: "Claude wants to run npm test",
      description: "Run tests",
      decision_reason: "\u001b[1mNot in allow list\u001b[0m"
    }));
    const [card] = cards(events);
    expect(card).toMatchObject({
      requestId: "req-1",
      kind: "command",
      title: "Claude wants to run npm test",
      message: "Run tests",
      reason: "Not in allow list",
      command: "npm test",
      feedback: { optionIds: ["denyWithFeedback"] }
    });
    expect(card.options.map((o) => [o.id, o.label])).toEqual([
      ["allow", "Yes"],
      ["allowAlways", "Yes, and don't ask again"],
      ["deny", "No"],
      ["denyWithFeedback", "No, and tell Claude what to do"]
    ]);
    expect(events.find((e) => e.type === "permission_request")?.payload).toMatchObject({ request_id: "req-1", method: "can_use_tool", tool_name: "Bash" });
  });

  it("hides 'don't ask again' without suggestions or when Claude suppresses the rule", async () => {
    const none = await opened(bash());
    expect(cards(none.events)[0].options.map((o) => o.id)).toEqual(["allow", "deny", "denyWithFeedback"]);
    const suppressed = await opened(bash({ permission_suggestions: [{ type: "addRules" }], suppress_always_allow_rule: true }));
    expect(cards(suppressed.events)[0].options.map((o) => o.id)).toEqual(["allow", "deny", "denyWithFeedback"]);
    const edit = await opened({ subtype: "can_use_tool", tool_name: "Write", input: { file_path: "/work/proj/a.ts", content: "x" }, tool_use_id: "t2", display_name: "Write" });
    expect(cards(edit.events)[0]).toMatchObject({ kind: "fileChange", title: "Claude wants to use Write", files: [{ path: "/work/proj/a.ts", kind: "add" }] });
    const other = await opened({ subtype: "can_use_tool", tool_name: "WebFetch", input: { url: "https://x" }, tool_use_id: "t3", blocked_path: "/etc" });
    expect(cards(other.events)[0]).toMatchObject({ kind: "tool", title: "Claude wants to use WebFetch", reason: "Path: /etc" });
  });

  it("Yes allows with the original input; don't ask again adds Claude's suggestions", async () => {
    const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash" }], behavior: "allow", destination: "session" }];
    const yes = await opened(bash({ permission_suggestions: suggestions }));
    yes.adapter.answerApproval("req-1", { optionId: "allow" });
    expect(yes.proc().responses().at(-1)).toEqual({
      subtype: "success", request_id: "req-1", response: { behavior: "allow", updatedInput: { command: "npm test", description: "Run tests" }, toolUseID: "toolu_1" }
    });
    expect(decisions(yes.events)[0]).toMatchObject({ request_id: "req-1", decision: "allow", scope: "once", command: "npm test" });

    const always = await opened(bash({ permission_suggestions: suggestions }));
    always.adapter.answerApproval("req-1", { optionId: "allowAlways" });
    expect(always.proc().responses().at(-1)?.response).toEqual({
      behavior: "allow", updatedInput: { command: "npm test", description: "Run tests" }, updatedPermissions: suggestions, toolUseID: "toolu_1"
    });
    expect(decisions(always.events)[0]).toMatchObject({ decision: "allowAlways", scope: "session" });

    // Answering twice is a no-op.
    always.adapter.answerApproval("req-1", { optionId: "deny" });
    expect(always.proc().responses()).toHaveLength(1);
  });

  it("No denies with the standard message; feedback denies with the typed text and does NOT interrupt", async () => {
    const no = await opened(bash());
    no.adapter.answerApproval("req-1", { optionId: "deny" });
    expect(no.proc().responses().at(-1)?.response).toEqual({ behavior: "deny", message: "The user declined this action.", toolUseID: "toolu_1" });

    const told = await opened(bash());
    told.adapter.answerApproval("req-1", { optionId: "denyWithFeedback", feedback: "  use pnpm test instead  " });
    const reply = told.proc().responses().at(-1)?.response as Json;
    expect(reply).toEqual({ behavior: "deny", message: "use pnpm test instead", toolUseID: "toolu_1" });
    expect(reply).not.toHaveProperty("interrupt");
    await tick();
    expect(told.proc().requests("interrupt")).toEqual([]);
    expect(decisions(told.events)[0]).toMatchObject({ decision: "denyWithFeedback", with_feedback: true, scope: "none" });
    expect(JSON.stringify(decisions(told.events))).not.toContain("pnpm"); // the feedback text is not recorded

    const empty = await opened(bash());
    empty.adapter.answerApproval("req-1", { optionId: "denyWithFeedback", feedback: "   " });
    expect(empty.proc().responses().at(-1)?.response).toEqual({ behavior: "deny", message: "The user declined this action.", toolUseID: "toolu_1" });
    expect(decisions(empty.events)[0]).not.toHaveProperty("with_feedback");
  });

  it("AskUserQuestion becomes a question card; answers go back as updatedInput.answers keyed by question text", async () => {
    const input = {
      questions: [
        { question: "Which database?", header: "Database", options: [{ label: "SQLite", description: "file" }, { label: "Postgres", description: "server" }], multiSelect: false },
        { question: "Which extras?", header: "Extras", options: [{ label: "Auth", description: "" }, { label: "Cache", description: "" }], multiSelect: true }
      ]
    };
    const { adapter, proc, events } = await opened({ subtype: "can_use_tool", tool_name: "AskUserQuestion", input, tool_use_id: "q1" });
    const [card] = cards(events);
    expect(card.kind).toBe("question");
    expect(card.questions?.map((q) => [q.id, q.question, q.multiSelect, q.options?.map((o) => o.label)])).toEqual([
      ["0", "Which database?", false, ["SQLite", "Postgres"]],
      ["1", "Which extras?", true, ["Auth", "Cache"]]
    ]);
    expect(card.options.map((o) => o.id)).toEqual(["submit", "deny"]);
    adapter.answerApproval("req-1", { optionId: "submit", answers: { "0": ["SQLite"], "1": ["Auth", "Cache"] } });
    expect(proc().responses().at(-1)?.response).toEqual({
      behavior: "allow",
      updatedInput: { ...input, answers: { "Which database?": "SQLite", "Which extras?": "Auth, Cache" } },
      toolUseID: "q1"
    });
    expect(decisions(events)[0]).toMatchObject({ decision: "submit", answered_questions: { "Which database?": ["SQLite"], "Which extras?": ["Auth", "Cache"] } });
  });

  it("ExitPlanMode shows the plan with three choices; approving also switches the mode", async () => {
    const plan = "## Plan\n1. Add the endpoint\n2. Test it";
    for (const [optionId, mode] of [["planAcceptEdits", "acceptEdits"], ["planManual", "default"]] as const) {
      const { adapter, proc, events, ui } = await opened({ subtype: "can_use_tool", tool_name: "ExitPlanMode", input: { plan }, tool_use_id: "p1" });
      const [card] = cards(events);
      expect(card).toMatchObject({ kind: "plan", plan, feedback: { optionIds: ["planKeep"] } });
      expect(card.options.map((o) => [o.id, o.label])).toEqual([
        ["planAcceptEdits", "Yes, and edit automatically"],
        ["planManual", "Yes, and approve edits manually"],
        ["planKeep", "No, keep planning"]
      ]);
      adapter.answerApproval("req-1", { optionId });
      expect(proc().responses().at(-1)?.response).toEqual({
        behavior: "allow", updatedInput: { plan }, updatedPermissions: [{ type: "setMode", mode, destination: "session" }], toolUseID: "p1"
      });
      await tick();
      expect(proc().requests("set_permission_mode")).toEqual([{ subtype: "set_permission_mode", mode }]);
      expect(ui.at(-1)).toEqual({ kind: "mode", mode });
      expect(decisions(events)[0]).toMatchObject({ decision: optionId, scope: "once", request_kind: "plan" });
    }
  });

  it("No, keep planning denies with the optional feedback and switches nothing", async () => {
    const withText = await opened({ subtype: "can_use_tool", tool_name: "ExitPlanMode", input: { plan: "p" }, tool_use_id: "p1" });
    withText.adapter.answerApproval("req-1", { optionId: "planKeep", feedback: "also add pagination" });
    expect(withText.proc().responses().at(-1)?.response).toEqual({ behavior: "deny", message: "also add pagination", toolUseID: "p1" });
    await tick();
    expect(withText.proc().requests("set_permission_mode")).toEqual([]);

    const plain = await opened({ subtype: "can_use_tool", tool_name: "ExitPlanMode", input: { plan: "p" }, tool_use_id: "p1" });
    plain.adapter.answerApproval("req-1", { optionId: "planKeep" });
    expect((plain.proc().responses().at(-1)?.response as Json).behavior).toBe("deny");
  });

  it("answers CLI control requests it does not implement with an error so Claude never hangs", async () => {
    const { proc, events } = await opened({ subtype: "hook_callback", callback_id: "cb1", input: {} });
    expect(proc().responses()).toEqual([{ subtype: "error", request_id: "req-1", error: expect.stringContaining("hook_callback") }]);
    expect(cards(events)).toEqual([]);
  });

  it("control_cancel_request closes the card as resolved", async () => {
    const { proc, events } = await opened(bash());
    proc().line({ type: "control_cancel_request", request_id: "req-1" });
    await tick();
    expect(decisions(events).map((d) => d.decision)).toEqual(["resolved"]);
  });

  it("process death with open cards: abandoned decisions and a fatal error", async () => {
    const { adapter, proc, events } = await opened(bash());
    proc().ask("req-2", bash({ tool_use_id: "toolu_2" }));
    await tick();
    proc().finish(1);
    expect(decisions(events).map((d) => [d.request_id, d.decision])).toEqual([["req-1", "abandoned"], ["req-2", "abandoned"]]);
    expect(events.filter((e) => e.type === "error").map((e) => e.payload.message)).toEqual(["Claude exited with code 1"]);
    adapter.answerApproval("req-1", { optionId: "allow" }); // stale: nothing written
    expect(proc().responses()).toEqual([]);
  });

  it("a clean exit while a turn runs completes the turn; an exit between turns reports nothing", async () => {
    const running = claudeHarness();
    await running.adapter.sendPrompt("x");
    running.proc().finish(0);
    expect(running.events.filter((e) => e.type === "turn_completed")).toHaveLength(1);

    const idle = claudeHarness();
    await idle.adapter.sendPrompt("x");
    idle.proc().result();
    await tick();
    idle.proc().finish(1);
    expect(idle.events.some((e) => e.type === "error")).toBe(false);
    // The next prompt respawns with --resume.
    await idle.adapter.sendPrompt("y");
    expect(idle.calls).toHaveLength(2);
    expect(idle.calls[1].args).toContain(`--resume=${idle.adapter.resumeState().sessionId}`);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Round 2 behaviour
// ---------------------------------------------------------------------------------------------------------------

describe("Codex Stop before the turn exists and once per turn", () => {
  it("interrupt during thread/start is remembered and sent once the turn id is known", async () => {
    let startThread: () => void = () => undefined;
    const { adapter, proc, events } = codexHarness((p) => p.responders.set("thread/start", () => {
      startThread = () => p.send({ id: p.calls("thread/start")[0].id, result: { thread: { id: "thread-1" }, model: "m" } });
      return undefined;
    }));
    const sending = adapter.sendPrompt("go");
    await flush();
    await adapter.interrupt(); // starting: no thread, no turn yet
    expect(proc().calls("turn/interrupt")).toEqual([]);
    startThread();
    await sending;
    await flush();
    expect(proc().calls("turn/interrupt").map((m) => m.params)).toEqual([{ threadId: "thread-1", turnId: "turn-1" }]);
    proc().send(turnCompleted("interrupted"));
    await flush();
    expect(events.find((e) => e.type === "turn_completed")?.payload.interrupted).toBe(true);
  });

  it("a failed start clears a pending Stop so the next prompt is not interrupted", async () => {
    let fail = true;
    const { adapter, proc } = codexHarness((p) => p.responders.set("thread/start", () => (fail ? { error: { code: 1, message: "nope" } } : { result: { thread: { id: "thread-1" } } })));
    const sending = adapter.sendPrompt("go").catch(() => undefined);
    await adapter.interrupt();
    await sending;
    fail = false;
    await adapter.sendPrompt("again");
    await flush();
    expect(proc().calls("turn/interrupt")).toEqual([]);
  });

  it("sends turn/interrupt at most once per turn, and again for the next turn", async () => {
    const { adapter, proc } = codexHarness((p) => {
      let n = 0;
      p.responders.set("turn/start", () => ({ result: { turn: { id: `turn-${++n}` } } }));
    });
    await adapter.sendPrompt("one");
    await flush();
    await adapter.interrupt();
    await adapter.interrupt();
    await adapter.interrupt();
    expect(proc().calls("turn/interrupt")).toHaveLength(1);
    proc().send(turnCompleted("interrupted", "turn-1"));
    await flush();
    await adapter.sendPrompt("two");
    await flush();
    await adapter.interrupt();
    await adapter.interrupt();
    expect(proc().calls("turn/interrupt").map((m) => (m.params as Json).turnId)).toEqual(["turn-1", "turn-2"]);
  });
});

/** A process whose stdin is an EventEmitter (like a real pipe) and whose stderr can be written to. */
function emitterProc<T extends { stdin: { write(data: string): boolean; end(): void } }>(proc: T): T {
  const emitter = new EventEmitter();
  const stdin = Object.assign(emitter, { write: proc.stdin.write.bind(proc.stdin), end: proc.stdin.end.bind(proc.stdin) });
  Object.defineProperty(proc, "stdin", { value: stdin });
  return proc;
}

describe("agent exit messages keep stderr out of the event payload; stdin errors are ignored", () => {
  it("Codex: message is exactly 'Codex exited with code N'; the stderr tail (~2KB) goes to event.detail", async () => {
    const { adapter, proc, events } = codexHarness();
    await adapter.sendPrompt("hi");
    await flush();
    proc().stderr.write(`${"x".repeat(5_000)}\nError: model overloaded END`);
    await flush();
    proc().finish(1);
    const error = events.find((e) => e.type === "error")!;
    expect(error.payload.message).toBe("Codex exited with code 1");
    expect(error.detail?.endsWith("Error: model overloaded END")).toBe(true);
    expect(error.detail!.length).toBeLessThanOrEqual(2048);
    expect(JSON.stringify(error.payload)).not.toContain("overloaded");
  });

  it("Codex: no stderr means no detail", async () => {
    const { adapter, proc, events } = codexHarness();
    await adapter.sendPrompt("hi");
    await flush();
    proc().finish(2);
    const error = events.find((e) => e.type === "error")!;
    expect(error.payload.message).toBe("Codex exited with code 2");
    expect(error).not.toHaveProperty("detail");
  });

  it("Claude: message is exactly 'Claude exited with code N'; stderr goes to event.detail", async () => {
    const { adapter, proc, events } = claudeHarness();
    await adapter.sendPrompt("hi");
    proc().stderr.write("Error: invalid API key\n");
    await tick();
    proc().finish(1);
    const errors = events.filter((e) => e.type === "error");
    expect(errors.map((e) => [e.payload.message, e.detail])).toEqual([["Claude exited with code 1", "Error: invalid API key"]]);
  });

  it("an EPIPE on stdin (process already gone) does not throw for Codex or Claude", async () => {
    const codexProc = emitterProc(new AppServerProcess());
    const codex = new CodexAdapter("/w", () => codexProc);
    await codex.connect();
    expect(() => (codexProc.stdin as unknown as EventEmitter).emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))).not.toThrow();

    const claudeProc = emitterProc(new ClaudeProc());
    const claude = new ClaudeAdapter("/w", () => claudeProc);
    await claude.sendPrompt("hi");
    expect(() => (claudeProc.stdin as unknown as EventEmitter).emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))).not.toThrow();
  });
});

describe("Claude round-2 details", () => {
  it("every can_use_tool reply carries toolUseID (omitted when Claude sent none)", async () => {
    const h = claudeHarness();
    await h.adapter.sendPrompt("go");
    h.proc().ask("r1", { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" }, tool_use_id: "toolu_9" });
    h.proc().ask("r2", { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pwd" } });
    await tick();
    h.adapter.answerApproval("r1", { optionId: "allow" });
    h.adapter.answerApproval("r2", { optionId: "deny" });
    const [first, second] = h.proc().responses();
    expect((first.response as Json).toolUseID).toBe("toolu_9");
    expect(second.response as Json).not.toHaveProperty("toolUseID");
  });

  it("turn_completed records the permission mode the turn ran in", async () => {
    const { adapter, proc, events } = claudeHarness();
    await adapter.sendPrompt("one");
    proc().result();
    await tick();
    proc().line({ type: "system", subtype: "init", permissionMode: "plan" });
    await adapter.sendPrompt("two");
    proc().result();
    await tick();
    expect(events.filter((e) => e.type === "turn_completed").map((e) => e.payload.permission_mode)).toEqual([null, "plan"]);
  });

  it("during a bypass restart, mode reports from the old process are ignored", async () => {
    const { adapter, calls, procs, ui } = claudeHarness(undefined, (p) => p.controls.set("set_permission_mode", (r) => (r.mode === "bypassPermissions" ? { error: "not launched with bypass" } : { response: {} })));
    await adapter.sendPrompt("hi");
    procs[0].line({ type: "system", subtype: "init", permissionMode: "default" });
    procs[0].result();
    await tick();
    await adapter.setPermissionMode("bypassPermissions");
    procs[0].line({ type: "system", subtype: "status", permissionMode: "default" }); // the old process still reports default
    await tick();
    expect(ui.at(-1)).toEqual({ kind: "mode", mode: "bypassPermissions" });
    await adapter.sendPrompt("go");
    expect(calls[1].args).toContain("--permission-mode=bypassPermissions");
    procs[1].line({ type: "system", subtype: "init", permissionMode: "bypassPermissions" });
    await tick();
    expect(ui.filter((u) => u.kind === "mode").map((u) => (u as { mode: string }).mode)).toEqual(["default", "bypassPermissions"]);
  });

  it("a refused switch keeps prompt_submitted on the mode Claude is really in", async () => {
    const { adapter, proc, events } = claudeHarness(undefined, (p) => p.controls.set("set_permission_mode", () => ({ error: "nope" })));
    await adapter.sendPrompt("one");
    proc().line({ type: "system", subtype: "init", permissionMode: "acceptEdits" });
    proc().result();
    await tick();
    await expect(adapter.setPermissionMode("plan")).rejects.toThrow();
    await adapter.sendPrompt("two");
    expect(events.filter((e) => e.type === "prompt_submitted").map((e) => e.payload.permission_mode)).toEqual([null, "acceptEdits"]);
  });
});

describe("Codex Stop in the window between the turn/start response and turn/started (real Codex 0.164 behaviour)", () => {
  // Regression test for a bug found in testing round 2 (real Codex E2E).
  // Real Codex answers turn/start with the turn id ~200ms before the turn is active; a turn/interrupt in that
  // window gets {"code":-32600,"message":"no active turn to interrupt"} (seen in codex-run-r2 transcript).
  it("a Stop refused with 'no active turn' is still delivered once Codex reports turn/started", async () => {
    let active = false;
    const { adapter, proc } = codexHarness((p) => {
      p.responders.set("turn/start", () => ({ result: { turn: { id: "turn-1", status: "inProgress" } } }));
      p.responders.set("turn/interrupt", () => (active ? { result: {} } : { error: { code: -32600, message: "no active turn to interrupt" } }));
    });
    const sending = adapter.sendPrompt("go");
    await adapter.interrupt(); // Stop pressed in the same tick as the prompt
    await sending;
    await flush();
    expect(proc().calls("turn/interrupt")).toHaveLength(1); // refused: the turn is not active yet
    active = true;
    proc().send({ method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } } });
    await flush();
    const accepted = proc().calls("turn/interrupt").length;
    expect(accepted).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Round 3 behaviour
// ---------------------------------------------------------------------------------------------------------------

describe("Codex interrupt retry and de-duplication (round 3)", () => {
  const started = { method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } } };

  it("a refusal after turn/started is retried once right away; a later Stop tries again", async () => {
    const { adapter, proc } = codexHarness((p) => p.responders.set("turn/interrupt", () => ({ error: { code: -32600, message: "no active turn to interrupt" } })));
    await adapter.sendPrompt("go");
    await flush();
    proc().send(started);
    await flush();
    await adapter.interrupt();
    await flush();
    expect(proc().calls("turn/interrupt")).toHaveLength(2); // the Stop + one immediate retry
    await adapter.interrupt(); // the developer presses Stop again: the refused mark was cleared
    await flush();
    expect(proc().calls("turn/interrupt")).toHaveLength(3);
    const count = proc().calls("turn/interrupt").length;
    await flush();
    expect(proc().calls("turn/interrupt")).toHaveLength(count); // no retry loop
  });

  it("concurrent Stops send one turn/interrupt while Codex has not answered yet", async () => {
    let answer: () => void = () => undefined;
    const { adapter, proc } = codexHarness((p) => p.responders.set("turn/interrupt", () => {
      answer = () => p.send({ id: p.calls("turn/interrupt")[0].id, result: {} });
      return undefined;
    }));
    await adapter.sendPrompt("go");
    await flush();
    proc().send(started);
    await flush();
    const stops = [adapter.interrupt(), adapter.interrupt(), adapter.interrupt()];
    await flush();
    expect(proc().calls("turn/interrupt")).toHaveLength(1);
    answer();
    await Promise.all(stops);
    await adapter.interrupt(); // accepted: no more requests for this turn
    expect(proc().calls("turn/interrupt")).toHaveLength(1);
  });

  it("a refusal that arrives after turn/started already came is retried immediately", async () => {
    let refuse: () => void = () => undefined;
    let calls = 0;
    const { adapter, proc, events } = codexHarness((p) => p.responders.set("turn/interrupt", () => {
      calls++;
      if (calls === 1) {
        refuse = () => p.send({ id: p.calls("turn/interrupt")[0].id, error: { code: -32600, message: "no active turn to interrupt" } });
        return undefined;
      }
      return { result: {} };
    }));
    await adapter.sendPrompt("go");
    await flush();
    const stopping = adapter.interrupt(); // turn id known from turn/start; Codex will refuse it
    await flush();
    expect(proc().calls("turn/interrupt")).toHaveLength(1);
    proc().send(started); // turn/started overtakes the refusal
    await flush();
    refuse();
    await stopping;
    await flush();
    expect(proc().calls("turn/interrupt")).toHaveLength(2);
    proc().send(turnCompleted("interrupted"));
    await flush();
    expect(events.find((e) => e.type === "turn_completed")?.payload.interrupted).toBe(true);
  });
});

describe("Claude interrupt_reason (round 3)", () => {
  async function interruptedTurn(reasons: Array<"steer" | undefined>) {
    const { adapter, proc, events } = claudeHarness();
    await adapter.sendPrompt("go");
    for (const reason of reasons) await adapter.interrupt(reason ? { reason } : undefined);
    proc().result({ is_error: true, subtype: "error_during_execution" });
    await tick();
    return { adapter, proc, events, done: events.filter((e) => e.type === "turn_completed").at(-1)!.payload };
  }

  it("interrupt({reason: 'steer'}) -> turn_completed interrupted with interrupt_reason 'steer'", async () => {
    const { done } = await interruptedTurn(["steer"]);
    expect(done).toMatchObject({ interrupted: true, interrupt_reason: "steer" });
  });

  it("a plain Stop has no interrupt_reason", async () => {
    const { done } = await interruptedTurn([undefined]);
    expect(done.interrupted).toBe(true);
    expect(done).not.toHaveProperty("interrupt_reason");
  });

  it("a Stop after a steer (or a steer after a Stop) makes it a real interruption", async () => {
    expect((await interruptedTurn(["steer", undefined])).done).not.toHaveProperty("interrupt_reason");
    expect((await interruptedTurn([undefined, "steer"])).done).not.toHaveProperty("interrupt_reason");
    expect((await interruptedTurn(["steer", "steer"])).done).toMatchObject({ interrupt_reason: "steer" });
  });

  it("the reason does not leak into the next turn", async () => {
    const { adapter, proc, events } = await interruptedTurn(["steer"]);
    await adapter.sendPrompt("next");
    await adapter.interrupt();
    proc().result({ is_error: true });
    await tick();
    const last = events.filter((e) => e.type === "turn_completed").at(-1)!.payload;
    expect(last.interrupted).toBe(true);
    expect(last).not.toHaveProperty("interrupt_reason");
  });

  it("Codex never reports interrupt_reason", async () => {
    const { adapter, proc, events } = codexHarness();
    await adapter.sendPrompt("go");
    await flush();
    await (adapter.interrupt as (o?: { reason?: "steer" }) => Promise<void>)({ reason: "steer" });
    proc().send(turnCompleted("interrupted"));
    await flush();
    expect(events.find((e) => e.type === "turn_completed")!.payload).not.toHaveProperty("interrupt_reason");
  });
});
