import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  CLAUDE_SIGN_IN_MESSAGE, ClaudeAdapter, describeSpawnError,
  type AgentAdapter, type AgentEvent, type AgentProvider, type AgentRegistry
} from "../src/agents";
import { ChatSession, type ChatUiMessage } from "../src/chat";

/**
 * Claude Code installed but not signed in answers every prompt with "Not logged in · Please run /login" (a synthetic
 * assistant message plus an error result). "/login" means nothing in this view: the chat shows one actionable error.
 */

const tick = async (n = 3) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** Stream-json Claude fake: control requests succeed; the test pushes Claude's output lines. */
class FakeClaude {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly listeners: Record<string, (...args: unknown[]) => void> = {};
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
  once(event: string, listener: (...args: unknown[]) => void): this { this.listeners[event] = listener; return this; }
  kill(): void {}
  line(message: Record<string, unknown>): void { this.stdout.write(`${JSON.stringify(message)}\n`); }
}

const NOT_LOGGED_IN = "Not logged in · Please run /login";

/** What Claude Code 2.x prints for a prompt while signed out. */
function signedOutTurn(proc: FakeClaude, options: { errorField?: boolean; text?: string } = {}): void {
  const text = options.text ?? NOT_LOGGED_IN;
  proc.line({
    type: "assistant",
    message: { id: "m1", model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] },
    parent_tool_use_id: null,
    session_id: "s",
    ...(options.errorField === false ? {} : { error: "authentication_failed" })
  });
  proc.line({ type: "result", subtype: "success", is_error: true, result: text, total_cost_usd: 0, usage: {} });
}

function harness() {
  const proc = new FakeClaude();
  const adapter = new ClaudeAdapter("/work", () => proc, "claude");
  const events: AgentEvent[] = [];
  adapter.onEvent((e) => events.push(e));
  return { adapter, proc, events, of: (type: AgentEvent["type"]) => events.filter((e) => e.type === type) };
}

function chatSetup(proc: FakeClaude) {
  const ui: ChatUiMessage[] = [];
  const events: AgentEvent[] = [];
  const registry = { create: (_provider: AgentProvider) => new ClaudeAdapter("/work", () => proc, "claude") } as unknown as AgentRegistry;
  const port = { current: () => ({ signedIn: true, recording: true, canOpenAdmin: true }), onChange: () => ({ dispose: () => undefined }), signIn: () => undefined, enableCapture: () => undefined, open: () => undefined, signOut: () => undefined };
  const chat = new ChatSession(registry, (a: AgentAdapter) => a.onEvent((e) => events.push(e)), (m) => ui.push(m), port);
  return { chat, ui, events };
}

describe("Claude Code not signed in", () => {
  it("reports one actionable error instead of the /login answer (assistant error field + error result)", async () => {
    const { adapter, proc, of } = harness();
    await adapter.sendPrompt("hi");
    signedOutTurn(proc);
    await tick();
    expect(of("response_received")).toEqual([]);
    expect(of("error").map((e) => e.payload)).toMatchObject([{ message: CLAUDE_SIGN_IN_MESSAGE, reason: "not_signed_in" }]);
    expect(of("turn_completed")).toHaveLength(1);
    expect(CLAUDE_SIGN_IN_MESSAGE).toMatch(/claude auth login/);
  });

  it("also recognises older output: a synthetic message without the error field, or only the error result", async () => {
    const synthetic = harness();
    await synthetic.adapter.sendPrompt("hi");
    signedOutTurn(synthetic.proc, { errorField: false });
    await tick();
    expect(synthetic.of("response_received")).toEqual([]);
    expect(synthetic.of("error").map((e) => e.payload.message)).toEqual([CLAUDE_SIGN_IN_MESSAGE]);

    const resultOnly = harness();
    await resultOnly.adapter.sendPrompt("hi");
    resultOnly.proc.line({ type: "result", subtype: "success", is_error: true, result: "Invalid API key · Please run /login" });
    await tick();
    expect(resultOnly.of("response_received")).toEqual([]);
    expect(resultOnly.of("error").map((e) => e.payload.message)).toEqual([CLAUDE_SIGN_IN_MESSAGE]);
  });

  it("an expired OAuth token is a sign-in problem too", async () => {
    const { adapter, proc, of } = harness();
    await adapter.sendPrompt("hi");
    signedOutTurn(proc, { text: "OAuth token has expired. Please obtain a new token or refresh your existing token." });
    await tick();
    expect(of("error").map((e) => e.payload.message)).toEqual([CLAUDE_SIGN_IN_MESSAGE]);
  });

  it("a normal answer that talks about /login is still an answer", async () => {
    const { adapter, proc, of } = harness();
    await adapter.sendPrompt("how does auth work?");
    const answer = "Users are not logged in until they POST to /login. Please run /login with valid credentials.";
    proc.line({ type: "assistant", message: { id: "m1", model: "claude-sonnet", content: [{ type: "text", text: answer }] } });
    proc.line({ type: "result", subtype: "success", is_error: false, result: answer });
    await tick();
    expect(of("response_received").map((e) => e.payload.text)).toEqual([answer]);
    expect(of("error")).toEqual([]);
  });

  it("other error results are shown once, as an error (not also as the answer)", async () => {
    const { adapter, proc, of } = harness();
    await adapter.sendPrompt("hi");
    proc.line({ type: "assistant", error: "rate_limit", message: { id: "m1", model: "<synthetic>", content: [{ type: "text", text: "API Error: rate limited" }] } });
    proc.line({ type: "result", subtype: "success", is_error: true, result: "API Error: rate limited" });
    await tick();
    expect(of("response_received")).toEqual([]);
    expect(of("error").map((e) => [e.payload.message, e.payload.reason])).toEqual([["API Error: rate limited", undefined]]);
  });

  it("the next turn starts clean: a real answer after signing in is shown", async () => {
    const { adapter, proc, of } = harness();
    await adapter.sendPrompt("hi");
    signedOutTurn(proc);
    await tick();
    await adapter.sendPrompt("hi again");
    proc.line({ type: "assistant", message: { id: "m2", model: "claude-sonnet", content: [{ type: "text", text: "Hello!" }] } });
    proc.line({ type: "result", subtype: "success", is_error: false, result: "Hello!" });
    await tick();
    expect(of("response_received").map((e) => e.payload.text)).toEqual(["Hello!"]);
    expect(of("error")).toHaveLength(1);
  });

  it("in the chat: one error bubble, no '/login' answer, and the turn ends", async () => {
    const proc = new FakeClaude();
    const { chat, ui } = chatSetup(proc);
    await chat.handle({ type: "provider", provider: "claude" });
    await chat.handle({ type: "prompt", text: "hi" });
    signedOutTurn(proc);
    await tick();
    const shown = ui.filter((m) => m.type === "assistant" || m.type === "error" || m.type === "turnDone");
    expect(shown).toEqual([{ type: "error", text: CLAUDE_SIGN_IN_MESSAGE }, { type: "turnDone" }]);
    expect(JSON.stringify(ui)).not.toContain("Please run /login");
  });
});

describe("Claude Code not installed", () => {
  it("a missing claude executable says how to install it and ends the turn", async () => {
    const proc = new FakeClaude();
    const { chat, ui } = chatSetup(proc);
    await chat.handle({ type: "provider", provider: "claude" });
    await chat.handle({ type: "prompt", text: "hi" });
    proc.listeners.error?.(Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" }));
    await tick();
    const errors = ui.filter((m) => m.type === "error") as Array<{ type: "error"; text: string }>;
    expect(errors).toHaveLength(1);
    expect(errors[0].text).toContain("npm install -g @anthropic-ai/claude-code");
    expect(errors[0].text).toMatch(/^Could not find "claude"\. Claude Code isn't installed or isn't on the PATH VS Code uses/);
    expect(ui.at(-1)).toEqual({ type: "turnDone" }); // fatal: the composer is usable again
  });

  it("describeSpawnError keeps the Codex text and only uses the install hint for ENOENT", () => {
    const enoent = Object.assign(new Error("spawn x ENOENT"), { code: "ENOENT" });
    expect(describeSpawnError(enoent, "codex", "promptyq.codexPath")).toBe('Could not find "codex". Install it (for Codex: the Codex CLI or OpenAI\'s ChatGPT extension) or set "promptyq.codexPath" to its absolute path.');
    expect(describeSpawnError(enoent, "claude", "x", "Install hint.")).toBe('Could not find "claude". Install hint.');
    expect(describeSpawnError(new Error("EACCES"), "claude", "x", "Install hint.")).toBe("Error: EACCES");
  });
});

describe("Claude turns that recover from an error", () => {
  it("an error message, then a real answer and a success result: the answer, and no error", async () => {
    const { adapter, proc, of } = harness();
    await adapter.sendPrompt("hi");
    proc.line({ type: "assistant", error: "rate_limit", message: { id: "m1", model: "<synthetic>", content: [{ type: "text", text: "API Error: rate limited, retrying" }] } });
    proc.line({ type: "assistant", message: { id: "m2", model: "claude-sonnet", content: [{ type: "text", text: "Here is the fix." }] } });
    proc.line({ type: "result", subtype: "success", is_error: false, result: "Here is the fix." });
    await tick();
    expect(of("response_received").map((e) => e.payload.text)).toEqual(["Here is the fix."]);
    expect(of("error")).toEqual([]);
  });

  it("a subagent's error message is not the turn's error", async () => {
    const { adapter, proc, of } = harness();
    await adapter.sendPrompt("hi");
    proc.line({ type: "assistant", parent_tool_use_id: "task-1", error: "server_error", message: { id: "s1", model: "<synthetic>", content: [{ type: "text", text: "API Error: 500" }] } });
    proc.line({ type: "result", subtype: "success", is_error: false, result: "" });
    await tick();
    expect(of("error")).toEqual([]);
    expect(of("response_received")).toEqual([]);
  });

  it("a held error with no answer and a success result is still reported, once", async () => {
    const { adapter, proc, of } = harness();
    await adapter.sendPrompt("hi");
    proc.line({ type: "assistant", error: "max_output_tokens", message: { id: "m1", model: "<synthetic>", content: [{ type: "text", text: "Response exceeded the output token maximum." }] } });
    proc.line({ type: "result", subtype: "success", is_error: false, result: "" });
    await tick();
    expect(of("error").map((e) => e.payload.message)).toEqual(["Response exceeded the output token maximum."]);
    expect(of("response_received")).toEqual([]);
  });
});

describe("Claude error results without text", () => {
  async function errorResult(extra: Record<string, unknown>): Promise<unknown[]> {
    const { adapter, proc, of } = harness();
    await adapter.sendPrompt("hi");
    proc.line({ type: "result", is_error: true, ...extra });
    await tick();
    expect(of("turn_completed")).toHaveLength(1);
    return of("error").map((e) => e.payload.message);
  }

  it("names the reason from the subtype and appends errors[]", async () => {
    expect(await errorResult({ subtype: "error_max_turns" })).toEqual(["Claude stopped: it reached the maximum number of turns for one message."]);
    expect(await errorResult({ subtype: "error_max_budget_usd" })).toEqual(["Claude stopped: it reached the spending limit (max budget) for this message."]);
    expect(await errorResult({ subtype: "error_during_execution", errors: ["Tool crashed", "  ", { message: "Network down" }] }))
      .toEqual(["Claude stopped because of an error while it was working: Tool crashed; Network down"]);
    expect(await errorResult({ subtype: "error_something_new" })).toEqual(["Claude stopped (error_something_new)."]);
    expect(await errorResult({})).toEqual(["Claude reported an error"]);
    expect(await errorResult({ subtype: "success", errors: ["boom"] })).toEqual(["Claude reported an error: boom"]);
    // Its own text still wins.
    expect(await errorResult({ subtype: "error_during_execution", result: "API overloaded" })).toEqual(["API overloaded"]);
  });
});
