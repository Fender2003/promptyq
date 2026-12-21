import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  AGENT_CONTROLS, ClaudeAdapter, CodexAdapter,
  type AdapterUiUpdate, type AgentAdapter, type AgentControls, type AgentEvent, type AgentProvider, type AgentRegistry,
  type ClaudePermissionMode, type PromptOptions, type ResumeState
} from "../src/agents";
import type { Attachment } from "../src/attachments";
import { ChatSession, type ChatUiMessage, type FollowUpMode } from "../src/chat";
import { OpenChats, type ChatHistoryStore, type ChatRecord } from "../src/history";
import { AppServerProcess, flush } from "./fakes";

const ev = (type: AgentEvent["type"], payload: Record<string, unknown> = {}): AgentEvent => ({
  id: Math.random().toString(), sessionId: "s", provider: "codex", type, timestamp: "", payload
});

/** An adapter with the new controls whose behaviour each test scripts. */
class ControlAdapter implements AgentAdapter {
  readonly capabilities = { prompts: true, responses: true, streaming: true, toolCalls: true, fileChanges: true, permissions: true, acceptance: false };
  readonly controls: AgentControls;
  listener?: (event: AgentEvent) => void;
  ui?: (update: AdapterUiUpdate) => void;
  readonly prompts: Array<{ text: string; attachments?: Attachment[]; options?: PromptOptions }> = [];
  readonly steered: string[] = [];
  readonly modes: ClaudePermissionMode[] = [];
  readonly order: string[] = [];
  interrupts = 0;
  disconnected = false;
  steerResult: boolean | Error | (() => Promise<boolean>) = true;
  modeError?: Error;

  constructor(readonly provider: AgentProvider, readonly resumedFrom?: ResumeState) {
    this.controls = AGENT_CONTROLS[provider];
  }
  /** Optional gates that keep connect()/sendPrompt() pending (a turn that is still starting). */
  connectGate?: Promise<void>;
  sendGate?: Promise<void>;
  async connect(): Promise<void> { this.order.push("connect"); await this.connectGate; }
  async sendPrompt(text: string, attachments?: Attachment[], options?: PromptOptions): Promise<void> {
    await this.sendGate;
    this.order.push(`send:${text}`);
    this.prompts.push({ text, ...(attachments ? { attachments } : {}), ...(options ? { options } : {}) });
  }
  async disconnect(): Promise<void> { this.disconnected = true; }
  onEvent(listener: (event: AgentEvent) => void): void { this.listener = listener; }
  onUi(listener: (update: AdapterUiUpdate) => void): void { this.ui = listener; }
  resumeState(): ResumeState { return this.resumedFrom ?? { sessionId: "thread-1" }; }
  answerApproval(): void {}
  readonly interruptReasons: Array<string | undefined> = [];
  async interrupt(options?: { reason?: "steer" }): Promise<void> {
    this.interrupts++;
    this.interruptReasons.push(options?.reason);
    this.order.push(options?.reason ? `interrupt:${options.reason}` : "interrupt");
  }
  async steer(text: string): Promise<boolean> {
    this.steered.push(text);
    const result = this.steerResult;
    if (result instanceof Error) throw result;
    return typeof result === "function" ? result() : result;
  }
  async setPermissionMode(mode: ClaudePermissionMode): Promise<void> {
    this.order.push(`mode:${mode}`);
    if (this.modeError) throw this.modeError;
    this.modes.push(mode);
  }
  emit(type: AgentEvent["type"], payload: Record<string, unknown> = {}): void { this.listener?.(ev(type, payload)); }
}

/** A history store that keeps the live record so tests can read what would be saved. */
function memoryHistory() {
  const records: ChatRecord[] = [];
  const store = {
    create: (provider: AgentProvider, first: string): ChatRecord => {
      const record: ChatRecord = { id: `chat-${records.length + 1}`, provider, title: first, createdAt: "", updatedAt: "", messages: [] };
      records.push(record);
      return record;
    },
    save: async () => undefined,
    list: async () => [],
    get: async (id: string) => records.find((r) => r.id === id),
    remove: async () => undefined,
    lastChat: async () => undefined,
    setLastChat: async () => undefined,
    openChats: new OpenChats()
  };
  return { records, store: store as unknown as ChatHistoryStore };
}

function setup(options: { provider?: AgentProvider; followUp?: FollowUpMode | (() => FollowUpMode); withSteer?: boolean; prepare?: (adapter: ControlAdapter) => void; onChange?: (listener: () => void) => void } = {}) {
  const adapters: ControlAdapter[] = [];
  const registry = {
    create: (provider: AgentProvider, resume?: ResumeState) => {
      const adapter = new ControlAdapter(provider, resume);
      if (options.withSteer === false) (adapter as { steer?: unknown }).steer = undefined;
      options.prepare?.(adapter);
      adapters.push(adapter);
      return adapter;
    }
  } as unknown as AgentRegistry;
  const ui: ChatUiMessage[] = [];
  const port = {
    current: () => ({ signedIn: true, recording: true, canOpenAdmin: true }),
    onChange: (listener: () => void) => { options.onChange?.(listener); return { dispose: () => undefined }; },
    signIn: () => undefined, enableCapture: () => undefined, open: () => undefined, signOut: () => undefined,
    ...(options.followUp ? { followUpBehavior: typeof options.followUp === "function" ? options.followUp : () => options.followUp as FollowUpMode } : {})
  };
  const { records, store } = memoryHistory();
  const chat = new ChatSession(registry, () => undefined, (m) => ui.push(m), port, store);
  const of = <T extends ChatUiMessage["type"]>(type: T) => ui.filter((m) => m.type === type) as Array<Extract<ChatUiMessage, { type: T }>>;
  return { chat, adapters, ui, of, records, adapter: () => adapters.at(-1)! };
}

async function running(options?: Parameters<typeof setup>[0]) {
  const h = setup(options);
  if (options?.provider && options.provider !== "codex") await h.chat.handle({ type: "provider", provider: options.provider });
  await h.chat.handle({ type: "prompt", text: "first" });
  return h;
}

describe("ChatSession controls message", () => {
  it("posts what each agent offers on ready/provider change; Claude adds its modes; Gemini has none", async () => {
    const { chat, of } = setup();
    await chat.handle({ type: "ready" });
    expect(of("controls").at(-1)).toEqual({ type: "controls", stop: true, steer: "native", followUp: "queue" });
    expect(of("queue").at(-1)).toEqual({ type: "queue", items: [] });

    await chat.handle({ type: "provider", provider: "claude" });
    expect(of("controls").at(-1)).toEqual({
      type: "controls", stop: true, steer: "interrupt-and-send", followUp: "queue",
      permissionModes: ["default", "acceptEdits", "plan", "auto", "bypassPermissions"]
    }); // no permissionMode yet: the picker shows "Claude's default" and sends nothing

    await chat.handle({ type: "provider", provider: "gemini" });
    expect(of("controls").at(-1)).toEqual({ type: "controls", stop: false, steer: "none", followUp: "queue" });
  });

  it("follows the promptyq.followUpBehavior setting", async () => {
    const { chat, of } = setup({ followUp: "steer" });
    await chat.handle({ type: "ready" });
    expect(of("controls").at(-1)?.followUp).toBe("steer");
  });
});

describe("ChatSession stop", () => {
  it("does nothing when idle", async () => {
    const { chat, ui, adapters } = setup();
    await chat.handle({ type: "stop" });
    expect(ui).toEqual([]);
    expect(adapters).toEqual([]);
  });

  it("interrupts the running turn; the interrupted turn_completed posts stopped and keeps the partial answer", async () => {
    const { chat, adapter, of, ui, records } = await running();
    adapter().ui?.({ kind: "delta", itemId: "m1", text: "Partial " });
    adapter().ui?.({ kind: "delta", itemId: "m1", text: "answer" });
    expect(of("delta")).toEqual([{ type: "delta", itemId: "m1", text: "Partial " }, { type: "delta", itemId: "m1", text: "answer" }]);

    await chat.handle({ type: "stop" });
    expect(adapter().interrupts).toBe(1);
    adapter().emit("turn_completed", { interrupted: true });
    const tail = ui.slice(-2).map((m) => m.type);
    expect(tail).toEqual(["stopped", "turnDone"]);
    const saved = records[0].messages;
    expect(saved.map((m) => [m.role, m.text])).toEqual([["user", "first"], ["assistant", "Partial answer"]]);
    expect(saved[1].steps).toEqual(["(stopped)"]);

    // Idle again: prompts go through and Stop is a no-op.
    await chat.handle({ type: "stop" });
    expect(adapter().interrupts).toBe(1);
    await chat.handle({ type: "prompt", text: "second" });
    expect(adapter().prompts.map((p) => p.text)).toEqual(["first", "second"]);
  });

  it("a normal turn_completed posts no stopped message", async () => {
    const { adapter, of } = await running();
    adapter().emit("turn_completed");
    expect(of("stopped")).toEqual([]);
  });

  it("Stop halts everything: the queue is not sent but restored into the composer (also items queued after Stop)", async () => {
    const { chat, adapter, of } = await running();
    await chat.handle({ type: "followUp", text: "a", mode: "queue" });
    await chat.handle({ type: "followUp", text: "b", mode: "queue" });
    expect(of("queue").at(-1)?.items).toEqual(["a", "b"]);

    await chat.handle({ type: "stop" });
    expect(of("restoreText")).toEqual([{ type: "restoreText", text: "a\n\nb" }]);
    expect(of("queue").at(-1)?.items).toEqual([]);

    await chat.handle({ type: "followUp", text: "c", mode: "queue" }); // typed while the stop takes effect
    expect(of("queue").at(-1)?.items).toEqual(["c"]);
    adapter().emit("turn_completed", { interrupted: true });
    expect(of("restoreText").at(-1)).toEqual({ type: "restoreText", text: "c" });
    expect(of("queue").at(-1)?.items).toEqual([]);
    expect(adapter().prompts.map((p) => p.text)).toEqual(["first"]);

    // After the stopped turn the queue works normally again.
    await chat.handle({ type: "prompt", text: "next" });
    await chat.handle({ type: "followUp", text: "d", mode: "queue" });
    adapter().emit("turn_completed");
    await flush();
    expect(adapter().prompts.map((p) => p.text)).toEqual(["first", "next", "d"]);
  });
});

describe("ChatSession follow-ups", () => {
  it("a follow-up while idle is a normal prompt", async () => {
    const { chat, adapter, of } = setup();
    await chat.handle({ type: "followUp", text: "hello", mode: "queue" });
    expect(adapter().prompts).toEqual([{ text: "hello" }]);
    // The webview thought the agent was busy; the host shows the message as a normal user turn.
    expect(of("userTurn")).toEqual([{ type: "userTurn", text: "hello" }]);
  });

  it("queues while running and sends one by one, in order, as delivery: queued", async () => {
    const { chat, adapter, of, records } = await running();
    await chat.handle({ type: "followUp", text: "second", mode: "queue" });
    await chat.handle({ type: "followUp", text: "third", mode: "queue" });
    await chat.handle({ type: "followUp", text: "   ", mode: "queue" }); // blank: ignored
    expect(of("queue").at(-1)?.items).toEqual(["second", "third"]);
    expect(adapter().prompts.map((p) => p.text)).toEqual(["first"]);

    adapter().emit("response_received", { text: "one done" });
    adapter().emit("turn_completed");
    await flush();
    expect(adapter().prompts.at(-1)).toEqual({ text: "second", attachments: [], options: { delivery: "queued" } });
    expect(of("userTurn")).toEqual([{ type: "userTurn", text: "second", delivery: "queued" }]);
    expect(of("queue").at(-1)?.items).toEqual(["third"]);

    adapter().emit("turn_completed");
    await flush();
    expect(adapter().prompts.map((p) => [p.text, p.options?.delivery])).toEqual([["first", undefined], ["second", "queued"], ["third", "queued"]]);
    expect(of("queue").at(-1)?.items).toEqual([]);
    adapter().emit("turn_completed");
    await flush();
    expect(adapter().prompts).toHaveLength(3);
    expect(records[0].messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual(["first", "second", "third"]);
  });

  it("removeQueued drops one chip; out-of-range indexes are ignored", async () => {
    const { chat, adapter, of } = await running();
    for (const text of ["a", "b", "c"]) await chat.handle({ type: "followUp", text, mode: "queue" });
    await chat.handle({ type: "removeQueued", index: 1, text: "b" });
    expect(of("queue").at(-1)?.items).toEqual(["a", "c"]);
    const posts = of("queue").length;
    await chat.handle({ type: "removeQueued", index: 5, text: "c" });
    await chat.handle({ type: "removeQueued", index: -1, text: "a" });
    await chat.handle({ type: "removeQueued", index: "0", text: "a" });
    await chat.handle({ type: "removeQueued", index: 0 }); // no text: dropped
    // A stale index (the chip moved because an earlier one was sent) never removes a different message.
    await chat.handle({ type: "removeQueued", index: 0, text: "c" });
    expect(of("queue")).toHaveLength(posts);
    adapter().emit("turn_completed");
    adapter().emit("turn_completed");
    await flush();
    expect(adapter().prompts.map((p) => p.text)).toEqual(["first", "a", "c"]);
  });

  it("steer sends into the running turn and shows the message as a new user turn", async () => {
    const { chat, adapter, of, records } = await running();
    adapter().emit("response_received", { text: "working on it" });
    await chat.handle({ type: "followUp", text: "use sqlite", mode: "steer" });
    expect(adapter().steered).toEqual(["use sqlite"]);
    expect(adapter().prompts).toHaveLength(1); // steer is not a new prompt
    expect(of("userTurn")).toEqual([{ type: "userTurn", text: "use sqlite", delivery: "steer" }]);
    expect(of("queue").at(-1)?.items ?? []).toEqual([]);
    expect(of("notice")).toEqual([]);
    // The answer so far is committed before the steered message; the turn keeps running.
    expect(records[0].messages.map((m) => [m.role, m.text])).toEqual([["user", "first"], ["assistant", "working on it"], ["user", "use sqlite"]]);
    await chat.handle({ type: "prompt", text: "not while running" });
    expect(adapter().prompts).toHaveLength(1);
    adapter().emit("response_received", { text: "switched to sqlite" });
    adapter().emit("turn_completed");
    await flush();
    expect(records[0].messages.at(-1)).toMatchObject({ role: "assistant", text: "switched to sqlite" });
  });

  it("a steer the agent refuses (false or throws) is queued instead and the UI says so", async () => {
    for (const outcome of [false, new Error("boom")]) {
      const { chat, adapter, of } = await running();
      adapter().steerResult = outcome;
      await chat.handle({ type: "followUp", text: "also this", mode: "steer" });
      expect(of("notice")).toHaveLength(1);
      expect(of("queue").at(-1)?.items).toEqual(["also this"]);
      expect(of("userTurn")).toEqual([]);
      adapter().emit("turn_completed");
      await flush();
      expect(adapter().prompts.at(-1)).toMatchObject({ text: "also this", options: { delivery: "queued" } });
    }
  });

  it("an agent without steer queues steer requests", async () => {
    const { chat, adapter, of } = await running({ withSteer: false });
    await chat.handle({ type: "followUp", text: "x", mode: "steer" });
    expect(of("queue").at(-1)?.items).toEqual(["x"]);
    adapter().emit("turn_completed");
    await flush();
    expect(adapter().prompts.at(-1)?.options).toEqual({ delivery: "queued" });
  });

  it("a queued message is not sent while a steer is still in flight", async () => {
    const { chat, adapter } = await running();
    let release: (value: boolean) => void = () => undefined;
    adapter().steerResult = () => new Promise<boolean>((resolve) => { release = resolve; });
    const steering = chat.handle({ type: "followUp", text: "steer me", mode: "steer" });
    await flush();
    await chat.handle({ type: "followUp", text: "queued", mode: "queue" });
    adapter().emit("turn_completed"); // e.g. Claude's interrupted turn ends before the steer resolves
    await flush();
    expect(adapter().prompts.map((p) => p.text)).toEqual(["first"]);
    release(true);
    await steering;
    adapter().emit("turn_completed");
    await flush();
    expect(adapter().prompts.map((p) => p.text)).toEqual(["first", "queued"]);
  });
});

describe("ChatSession UI updates", () => {
  it("posts deltas only while running, caps live text, and lets the final message replace it", async () => {
    const { chat, adapter, of, records } = await running();
    adapter().ui?.({ kind: "delta", itemId: "m1", text: "x".repeat(150_000) });
    adapter().ui?.({ kind: "delta", itemId: "m1", text: "y".repeat(100_000) });
    adapter().ui?.({ kind: "delta", itemId: "m1", text: "z" });
    const deltas = of("delta");
    expect(deltas).toHaveLength(2);
    expect(deltas[1].text).toBe("y".repeat(50_000));
    adapter().emit("response_received", { text: "final" });
    adapter().emit("turn_completed");
    expect(records[0].messages.at(-1)).toMatchObject({ role: "assistant", text: "final" });
    adapter().ui?.({ kind: "delta", itemId: "m2", text: "late" });
    expect(of("delta")).toHaveLength(2);
    void chat;
  });

  it("a message that only streamed becomes a progress step when the next message starts", async () => {
    const { adapter, records } = await running();
    adapter().ui?.({ kind: "delta", itemId: "m1", text: "Looking around" });
    adapter().ui?.({ kind: "delta", itemId: "m2", text: "Done" });
    adapter().emit("response_received", { text: "Done." });
    adapter().emit("turn_completed");
    expect(records[0].messages.at(-1)).toMatchObject({ role: "assistant", text: "Done.", steps: ["Looking around"] });
  });

  it("posts usage and permission-mode changes from the adapter", async () => {
    const { adapter, of } = await running({ provider: "claude" });
    adapter().ui?.({ kind: "usage", usage: { contextPercent: 23, costUsd: 0.04 } });
    expect(of("usage")).toEqual([{ type: "usage", usage: { contextPercent: 23, costUsd: 0.04 } }]);
    adapter().ui?.({ kind: "mode", mode: "plan" });
    expect(of("controls").at(-1)).toMatchObject({ permissionMode: "plan", permissionModes: expect.any(Array) });
    const count = of("controls").length;
    adapter().ui?.({ kind: "mode", mode: "plan" }); // unchanged: not re-posted
    expect(of("controls")).toHaveLength(count);
  });

  it("drops UI updates from an adapter that was switched away from, and reset clears queue and mode", async () => {
    const { chat, adapters, of } = await running({ provider: "claude" });
    const old = adapters.at(-1)!;
    old.ui?.({ kind: "mode", mode: "plan" });
    await chat.handle({ type: "followUp", text: "q", mode: "queue" });
    await chat.handle({ type: "newChat" });
    expect(old.disconnected).toBe(true);
    expect(of("queue").at(-1)?.items).toEqual([]);
    expect(of("controls").at(-1)).not.toHaveProperty("permissionMode");
    const before = { delta: of("delta").length, usage: of("usage").length, controls: of("controls").length };
    old.ui?.({ kind: "delta", itemId: "m", text: "late" });
    old.ui?.({ kind: "usage", usage: { contextPercent: 1 } });
    old.ui?.({ kind: "mode", mode: "acceptEdits" });
    old.emit("turn_completed");
    expect({ delta: of("delta").length, usage: of("usage").length, controls: of("controls").length }).toEqual(before);
    // The old queue is gone: a new prompt is sent alone.
    await chat.handle({ type: "prompt", text: "fresh" });
    adapters.at(-1)!.emit("turn_completed");
    await flush();
    expect(adapters.at(-1)!.prompts.map((p) => p.text)).toEqual(["fresh"]);
  });
});

describe("ChatSession permission mode picker", () => {
  it("remembers a mode picked before Claude starts and applies it before the first prompt", async () => {
    const { chat, adapter, of } = setup();
    await chat.handle({ type: "provider", provider: "claude" });
    await chat.handle({ type: "permissionMode", mode: "plan" });
    expect(of("controls").at(-1)).toMatchObject({ permissionMode: "plan" });
    await chat.handle({ type: "prompt", text: "plan it" });
    expect(adapter().order).toEqual(["mode:plan", "connect", "send:plan it"]);
  });

  it("switches a running Claude live and ignores unknown modes and non-Claude agents", async () => {
    const { chat, adapter, of } = await running({ provider: "claude" });
    await chat.handle({ type: "permissionMode", mode: "acceptEdits" });
    expect(adapter().modes).toEqual(["acceptEdits"]);
    await chat.handle({ type: "permissionMode", mode: "yolo" });
    await chat.handle({ type: "permissionMode", mode: "dontAsk" }); // not offered by the picker
    expect(adapter().modes).toEqual(["acceptEdits"]);
    expect(of("controls").at(-1)).toMatchObject({ permissionMode: "acceptEdits" });

    const codex = await running();
    await codex.chat.handle({ type: "permissionMode", mode: "plan" });
    expect(codex.adapter().modes).toEqual([]);
  });

  // Regression test for a bug found in testing round 1.
  it("a refused switch shows a notice and the picker keeps Claude's actual mode", async () => {
    const { chat, adapter, of } = await running({ provider: "claude" });
    adapter().ui?.({ kind: "mode", mode: "default" });
    adapter().modeError = new Error("Cannot set permission mode");
    await chat.handle({ type: "permissionMode", mode: "auto" });
    expect(of("notice").at(-1)?.text).toContain("Cannot set permission mode");
    expect(of("controls").at(-1)?.permissionMode).toBe("default");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// ChatSession + real adapters over protocol fakes: what is recorded for capture
// ---------------------------------------------------------------------------------------------------------------

function realSetup(make: (provider: AgentProvider) => AgentAdapter) {
  const events: AgentEvent[] = [];
  const ui: ChatUiMessage[] = [];
  const registry = { create: (provider: AgentProvider) => make(provider) } as unknown as AgentRegistry;
  const port = { current: () => ({ signedIn: true, recording: true, canOpenAdmin: true }), onChange: () => ({ dispose: () => undefined }), signIn: () => undefined, enableCapture: () => undefined, open: () => undefined, signOut: () => undefined };
  const chat = new ChatSession(registry, (adapter) => adapter.onEvent((e) => events.push(e)), (m) => ui.push(m), port);
  return { chat, events, ui };
}

describe("ChatSession + CodexAdapter (app-server fake)", () => {
  it("records queued and steered follow-ups as prompt_submitted with their delivery", async () => {
    const proc = new AppServerProcess();
    proc.responders.set("turn/steer", () => ({ result: { turnId: "turn-1" } }));
    const { chat, events } = realSetup(() => new CodexAdapter("/w", () => proc));
    await chat.handle({ type: "prompt", text: "build it" });
    await flush();
    await chat.handle({ type: "followUp", text: "queued one", mode: "queue" });
    await chat.handle({ type: "followUp", text: "steered one", mode: "steer" });
    expect(proc.calls("turn/steer").map((m) => (m.params as { input: Array<{ text: string }> }).input[0].text)).toEqual(["steered one"]);
    proc.send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });
    await flush();
    const prompts = events.filter((e) => e.type === "prompt_submitted").map((e) => [e.payload.text, e.payload.delivery]);
    expect(prompts).toEqual([["build it", undefined], ["steered one", "steer"], ["queued one", "queued"]]);
    expect(proc.calls("turn/start")).toHaveLength(2);
  });

  // Regression test for a bug found in testing round 1.
  it("Stop pressed while the thread is still starting still stops the turn", async () => {
    const proc = new AppServerProcess();
    let startThread: () => void = () => undefined;
    proc.responders.set("thread/start", () => {
      startThread = () => proc.send({ id: proc.calls("thread/start")[0].id, result: { thread: { id: "thread-1" }, model: "m" } });
      return undefined;
    });
    const { chat } = realSetup(() => new CodexAdapter("/w", () => proc));
    const sending = chat.handle({ type: "prompt", text: "big task" });
    await flush();
    await chat.handle({ type: "stop" });
    startThread();
    await sending;
    await flush();
    proc.send({ method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } } });
    await flush();
    expect(proc.calls("turn/interrupt")).toHaveLength(1);
  });
});

/** Minimal stream-json Claude fake: answers control requests with success and lets the test push results. */
class MiniClaude {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly sent: Array<Record<string, unknown>> = [];
  private readonly listeners: Record<string, (...args: unknown[]) => void> = {};
  readonly stdin = {
    write: (data: string): boolean => {
      for (const line of data.split("\n").filter((l) => l.trim())) {
        const message = JSON.parse(line) as Record<string, unknown>;
        this.sent.push(message);
        if (message.type === "control_request" && (message.request as { subtype: string }).subtype !== "get_context_usage") {
          setImmediate(() => this.line({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } }));
        }
      }
      return true;
    },
    end: () => undefined
  };
  once(event: string, listener: (...args: unknown[]) => void): this { this.listeners[event] = listener; return this; }
  kill(): void {}
  line(message: Record<string, unknown>): void { this.stdout.write(`${JSON.stringify(message)}\n`); }
  users(): string[] {
    return this.sent.filter((m) => m.type === "user").map((m) => ((m.message as { content: Array<{ text: string }> }).content[0].text));
  }
  interrupts(): number {
    return this.sent.filter((m) => m.type === "control_request" && (m.request as { subtype: string }).subtype === "interrupt").length;
  }
}

describe("ChatSession + ClaudeAdapter (stream-json fake)", () => {
  const tick = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };

  it("steer interrupts, then sends the follow-up as the next prompt recorded with delivery: steer", async () => {
    const proc = new MiniClaude();
    const { chat, events, ui } = realSetup(() => new ClaudeAdapter("/w", () => proc));
    await chat.handle({ type: "provider", provider: "claude" });
    await chat.handle({ type: "prompt", text: "build it" });
    const steering = chat.handle({ type: "followUp", text: "use sqlite", mode: "steer" });
    await tick();
    expect(proc.interrupts()).toBe(1);
    await steering;
    expect(proc.users()).toEqual(["build it"]); // nothing is sent until the interrupted turn ends
    proc.line({ type: "result", subtype: "error_during_execution", is_error: true, result: "" });
    await tick();
    expect(proc.users()).toEqual(["build it", "use sqlite"]);
    expect(events.filter((e) => e.type === "prompt_submitted").map((e) => [e.payload.text, e.payload.delivery])).toEqual([["build it", undefined], ["use sqlite", "steer"]]);
    expect(ui.filter((m) => m.type === "userTurn")).toEqual([{ type: "userTurn", text: "use sqlite", delivery: "steer" }]);
    expect(ui.some((m) => m.type === "error")).toBe(false);
  });

  // Regression test for a bug found in testing round 1.
  it("Stop while a Claude steer waits for the turn to end sends nothing more", async () => {
    const proc = new MiniClaude();
    const { chat, ui } = realSetup(() => new ClaudeAdapter("/w", () => proc));
    await chat.handle({ type: "provider", provider: "claude" });
    await chat.handle({ type: "prompt", text: "build it" });
    const steering = chat.handle({ type: "followUp", text: "use sqlite", mode: "steer" });
    await tick();
    await chat.handle({ type: "stop" });
    proc.line({ type: "result", subtype: "error_during_execution", is_error: true, result: "" });
    await steering;
    await tick();
    expect(proc.users()).toEqual(["build it"]);
    expect(ui.at(-1)?.type).not.toBe("userTurn");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Round 2 behaviour
// ---------------------------------------------------------------------------------------------------------------

function gate() {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

describe("ChatSession Claude steer (interrupt-and-send lives in ChatSession)", () => {
  it("puts the steer first in the queue, interrupts once, and sends it with delivery: steer when the turn ends", async () => {
    const { chat, adapter, of, records } = await running({ provider: "claude" });
    await chat.handle({ type: "followUp", text: "queued", mode: "queue" });
    await chat.handle({ type: "followUp", text: "use sqlite", mode: "steer" });
    expect(adapter().steered).toEqual([]); // the adapter has no part in it
    expect(adapter().interrupts).toBe(1);
    expect(of("queue").at(-1)?.items).toEqual(["use sqlite", "queued"]);
    expect(adapter().prompts.map((p) => p.text)).toEqual(["first"]);

    adapter().ui?.({ kind: "delta", itemId: "m1", text: "partial" });
    adapter().emit("turn_completed", { interrupted: true });
    await flush();
    // A steer's interrupt is not a Stop.
    expect(of("stopped")).toEqual([]);
    expect(records[0].messages.find((m) => m.role === "assistant")?.steps ?? []).not.toContain("(stopped)");
    expect(adapter().prompts.at(-1)).toEqual({ text: "use sqlite", attachments: [], options: { delivery: "steer" } });
    expect(of("userTurn").at(-1)).toEqual({ type: "userTurn", text: "use sqlite", delivery: "steer" });
    expect(of("queue").at(-1)?.items).toEqual(["queued"]);

    adapter().emit("turn_completed");
    await flush();
    expect(adapter().prompts.map((p) => [p.text, p.options?.delivery])).toEqual([["first", undefined], ["use sqlite", "steer"], ["queued", "queued"]]);
  });

  it("a second steer before the first is sent merges into it (one interrupt)", async () => {
    const { chat, adapter, of } = await running({ provider: "claude" });
    await chat.handle({ type: "followUp", text: "a", mode: "steer" });
    await chat.handle({ type: "followUp", text: "b", mode: "steer" });
    expect(adapter().interrupts).toBe(1);
    expect(of("queue").at(-1)?.items).toEqual(["a\n\nb"]);
    adapter().emit("turn_completed", { interrupted: true });
    await flush();
    expect(adapter().prompts.at(-1)).toMatchObject({ text: "a\n\nb", options: { delivery: "steer" } });
  });

  it("Stop during a pending steer restores it (with the queue) to the composer and sends nothing", async () => {
    const { chat, adapter, of } = await running({ provider: "claude" });
    await chat.handle({ type: "followUp", text: "q", mode: "queue" });
    await chat.handle({ type: "followUp", text: "steer me", mode: "steer" });
    await chat.handle({ type: "stop" });
    expect(of("restoreText").at(-1)).toEqual({ type: "restoreText", text: "steer me\n\nq" });
    adapter().emit("turn_completed", { interrupted: true });
    await flush();
    expect(of("stopped")).toHaveLength(1); // this one is a Stop
    expect(adapter().prompts.map((p) => p.text)).toEqual(["first"]);
  });

  it("a steer typed while the turn is still starting interrupts it right after sendPrompt", async () => {
    const send = gate();
    const h = setup({ provider: "claude", prepare: (a) => { a.sendGate = send.promise; } });
    await h.chat.handle({ type: "provider", provider: "claude" });
    const sending = h.chat.handle({ type: "prompt", text: "first" });
    await flush();
    await h.chat.handle({ type: "followUp", text: "change", mode: "steer" });
    send.open();
    await sending;
    expect(h.adapter().order.slice(-2)).toEqual(["send:first", "interrupt:steer"]);
  });
});

describe("ChatSession Stop before the turn exists", () => {
  it("Stop while the adapter is still connecting is applied right after sendPrompt", async () => {
    const connect = gate();
    const h = setup({ prepare: (a) => { a.connectGate = connect.promise; } });
    const sending = h.chat.handle({ type: "prompt", text: "big task" });
    await flush();
    await h.chat.handle({ type: "stop" });
    connect.open();
    await sending;
    const order = h.adapter().order;
    expect(order.indexOf("interrupt", order.indexOf("send:big task"))).toBeGreaterThan(order.indexOf("send:big task"));
  });
});

describe("ChatSession Codex steer edge cases", () => {
  it("a steer Codex accepted after the turn ended shows as an idle user turn (no split)", async () => {
    const { chat, adapter, of, records } = await running();
    let release: (v: boolean) => void = () => undefined;
    adapter().steerResult = () => new Promise<boolean>((resolve) => { release = resolve; });
    const steering = chat.handle({ type: "followUp", text: "late steer", mode: "steer" });
    await flush();
    adapter().emit("response_received", { text: "done" });
    adapter().emit("turn_completed");
    release(true);
    await steering;
    expect(of("userTurn")).toEqual([{ type: "userTurn", text: "late steer", delivery: "steer", idle: true }]);
    expect(records[0].messages.map((m) => [m.role, m.text])).toEqual([["user", "first"], ["assistant", "done"], ["user", "late steer"]]);
    // The host is idle: a normal prompt goes through.
    await chat.handle({ type: "prompt", text: "next" });
    expect(adapter().prompts.map((p) => p.text)).toEqual(["first", "next"]);
  });

  // Regression test for a bug found in testing round 2.
  it("a message queued while a steer was in flight is still sent when the steer lands after the turn ended", async () => {
    const { chat, adapter } = await running();
    let release: (v: boolean) => void = () => undefined;
    adapter().steerResult = () => new Promise<boolean>((resolve) => { release = resolve; });
    const steering = chat.handle({ type: "followUp", text: "late steer", mode: "steer" });
    await flush();
    await chat.handle({ type: "followUp", text: "queued meanwhile", mode: "queue" });
    adapter().emit("turn_completed"); // drain is blocked while steering
    release(true);
    await steering;
    await flush();
    expect(adapter().prompts.map((p) => p.text)).toEqual(["first", "queued meanwhile"]);
  });

  it("the message streaming when a steer lands moves to the new part of the turn; its partial text is saved", async () => {
    const { chat, adapter, records } = await running();
    adapter().emit("response_received", { text: "Plan: list numbers" });
    adapter().ui?.({ kind: "delta", itemId: "m2", text: "one two " });
    await chat.handle({ type: "followUp", text: "stop the list", mode: "steer" });
    adapter().ui?.({ kind: "delta", itemId: "m2", text: "three" });
    adapter().emit("turn_completed"); // Codex never completed m2
    await flush();
    expect(records[0].messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "first"], ["assistant", "Plan: list numbers"], ["user", "stop the list"], ["assistant", "one two three"]
    ]);
  });

  it("the final text of the carried message replaces its live text", async () => {
    const { chat, adapter, records } = await running();
    adapter().ui?.({ kind: "delta", itemId: "m1", text: "one two " });
    await chat.handle({ type: "followUp", text: "stop", mode: "steer" });
    adapter().emit("response_received", { text: "one two three." });
    adapter().emit("response_received", { text: "STEERED-OK" });
    adapter().emit("turn_completed");
    await flush();
    const last = records[0].messages.at(-1)!;
    expect([last.role, last.text, last.steps]).toEqual(["assistant", "STEERED-OK", ["one two three."]]);
    expect(records[0].messages.map((m) => m.role)).toEqual(["user", "user", "assistant"]);
  });
});

describe("ChatSession fatal errors and stop state", () => {
  it("a fatal error restores the queue to the composer instead of sending it", async () => {
    const { chat, adapter, of } = await running();
    await chat.handle({ type: "followUp", text: "a", mode: "queue" });
    await chat.handle({ type: "followUp", text: "b", mode: "queue" });
    adapter().emit("error", { message: "Codex exited with code 1: boom" });
    await flush();
    expect(of("restoreText").at(-1)).toEqual({ type: "restoreText", text: "a\n\nb" });
    expect(of("queue").at(-1)?.items).toEqual([]);
    expect(adapter().prompts.map((p) => p.text)).toEqual(["first"]);
  });

  it("a non-fatal error keeps the turn (and queue) going", async () => {
    const { chat, adapter, of } = await running();
    await chat.handle({ type: "followUp", text: "a", mode: "queue" });
    adapter().emit("error", { message: "tool failed" });
    expect(of("restoreText")).toEqual([]);
    adapter().emit("turn_completed");
    await flush();
    expect(adapter().prompts.map((p) => p.text)).toEqual(["first", "a"]);
  });

  it("a turn that ends by fatal error after Stop does not leave Stop armed for the next turn", async () => {
    const { chat, adapter, of } = await running();
    await chat.handle({ type: "stop" });
    adapter().emit("error", { message: "Codex exited with code 1" });
    await chat.handle({ type: "prompt", text: "again" });
    await chat.handle({ type: "followUp", text: "next", mode: "queue" });
    adapter().emit("turn_completed");
    await flush();
    expect(adapter().prompts.map((p) => p.text)).toEqual(["first", "again", "next"]);
    expect(of("stopped")).toEqual([]);
  });

  it("a prompt that fails to send after Stop does not leave Stop armed", async () => {
    const h = setup({ prepare: (a) => { a.sendPrompt = async () => { throw new Error("spawn failed"); }; } });
    await h.chat.handle({ type: "prompt", text: "x" });
    expect(h.of("restoreAttachments").at(-1)).toMatchObject({ text: "x" });
    const adapter = h.adapter();
    adapter.sendPrompt = async (text: string, _a?: Attachment[], options?: PromptOptions) => { adapter.prompts.push({ text, ...(options ? { options } : {}) }); };
    await h.chat.handle({ type: "prompt", text: "y" });
    await h.chat.handle({ type: "followUp", text: "z", mode: "queue" });
    adapter.emit("turn_completed");
    await flush();
    expect(adapter.prompts.map((p) => p.text)).toEqual(["y", "z"]);
  });
});

describe("ChatSession controls follow the setting", () => {
  it("re-posts controls when the setup port reports a change (promptyq.followUpBehavior)", async () => {
    let mode: FollowUpMode = "queue";
    let fire: () => void = () => undefined;
    const { chat, of } = setup({ followUp: () => mode, onChange: (l) => { fire = l; } });
    await chat.handle({ type: "ready" });
    expect(of("controls").at(-1)?.followUp).toBe("queue");
    mode = "steer";
    fire();
    expect(of("controls").at(-1)?.followUp).toBe("steer");
  });
});

describe("ChatSession + real adapters, round 2", () => {
  const tick = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };

  it("Codex: Stop pressed right after the first prompt of a new chat sends exactly one turn/interrupt", async () => {
    const proc = new AppServerProcess();
    const { chat, events, ui } = realSetup(() => new CodexAdapter("/w", () => proc));
    const sending = chat.handle({ type: "prompt", text: "big task" });
    const stopping = chat.handle({ type: "stop" }); // same tick: nothing exists yet
    await sending;
    await stopping;
    await flush();
    expect(proc.calls("turn/interrupt").map((m) => m.params)).toEqual([{ threadId: "thread-1", turnId: "turn-1" }]);
    proc.send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } } });
    await flush();
    expect(events.find((e) => e.type === "turn_completed")?.payload.interrupted).toBe(true);
    expect(ui.filter((m) => m.type === "stopped")).toHaveLength(1);
  });

  it("Codex: Stop pressed twice sends turn/interrupt once", async () => {
    const proc = new AppServerProcess();
    const { chat } = realSetup(() => new CodexAdapter("/w", () => proc));
    await chat.handle({ type: "prompt", text: "big task" });
    await flush();
    await chat.handle({ type: "stop" });
    await chat.handle({ type: "stop" });
    await flush();
    expect(proc.calls("turn/interrupt")).toHaveLength(1);
  });

  it("Claude: a steer typed before the process even started interrupts the turn once it starts", async () => {
    const proc = new MiniClaude();
    const { chat, events } = realSetup(() => new ClaudeAdapter("/w", () => proc));
    await chat.handle({ type: "provider", provider: "claude" });
    const sending = chat.handle({ type: "prompt", text: "build it" });
    const steering = chat.handle({ type: "followUp", text: "use sqlite", mode: "steer" });
    await sending;
    await steering;
    await tick();
    expect(proc.interrupts()).toBe(1);
    proc.line({ type: "result", subtype: "error_during_execution", is_error: true, result: "" });
    await tick();
    expect(proc.users()).toEqual(["build it", "use sqlite"]);
    expect(events.filter((e) => e.type === "prompt_submitted").map((e) => e.payload.delivery ?? null)).toEqual([null, "steer"]);
  });

  it("Claude: Stop pressed right after the first prompt interrupts once the turn starts", async () => {
    const proc = new MiniClaude();
    const { chat, ui } = realSetup(() => new ClaudeAdapter("/w", () => proc));
    await chat.handle({ type: "provider", provider: "claude" });
    const sending = chat.handle({ type: "prompt", text: "build it" });
    const stopping = chat.handle({ type: "stop" });
    await sending;
    await stopping;
    await tick();
    expect(proc.interrupts()).toBe(1);
    proc.line({ type: "result", subtype: "error_during_execution", is_error: true, result: "" });
    await tick();
    expect(ui.filter((m) => m.type === "stopped")).toHaveLength(1);
    expect(ui.some((m) => m.type === "error")).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Round 3 behaviour
// ---------------------------------------------------------------------------------------------------------------

describe("ChatSession interrupt reasons (round 3)", () => {
  it("a steer interrupts with reason steer; a Stop during the pending steer interrupts without a reason", async () => {
    const { chat, adapter, of } = await running({ provider: "claude" });
    await chat.handle({ type: "followUp", text: "redirect", mode: "steer" });
    expect(adapter().interruptReasons).toEqual(["steer"]);
    await chat.handle({ type: "stop" });
    expect(adapter().interruptReasons).toEqual(["steer", undefined]);
    adapter().emit("turn_completed", { interrupted: true }); // a real Stop: no interrupt_reason
    await flush();
    expect(of("stopped")).toHaveLength(1);
    expect(of("restoreText").at(-1)?.text).toBe("redirect");
    expect(adapter().prompts).toHaveLength(1);
  });

  it("interrupt_reason: steer on turn_completed never shows as stopped (even if the steer chip was removed)", async () => {
    const { chat, adapter, of, records } = await running({ provider: "claude" });
    await chat.handle({ type: "followUp", text: "redirect", mode: "steer" });
    await chat.handle({ type: "removeQueued", index: 0, text: "redirect" });
    adapter().ui?.({ kind: "delta", itemId: "m1", text: "partial" });
    adapter().emit("turn_completed", { interrupted: true, interrupt_reason: "steer" });
    await flush();
    expect(of("stopped")).toEqual([]);
    expect(records[0].messages.at(-1)).toMatchObject({ role: "assistant", text: "partial" });
    expect(records[0].messages.at(-1)?.steps ?? []).not.toContain("(stopped)");
    expect(adapter().prompts).toHaveLength(1); // nothing left to send
  });
});

describe("ChatSession failed queued send (round 3)", () => {
  it("a failed queued send with nothing else queued restores just its text", async () => {
    const { chat, adapter, of } = await running();
    await chat.handle({ type: "followUp", text: "only", mode: "queue" });
    adapter().sendPrompt = async (_t, _a, options) => { if (options?.delivery) throw new Error("gone"); };
    adapter().emit("turn_completed");
    await flush();
    expect(of("restoreText")).toEqual([{ type: "restoreText", text: "only" }]);
    expect(of("restoreAttachments")).toEqual([]);
  });

  it("an idle prompt that fails still uses restoreAttachments (unchanged)", async () => {
    const h = setup({ prepare: (a) => { a.sendPrompt = async () => { throw new Error("spawn failed"); }; } });
    await h.chat.handle({ type: "prompt", text: "x" });
    expect(h.of("restoreAttachments")).toEqual([{ type: "restoreAttachments", text: "x", items: [] }]);
    expect(h.of("restoreText")).toEqual([]);
  });

  it("a queued message that fails to send comes back, and so does the rest of the queue", async () => {
    const { chat, adapter, of, ui } = await running();
    for (const text of ["a", "b", "c"]) await chat.handle({ type: "followUp", text, mode: "queue" });
    const original = adapter().sendPrompt.bind(adapter());
    adapter().sendPrompt = async (text, attachments, options) => {
      if (options?.delivery === "queued") throw new Error("Codex is gone");
      return original(text, attachments, options);
    };
    const from = ui.length;
    adapter().emit("turn_completed");
    await flush();
    const after = ui.slice(from).filter((m) => ["error", "turnDone", "queue", "restoreText", "restoreAttachments"].includes(m.type));
    const failure = after.slice(after.findIndex((m) => m.type === "error"));
    // Contract: error + turnDone, the cleared queue, then ONE restoreText (failed text first) and no restoreAttachments.
    expect(failure).toEqual([
      { type: "error", text: "Codex is gone" },
      { type: "turnDone" },
      { type: "queue", items: [] },
      { type: "restoreText", text: "a\n\nb\n\nc" }
    ]);
    expect(of("restoreAttachments")).toEqual([]);
    expect(of("restoreText")).toHaveLength(1);
    expect(adapter().prompts.map((p) => p.text)).toEqual(["first"]);
    // Idle again: the next prompt goes through.
    adapter().sendPrompt = original;
    await chat.handle({ type: "prompt", text: "retry" });
    expect(adapter().prompts.map((p) => p.text)).toEqual(["first", "retry"]);
  });
});

describe("ChatSession shows a crashed agent's stderr only in the UI (round 3)", () => {
  it("the error message is '<message>: <detail>' in the chat and in history", async () => {
    const { adapter, of, records } = await running();
    adapter().listener?.({ ...ev("error", { message: "Codex exited with code 1" }), detail: "Error: model overloaded" });
    await flush();
    expect(of("error").at(-1)).toEqual({ type: "error", text: "Codex exited with code 1: Error: model overloaded" });
    expect(records[0].messages.at(-1)).toMatchObject({ role: "error", text: "Codex exited with code 1: Error: model overloaded" });
    expect(of("turnDone").length).toBeGreaterThan(0); // still fatal
  });
});

describe("Capture never stores stderr (round 3)", () => {
  it("a crashed Codex's stderr reaches the chat but not the captured error event", async () => {
    const { PromptIQCapture } = await import("../src/capture");
    const stored: Array<Record<string, unknown>> = [];
    const proc = new AppServerProcess();
    const capture = new PromptIQCapture({ enqueue: async (e) => { stored.push(e as unknown as Record<string, unknown>); } }, { sessionId: "x", userId: "u1" }, false);
    const ui: ChatUiMessage[] = [];
    const registry = { create: () => new CodexAdapter("/w", () => proc) } as unknown as AgentRegistry;
    const port = { current: () => ({ signedIn: true, recording: true, canOpenAdmin: true }), onChange: () => ({ dispose: () => undefined }), signIn: () => undefined, enableCapture: () => undefined, open: () => undefined, signOut: () => undefined };
    const chat = new ChatSession(registry, (a) => a.onEvent((e) => void capture.onAgentEvent(e)), (m) => ui.push(m), port);
    await chat.handle({ type: "prompt", text: "hi" });
    await flush();
    proc.stderr.write("SECRET-STDERR token=abc123\n");
    await flush();
    proc.finish(1);
    await flush();
    expect(ui.filter((m) => m.type === "error").map((m) => (m as { text: string }).text)).toEqual(["Codex exited with code 1: SECRET-STDERR token=abc123"]);
    const error = stored.find((e) => e.event_type === "error")!;
    expect((error.payload as { message: string }).message).toBe("Codex exited with code 1");
    expect(JSON.stringify(stored)).not.toContain("SECRET-STDERR");
  });
});
