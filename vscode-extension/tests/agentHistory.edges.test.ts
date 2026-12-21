import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { ClaudeAdapter, type AgentAdapter, type AgentEvent, type AgentProvider, type AgentRegistry, type ResumeState } from "../src/agents";
import { ChatSession, type ChatUiMessage } from "../src/chat";
import { ChatHistoryStore, OpenChats } from "../src/history";
import { flush } from "./fakes";

/**
 * Edge cases of per-agent history around several views (sidebar + editor panel) on one store, the history file
 * itself, and capture across agent switches. Complements agentHistory.test.ts.
 */

const ev = (type: AgentEvent["type"], payload: Record<string, unknown> = {}): AgentEvent => ({
  id: Math.random().toString(), sessionId: "s", provider: "codex", type, timestamp: "", payload
});

let threads = 0;

class FakeAdapter implements AgentAdapter {
  readonly capabilities = { prompts: true, responses: true, streaming: true, toolCalls: true, fileChanges: true, permissions: true, acceptance: false };
  readonly listeners: Array<(event: AgentEvent) => void> = [];
  readonly prompts: string[] = [];
  disconnected = false;
  failConnect?: Error;
  readonly thread: string;
  constructor(readonly provider: AgentProvider, readonly resumedFrom?: ResumeState) {
    this.thread = resumedFrom?.sessionId ?? `${provider}-thread-${++threads}`;
  }
  async connect(): Promise<void> { if (this.failConnect) throw this.failConnect; }
  async sendPrompt(prompt: string): Promise<void> { this.prompts.push(prompt); }
  async disconnect(): Promise<void> { this.disconnected = true; }
  onEvent(listener: (event: AgentEvent) => void): void { this.listeners.push(listener); }
  resumeState(): ResumeState { return { sessionId: this.thread }; }
  emit(type: AgentEvent["type"], payload: Record<string, unknown> = {}): void { const event = ev(type, payload); for (const l of this.listeners) l(event); }
  answer(text: string): void {
    this.emit("response_received", { text });
    this.emit("turn_completed");
  }
}

const historyFile = () => path.join(mkdtempSync(path.join(tmpdir(), "piq-edges-")), "chats", "ws.json");

const port = {
  current: () => ({ signedIn: true, recording: true, canOpenAdmin: true }),
  onChange: () => ({ dispose: () => undefined }),
  signIn: () => undefined, enableCapture: () => undefined, open: () => undefined, signOut: () => undefined
};

function setup(history: ChatHistoryStore, prepare?: (adapter: FakeAdapter) => void) {
  const adapters: FakeAdapter[] = [];
  const registry = {
    create: (provider: AgentProvider, resume?: ResumeState) => {
      const adapter = new FakeAdapter(provider, resume);
      prepare?.(adapter);
      adapters.push(adapter);
      return adapter;
    }
  } as unknown as AgentRegistry;
  const ui: ChatUiMessage[] = [];
  const chat = new ChatSession(registry, () => undefined, (m) => ui.push(m), port, history);
  const of = <T extends ChatUiMessage["type"]>(type: T) => ui.filter((m) => m.type === type) as Array<Extract<ChatUiMessage, { type: T }>>;
  const adapter = (provider: AgentProvider) => adapters.filter((a) => a.provider === provider).at(-1)!;
  const view = () => {
    const last = ui.filter((m) => m.type === "reset" || m.type === "load").at(-1);
    return last?.type === "load"
      ? { provider: last.provider, messages: last.messages.map((m) => `${m.role}:${m.text}`) }
      : { provider: last?.provider, messages: [] as string[] };
  };
  return { chat, adapters, ui, of, adapter, view };
}

/** A view with one answered chat of `provider`. */
async function viewWithChat(history: ChatHistoryStore, provider: AgentProvider, text: string) {
  const h = setup(history);
  if (provider !== "codex") {
    await h.chat.handle({ type: "provider", provider });
  }
  await h.chat.handle({ type: "prompt", text });
  h.adapter(provider).answer(`${text} answer`);
  await flush();
  const record = (await history.list(false, provider)).find((c) => c.title === text)!;
  return { ...h, record };
}

describe("OpenChats registry", () => {
  it("tracks one chat per holder and only counts other holders", () => {
    const open = new OpenChats();
    let busy = false;
    const a = { isBusy: () => busy };
    const b = { isBusy: () => false };
    open.set(a, "x");
    expect(open.openElsewhere("x", a)).toBe(false);
    expect(open.openElsewhere("x", b)).toBe(true);
    expect(open.runningElsewhere("x", b)).toBe(false);
    busy = true;
    expect(open.runningElsewhere("x", b)).toBe(true);
    expect(open.runningElsewhere("x", a)).toBe(false);
    open.set(a, "y"); // a holder has one open chat: switching replaces it
    expect(open.openElsewhere("x", b)).toBe(false);
    expect(open.runningElsewhere("y", b)).toBe(true);
    open.set(a, undefined);
    expect(open.openElsewhere("y", b)).toBe(false);
  });
});

describe("Two views on one store", () => {
  it("switching in one view while the other runs that agent's last chat leaves it there (empty chat instead)", async () => {
    const history = new ChatHistoryStore(historyFile());
    const panel = await viewWithChat(history, "claude", "panel chat");
    await panel.chat.handle({ type: "prompt", text: "long panel turn" });
    expect(panel.chat.isBusy()).toBe(true);

    const sidebar = setup(history);
    await sidebar.chat.handle({ type: "provider", provider: "claude" });
    expect(sidebar.view()).toEqual({ provider: "claude", messages: [] });
    expect(sidebar.of("load")).toEqual([]);

    // The sidebar's own prompt goes to a new Claude conversation, never into the running one.
    await sidebar.chat.handle({ type: "prompt", text: "sidebar question" });
    const sidebarClaude = sidebar.adapter("claude");
    expect(sidebarClaude.resumedFrom).toBeUndefined();
    expect(sidebarClaude.prompts).toEqual(["sidebar question"]);
    sidebarClaude.answer("sidebar answer");
    panel.adapter("claude").answer("panel done");
    await flush();
    const titles = (await history.list(false, "claude")).map((c) => c.title).sort();
    expect(titles).toEqual(["panel chat", "sidebar question"]);
    const panelRecord = await history.get(panel.record.id);
    expect(panelRecord!.messages.map((m) => m.text)).toEqual(["panel chat", "panel chat answer", "long panel turn", "panel done"]);
  });

  it("closing a view while its turn runs releases the chat: another view can open and continue it", async () => {
    const history = new ChatHistoryStore(historyFile());
    const panel = await viewWithChat(history, "codex", "work");
    await panel.chat.handle({ type: "prompt", text: "more work" });
    const panelAdapter = panel.adapter("codex");

    const sidebar = setup(history);
    await sidebar.chat.handle({ type: "openChat", id: panel.record.id });
    expect(sidebar.of("load")).toEqual([]); // running in the panel

    // What panel.ts / sidebar.ts do on onDidDispose.
    panel.chat.close();
    await panel.chat.dispose();
    expect(panelAdapter.disconnected).toBe(true);

    await sidebar.chat.handle({ type: "openChat", id: panel.record.id });
    expect(sidebar.view().provider).toBe("codex");
    expect(sidebar.view().messages.slice(0, 3)).toEqual(["user:work", "assistant:work answer", "user:more work"]);
    await sidebar.chat.handle({ type: "prompt", text: "continue here" });
    expect(sidebar.adapter("codex").resumedFrom).toEqual({ sessionId: panelAdapter.thread });
    expect(sidebar.adapter("codex").prompts).toEqual(["continue here"]);
  });

  it("New chat in one view releases its chat for the other view", async () => {
    const history = new ChatHistoryStore(historyFile());
    const panel = await viewWithChat(history, "claude", "shared");
    const sidebar = setup(history);
    await sidebar.chat.handle({ type: "provider", provider: "claude" });
    expect(sidebar.view().messages).toEqual([]); // open in the panel

    await panel.chat.handle({ type: "newChat" });
    await sidebar.chat.handle({ type: "provider", provider: "codex" });
    // The panel's New chat also forgot Claude's last chat, so switching back shows an empty Claude chat...
    await sidebar.chat.handle({ type: "provider", provider: "claude" });
    expect(sidebar.view().messages).toEqual([]);
    // ...and History still offers it, now openable.
    await sidebar.chat.handle({ type: "openChat", id: panel.record.id });
    expect(sidebar.view().messages).toEqual(["user:shared", "assistant:shared answer"]);
  });

  it("a stop in one view does not affect the same chat idle in another view", async () => {
    const history = new ChatHistoryStore(historyFile());
    const panel = await viewWithChat(history, "codex", "task");
    const sidebar = setup(history);
    await sidebar.chat.handle({ type: "openChat", id: panel.record.id });
    await sidebar.chat.handle({ type: "stop" }); // nothing running in the sidebar
    await panel.chat.handle({ type: "prompt", text: "panel follow-up" });
    expect(panel.adapter("codex").prompts).toEqual(["task", "panel follow-up"]);
    expect(panel.chat.isBusy()).toBe(true);
  });

  it("deleting a chat that another view has open does not let that view bring it back", async () => {
    const history = new ChatHistoryStore(historyFile());
    const panel = await viewWithChat(history, "codex", "to delete");
    const sidebar = setup(history);
    await sidebar.chat.handle({ type: "deleteChat", id: panel.record.id });
    const refused = sidebar.of("notice").length > 0;

    // The panel keeps working in the chat it shows.
    await panel.chat.handle({ type: "prompt", text: "keep going" });
    panel.adapter("codex").answer("ok");
    await flush();
    await history.lastChat("codex"); // every queued write has landed

    const ids = (await history.list(true)).map((c) => c.id);
    // Either the delete is refused (with a notice) or the chat stays deleted; never silently resurrected.
    expect(refused || !ids.includes(panel.record.id)).toBe(true);
  });

  it("deleting a chat running in another view does not resurrect it when that turn ends", async () => {
    const history = new ChatHistoryStore(historyFile());
    const panel = await viewWithChat(history, "codex", "running one");
    await panel.chat.handle({ type: "prompt", text: "long" });
    const sidebar = setup(history);
    await sidebar.chat.handle({ type: "deleteChat", id: panel.record.id });
    const refused = sidebar.of("notice").length > 0;
    panel.adapter("codex").answer("done");
    await flush();
    await history.lastChat("codex");
    const ids = (await history.list(true)).map((c) => c.id);
    expect(refused || !ids.includes(panel.record.id)).toBe(true);
  });

  it("a view continuing a chat that another view advanced meanwhile resumes it fresh (not through its stale live agent)", async () => {
    const history = new ChatHistoryStore(historyFile());
    // The sidebar runs a chat; its agent process stays connected (idle).
    const sidebar = await viewWithChat(history, "claude", "conversation");
    const sidebarAgent = sidebar.adapter("claude");
    expect(sidebarAgent.disconnected).toBe(false);

    // The panel opens the same (idle) chat and continues it with its own agent.
    const panel = setup(history);
    await panel.chat.handle({ type: "openChat", id: sidebar.record.id });
    await panel.chat.handle({ type: "prompt", text: "panel turn" });
    panel.adapter("claude").answer("panel answer");
    await flush();

    // Back in the sidebar: the next prompt must not go to the stale process, which never saw the panel's turn.
    await sidebar.chat.handle({ type: "prompt", text: "sidebar again" });
    expect(sidebarAgent.prompts).toEqual(["conversation"]);
    expect(sidebar.adapter("claude")).not.toBe(sidebarAgent);
  });

  it("two views switching agents at the same time each end on their own agent with valid history", async () => {
    const history = new ChatHistoryStore(historyFile());
    const a = await viewWithChat(history, "codex", "a codex");
    await a.chat.handle({ type: "provider", provider: "claude" });
    await a.chat.handle({ type: "prompt", text: "a claude" });
    a.adapter("claude").answer("ok");
    await flush();
    const b = setup(history);
    await Promise.all([
      a.chat.handle({ type: "provider", provider: "codex" }),
      b.chat.handle({ type: "provider", provider: "claude" }),
      b.chat.handle({ type: "provider", provider: "gemini" })
    ]);
    expect(a.view()).toEqual({ provider: "codex", messages: ["user:a codex", "assistant:a codex answer"] });
    expect(b.view()).toEqual({ provider: "gemini", messages: [] });
  });
});

describe("Rapid agent switching in one view", () => {
  it("unawaited switches settle on the last agent, show only its last chat, and write a valid file", async () => {
    const file = historyFile();
    const history = new ChatHistoryStore(file);
    const h = await viewWithChat(history, "codex", "codex work");
    await h.chat.handle({ type: "provider", provider: "claude" });
    await h.chat.handle({ type: "prompt", text: "claude work" });
    h.adapter("claude").answer("ok");
    await flush();
    const before = h.ui.length;

    const order: AgentProvider[] = ["codex", "gemini", "claude", "codex", "claude", "gemini", "codex"];
    await Promise.all(order.map((provider) => h.chat.handle({ type: "provider", provider })));
    await history.lastChat("codex");

    expect(h.view()).toEqual({ provider: "codex", messages: ["user:codex work", "assistant:codex work answer"] });
    // Only the final switch restored a chat.
    expect(h.ui.slice(before).filter((m) => m.type === "load")).toHaveLength(1);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    const ids = Object.fromEntries((await history.list()).map((c) => [c.provider, c.id]));
    expect(saved.last).toEqual(ids);
    expect(saved.chats).toHaveLength(2);
  });

  it("concurrent setLastChat calls: the last call wins, in memory and on disk", async () => {
    const file = historyFile();
    const history = new ChatHistoryStore(file);
    const chats = Array.from({ length: 6 }, (_, i) => history.create("claude", `c${i}`));
    for (const c of chats) await history.save(c);
    await Promise.all([
      ...chats.map((c) => history.setLastChat("claude", c.id)),
      history.setLastChat("claude", undefined),
      history.setLastChat("claude", chats[2].id),
      history.setLastChat("codex", "not-a-codex-chat")
    ]);
    expect((await history.lastChat("claude"))?.id).toBe(chats[2].id);
    expect(JSON.parse(readFileSync(file, "utf8")).last).toEqual({ claude: chats[2].id, codex: "not-a-codex-chat" });
    expect(await history.lastChat("codex")).toBeUndefined(); // dangling pointer: not restored
    expect((await new ChatHistoryStore(file).lastChat("claude"))?.id).toBe(chats[2].id);
  });

  it("saves and last-chat writes interleaved never lose a chat", async () => {
    const file = historyFile();
    const history = new ChatHistoryStore(file);
    const writes: Array<Promise<void>> = [];
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      const c = history.create(i % 2 ? "claude" : "codex", `chat ${i}`);
      ids.push(c.id);
      writes.push(history.save(c), history.setLastChat(c.provider, c.id));
    }
    await Promise.all(writes);
    const reloaded = new ChatHistoryStore(file);
    expect((await reloaded.list()).map((c) => c.id).sort()).toEqual([...ids].sort());
    expect((await reloaded.lastChat("codex"))?.title).toBe("chat 18");
    expect((await reloaded.lastChat("claude"))?.title).toBe("chat 19");
  });
});

describe("History file robustness", () => {
  async function storeFrom(content: string) {
    const file = historyFile();
    const history = new ChatHistoryStore(file);
    await history.save(history.create("codex", "seed")); // creates the folder
    writeFileSync(file, content, "utf8");
    return { file, history: new ChatHistoryStore(file) };
  }

  it("corrupt or truncated JSON reads as empty, and the next write leaves a valid file", async () => {
    for (const content of ["{not json", '{"version":1,"chats":[{"id":"a","provider":"codex"', "", "null", "[]", '"str"']) {
      const { file, history } = await storeFrom(content);
      expect(await history.list(true)).toEqual([]);
      expect(await history.lastChat("codex")).toBeUndefined();
      await history.setLastChat("claude", "x");
      const fresh = history.create("claude", "after corruption");
      await history.save(fresh);
      const saved = JSON.parse(readFileSync(file, "utf8"));
      expect(saved).toMatchObject({ version: 1, last: { claude: "x" } });
      expect(saved.chats.map((c: { id: string }) => c.id)).toEqual([fresh.id]);
    }
  });

  it("odd 'last' values are ignored, valid entries kept", async () => {
    const record = { id: "c1", provider: "claude", title: "t", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messages: [] };
    const cases: Array<[unknown, string | undefined]> = [
      [null, undefined],
      ["c1", undefined],
      [42, undefined],
      [["c1"], undefined],
      [{ claude: 7 }, undefined],
      [{ claude: null, codex: "c1" }, undefined],
      [{ claude: "c1", bogus: "zzz" }, "c1"]
    ];
    for (const [last, expected] of cases) {
      const { history } = await storeFrom(JSON.stringify({ version: 1, chats: [record], last }));
      expect((await history.lastChat("claude"))?.id).toBe(expected);
      expect(await history.lastChat("codex")).toBeUndefined(); // "c1" is a Claude chat
      expect((await history.list()).map((c) => c.id)).toEqual(["c1"]);
    }
  });

  it("'chats' that is not an array reads as no chats but keeps the last pointers", async () => {
    const { file, history } = await storeFrom(JSON.stringify({ version: 1, chats: { nope: true }, last: { codex: "gone" } }));
    expect(await history.list(true)).toEqual([]);
    expect(await history.lastChat("codex")).toBeUndefined();
    await history.setLastChat("claude", "c");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ chats: [], last: { codex: "gone", claude: "c" } });
  });

  it("a switch whose history read fails still lands on an empty chat of the new agent", async () => {
    const history = new ChatHistoryStore(historyFile());
    const h = await viewWithChat(history, "codex", "codex chat");
    history.lastChat = async () => { throw new Error("disk gone"); };
    await h.chat.handle({ type: "provider", provider: "claude" });
    expect(h.view()).toEqual({ provider: "claude", messages: [] });
    await h.chat.handle({ type: "prompt", text: "still works" });
    expect(h.adapter("claude").prompts).toEqual(["still works"]);
  });

  it("a last-chat write that fails does not break the chat", async () => {
    const history = new ChatHistoryStore(historyFile());
    history.setLastChat = async () => { throw new Error("read-only"); };
    const h = setup(history);
    await h.chat.handle({ type: "prompt", text: "hello" });
    h.adapter("codex").answer("hi");
    await h.chat.handle({ type: "newChat" });
    await flush();
    expect(h.of("error")).toEqual([]);
    expect((await history.list()).map((c) => c.title)).toEqual(["hello"]);
  });

  it("a first prompt that fails to start leaves no last-chat pointer to the removed chat", async () => {
    const file = historyFile();
    const history = new ChatHistoryStore(file);
    const h = setup(history, (a) => { a.failConnect = new Error("cannot start"); });
    await h.chat.handle({ type: "provider", provider: "claude" });
    await h.chat.handle({ type: "prompt", text: "doomed" });
    await flush();
    await history.lastChat("claude");
    expect(await history.list(true)).toEqual([]);
    expect(JSON.parse(readFileSync(file, "utf8")).last).toEqual({});
    await h.chat.handle({ type: "provider", provider: "codex" });
    await h.chat.handle({ type: "provider", provider: "claude" });
    expect(h.view()).toEqual({ provider: "claude", messages: [] });
  });
});

/** Stream-json Claude process fake (control requests succeed). */
class FakeClaude {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = {
    write: (data: string): boolean => {
      for (const line of data.split("\n").filter((l) => l.trim())) {
        const message = JSON.parse(line) as Record<string, unknown>;
        if (message.type === "control_request" && (message.request as { subtype: string }).subtype !== "get_context_usage") {
          setImmediate(() => this.line({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } }));
        }
      }
      return true;
    },
    end: () => undefined
  };
  killed = false;
  once(): this { return this; }
  kill(): void { this.killed = true; }
  line(message: Record<string, unknown>): void { this.stdout.write(`${JSON.stringify(message)}\n`); }
}

const tick = async (n = 3) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
};

describe("Capture across agent switches", () => {
  function captureSetup(history: ChatHistoryStore) {
    const procs: FakeClaude[] = [];
    const adapters: AgentAdapter[] = [];
    const registry = {
      create: (provider: AgentProvider, resume?: ResumeState) => {
        const adapter = provider === "claude"
          ? new ClaudeAdapter("/work", () => { const p = new FakeClaude(); procs.push(p); return p as never; }, "claude", resume)
          : new FakeAdapter(provider, resume);
        adapters.push(adapter);
        return adapter;
      }
    } as unknown as AgentRegistry;
    const hooked: AgentAdapter[] = [];
    const recorded: Array<{ adapter: AgentAdapter; event: AgentEvent }> = [];
    // What connectAdapterToCapture does: subscribe to every event of every adapter, forever.
    const onAdapter = (adapter: AgentAdapter) => {
      hooked.push(adapter);
      adapter.onEvent((event) => recorded.push({ adapter, event }));
    };
    const ui: ChatUiMessage[] = [];
    const chat = new ChatSession(registry, onAdapter, (m) => ui.push(m), port, history);
    return { chat, procs, adapters, hooked, recorded, ui };
  }

  it("every adapter created across switches and reopened chats is handed to capture exactly once", async () => {
    const history = new ChatHistoryStore(historyFile());
    const h = captureSetup(history);
    await h.chat.handle({ type: "prompt", text: "codex 1" });
    (h.adapters[0] as FakeAdapter).answer("a");
    await h.chat.handle({ type: "provider", provider: "claude" });
    await h.chat.handle({ type: "prompt", text: "claude 1" });
    h.procs[0].line({ type: "assistant", message: { id: "m", model: "claude-x", content: [{ type: "text", text: "b" }] } });
    h.procs[0].line({ type: "result", subtype: "success", is_error: false, result: "b" });
    await tick();
    await h.chat.handle({ type: "provider", provider: "codex" }); // restores the Codex chat
    await h.chat.handle({ type: "prompt", text: "codex 2" });
    (h.adapters.at(-1) as FakeAdapter).answer("c");
    await h.chat.handle({ type: "provider", provider: "claude" }); // restores the Claude chat
    await h.chat.handle({ type: "prompt", text: "claude 2" });
    await tick();

    expect(h.adapters.map((a) => a.provider)).toEqual(["codex", "claude", "codex", "claude"]);
    expect(h.hooked).toEqual(h.adapters);
    expect(new Set(h.hooked).size).toBe(h.hooked.length);
    // Each prompt was recorded by the adapter that sent it.
    const prompts = h.recorded.filter((r) => r.event.type === "prompt_submitted").map((r) => [h.adapters.indexOf(r.adapter), r.event.payload.prompt ?? r.event.payload.text]);
    expect(prompts.map(([i]) => i)).toEqual([1, 3]); // the fakes don't emit prompt_submitted; Claude does
  });

  it("no events of the old Claude agent are recorded after switching away", async () => {
    const history = new ChatHistoryStore(historyFile());
    const h = captureSetup(history);
    await h.chat.handle({ type: "provider", provider: "claude" });
    await h.chat.handle({ type: "prompt", text: "claude work" });
    const proc = h.procs[0];
    proc.line({ type: "assistant", message: { id: "m", model: "claude-x", content: [{ type: "text", text: "done" }] } });
    proc.line({ type: "result", subtype: "success", is_error: false, result: "done" });
    await tick();
    const claude = h.adapters[0];

    await h.chat.handle({ type: "provider", provider: "codex" });
    expect(proc.killed).toBe(true);
    const count = h.recorded.filter((r) => r.adapter === claude).length;
    // The old process still prints (it was killed, but output was buffered).
    proc.line({ type: "assistant", message: { id: "late", model: "claude-x", content: [{ type: "text", text: "late text" }] } });
    proc.line({ type: "result", subtype: "success", is_error: false, result: "late text" });
    await tick();
    expect(h.recorded.filter((r) => r.adapter === claude)).toHaveLength(count);
    expect(h.ui.some((m) => m.type === "assistant" && m.text === "late text")).toBe(false);
  });
});

describe("History list per agent", () => {
  it("currentId is only set when the open chat belongs to the listed agent", async () => {
    const history = new ChatHistoryStore(historyFile());
    const h = await viewWithChat(history, "claude", "mine");
    await h.chat.handle({ type: "history", includeArchived: false });
    expect(h.of("history").at(-1)).toMatchObject({ provider: "claude", currentId: h.record.id });
    await h.chat.handle({ type: "provider", provider: "gemini" });
    await h.chat.handle({ type: "history", includeArchived: false });
    const listed = h.of("history").at(-1)!;
    expect(listed).toMatchObject({ provider: "gemini", chats: [] });
    expect(listed.currentId).toBeUndefined();
  });
});
