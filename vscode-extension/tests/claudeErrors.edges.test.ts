import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { CLAUDE_SIGN_IN_MESSAGE, ClaudeAdapter, type AgentAdapter, type AgentEvent, type AgentProvider, type AgentRegistry } from "../src/agents";
import { ChatSession, type ChatUiMessage } from "../src/chat";
import { ChatHistoryStore } from "../src/history";

/** Edge cases of Claude error reporting; complements claudeErrors.test.ts. */

const tick = async (n = 4) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
};

class FakeClaude {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly controls: string[] = [];
  readonly stdin = {
    write: (data: string): boolean => {
      for (const line of data.split("\n").filter((l) => l.trim())) {
        const message = JSON.parse(line) as Record<string, unknown>;
        if (message.type === "control_request") {
          const subtype = (message.request as { subtype: string }).subtype;
          this.controls.push(subtype);
          if (subtype !== "get_context_usage") {
            setImmediate(() => this.line({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } }));
          }
        }
      }
      return true;
    },
    end: () => undefined
  };
  once(): this { return this; }
  kill(): void {}
  line(message: Record<string, unknown>): void { this.stdout.write(`${JSON.stringify(message)}\n`); }
}

const NOT_LOGGED_IN = "Not logged in · Please run /login";
const synthetic = (text: string, extra: Record<string, unknown> = {}) => ({
  type: "assistant", message: { id: `m-${Math.random()}`, model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] },
  parent_tool_use_id: null, ...extra
});
const answer = (text: string, extra: Record<string, unknown> = {}) => ({
  type: "assistant", message: { id: `a-${Math.random()}`, model: "claude-sonnet", role: "assistant", content: [{ type: "text", text }] }, ...extra
});
const result = (extra: Record<string, unknown>) => ({ type: "result", subtype: "success", is_error: false, ...extra });

function harness() {
  const proc = new FakeClaude();
  const adapter = new ClaudeAdapter("/work", () => proc as never, "claude");
  const events: AgentEvent[] = [];
  adapter.onEvent((e) => events.push(e));
  return {
    adapter, proc, events,
    of: (type: AgentEvent["type"]) => events.filter((e) => e.type === type),
    errors: () => events.filter((e) => e.type === "error").map((e) => e.payload.message),
    answers: () => events.filter((e) => e.type === "response_received").map((e) => e.payload.text)
  };
}

describe("Claude sign-in errors: where the text appears", () => {
  it("auth error only in a non-error result (no assistant message) is an answer: nothing marks it as an error", async () => {
    const h = harness();
    await h.adapter.sendPrompt("hi");
    h.proc.line(result({ result: "Please run /login to see the docs." }));
    await tick();
    expect(h.answers()).toEqual(["Please run /login to see the docs."]);
    expect(h.errors()).toEqual([]);
  });

  it("synthetic sign-in message with a success result repeating its text: one sign-in error, no answer", async () => {
    const h = harness();
    await h.adapter.sendPrompt("hi");
    h.proc.line(synthetic(NOT_LOGGED_IN, { error: "authentication_failed" }));
    h.proc.line(result({ result: NOT_LOGGED_IN }));
    await tick();
    expect(h.answers()).toEqual([]);
    expect(h.of("error").map((e) => e.payload)).toMatchObject([{ message: CLAUDE_SIGN_IN_MESSAGE, reason: "not_signed_in" }]);
  });

  it("sign-in text inside a tool result, then a real answer quoting it: stays an answer", async () => {
    const h = harness();
    await h.adapter.sendPrompt("why does gh fail?");
    h.proc.line({ type: "assistant", message: { id: "t", model: "claude-sonnet", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "gh pr list" } }] } });
    h.proc.line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", is_error: true, content: NOT_LOGGED_IN }] } });
    const text = `The tool printed "${NOT_LOGGED_IN}": your Invalid API key needs a refresh (OAuth token has expired).`;
    h.proc.line(answer(text));
    h.proc.line(result({ result: text }));
    await tick();
    expect(h.answers()).toEqual([text]);
    expect(h.errors()).toEqual([]);
  });

  it("a real (non-synthetic) answer that is exactly the sign-in text is an answer", async () => {
    const h = harness();
    await h.adapter.sendPrompt("what does claude print when signed out?");
    h.proc.line(answer(NOT_LOGGED_IN));
    h.proc.line(result({ result: NOT_LOGGED_IN }));
    await tick();
    expect(h.answers()).toEqual([NOT_LOGGED_IN]);
    expect(h.errors()).toEqual([]);
  });

  it("a subagent's sign-in-looking error does not become the turn's sign-in error", async () => {
    const h = harness();
    await h.adapter.sendPrompt("hi");
    h.proc.line(synthetic("API Error: 401 unauthorized", { parent_tool_use_id: "task-1", error: "authentication_failed" }));
    h.proc.line(answer("All done."));
    h.proc.line(result({ result: "All done." }));
    await tick();
    expect(h.answers()).toEqual(["All done."]);
    expect(h.errors()).toEqual([]);
  });

  it("an error result whose errors[] mention another tool's login is not Claude's own sign-in problem", async () => {
    const h = harness();
    await h.adapter.sendPrompt("deploy");
    h.proc.line(result({ subtype: "error_during_execution", is_error: true, errors: ["gh: You are not logged in to any GitHub hosts"] }));
    await tick();
    expect(h.errors()).toHaveLength(1);
    expect(h.errors()[0]).not.toBe(CLAUDE_SIGN_IN_MESSAGE);
    expect(h.errors()[0]).toContain("not logged in to any GitHub hosts");
  });
});

describe("Claude error turns: sequencing", () => {
  it("an error after an earlier answer in the same turn is still reported when the result is not an error", async () => {
    const h = harness();
    await h.adapter.sendPrompt("fix it");
    h.proc.line(answer("Let me look at the code."));
    h.proc.line(synthetic("API Error: 500 Internal server error", { error: "server_error" }));
    h.proc.line(result({ result: "" }));
    await tick();
    expect(h.answers()).toEqual(["Let me look at the code."]);
    expect(h.errors()).toEqual(["API Error: 500 Internal server error"]);
  });

  it("a subagent's text does not count as the main agent recovering from its error", async () => {
    const h = harness();
    await h.adapter.sendPrompt("research");
    h.proc.line(synthetic("API Error: overloaded", { error: "overloaded" }));
    h.proc.line(answer("subagent notes", { parent_tool_use_id: "task-1" }));
    h.proc.line(result({ result: "" }));
    await tick();
    expect(h.errors()).toEqual(["API Error: overloaded"]);
  });

  it("two failing turns, then a good one: one error each, then only the answer", async () => {
    const h = harness();
    await h.adapter.sendPrompt("one");
    h.proc.line(synthetic(NOT_LOGGED_IN, { error: "authentication_failed" }));
    h.proc.line(result({ is_error: true, result: NOT_LOGGED_IN }));
    await tick();
    await h.adapter.sendPrompt("two");
    h.proc.line(synthetic("API Error: rate limited", { error: "rate_limit" }));
    h.proc.line(result({ result: "" })); // held error, success result, nothing answered
    await tick();
    await h.adapter.sendPrompt("three");
    h.proc.line(answer("Finally."));
    h.proc.line(result({ result: "Finally." }));
    await tick();
    expect(h.errors()).toEqual([CLAUDE_SIGN_IN_MESSAGE, "API Error: rate limited"]);
    expect(h.answers()).toEqual(["Finally."]);
    expect(h.of("turn_completed")).toHaveLength(3);
  });

  it("interrupting a turn that holds an error: no error, an interrupted turn end, and the next turn starts clean", async () => {
    const h = harness();
    await h.adapter.sendPrompt("hi");
    h.proc.line(synthetic(NOT_LOGGED_IN, { error: "authentication_failed" }));
    await tick();
    await h.adapter.interrupt?.();
    expect(h.proc.controls).toContain("interrupt");
    h.proc.line(result({ subtype: "error_during_execution", is_error: true }));
    await tick();
    expect(h.errors()).toEqual([]);
    expect(h.of("turn_completed").at(-1)?.payload).toMatchObject({ interrupted: true });

    await h.adapter.sendPrompt("again");
    h.proc.line(result({ result: "" })); // nothing at all: the old held error must not resurface
    await tick();
    expect(h.errors()).toEqual([]);
  });

  it("a held error is not carried into the next turn when the process restarts in between", async () => {
    const procs: FakeClaude[] = [];
    const adapter = new ClaudeAdapter("/work", () => { const p = new FakeClaude(); procs.push(p); return p as never; }, "claude");
    const events: AgentEvent[] = [];
    adapter.onEvent((e) => events.push(e));
    await adapter.sendPrompt("hi");
    procs[0].line(synthetic("API Error: overloaded", { error: "overloaded" }));
    await tick();
    await adapter.disconnect(); // e.g. the chat was detached mid-turn
    await adapter.sendPrompt("hello again");
    procs.at(-1)!.line(result({ result: "" }));
    await tick();
    expect(events.filter((e) => e.type === "error")).toEqual([]);
  });
});

describe("Claude errors in the chat and its history", () => {
  function chatSetup() {
    const procs: FakeClaude[] = [];
    const file = path.join(mkdtempSync(path.join(tmpdir(), "piq-claude-err-")), "ws.json");
    const history = new ChatHistoryStore(file);
    const registry = {
      create: (_provider: AgentProvider, resume?: { sessionId?: string }) =>
        new ClaudeAdapter("/work", () => { const p = new FakeClaude(); procs.push(p); return p as never; }, "claude", resume)
    } as unknown as AgentRegistry;
    const ui: ChatUiMessage[] = [];
    const port = { current: () => ({ signedIn: true, recording: true, canOpenAdmin: true }), onChange: () => ({ dispose: () => undefined }), signIn: () => undefined, enableCapture: () => undefined, open: () => undefined, signOut: () => undefined };
    const chat = new ChatSession(registry, (_a: AgentAdapter) => undefined, (m) => ui.push(m), port, history);
    return { chat, ui, procs, history };
  }

  it("two signed-out turns then a good one: history holds one error per failed turn and the answer", async () => {
    const h = chatSetup();
    await h.chat.handle({ type: "provider", provider: "claude" });
    for (const prompt of ["one", "two"]) {
      await h.chat.handle({ type: "prompt", text: prompt });
      h.procs.at(-1)!.line(synthetic(NOT_LOGGED_IN, { error: "authentication_failed" }));
      h.procs.at(-1)!.line(result({ is_error: true, result: NOT_LOGGED_IN }));
      await tick();
    }
    await h.chat.handle({ type: "prompt", text: "three" });
    h.procs.at(-1)!.line(answer("Signed in now."));
    h.procs.at(-1)!.line(result({ result: "Signed in now." }));
    await tick();
    const [summary] = await h.history.list(false, "claude");
    const saved = await h.history.get(summary.id);
    expect(saved!.messages.map((m) => `${m.role}:${m.text}`)).toEqual([
      "user:one", `error:${CLAUDE_SIGN_IN_MESSAGE}`,
      "user:two", `error:${CLAUDE_SIGN_IN_MESSAGE}`,
      "user:three", "assistant:Signed in now."
    ]);
    expect(h.ui.filter((m) => m.type === "turnDone")).toHaveLength(3);
    expect(JSON.stringify(h.ui)).not.toContain("Please run /login");
  });

  it("Stop during a signed-out turn shows the stop, not the error, and the composer is usable again", async () => {
    const h = chatSetup();
    await h.chat.handle({ type: "provider", provider: "claude" });
    await h.chat.handle({ type: "prompt", text: "hi" });
    const proc = h.procs[0];
    proc.line(synthetic(NOT_LOGGED_IN, { error: "authentication_failed" }));
    await tick();
    await h.chat.handle({ type: "stop" });
    proc.line(result({ subtype: "error_during_execution", is_error: true }));
    await tick();
    expect(h.ui.filter((m) => m.type === "error")).toEqual([]);
    expect(h.ui.some((m) => m.type === "stopped")).toBe(true);
    expect(h.ui.at(-1)?.type === "turnDone" || h.ui.some((m) => m.type === "turnDone")).toBe(true);
    expect(h.chat.isBusy()).toBe(false);
  });
});
