import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentAdapter, AgentControls, AgentEvent, AgentProvider, AgentRegistry, ResumeState } from "../src/agents";
import { ChatSession, type ChatUiMessage } from "../src/chat";
import { ChatHistoryStore } from "../src/history";
import { flush } from "./fakes";

/**
 * Claude Code and Codex in the same workspace keep separate histories: History lists only the selected agent's chats,
 * switching agents brings back that agent's own last chat, and nothing of one agent's conversation reaches the other.
 */

const ev = (type: AgentEvent["type"], payload: Record<string, unknown> = {}): AgentEvent => ({
  id: Math.random().toString(), sessionId: "s", provider: "codex", type, timestamp: "", payload
});

let threads = 0;

class FakeAdapter implements AgentAdapter {
  readonly capabilities = { prompts: true, responses: true, streaming: true, toolCalls: true, fileChanges: true, permissions: true, acceptance: false };
  listener?: (event: AgentEvent) => void;
  readonly prompts: string[] = [];
  disconnected = false;
  /** Optional native steer (Codex-like) and gates that keep steer()/disconnect() pending. */
  controls?: AgentControls;
  steer?: (text: string) => Promise<boolean>;
  disconnectGate?: Promise<void>;
  /** The agent's own conversation id: the resumed one, or a fresh one per adapter. */
  readonly thread: string;
  constructor(readonly provider: AgentProvider, readonly resumedFrom?: ResumeState) {
    this.thread = resumedFrom?.sessionId ?? `${provider}-thread-${++threads}`;
  }
  async connect(): Promise<void> {}
  async sendPrompt(prompt: string): Promise<void> { this.prompts.push(prompt); }
  async disconnect(): Promise<void> { this.disconnected = true; await this.disconnectGate; }
  onEvent(listener: (event: AgentEvent) => void): void { this.listener = listener; }
  resumeState(): ResumeState { return { sessionId: this.thread }; }
  emit(type: AgentEvent["type"], payload: Record<string, unknown> = {}): void { this.listener?.(ev(type, payload)); }
  /** One complete turn: an answer, then turn_completed. */
  answer(text: string): void {
    this.emit("response_received", { text });
    this.emit("turn_completed");
  }
}

const historyFile = () => path.join(mkdtempSync(path.join(tmpdir(), "piq-agents-")), "chats", "ws.json");

function gate<T = void>() {
  let open: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => { open = resolve; });
  return { promise, open };
}

/** Makes `history.lastChat` wait for the returned gate, so an agent switch stays pending. */
function slowLastChat(history: ChatHistoryStore) {
  const g = gate();
  const original = history.lastChat.bind(history);
  history.lastChat = async (provider: AgentProvider) => { await g.promise; return original(provider); };
  return g;
}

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
  const captured: AgentAdapter[] = [];
  const port = {
    current: () => ({ signedIn: true, recording: true, canOpenAdmin: true }),
    onChange: () => ({ dispose: () => undefined }),
    signIn: () => undefined, enableCapture: () => undefined, open: () => undefined, signOut: () => undefined
  };
  const chat = new ChatSession(registry, (a) => captured.push(a), (m) => ui.push(m), port, history);
  const of = <T extends ChatUiMessage["type"]>(type: T) => ui.filter((m) => m.type === type) as Array<Extract<ChatUiMessage, { type: T }>>;
  const adapter = (provider: AgentProvider) => adapters.filter((a) => a.provider === provider).at(-1)!;
  /** The chat view after the last reset/load: the agent picker and the messages it shows. */
  const view = () => {
    const last = ui.filter((m) => m.type === "reset" || m.type === "load").at(-1);
    return last?.type === "load"
      ? { provider: last.provider, messages: last.messages.map((m) => `${m.role}:${m.text}`) }
      : { provider: last?.provider, messages: [] as string[] };
  };
  const historyList = async (includeArchived = false) => {
    await chat.handle({ type: "history", includeArchived });
    return of("history").at(-1)!;
  };
  return { chat, adapters, ui, of, adapter, view, historyList, captured };
}

/** Codex chat "codex one" → "codex answer", then a Claude chat "claude one" → "claude answer". */
async function twoAgents(history: ChatHistoryStore) {
  const h = setup(history);
  await h.chat.handle({ type: "ready" });
  await h.chat.handle({ type: "prompt", text: "codex one" });
  h.adapter("codex").answer("codex answer");
  await h.chat.handle({ type: "provider", provider: "claude" });
  await h.chat.handle({ type: "prompt", text: "claude one" });
  h.adapter("claude").answer("claude answer");
  await flush();
  return h;
}

describe("History is per agent", () => {
  it("the History panel lists only the selected agent's chats and names the agent", async () => {
    const history = new ChatHistoryStore(historyFile());
    const h = await twoAgents(history);

    const claude = await h.historyList();
    expect(claude.provider).toBe("claude");
    expect(claude.chats.map((c) => [c.provider, c.title])).toEqual([["claude", "claude one"]]);

    await h.chat.handle({ type: "provider", provider: "codex" });
    const codex = await h.historyList();
    expect(codex.provider).toBe("codex");
    expect(codex.chats.map((c) => [c.provider, c.title])).toEqual([["codex", "codex one"]]);

    await h.chat.handle({ type: "provider", provider: "gemini" });
    const gemini = await h.historyList();
    expect(gemini).toMatchObject({ provider: "gemini", chats: [] });
  });

  it("archived chats and deletion stay per agent", async () => {
    let clock = new Date("2026-01-01T00:00:00Z");
    const history = new ChatHistoryStore(historyFile(), () => clock);
    const old = history.create("claude", "old claude work");
    await history.save(old);
    await history.save(history.create("codex", "old codex work"));
    clock = new Date("2026-06-01T00:00:00Z");
    const recent = history.create("claude", "recent claude work");
    await history.save(recent);

    expect((await history.list(false, "claude")).map((c) => c.title)).toEqual(["recent claude work"]);
    expect((await history.list(true, "claude")).map((c) => [c.title, c.archived])).toEqual([["recent claude work", false], ["old claude work", true]]);
    expect((await history.list(true, "codex")).map((c) => c.title)).toEqual(["old codex work"]);

    const h = setup(history);
    await h.chat.handle({ type: "provider", provider: "claude" });
    await h.chat.handle({ type: "deleteChat", id: old.id, includeArchived: true });
    const after = h.of("history").at(-1)!;
    expect(after).toMatchObject({ provider: "claude", includeArchived: true });
    expect(after.chats.map((c) => c.title)).toEqual(["recent claude work"]);
    expect((await history.list(true)).map((c) => c.title).sort()).toEqual(["old codex work", "recent claude work"]);
  });
});

describe("Switching agents", () => {
  it("restores each agent's own last chat, and continues that agent's conversation", async () => {
    const history = new ChatHistoryStore(historyFile());
    const h = await twoAgents(history);
    const codexThread = h.adapter("codex").thread;
    const claudeThread = h.adapter("claude").thread;

    await h.chat.handle({ type: "provider", provider: "codex" });
    expect(h.view()).toEqual({ provider: "codex", messages: ["user:codex one", "assistant:codex answer"] });
    expect(h.adapter("claude").disconnected).toBe(true);

    await h.chat.handle({ type: "prompt", text: "codex two" });
    const codex = h.adapter("codex");
    expect(codex.resumedFrom).toEqual({ sessionId: codexThread }); // the same Codex thread, resumed
    expect(codex.prompts).toEqual(["codex two"]);
    codex.answer("codex answer 2");

    await h.chat.handle({ type: "provider", provider: "claude" });
    expect(h.view()).toEqual({ provider: "claude", messages: ["user:claude one", "assistant:claude answer"] });
    await h.chat.handle({ type: "prompt", text: "claude two" });
    expect(h.adapter("claude").resumedFrom).toEqual({ sessionId: claudeThread });
    expect(h.adapter("claude").prompts).toEqual(["claude two"]);
    // Every adapter is still handed to capture.
    expect(h.captured).toEqual(h.adapters);
  });

  it("an agent with no earlier chat starts empty", async () => {
    const history = new ChatHistoryStore(historyFile());
    const h = setup(history);
    await h.chat.handle({ type: "prompt", text: "codex one" });
    h.adapter("codex").answer("ok");
    const before = h.ui.length;
    await h.chat.handle({ type: "provider", provider: "claude" });
    const after = h.ui.slice(before);
    expect(after.filter((m) => m.type === "reset")).toEqual([{ type: "reset", provider: "claude" }]);
    expect(after.some((m) => m.type === "load")).toBe(false);
    expect(h.view()).toEqual({ provider: "claude", messages: [] });
  });

  it("never mixes messages or sends one agent's context to the other", async () => {
    const history = new ChatHistoryStore(historyFile());
    const h = await twoAgents(history);
    const [codexAdapter, claudeAdapter] = h.adapters;

    // Each agent only ever received its own prompts; Claude started a fresh conversation (nothing resumed).
    expect(codexAdapter.prompts).toEqual(["codex one"]);
    expect(claudeAdapter.prompts).toEqual(["claude one"]);
    expect(claudeAdapter.resumedFrom).toBeUndefined();

    // A late event from the agent that was switched away from never lands in the other chat.
    codexAdapter.emit("response_received", { text: "late codex text" });
    codexAdapter.emit("turn_completed");
    await h.chat.handle({ type: "provider", provider: "codex" });
    await h.chat.handle({ type: "provider", provider: "claude" });
    await flush();

    const chats = await Promise.all((await history.list()).map((c) => history.get(c.id)));
    const byProvider = Object.fromEntries(chats.map((c) => [c!.provider, { resume: c!.resume, messages: c!.messages.map((m) => m.text) }]));
    expect(byProvider).toEqual({
      codex: { resume: { sessionId: codexAdapter.thread }, messages: ["codex one", "codex answer"] },
      claude: { resume: { sessionId: claudeAdapter.thread }, messages: ["claude one", "claude answer"] }
    });
    expect(h.view()).toEqual({ provider: "claude", messages: ["user:claude one", "assistant:claude answer"] });
    expect(h.ui.some((m) => m.type === "assistant" && m.text === "late codex text")).toBe(false);
  });

  it("is refused while a turn runs: the picker is set back and the turn keeps going", async () => {
    const history = new ChatHistoryStore(historyFile());
    const h = setup(history);
    await h.chat.handle({ type: "prompt", text: "long task" });
    const codex = h.adapter("codex");
    const before = h.ui.length;

    await h.chat.handle({ type: "provider", provider: "claude" });
    expect(h.ui.slice(before)).toEqual([
      { type: "provider", provider: "codex" },
      { type: "notice", text: expect.stringMatching(/before switching agents/) }
    ]);
    expect(codex.disconnected).toBe(false);
    expect(h.adapters).toHaveLength(1);

    // The follow-up and the answer still belong to the Codex turn.
    await h.chat.handle({ type: "followUp", text: "also add tests", mode: "queue" });
    codex.answer("done");
    await flush(); // the queued follow-up is sent once the turn ends
    expect(codex.prompts).toEqual(["long task", "also add tests"]);
    codex.answer("tests added");
    await flush();
    const [saved] = await history.list(false, "codex");
    expect((await history.get(saved.id))!.messages.map((m) => m.text)).toEqual(["long task", "done", "also add tests", "tests added"]);
    expect(await history.list(false, "claude")).toEqual([]);

    // Once idle, switching works.
    await h.chat.handle({ type: "provider", provider: "claude" });
    expect(codex.disconnected).toBe(true);
    expect(h.view()).toEqual({ provider: "claude", messages: [] });
  });

  it("is refused while the first prompt is still starting (running is set before any await)", async () => {
    const history = new ChatHistoryStore(historyFile());
    const h = setup(history);
    const sending = h.chat.handle({ type: "prompt", text: "start" });
    await h.chat.handle({ type: "provider", provider: "claude" });
    await sending;
    expect(h.of("provider")).toEqual([{ type: "provider", provider: "codex" }]);
    expect(h.adapters.map((a) => [a.provider, a.disconnected])).toEqual([["codex", false]]);
  });

  it("is refused while only a steer is in flight (the turn already ended)", async () => {
    const history = new ChatHistoryStore(historyFile());
    const steering = gate<boolean>();
    const h = setup(history, (a) => {
      a.controls = { stop: true, steer: "native" };
      a.steer = () => steering.promise;
    });
    await h.chat.handle({ type: "prompt", text: "task" });
    const codex = h.adapter("codex");
    const followUp = h.chat.handle({ type: "followUp", text: "and docs", mode: "steer" });
    codex.answer("done"); // the turn ends while the steer is still in flight
    expect(h.chat.isBusy()).toBe(true);

    await h.chat.handle({ type: "provider", provider: "claude" });
    expect(h.of("provider")).toEqual([{ type: "provider", provider: "codex" }]);
    expect(codex.disconnected).toBe(false);

    steering.open(true);
    await followUp;
    expect(h.chat.isBusy()).toBe(false);
    await h.chat.handle({ type: "provider", provider: "claude" });
    expect(codex.disconnected).toBe(true);
    expect(h.view().provider).toBe("claude");
  });

  it("New chat leaves the agent on an empty chat that switching back returns to", async () => {
    const history = new ChatHistoryStore(historyFile());
    const h = await twoAgents(history);
    await h.chat.handle({ type: "newChat" }); // Claude: empty chat
    await h.chat.handle({ type: "provider", provider: "codex" });
    expect(h.view().messages).toEqual(["user:codex one", "assistant:codex answer"]);
    await h.chat.handle({ type: "provider", provider: "claude" });
    expect(h.view()).toEqual({ provider: "claude", messages: [] });
    // The Claude chat is still in Claude's history.
    expect((await h.historyList()).chats.map((c) => c.title)).toEqual(["claude one"]);
  });

  it("opening a chat from History makes it the agent's last chat", async () => {
    const history = new ChatHistoryStore(historyFile());
    const h = await twoAgents(history);
    await h.chat.handle({ type: "newChat" });
    await h.chat.handle({ type: "prompt", text: "claude two" });
    h.adapter("claude").answer("second answer");
    await flush();
    const first = (await history.list(false, "claude")).find((c) => c.title === "claude one")!;
    await h.chat.handle({ type: "openChat", id: first.id });
    await h.chat.handle({ type: "provider", provider: "codex" });
    await h.chat.handle({ type: "provider", provider: "claude" });
    expect(h.view().messages).toEqual(["user:claude one", "assistant:claude answer"]);
  });
});

describe("Last chat per agent is persisted", () => {
  it("survives a reload: a new store and view on the same file restores each agent's chat", async () => {
    const file = historyFile();
    const history = new ChatHistoryStore(file);
    const h = await twoAgents(history);
    await history.lastChat("claude"); // waits for every queued write
    const ids = Object.fromEntries((await history.list()).map((c) => [c.provider, c.id]));
    expect(JSON.parse(readFileSync(file, "utf8")).last).toEqual(ids);

    // VS Code reloads: fresh store, fresh view.
    const reloaded = setup(new ChatHistoryStore(file));
    await reloaded.chat.handle({ type: "ready" });
    await reloaded.chat.handle({ type: "provider", provider: "claude" });
    expect(reloaded.view()).toEqual({ provider: "claude", messages: ["user:claude one", "assistant:claude answer"] });
    await reloaded.chat.handle({ type: "prompt", text: "claude after reload" });
    expect(reloaded.adapter("claude").resumedFrom).toEqual({ sessionId: h.adapter("claude").thread });
    reloaded.adapter("claude").answer("ok");
    await reloaded.chat.handle({ type: "provider", provider: "codex" });
    expect(reloaded.view()).toEqual({ provider: "codex", messages: ["user:codex one", "assistant:codex answer"] });
  });

  it("a deleted or archived last chat is not restored", async () => {
    let clock = new Date("2026-01-01T00:00:00Z");
    const file = historyFile();
    const history = new ChatHistoryStore(file, () => clock);
    const codex = history.create("codex", "codex work");
    const claude = history.create("claude", "claude work");
    await history.save(codex);
    await history.save(claude);
    await history.setLastChat("codex", codex.id);
    await history.setLastChat("claude", claude.id);
    expect((await history.lastChat("codex"))?.id).toBe(codex.id);

    await history.remove(codex.id);
    expect(await history.lastChat("codex")).toBeUndefined();
    expect(JSON.parse(readFileSync(file, "utf8")).last).toEqual({ claude: claude.id });

    clock = new Date("2026-06-01T00:00:00Z"); // 90+ days untouched: archived
    expect(await history.lastChat("claude")).toBeUndefined();
    const h = setup(history);
    await h.chat.handle({ type: "provider", provider: "claude" });
    expect(h.view()).toEqual({ provider: "claude", messages: [] });
  });

  it("never restores a chat of another agent, and reads history files written before this change", async () => {
    const file = historyFile();
    const history = new ChatHistoryStore(file);
    const codex = history.create("codex", "codex work");
    await history.save(codex);
    await history.setLastChat("claude", codex.id); // a corrupted pointer
    expect(await history.lastChat("claude")).toBeUndefined();

    writeFileSync(file, JSON.stringify({ version: 1, chats: [codex] }), "utf8"); // no "last" yet
    const legacy = new ChatHistoryStore(file);
    expect(await legacy.lastChat("codex")).toBeUndefined();
    expect((await legacy.list()).map((c) => c.id)).toEqual([codex.id]);
    await legacy.setLastChat("codex", codex.id);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ version: 1, last: { codex: codex.id } });
  });

  it("setting an unchanged last chat does not rewrite the file", async () => {
    const file = historyFile();
    const history = new ChatHistoryStore(file);
    const chat = history.create("codex", "x");
    await history.save(chat);
    await history.setLastChat("codex", chat.id);
    writeFileSync(file, JSON.stringify({ version: 1, chats: [], last: {}, marker: true }), "utf8");
    await history.setLastChat("codex", chat.id);
    expect(JSON.parse(readFileSync(file, "utf8")).marker).toBe(true);
  });
});

describe("Switching races", () => {
  it("a prompt sent while the switch is still reading history goes to a fresh chat of the new agent, shown on its own", async () => {
    const history = new ChatHistoryStore(historyFile());
    const h = await twoAgents(history);
    await h.chat.handle({ type: "provider", provider: "codex" });
    const slow = slowLastChat(history);
    const before = h.ui.length;
    const switching = h.chat.handle({ type: "provider", provider: "claude" });
    // The empty Claude chat (and fresh controls) are shown before anything else can happen.
    expect(h.ui.slice(before).map((m) => m.type)).toEqual(["reset", "controls", "queue", "agentSettings"]);
    await h.chat.handle({ type: "prompt", text: "fresh claude question" });
    slow.open();
    await switching;
    const claude = h.adapter("claude");
    expect(claude.resumedFrom).toBeUndefined(); // not the restored chat, and nothing of Codex's
    expect(claude.prompts).toEqual(["fresh claude question"]);
    expect(h.ui.slice(before).some((m) => m.type === "load")).toBe(false); // the restore did not replace it
    claude.answer("ok");
    await flush();
    expect((await history.list(false, "claude")).map((c) => c.title)).toEqual(["fresh claude question", "claude one"]);
  });

  it("New chat or a chat opened from History during a pending switch is not replaced by the restore", async () => {
    const history = new ChatHistoryStore(historyFile());
    const h = await twoAgents(history);
    await h.chat.handle({ type: "provider", provider: "codex" });

    let slow = slowLastChat(history);
    let switching = h.chat.handle({ type: "provider", provider: "claude" });
    await h.chat.handle({ type: "newChat" });
    slow.open();
    await switching;
    expect(h.view()).toEqual({ provider: "claude", messages: [] });

    await h.chat.handle({ type: "provider", provider: "codex" });
    const codexChat = (await history.list(false, "codex"))[0];
    await h.chat.handle({ type: "provider", provider: "claude" }); // back on the empty Claude chat
    slow = slowLastChat(history);
    switching = h.chat.handle({ type: "provider", provider: "gemini" });
    await h.chat.handle({ type: "openChat", id: codexChat.id });
    slow.open();
    await switching;
    expect(h.view()).toEqual({ provider: "codex", messages: ["user:codex one", "assistant:codex answer"] });
  });

  it("openChat re-checks for a running turn after detaching the old agent", async () => {
    const history = new ChatHistoryStore(historyFile());
    const detach = gate();
    const h = await twoAgents(history);
    const other = (await history.list(false, "claude"))[0];
    await h.chat.handle({ type: "newChat" });
    await h.chat.handle({ type: "prompt", text: "second claude chat" });
    h.adapter("claude").answer("ok");
    h.adapter("claude").disconnectGate = detach.promise;
    const loadsBefore = h.of("load").length;

    const old = h.adapter("claude");
    const opening = h.chat.handle({ type: "openChat", id: other.id });
    await flush(); // openChat has read the record and is now waiting for the old adapter to detach
    expect(old.disconnected).toBe(true);
    await h.chat.handle({ type: "prompt", text: "keep going here" }); // arrives while the old adapter detaches
    detach.open();
    await opening;
    expect(h.of("load")).toHaveLength(loadsBefore); // the running turn's chat stays shown
    const current = h.adapter("claude");
    expect(current).not.toBe(old);
    expect(current.prompts).toEqual(["keep going here"]);
    expect(current.resumedFrom).toEqual({ sessionId: old.thread }); // the same (second) Claude chat continues
  });
});

describe("Several views (sidebar and editor tabs) share one history", () => {
  it("switching agents never restores a chat that is open in another view", async () => {
    const history = new ChatHistoryStore(historyFile());
    const panel = await twoAgents(history); // the panel keeps the Claude chat open
    const sidebar = setup(history);
    await sidebar.chat.handle({ type: "ready" });
    await sidebar.chat.handle({ type: "provider", provider: "claude" });
    expect(sidebar.view()).toEqual({ provider: "claude", messages: [] });
    await sidebar.chat.handle({ type: "provider", provider: "codex" }); // the Codex chat isn't open anywhere
    expect(sidebar.view().messages).toEqual(["user:codex one", "assistant:codex answer"]);

    // Once the panel closes, its chat can be restored elsewhere.
    panel.chat.close();
    await sidebar.chat.handle({ type: "provider", provider: "claude" });
    expect(sidebar.view().messages).toEqual(["user:claude one", "assistant:claude answer"]);
  });

  it("a chat running in another view can't be opened, nor continued from a view that already shows it", async () => {
    const history = new ChatHistoryStore(historyFile());
    const panel = await twoAgents(history);
    const claudeChat = (await history.list(false, "claude"))[0];
    const sidebar = setup(history);
    await sidebar.chat.handle({ type: "provider", provider: "claude" });

    // Idle elsewhere: it can be opened.
    await sidebar.chat.handle({ type: "openChat", id: claudeChat.id });
    expect(sidebar.view().messages).toEqual(["user:claude one", "assistant:claude answer"]);

    // The panel starts a turn on it: the sidebar can't send into the same conversation.
    await panel.chat.handle({ type: "prompt", text: "panel turn" });
    const before = sidebar.ui.length;
    await sidebar.chat.handle({ type: "prompt", text: "sidebar turn" });
    expect(sidebar.adapters).toHaveLength(0);
    expect(sidebar.ui.slice(before)).toEqual([
      { type: "notice", text: expect.stringMatching(/running in another PromptyQ view/) },
      { type: "restoreAttachments", text: "sidebar turn", items: [] },
      { type: "turnDone" }
    ]);
    expect(sidebar.chat.isBusy()).toBe(false);

    // A third view can't open it while it runs.
    const tab = setup(history);
    await tab.chat.handle({ type: "openChat", id: claudeChat.id });
    expect(tab.of("load")).toEqual([]);
    expect(tab.of("notice").map((n) => n.text)).toEqual([expect.stringMatching(/running in another PromptyQ view/)]);

    // After the panel's turn ends, the sidebar can continue it.
    panel.adapter("claude").answer("panel done");
    await sidebar.chat.handle({ type: "prompt", text: "sidebar turn" });
    expect(sidebar.adapter("claude").prompts).toEqual(["sidebar turn"]);
  });

  it("a view re-shown mid-turn is told the turn is still running", async () => {
    const history = new ChatHistoryStore(historyFile());
    const h = setup(history);
    await h.chat.handle({ type: "prompt", text: "long task" });
    await h.chat.handle({ type: "ready" });
    expect(h.of("load").at(-1)).toMatchObject({ provider: "codex", running: true });
    h.adapter("codex").answer("done");
    await h.chat.handle({ type: "ready" });
    expect(h.of("load").at(-1)).not.toHaveProperty("running");
  });
});
