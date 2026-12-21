import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { CodexAdapter, ClaudeAdapter, GeminiAdapter, AgentRegistry, eventText, type AgentEvent } from "../src/agents";
import { AppServerProcess, appSpawn, flush } from "./fakes";
import { PromptIQCapture } from "../src/capture";
import type { SessionEvent } from "../src/types";

class FakeProcess {
  constructor(private readonly command = "ls", private readonly exitCode = 0) {}

  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = {
    write: (_data: string): boolean => {
      this.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thread-1" }) + "\n");
      this.stdout.write(JSON.stringify({ type: "turn.started" }) + "\n");
      this.stdout.write(JSON.stringify({
        type: "item.started",
        item: { type: "command_execution", command: this.command, status: "in_progress" }
      }) + "\n");
      this.stdout.write(JSON.stringify({
        type: "item.completed",
        item: { type: "command_execution", command: this.command, aggregated_output: "ok", exit_code: this.exitCode }
      }) + "\n");
      this.stdout.write(JSON.stringify({
        type: "item.completed",
        item: { type: "file_change", changes: [{ path: "email_validator.py" }] }
      }) + "\n");
      this.stdout.write(JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "done" }
      }) + "\n");
      this.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\n");
      return true;
    },
    end: () => undefined
  };
  once(): this {
    return this;
  }
  kill(): void {
    this.stdout.end();
  }
}

/** A process that emits nothing until told, and records close listeners. */
class SpyProcess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = { write: (_data: string): boolean => true, end: () => undefined };
  private readonly listeners: Record<string, (...args: unknown[]) => void> = {};
  once(event: string, listener: (...args: unknown[]) => void): this {
    this.listeners[event] = listener;
    return this;
  }
  kill(): void {
    this.stdout.end();
  }
  finish(code: number): void {
    this.listeners.close?.(code);
  }
}

class ClosingProcess extends FakeProcess {
  private closeListener?: (...args: unknown[]) => void;
  once(event: string, listener?: (...args: unknown[]) => void): this {
    if (event === "close") this.closeListener = listener;
    return this;
  }
  close(code: number): void {
    this.closeListener?.(code);
  }
}

describe("agent adapters", () => {
  it("shows the inner API message for Codex errors", () => {
    const event = {
      id: "e", sessionId: "s", provider: "codex" as const, type: "error" as const, timestamp: "",
      payload: { native_event: { type: "error", message: "{\"type\":\"error\",\"status\":400,\"error\":{\"type\":\"invalid_request_error\",\"message\":\"The 'gpt-5.5' model is not supported\"}}" } }
    };
    expect(eventText(event)).toBe("error: The 'gpt-5.5' model is not supported");
  });

  it("surfaces a missing Codex binary instead of dropping the error", async () => {
    const proc = new AppServerProcess();
    const adapter = new CodexAdapter("/tmp", () => proc, "codex");
    const events: Array<{ type: string; message: unknown }> = [];
    adapter.onEvent((event) => events.push({ type: event.type, message: event.payload.message }));

    const sending = adapter.sendPrompt("hello").catch(() => undefined);
    proc.fail(Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" }));
    await sending;

    expect(events).toEqual([{ type: "error", message: 'Could not find "codex". Install it (for Codex: the Codex CLI or OpenAI\'s ChatGPT extension) or set "promptyq.codexPath" to its absolute path.' }]);
  });

  it("emits an error on an unexpected app-server exit and respawns on the next prompt", async () => {
    const { calls, procs, spawn } = appSpawn();
    const adapter = new CodexAdapter("/tmp", spawn);
    const types: string[] = [];
    adapter.onEvent((event) => types.push(`${event.type}:${event.payload.message ?? ""}`));

    await adapter.sendPrompt("first");
    procs[0].send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });
    await flush();
    procs[0].finish(0);
    await flush();
    expect(types.some((t) => t === "error:Codex exited with code 0")).toBe(true);

    await adapter.sendPrompt("second");
    expect(calls).toHaveLength(2); // the dead process was respawned
    // The thread id was kept, so the second process resumes instead of starting over.
    const resume = procs[1].sent.find((m) => m.method === "thread/resume");
    expect(resume?.params).toEqual({ threadId: "thread-1" });
    expect(types.filter((t) => t.startsWith("prompt_submitted"))).toHaveLength(2);
    expect(types).not.toContain("session_ended");

    await adapter.disconnect();
    expect(types).not.toContain("session_ended"); // chats never end; they can be resumed any time
  });

  it("runs one app-server process: initialize, then thread/start without policy overrides, then turn/start", async () => {
    const { calls, procs, spawn } = appSpawn();
    const adapter = new CodexAdapter("/work/proj", spawn, "codex", "gpt-x", "9.9.9");
    await adapter.connect();
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(["app-server"]);
    const proc = procs[0];
    expect(proc.sent[0]).toEqual({
      id: 1,
      method: "initialize",
      params: {
        clientInfo: { name: "promptyq", title: "PromptyQ", version: "9.9.9" },
        capabilities: { experimentalApi: true, requestAttestation: false }
      }
    });
    expect(proc.sent[1]).toEqual({ method: "initialized" });

    await adapter.sendPrompt("hi");
    const start = proc.sent.find((m) => m.method === "thread/start")!;
    // PromptyQ adds no approval policy or sandbox of its own: Codex decides from its own config.
    expect(start.params).toEqual({ cwd: "/work/proj", model: "gpt-x" });
    const turn = proc.sent.find((m) => m.method === "turn/start")!;
    expect(turn.params).toEqual({ threadId: "thread-1", input: [{ type: "text", text: "hi", text_elements: [] }] });
  });

  it("sends model in thread/start only when promptyq.codexModel is set", async () => {
    const { procs, spawn } = appSpawn();
    await new CodexAdapter("/w", spawn).sendPrompt("hi");
    expect(procs[0].calls("thread/start")[0].params).toEqual({ cwd: "/w" });
  });

  it("resumes the stored thread id and sends only turn/start for later prompts", async () => {
    const { procs, spawn } = appSpawn();
    const adapter = new CodexAdapter("/w", spawn, "codex", undefined, "", { sessionId: "thread-9" });
    const events: string[] = [];
    adapter.onEvent((event) => events.push(event.type));

    await adapter.sendPrompt("again");
    const methods = procs[0].sent.map((m) => m.method);
    // Plan limits are read once after initialize (and again after each turn).
    expect(methods).toEqual(["initialize", "initialized", "account/rateLimits/read", "thread/resume", "turn/start"]);
    expect(procs[0].calls("thread/resume")[0].params).toEqual({ threadId: "thread-9" });
    expect(adapter.resumeState()).toEqual({ sessionId: "thread-9" });
    expect(events).toEqual(["session_started", "prompt_submitted"]);

    procs[0].send({ method: "turn/completed", params: { threadId: "thread-9", turn: { id: "turn-1", status: "completed" } } });
    await flush();
    await adapter.sendPrompt("next");
    expect(procs[0].sent.map((m) => m.method)).toEqual([
      "initialize", "initialized", "account/rateLimits/read", "thread/resume", "turn/start", "account/rateLimits/read", "turn/start"
    ]);
    expect(procs[0].calls("turn/start")[1].params.threadId).toBe("thread-9");
  });

  it("sends images as localImage inputs and lists non-image files in the text", async () => {
    const { procs, spawn } = appSpawn();
    const adapter = new CodexAdapter("/w", spawn);
    await adapter.sendPrompt("look", [
      { path: "/abs/shots/a.png", name: "a.png", kind: "image", size: 10 },
      { path: "/abs/odd,dir/c.png", name: "c.png", kind: "image", size: 30 },
      { path: "/abs/docs/spec.md", name: "spec.md", kind: "file", size: 40 }
    ]);
    const turn = procs[0].calls("turn/start")[0];
    expect(turn.params.input).toEqual([
      { type: "text", text: "look\n\nAttached files:\n- /abs/docs/spec.md", text_elements: [] },
      { type: "localImage", path: "/abs/shots/a.png" },
      { type: "localImage", path: "/abs/odd,dir/c.png" }
    ]);
  });

  it("normalizes app-server notifications into the same PromptyQ events as before", async () => {
    const proc = new AppServerProcess();
    const adapter = new CodexAdapter("/tmp", () => proc);
    const events: AgentEvent[] = [];
    adapter.onEvent((event) => events.push(event));

    await adapter.sendPrompt("inspect files");
    proc.send({ method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } } });
    proc.send({ method: "item/started", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "commandExecution", id: "i1", command: "pytest -q", status: "inProgress" } } });
    proc.send({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "commandExecution", id: "i1", command: "pytest -q", aggregatedOutput: "ok", exitCode: 0, status: "completed" } } });
    proc.send({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "fileChange", id: "i2", changes: [{ path: "a.py", kind: { type: "update", move_path: null }, diff: "@@" }], status: "completed" } } });
    proc.send({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "agentMessage", id: "i3", text: "done" } } });
    proc.send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });
    await flush();

    const types = events.map((event) => event.type);
    expect(types).toEqual([
      "session_started", "prompt_submitted", "turn_started",
      "command_started", "tool_started", "command_completed", "tool_completed", "test_run",
      "file_changed", "response_received", "turn_completed"
    ]);
    const command = events.find((event) => event.type === "command_completed")!;
    expect(command.payload.item).toMatchObject({ type: "commandExecution", exitCode: 0, exit_code: 0 });
    const file = events.find((event) => event.type === "file_changed")!;
    expect(file.payload.item).toMatchObject({ changes: [{ path: "a.py", kind: "update", kind_detail: { type: "update", move_path: null } }] });
    // The model comes from the thread/start response and rides on every event.
    expect(events.every((event) => event.payload.model === "gpt-test")).toBe(true);
  });

  it("emits error then turn_completed for a failed turn", async () => {
    const proc = new AppServerProcess();
    const adapter = new CodexAdapter("/tmp", () => proc);
    const types: string[] = [];
    adapter.onEvent((event) => types.push(`${event.type}:${event.payload.message ?? ""}`));

    await adapter.sendPrompt("go");
    proc.send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "failed", error: { message: "blew up" } } } });
    await flush();

    expect(types).toContain("error:blew up");
    expect(types.indexOf("error:blew up")).toBeLessThan(types.indexOf("turn_completed:"));
  });

  it.each([
    "pytest -q",
    "python -m pytest",
    "npm test",
    "npm run test",
    "yarn test",
    "pnpm test",
    "cargo test",
    "go test ./...",
    "mvn test",
    "gradle test"
  ])("normalizes %s as a test run", async (command) => {
    const proc = new AppServerProcess();
    const adapter = new CodexAdapter("/tmp", () => proc);
    const testRuns: SessionEvent[] = [];
    adapter.onEvent((event) => {
      if (event.type === "test_run") {
        testRuns.push(event as unknown as SessionEvent);
      }
    });

    await adapter.sendPrompt("run tests");
    proc.send({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "commandExecution", id: "i1", command, exitCode: 0, status: "completed" } } });
    await flush();

    expect(testRuns).toHaveLength(1);
    expect(testRuns[0].payload.command).toBe(command);
    expect(testRuns[0].payload.exit_code).toBe(0);
  });

  it("normalizes failed test runs and preserves the raw command event", async () => {
    const proc = new AppServerProcess();
    const adapter = new CodexAdapter("/tmp", () => proc);
    const types: string[] = [];
    adapter.onEvent((event) => types.push(event.type));

    await adapter.sendPrompt("run tests");
    proc.send({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "commandExecution", id: "i1", command: "pytest -q", exitCode: 1, status: "completed" } } });
    await flush();

    expect(types).toContain("command_completed");
    expect(types).toContain("test_run");
  });

  it("does not classify non-test commands", async () => {
    const proc = new AppServerProcess();
    const adapter = new CodexAdapter("/tmp", () => proc);
    const types: string[] = [];
    adapter.onEvent((event) => types.push(event.type));

    await adapter.sendPrompt("run command");
    proc.send({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "commandExecution", id: "i1", command: "python -m my_script", exitCode: 0, status: "completed" } } });
    await flush();

    expect(types).toContain("command_completed");
    expect(types).not.toContain("test_run");
  });

  it("routes normalized provider events into the existing capture sink", async () => {
    const stored: SessionEvent[] = [];
    const capture = new PromptIQCapture({ enqueue: async (event) => stored.push(event) }, { sessionId: "unused", userId: "u1" }, false);
    const adapter = new ClaudeAdapter("/tmp", () => new FakeProcess());
    adapter.onEvent((event) => void capture.onAgentEvent(event));

    await adapter.connect();
    await new Promise((resolve) => setImmediate(resolve));

    expect(stored[0].event_type).toBe("session_started");
    expect(stored[0].payload.provider).toBe("claude");
    expect(stored[0].session_id).toBeTruthy();

    const promptCapture = new PromptIQCapture({ enqueue: async (event) => stored.push(event) }, { sessionId: "unused", userId: "u1" }, false);
    adapter.onEvent((event) => void promptCapture.onAgentEvent(event));
    await adapter.sendPrompt("hello");
    const prompt = stored.find((event) => event.event_type === "prompt_submitted");
    expect(prompt?.turn_index).toBe(1);
  });

  it("creates both supported providers through the registry", () => {
    const registry = new AgentRegistry("/tmp");
    expect(registry.create("codex").provider).toBe("codex");
    expect(registry.create("claude").provider).toBe("claude");
    expect(registry.create("gemini").provider).toBe("gemini");
  });

  it("resumes Codex, Claude and Gemini conversations with their native ids", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const procs: SpyProcess[] = [];
    const spawnSpy = (command: string, args: string[]) => {
      calls.push({ command, args });
      const proc = new SpyProcess();
      procs.push(proc);
      return proc;
    };

    const { procs: codexProcs, spawn: codexSpawn } = appSpawn();
    const codex = new CodexAdapter("/tmp", codexSpawn, "codex", undefined, "", { sessionId: "thread-9" });
    const codexTypes: string[] = [];
    codex.onEvent((e) => codexTypes.push(`${e.type}:${e.sessionId}`));
    await codex.sendPrompt("continue the feature");
    expect(codexProcs[0].calls("thread/resume")[0].params).toEqual({ threadId: "thread-9" });
    expect(codexTypes).toContain("prompt_submitted:thread-9");
    expect(codex.resumeState()).toEqual({ sessionId: "thread-9" });

    const claude = new ClaudeAdapter("/tmp", spawnSpy);
    const claudeId = claude.resumeState().sessionId;
    await claude.sendPrompt("first");
    procs[0].finish(0);
    await claude.sendPrompt("second");
    const stream = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--permission-prompt-tool=stdio"];
    expect(calls[0].args).toEqual([...stream, "--include-partial-messages", `--session-id=${claudeId}`]);
    expect(calls[1].args).toEqual([...stream, `--resume=${claudeId}`, "--include-partial-messages"]);
    const reopened = new ClaudeAdapter("/tmp", spawnSpy, "claude", { sessionId: claudeId });
    procs[1].finish(0);
    await reopened.sendPrompt("next day");
    expect(calls[2].args).toContain(`--resume=${claudeId}`);
    expect(calls[2].args.some((a) => a.startsWith("--session-id"))).toBe(false);

    const gemini = new GeminiAdapter("/tmp", spawnSpy);
    const geminiIds: string[] = [];
    gemini.onEvent((e) => geminiIds.push(e.sessionId));
    await gemini.sendPrompt("hello");
    procs[3].stdout.write(JSON.stringify({ type: "init", session_id: "gem-native-1", model: "gemini-2.5-pro" }) + "\n");
    await new Promise((resolve) => setImmediate(resolve));
    procs[3].finish(0);
    const state = gemini.resumeState()!;
    expect(state.nativeSessionId).toBe("gem-native-1");
    expect(new Set(geminiIds).size).toBe(1); // one stable PromptIQ chat id, before and after init
    const geminiAgain = new GeminiAdapter("/tmp", spawnSpy, "gemini", state);
    await geminiAgain.sendPrompt("continue");
    expect(calls[4].args.slice(-2)).toEqual(["--resume", "gem-native-1"]);
  });

  it("parses Claude Code stream-json: answers, bash commands, tests and completion", async () => {
    const proc = new SpyProcess();
    const claude = new ClaudeAdapter("/tmp", () => proc);
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    claude.onEvent((e) => events.push({ type: e.type, payload: e.payload }));
    await claude.sendPrompt("run the tests");
    const lines = [
      { type: "system", subtype: "init", session_id: claude.resumeState().sessionId, model: "claude-sonnet" },
      { type: "assistant", message: { content: [{ type: "text", text: "Running tests." }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "pytest -q" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false, content: "3 passed" }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Edit", input: { file_path: "src/app.py" } }] } },
      { type: "assistant", message: { content: [{ type: "text", text: "All 3 tests pass." }] } },
      { type: "result", subtype: "success", result: "All 3 tests pass.", total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } }
    ];
    for (const line of lines) proc.stdout.write(JSON.stringify(line) + "\n");
    await new Promise((resolve) => setImmediate(resolve));
    proc.finish(0);

    const types = events.map((e) => e.type);
    expect(types.filter((t) => t === "response_received")).toHaveLength(2); // result text isn't repeated
    expect(events.find((e) => e.type === "command_completed")?.payload).toMatchObject({ command: "pytest -q", exit_code: 0 });
    expect(events.find((e) => e.type === "test_run")?.payload).toMatchObject({ command: "pytest -q", exit_code: 0 });
    expect(events.find((e) => e.type === "file_changed")?.payload).toMatchObject({ item: { changes: [{ path: "src/app.py" }] } });
    expect(types.filter((t) => t === "turn_completed")).toHaveLength(1);
    expect(events[events.length - 1].payload.model).toBe("claude-sonnet");
  });

  it("normalizes Gemini stream-json events and reports malformed events", async () => {
    const process = new FakeProcess();
    const adapter = new GeminiAdapter("/tmp", () => process);
    const events: string[] = [];
    adapter.onEvent((event) => events.push(event.type));
    await adapter.sendPrompt("implement and test");
    process.stdout.write(JSON.stringify({ type: "init", session_id: "gemini-session", model: "gemini-2.5-pro" }) + "\n");
    process.stdout.write(JSON.stringify({ type: "message", role: "assistant", content: "working" }) + "\n");
    process.stdout.write(JSON.stringify({ type: "tool_use", name: "run_shell", args: { command: "pytest" } }) + "\n");
    process.stdout.write(JSON.stringify({ type: "tool_result", name: "run_shell", output: "passed" }) + "\n");
    process.stdout.write(JSON.stringify({ type: "result", status: "success" }) + "\n");
    process.stdout.write("not json\n");
    expect(events).toContain("session_started");
    expect(events).toContain("prompt_submitted");
    expect(events).toContain("response_received");
    expect(events).toContain("tool_started");
    expect(events).toContain("tool_completed");
    expect(events).toContain("command_started");
    expect(events).toContain("command_completed");
    expect(events).toContain("turn_completed");
    expect(events).toContain("error");
  });
});

describe("Codex approvals", () => {
  async function adapterWithTurn() {
    const proc = new AppServerProcess();
    const adapter = new CodexAdapter("/tmp", () => proc);
    const events: AgentEvent[] = [];
    adapter.onEvent((event) => events.push(event));
    await adapter.sendPrompt("go");
    return { proc, adapter, events };
  }

  function lastRequest(events: AgentEvent[]): Record<string, unknown> {
    return events.filter((event) => event.type === "permission_request").at(-1)!.payload.prompt as Record<string, unknown>;
  }

  function lastDecision(events: AgentEvent[]): Record<string, unknown> {
    return events.filter((event) => event.type === "permission_decision").at(-1)!.payload;
  }

  it("offers exactly the options Codex proposed for a command approval", async () => {
    const { proc, adapter, events } = await adapterWithTurn();
    proc.send({
      id: "req-1",
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-1", turnId: "turn-1", itemId: "i1", kind: "command",
        command: "npm publish", cwd: "/tmp", reason: "needs network",
        proposedExecpolicyAmendment: ["npm", "publish"],
        proposedNetworkPolicyAmendments: [
          { host: "example.com", action: "allow" },
          { host: "tracker.io", action: "deny" }
        ]
      }
    });
    await flush();

    const request = events.find((event) => event.type === "permission_request")!;
    expect(request.payload.request_id).toBe("req-1");
    expect(request.payload.method).toBe("item/commandExecution/requestApproval");
    expect(request.payload.request_kind).toBe("command");
    const prompt = request.payload.prompt as { options: Array<{ id: string }>; command: string };
    expect(prompt.command).toBe("npm publish");
    expect(prompt.options.map((o) => o.id)).toEqual([
      "accept", "acceptForSession", "acceptWithExecpolicyAmendment",
      "applyNetworkPolicyAmendment:0", "applyNetworkPolicyAmendment:1",
      "decline", "cancel"
    ]);

    adapter.answerApproval("req-1", { optionId: "applyNetworkPolicyAmendment:0" });
    expect(proc.sent.at(-1)).toEqual({
      id: "req-1",
      result: { decision: { applyNetworkPolicyAmendment: { network_policy_amendment: { host: "example.com", action: "allow" } } } }
    });
    const decision = lastDecision(events);
    expect(decision).toMatchObject({
      request_id: "req-1", method: "item/commandExecution/requestApproval", request_kind: "command",
      decision: "applyNetworkPolicyAmendment:0", scope: "always", command: "npm publish", host: "example.com"
    });
    expect(typeof decision.response_ms).toBe("number");
  });

  it.each([
    ["accept", { decision: "accept" }],
    ["acceptForSession", { decision: "acceptForSession" }],
    ["acceptWithExecpolicyAmendment", { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["npm", "publish"] } } }],
    ["applyNetworkPolicyAmendment:1", { decision: { applyNetworkPolicyAmendment: { network_policy_amendment: { host: "tracker.io", action: "deny" } } } }],
    ["decline", { decision: "decline" }],
    ["cancel", { decision: "cancel" }]
  ])("writes the exact decision for option %s", async (optionId, result) => {
    const { proc, adapter } = await adapterWithTurn();
    proc.send({
      id: "req-x", method: "item/commandExecution/requestApproval",
      params: {
        itemId: "i1", kind: "command", command: "npm publish",
        proposedExecpolicyAmendment: ["npm", "publish"],
        proposedNetworkPolicyAmendments: [{ host: "example.com", action: "allow" }, { host: "tracker.io", action: "deny" }]
      }
    });
    await flush();
    adapter.answerApproval("req-x", { optionId });
    expect(proc.sent.at(-1)).toEqual({ id: "req-x", result });
  });

  it("offers exactly the server's availableDecisions when present, and replies with the entry verbatim", async () => {
    const { proc, adapter, events } = await adapterWithTurn();
    const amendment = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["/bin/zsh", "-lc", "printf 'hi' > hello.txt"] } };
    proc.send({
      id: "req-real", method: "item/commandExecution/requestApproval",
      params: {
        kind: "command", itemId: "exec-1", command: "/bin/zsh -lc \"printf 'hi' > hello.txt\"",
        cwd: "/tmp/pq-approval-smoke", reason: "May I write hello.txt?",
        proposedExecpolicyAmendment: ["/bin/zsh", "-lc", "printf 'hi' > hello.txt"],
        // What real Codex 0.164 sends: no acceptForSession and no decline on this request.
        availableDecisions: ["accept", amendment, "cancel"]
      }
    });
    await flush();

    const prompt = lastRequest(events);
    expect(prompt.options).toEqual([
      { id: "accept", label: "Yes", tone: "primary" },
      { id: "decision:1", label: "Yes, and always allow commands starting with \"/bin/zsh -lc printf 'hi' > hello.txt\"" },
      { id: "cancel", label: "No, and stop this turn" }
    ]);

    adapter.answerApproval("req-real", { optionId: "decision:1" });
    expect(proc.sent.at(-1)).toEqual({ id: "req-real", result: { decision: amendment } });
    expect(lastDecision(events).scope).toBe("always");

    // A plain string entry is echoed verbatim too.
    proc.send({
      id: "req-real2", method: "item/commandExecution/requestApproval",
      params: { kind: "command", itemId: "exec-2", command: "ls", availableDecisions: ["accept", "decline", "cancel"] }
    });
    await flush();
    adapter.answerApproval("req-real2", { optionId: "decline" });
    expect(proc.sent.at(-1)).toEqual({ id: "req-real2", result: { decision: "decline" } });
  });

  it("offers only the base options when Codex proposed no amendments", async () => {
    const { proc, events } = await adapterWithTurn();
    proc.send({
      id: "req-2", method: "item/commandExecution/requestApproval",
      params: { itemId: "i1", kind: "command", command: "rm -rf /tmp/x" }
    });
    await flush();
    const prompt = lastRequest(events);
    expect((prompt.options as Array<{ id: string }>).map((o) => o.id)).toEqual(["accept", "acceptForSession", "decline", "cancel"]);
  });

  it("caps file diffs and file count on fileChange approval cards so events stay small", async () => {
    const { proc, events } = await adapterWithTurn();
    const changes = [
      { path: "big.py", kind: { type: "update" }, diff: "x".repeat(100_000) },
      ...Array.from({ length: 60 }, (_, i) => ({ path: `f${i}.py`, kind: { type: "add" }, diff: "+line" }))
    ];
    proc.send({ method: "item/started", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "fileChange", id: "fc9", changes, status: "inProgress" } } });
    proc.send({ id: "req-big", method: "item/fileChange/requestApproval", params: { itemId: "fc9" } });
    await flush();

    const prompt = lastRequest(events);
    const files = prompt.files as Array<{ path: string; diff?: string }>;
    expect(files).toHaveLength(50);
    expect(files[0].diff).toHaveLength(20_000 + "\n… (truncated)".length);
    expect(files[0].diff!.endsWith("\n… (truncated)")).toBe(true);
  });

  it("shows file paths and diffs from the matching item on a fileChange approval", async () => {
    const { proc, adapter, events } = await adapterWithTurn();
    proc.send({
      method: "item/started",
      params: {
        threadId: "thread-1", turnId: "turn-1",
        item: { type: "fileChange", id: "fc1", changes: [{ path: "src/a.py", kind: { type: "add" }, diff: "+x = 1" }], status: "inProgress" }
      }
    });
    proc.send({ id: "req-3", method: "item/fileChange/requestApproval", params: { itemId: "fc1", reason: "wants to edit" } });
    await flush();

    const prompt = lastRequest(events);
    expect(prompt.kind).toBe("fileChange");
    expect(prompt.files).toEqual([{ path: "src/a.py", kind: "add", diff: "+x = 1" }]);
    expect((prompt.options as Array<{ id: string }>).map((o) => o.id)).toEqual(["accept", "acceptForSession", "decline", "cancel"]);

    adapter.answerApproval("req-3", { optionId: "acceptForSession" });
    expect(proc.sent.at(-1)).toEqual({ id: "req-3", result: { decision: "acceptForSession" } });
    expect(lastDecision(events).scope).toBe("session");
  });

  it("answers permissions requests for turn, session and decline", async () => {
    const { proc, adapter, events } = await adapterWithTurn();
    const permissions = { network: { enabled: true }, fileSystem: null };
    proc.send({ id: "req-4", method: "item/permissions/requestApproval", params: { cwd: "/tmp", reason: "needs more", permissions } });
    await flush();
    expect((lastRequest(events).options as Array<{ id: string }>).map((o) => o.id)).toEqual(["turn", "session", "decline"]);

    adapter.answerApproval("req-4", { optionId: "session" });
    expect(proc.sent.at(-1)).toEqual({ id: "req-4", result: { permissions, scope: "session" } });
    expect(lastDecision(events).scope).toBe("session");

    proc.send({ id: "req-5", method: "item/permissions/requestApproval", params: { cwd: "/tmp", reason: null, permissions } });
    await flush();
    adapter.answerApproval("req-5", { optionId: "decline" });
    expect(proc.sent.at(-1)).toEqual({ id: "req-5", result: { permissions: {}, scope: "turn" } });
    expect(lastDecision(events).scope).toBe("none");
  });

  it("answers requestUserInput with the chosen labels and never records secrets", async () => {
    const { proc, adapter, events } = await adapterWithTurn();
    proc.send({
      id: "req-6", method: "item/tool/requestUserInput",
      params: {
        threadId: "thread-1", turnId: "turn-1", itemId: "i9",
        questions: [
          { id: "q1", header: "Pick", question: "Which env?", isOther: false, isSecret: false, options: [{ label: "Staging", description: "safe" }, { label: "Prod", description: "risky" }] },
          { id: "q2", header: "Token", question: "API token?", isOther: true, isSecret: true, options: null }
        ]
      }
    });
    await flush();
    const prompt = lastRequest(events);
    expect(prompt.kind).toBe("question");
    expect(prompt.questions).toHaveLength(2);

    adapter.answerApproval("req-6", { optionId: "submit", answers: { q1: ["Staging"], q2: ["hunter2"] } });
    expect(proc.sent.at(-1)).toEqual({ id: "req-6", result: { answers: { q1: { answers: ["Staging"] }, q2: { answers: ["hunter2"] } } } });
    expect(lastDecision(events).answered_questions).toEqual({ q1: ["Staging"], q2: ["[secret]"] });
    expect(JSON.stringify(lastDecision(events))).not.toContain("hunter2");
  });

  it("answers MCP url and form elicitations", async () => {
    const { proc, adapter, events } = await adapterWithTurn();
    proc.send({
      id: "req-7", method: "mcpServer/elicitation/request",
      params: { threadId: "thread-1", turnId: "turn-1", serverName: "mcp1", mode: "url", message: "Authenticate", url: "https://x.io/auth", elicitationId: "e1", _meta: null }
    });
    await flush();
    expect(lastRequest(events).kind).toBe("mcpUrl");
    adapter.answerApproval("req-7", { optionId: "accept" });
    expect(proc.sent.at(-1)).toEqual({ id: "req-7", result: { action: "accept", content: null, _meta: null } });

    proc.send({
      id: "req-8", method: "mcpServer/elicitation/request",
      params: { threadId: "thread-1", turnId: null, serverName: "mcp1", mode: "form", message: "Fill this", requestedSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] }, _meta: null }
    });
    await flush();
    adapter.answerApproval("req-8", { optionId: "accept", content: { name: "dhruv" } });
    expect(proc.sent.at(-1)).toEqual({ id: "req-8", result: { action: "accept", content: { name: "dhruv" }, _meta: null } });
    expect(lastDecision(events).scope).toBe("once");
  });

  it("replies -32601 to requests it does not implement so Codex never hangs", async () => {
    const { proc } = await adapterWithTurn();
    proc.send({ id: "req-9", method: "item/tool/call", params: { tool: "x" } });
    proc.send({ id: "req-10", method: "account/chatgptAuthTokens/refresh", params: {} });
    await flush();
    // The adapter's replies are the messages it writes to the server's stdin.
    const errors = proc.sent.filter((m) => m.id === "req-9" || m.id === "req-10");
    expect(errors.map((m) => (m.error as { code: number }).code)).toEqual([-32601, -32601]);
  });

  it("drops the card when serverRequest/resolved arrives (answered elsewhere)", async () => {
    const { proc, adapter, events } = await adapterWithTurn();
    proc.send({ id: "req-11", method: "item/commandExecution/requestApproval", params: { itemId: "i1", kind: "command", command: "ls" } });
    await flush();
    proc.send({ method: "serverRequest/resolved", params: { threadId: "thread-1", requestId: "req-11" } });
    await flush();

    expect(lastDecision(events)).toMatchObject({ request_id: "req-11", decision: "resolved", scope: "none" });
    const before = proc.sent.length;
    adapter.answerApproval("req-11", { optionId: "accept" }); // stale: nothing is written
    expect(proc.sent).toHaveLength(before);
  });

  it("emits error and abandoned decisions when the process dies with open cards", async () => {
    const { proc, events } = await adapterWithTurn();
    proc.send({ id: "req-12", method: "item/commandExecution/requestApproval", params: { itemId: "i1", kind: "command", command: "sudo x" } });
    await flush();
    proc.finish(1);
    await flush();

    const types = events.map((event) => event.type);
    expect(types).toContain("error");
    expect(events.find((event) => event.type === "error")!.payload.message).toBe("Codex exited with code 1");
    expect(lastDecision(events)).toMatchObject({ request_id: "req-12", decision: "abandoned", scope: "none" });
  });

  it("supports legacy execCommandApproval/applyPatchApproval replies", async () => {
    const { proc, adapter } = await adapterWithTurn();
    proc.send({ id: "req-13", method: "execCommandApproval", params: { conversationId: "c", callId: "k", approvalId: null, command: ["rm", "-rf", "/"], cwd: "/", reason: null, parsedCmd: [] } });
    await flush();
    adapter.answerApproval("req-13", { optionId: "denied" });
    expect(proc.sent.at(-1)).toEqual({ id: "req-13", result: { decision: { denied: { rejection: "Declined by the user" } } } });
  });
});
