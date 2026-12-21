import { describe, expect, it } from "vitest";

import { PromptIQCapture } from "../src/capture";
import { maybeRedactPayload } from "../src/redaction";
import type { SessionEvent } from "../src/types";

describe("maybeRedactPayload recursive redaction", () => {
  it("redacts strings in nested objects, e.g. Codex tool.input.command", () => {
    const payload = {
      tool: { name: "shell", input: { command: "export TOKEN=abcdefgh12345" } },
      cwd: "/w"
    };
    const out = maybeRedactPayload(payload, true);
    expect(out).toEqual({
      tool: { name: "shell", input: { command: "export [REDACTED]" } },
      cwd: "/w"
    });
  });

  it("redacts Claude-style tool blocks nested in arrays", () => {
    const payload = {
      role: "assistant",
      content: [
        { type: "text", text: "running it now" },
        { type: "tool_use", name: "bash", input: { command: "curl -H sk-ABCDEFGHIJKLMNOPQRSTUVWX https://x" } }
      ]
    };
    const out = maybeRedactPayload(payload, true);
    const content = out.content as Array<Record<string, unknown>>;
    expect((content[1].input as Record<string, unknown>).command).toBe("curl -H [REDACTED] https://x");
    expect(content[0]).toEqual({ type: "text", text: "running it now" });
  });

  it("redacts through array-in-object-in-array shapes like { result: { content: [{ text }] } }", () => {
    const payload = {
      items: [{ values: ["token=abcdefgh123", "safe", 7] }],
      result: { content: [{ text: "AKIAABCDEFGHIJKLMNOP" }] }
    };
    const out = maybeRedactPayload(payload, true);
    expect(out).toEqual({
      items: [{ values: ["[REDACTED]", "safe", 7] }],
      result: { content: [{ text: "[REDACTED]" }] }
    });
  });

  it("preserves numbers, booleans, null and undefined and never redacts keys", () => {
    const secretKey = "sk-ABCDEFGHIJKLMNOPQRSTUVWX";
    const payload: Record<string, unknown> = {
      count: 42,
      pi: 3.14,
      ok: true,
      missing: null,
      absent: undefined,
      nested: { flag: false, deep: [{ n: 0 }] },
      [secretKey]: "value"
    };
    const out = maybeRedactPayload(payload, true);
    expect(out).toStrictEqual(payload);
    expect(Object.keys(out)).toContain(secretKey);
  });

  it("does not mutate the input payload", () => {
    const payload = {
      tool: { input: { command: "TOKEN=abcdefgh12345" } },
      list: [{ text: "sk-ABCDEFGHIJKLMNOPQRSTUVWX" }]
    };
    const out = maybeRedactPayload(payload, true);
    expect(payload.tool.input.command).toBe("TOKEN=abcdefgh12345");
    expect(payload.list[0].text).toBe("sk-ABCDEFGHIJKLMNOPQRSTUVWX");
    expect(out).not.toBe(payload);
  });

  it("returns the same object reference when redaction is disabled", () => {
    const payload = { tool: { input: { command: "TOKEN=abcdefgh12345" } } };
    expect(maybeRedactPayload(payload, false)).toBe(payload);
  });

  it("does not throw on cyclic payloads and marks the cycle [CIRCULAR]", () => {
    const inner: Record<string, unknown> = { name: "loop" };
    inner.self = inner;
    const arr: unknown[] = [];
    arr.push(arr);
    const payload: Record<string, unknown> = { inner, arr, text: "token=abcdefgh123" };
    let out: Record<string, unknown> | undefined;
    expect(() => {
      out = maybeRedactPayload(payload, true);
    }).not.toThrow();
    expect((out!.inner as Record<string, unknown>).self).toBe("[CIRCULAR]");
    expect(out!.arr).toEqual(["[CIRCULAR]"]);
    expect(out!.text).toBe("[REDACTED]");
  });

  it("copies shared (non-cyclic) references in full", () => {
    const shared = { command: "export TOKEN=abcdefgh12345", lines: 3 };
    const out = maybeRedactPayload({ a: shared, b: [shared] }, true);
    expect(out.a).toEqual({ command: "export [REDACTED]", lines: 3 });
    expect(out.b).toEqual([{ command: "export [REDACTED]", lines: 3 }]);
  });
});

describe("capture pipeline redaction", () => {
  it("nested secrets in an agent event payload arrive redacted in the sink", async () => {
    const stored: SessionEvent[] = [];
    const capture = new PromptIQCapture(
      { enqueue: async (event) => { stored.push(event); } },
      { sessionId: "unused", userId: "u1" },
      true
    );
    const secret = "sk-ABCDEFGHIJKLMNOPQRSTUVWX";
    await capture.onAgentEvent({
      id: "e1",
      sessionId: "s1",
      provider: "claude",
      type: "tool_use",
      timestamp: new Date().toISOString(),
      payload: {
        tool_name: "bash",
        tool_input: { command: `echo ${secret}` },
        result: { content: [{ text: `output: ${secret}` }] }
      }
    });
    expect(stored).toHaveLength(1);
    const payload = stored[0].payload;
    expect(JSON.stringify(payload)).not.toContain(secret);
    expect((payload.tool_input as Record<string, unknown>).command).toBe("echo [REDACTED]");
    expect((payload.result as { content: Array<{ text: string }> }).content[0].text).toBe("output: [REDACTED]");
    expect(payload.provider).toBe("claude");
  });
});
