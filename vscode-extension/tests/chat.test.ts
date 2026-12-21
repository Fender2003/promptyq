import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentAdapter, AgentEvent, AgentRegistry, ResumeState } from "../src/agents";
import { ChatSession, type ChatUiMessage, chatHtml, toChatMessage } from "../src/chat";
import { ChatHistoryStore } from "../src/history";

const ev = (type: AgentEvent["type"], payload: Record<string, unknown> = {}): AgentEvent => ({
  id: Math.random().toString(), sessionId: "s", provider: "codex", type, timestamp: "", payload
});

class FakeAdapter implements AgentAdapter {
  readonly provider = "codex" as const;
  readonly capabilities = { prompts: true, responses: true, streaming: true, toolCalls: true, fileChanges: true, permissions: true, acceptance: false };
  listener?: (event: AgentEvent) => void;
  prompts: string[] = [];
  disconnected = false;
  answered: Array<{ requestId: string; answer: { optionId: string; answers?: Record<string, string[]>; content?: Record<string, unknown> } }> = [];
  constructor(public readonly resumedFrom?: ResumeState) {}
  async connect(): Promise<void> {}
  async sendPrompt(prompt: string): Promise<void> { this.prompts.push(prompt); }
  async disconnect(): Promise<void> { this.disconnected = true; }
  onEvent(listener: (event: AgentEvent) => void): void { this.listener = listener; }
  resumeState(): ResumeState { return this.resumedFrom ?? { sessionId: "thread-1" }; }
  answerApproval(requestId: string, answer: { optionId: string; answers?: Record<string, string[]>; content?: Record<string, unknown> }): void {
    this.answered.push({ requestId, answer });
  }
}

/** The conversation part of what the webview got (composer state like `controls`/`queue` left out). */
const conversation = (ui: ChatUiMessage[]) => ui.filter((m) => m.type !== "controls" && m.type !== "queue" && m.type !== "agentSettings");

function setup(history?: ChatHistoryStore) {
  const adapters: FakeAdapter[] = [];
  const registry = { create: (_p: string, resume?: ResumeState) => { const a = new FakeAdapter(resume); adapters.push(a); return a; } } as unknown as AgentRegistry;
  const captured: AgentAdapter[] = [];
  const ui: ChatUiMessage[] = [];
  const openedUrls: string[] = [];
  const setup = { current: () => ({ signedIn: true, recording: true, canOpenAdmin: true }), onChange: () => ({ dispose: () => undefined }), signIn: () => undefined, enableCapture: () => undefined, open: () => undefined, signOut: () => undefined, openExternal: (url: string) => openedUrls.push(url) };
  const chat = new ChatSession(registry, (a) => captured.push(a), (m) => ui.push(m), setup, history);
  return { chat, adapters, captured, ui, openedUrls };
}

describe("toChatMessage", () => {
  it("keeps answers and summarises activity, hiding lifecycle noise", () => {
    expect(toChatMessage(ev("response_received", { text: " Hello " }))).toEqual({ type: "assistant", text: "Hello" });
    expect(toChatMessage(ev("command_completed", { item: { type: "command_execution", command: "npm test" } }))).toEqual({ type: "activity", label: "Ran npm test" });
    expect(toChatMessage(ev("tool_completed", { item: { type: "command_execution" } }))).toBeUndefined();
    expect(toChatMessage(ev("file_changed", { item: { changes: [{}, {}] } }))).toEqual({ type: "activity", label: "Edited 2 files" });
    for (const type of ["session_started", "prompt_submitted", "turn_started", "command_started", "tool_started", "diff_snapshot"] as const) {
      expect(toChatMessage(ev(type))).toBeUndefined();
    }
  });
});

describe("ChatSession", () => {
  it("routes prompts to the agent, wires capture, and shows only the conversation", async () => {
    const { chat, adapters, captured, ui } = setup();
    await chat.handle({ type: "prompt", text: "explain the repo" });
    const adapter = adapters[0];
    expect(adapter.prompts).toEqual(["explain the repo"]);
    expect(captured).toEqual([adapter]);

    adapter.listener?.(ev("turn_started"));
    adapter.listener?.(ev("response_received", { text: "Looking around…" }));
    adapter.listener?.(ev("command_completed", { item: { command: "ls" } }));
    adapter.listener?.(ev("response_received", { text: "It is a recipe app." }));
    adapter.listener?.(ev("response_received", { text: "It is a recipe app." }));
    adapter.listener?.(ev("turn_completed"));

    expect(conversation(ui)).toEqual([
      { type: "assistant", text: "Looking around…" },
      { type: "activity", label: "Ran ls" },
      { type: "assistant", text: "It is a recipe app." },
      { type: "turnDone" }
    ]);
  });

  it("ignores prompts while a turn is running and ends the turn on fatal errors", async () => {
    const { chat, adapters, ui } = setup();
    await chat.handle({ type: "prompt", text: "one" });
    await chat.handle({ type: "prompt", text: "two" });
    expect(adapters[0].prompts).toEqual(["one"]);

    adapters[0].listener?.(ev("error", { message: "Codex exited with code 1" }));
    expect(conversation(ui)).toEqual([{ type: "error", text: "Codex exited with code 1" }, { type: "turnDone" }]);
    await chat.handle({ type: "prompt", text: "three" });
    expect(adapters[0].prompts).toEqual(["one", "three"]);
  });

  it("starts a fresh agent session on new chat and drops events from the old one", async () => {
    const { chat, adapters, ui } = setup();
    await chat.handle({ type: "prompt", text: "one" });
    await chat.handle({ type: "newChat" });
    expect(adapters[0].disconnected).toBe(true);
    adapters[0].listener?.(ev("response_received", { text: "late" }));
    expect(conversation(ui)).toEqual([{ type: "reset", provider: "codex" }]);
  });

  it("posts approval cards, routes answers to the adapter and records the decision as a step", async () => {
    const history = new ChatHistoryStore(path.join(mkdtempSync(path.join(tmpdir(), "piq-chat-")), "h.json"));
    const { chat, adapters, ui } = setup(history);
    await chat.handle({ type: "prompt", text: "go" });
    const adapter = adapters[0];

    const prompt = {
      requestId: "r1",
      kind: "command" as const,
      title: "Codex wants to run a command",
      command: "rm -rf /tmp/x",
      options: [{ id: "accept", label: "Yes" }, { id: "decline", label: "No" }]
    };
    adapter.listener?.(ev("permission_request", { request_id: "r1", method: "item/commandExecution/requestApproval", request_kind: "command", prompt, params: {} }));
    expect(ui.at(-1)).toEqual({ type: "approval", prompt });

    // Stale/unknown request ids are ignored.
    await chat.handle({ type: "approvalAnswer", requestId: "nope", optionId: "accept" });
    await chat.handle({ type: "approvalAnswer", requestId: 42, optionId: "accept" });
    expect(adapter.answered).toEqual([]);

    await chat.handle({ type: "approvalAnswer", requestId: "r1", optionId: "accept" });
    expect(adapter.answered).toEqual([{ requestId: "r1", answer: { optionId: "accept" } }]);
    // Answering twice (double click / stale webview) is dropped too.
    await chat.handle({ type: "approvalAnswer", requestId: "r1", optionId: "decline" });
    expect(adapter.answered).toHaveLength(1);

    adapter.listener?.(ev("permission_decision", { request_id: "r1", decision: "accept", scope: "once", command: "rm -rf /tmp/x" }));
    expect(ui.at(-1)).toMatchObject({ type: "approvalResolved", requestId: "r1", label: "Allowed" });

    adapter.listener?.(ev("response_received", { text: "done" }));
    adapter.listener?.(ev("turn_completed"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const record = (await history.list())[0];
    const saved = (await history.get(record.id))!;
    expect(saved.messages.at(-1)?.steps).toContain("Allowed: rm -rf /tmp/x");
  });

  it("opens only the url that belongs to a currently open mcpUrl card", async () => {
    const { chat, adapters, openedUrls } = setup();
    await chat.handle({ type: "prompt", text: "go" });
    const prompt = {
      requestId: "m1",
      kind: "mcpUrl" as const,
      title: "mcp1 wants to open a link",
      url: "https://example.com/auth",
      options: [{ id: "accept", label: "Accept" }]
    };
    adapters[0].listener?.(ev("permission_request", { request_id: "m1", method: "mcpServer/elicitation/request", request_kind: "mcpUrl", prompt, params: {} }));

    // Arbitrary webview links (even valid https) are ignored.
    await chat.handle({ type: "openExternal", url: "https://evil.example.com" });
    await chat.handle({ type: "openExternal", url: "javascript:alert(1)" });
    expect(openedUrls).toEqual([]);

    // The card's own link opens through the host.
    await chat.handle({ type: "openExternal", url: "https://example.com/auth" });
    expect(openedUrls).toEqual(["https://example.com/auth"]);

    // Once the card is resolved the link is no longer openable.
    adapters[0].listener?.(ev("permission_decision", { request_id: "m1", decision: "accept", scope: "once" }));
    await chat.handle({ type: "openExternal", url: "https://example.com/auth" });
    expect(openedUrls).toEqual(["https://example.com/auth"]);
  });
});

describe("chat history", () => {
  it("saves conversations and reopens them later in the same agent conversation", async () => {
    const history = new ChatHistoryStore(path.join(mkdtempSync(path.join(tmpdir(), "piq-chat-")), "h.json"));
    const { chat, adapters, ui } = setup(history);
    await chat.handle({ type: "prompt", text: "build the orders endpoint" });
    adapters[0].listener?.(ev("response_received", { text: "Planning…" }));
    adapters[0].listener?.(ev("command_completed", { item: { command: "ls" } }));
    adapters[0].listener?.(ev("response_received", { text: "Done: GET /orders added." }));
    adapters[0].listener?.(ev("turn_completed"));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const [saved] = await history.list();
    expect(saved.title).toBe("build the orders endpoint");
    const record = (await history.get(saved.id))!;
    expect(record.messages.map((m) => [m.role, m.text])).toEqual([["user", "build the orders endpoint"], ["assistant", "Done: GET /orders added."]]);
    expect(record.messages[1].steps).toEqual(["Planning…", "Ran ls"]);
    expect(record.resume).toEqual({ sessionId: "thread-1" });

    await chat.handle({ type: "newChat" });
    expect(adapters[0].disconnected).toBe(true);
    await chat.handle({ type: "history" });
    const listed = ui.filter((m) => m.type === "history").pop() as Extract<ChatUiMessage, { type: "history" }>;
    expect(listed.chats.map((c) => c.id)).toEqual([saved.id]);

    // Next day: reopen it from History and continue the same Codex thread.
    await chat.handle({ type: "openChat", id: saved.id });
    const loaded = ui.filter((m) => m.type === "load").pop() as Extract<ChatUiMessage, { type: "load" }>;
    expect(loaded.messages).toHaveLength(2);
    await chat.handle({ type: "prompt", text: "now add pagination" });
    expect(adapters[1].resumedFrom).toEqual({ sessionId: "thread-1" });
    expect(adapters[1].prompts).toEqual(["now add pagination"]);
    adapters[1].listener?.(ev("turn_completed"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await history.get(saved.id))!.messages.map((m) => m.text)).toContain("now add pagination");
    expect(await history.list()).toHaveLength(1);
  });
});

describe("chatHtml", () => {
  it("locks the webview down with a nonce-based CSP", () => {
    const html = chatHtml("vscode-resource:", "chat.js", "chat.css");
    const nonce = html.match(/nonce-([^']+)'/)?.[1];
    expect(nonce).toBeTruthy();
    expect(html).toContain(`<script nonce="${nonce}" src="chat.js">`);
    expect(html).toContain("default-src 'none'");
  });
});

describe("setup banner", () => {
  it("shows sign-in/recording state, follows changes and forwards the buttons", async () => {
    const state: { signedIn: boolean; recording: boolean; email?: string; canOpenAdmin: boolean } = { signedIn: false, recording: false, canOpenAdmin: false };
    const listeners: Array<() => void> = [];
    const calls: string[] = [];
    const port = {
      current: () => ({ ...state }),
      onChange: (l: () => void) => { listeners.push(l); return { dispose: () => listeners.splice(listeners.indexOf(l), 1) }; },
      signIn: () => calls.push("signIn"),
      enableCapture: () => calls.push("enableCapture"),
      open: (page: string) => calls.push(`open:${page}`),
      signOut: () => calls.push("signOut")
    };
    const ui: ChatUiMessage[] = [];
    const chat = new ChatSession({ create: () => new FakeAdapter() } as unknown as AgentRegistry, () => undefined, (m) => ui.push(m), port);
    await chat.handle({ type: "ready" });
    expect(ui).toContainEqual({ type: "setup", signedIn: false, recording: false, canOpenAdmin: false });

    await chat.handle({ type: "signIn" });
    Object.assign(state, { signedIn: true, email: "dev@example.com", canOpenAdmin: true });
    listeners.forEach((l) => l());
    expect(ui.filter((m) => m.type === "setup").at(-1)).toEqual({ type: "setup", signedIn: true, recording: false, email: "dev@example.com", canOpenAdmin: true });
    // A setup change (e.g. promptyq.followUpBehavior) also re-posts the composer controls.
    expect(ui.at(-1)?.type).toBe("controls");
    await chat.handle({ type: "enableCapture" });
    for (const page of ["dashboard", "admin", "settings", "javascript:alert(1)"]) await chat.handle({ type: "open", page });
    await chat.handle({ type: "signOut" });
    expect(calls).toEqual(["signIn", "enableCapture", "open:dashboard", "open:admin", "open:settings", "signOut"]);

    chat.close();
    expect(listeners).toHaveLength(0);
  });
});
