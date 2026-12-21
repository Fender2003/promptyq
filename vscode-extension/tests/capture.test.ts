import { describe, expect, it } from "vitest";
import { PromptIQCapture } from "../src/capture";
import type { SessionEvent } from "../src/types";

class InMemorySink {
  events: SessionEvent[] = [];

  async enqueue(event: SessionEvent): Promise<void> {
    this.events.push(event);
  }
}

describe("PromptIQCapture", () => {
  it("captures prompt/response/accept/edit/revert/test/diagnostics events", async () => {
    const sink = new InMemorySink();
    const capture = new PromptIQCapture(sink, { sessionId: "s1", userId: "u1" }, false);

    await capture.onPromptSubmitted("hello", "/tmp/a.ts", null);
    await capture.onResponseReceived("resp", ["code"]);
    await capture.onAccepted("sug-1", "x=1");
    await capture.onDocumentChange([10, 10], "x=2");
    await capture.onDocumentChange([10, 10], "");
    await capture.onDiagnosticsSnapshot([{ severity: "error", message: "x", file: "/tmp/a.ts", line: 10 }]);
    await capture.onTestRun(0, "pytest");

    const types = sink.events.map((e) => e.event_type);
    expect(types).toContain("prompt_submitted");
    expect(types).toContain("response_received");
    expect(types).toContain("accepted");
    expect(types).toContain("edit_after_accept");
    expect(types).toContain("revert");
    expect(types).toContain("diagnostics_snapshot");
    expect(types).toContain("test_run");
  });

  it("redacts payload text when enabled", async () => {
    const sink = new InMemorySink();
    const capture = new PromptIQCapture(sink, { sessionId: "s1", userId: "u1" }, true);
    await capture.onPromptSubmitted("token=abcdef1234567890", "/tmp/a.ts", null);
    expect(String(sink.events[0].payload.text)).toContain("[REDACTED]");
  });

  it("does not attribute a later prompt's edit to an earlier accepted range", async () => {
    const sink = new InMemorySink();
    const capture = new PromptIQCapture(sink, { sessionId: "s1", userId: "u1" }, false);

    await capture.onPromptSubmitted("first", "/tmp/a.ts", null);
    await capture.onAccepted("sug-1", "x=1");
    await capture.onEditAfterAccept([10, 10], "x=1");
    await capture.onPromptSubmitted("second", "/tmp/a.ts", null);
    await capture.onDocumentChange([20, 20], "");

    const revert = sink.events.find((event) => event.event_type === "revert");
    expect(revert).toBeUndefined();
  });

  it("associates acceptance and rejection with the active agent session", async () => {
    const sink = new InMemorySink();
    const capture = new PromptIQCapture(sink, { sessionId: "extension-session", userId: "u1" }, false);

    await capture.onAgentEvent({
      id: "agent-event",
      sessionId: "codex-session",
      provider: "codex",
      type: "prompt_submitted",
      timestamp: new Date().toISOString(),
      payload: { text: "make the change" }
    });
    await capture.onAccepted("codex-suggestion", "value = 1");
    await capture.onRejected("codex-suggestion-2");

    expect(sink.events.filter((event) => event.event_type === "accepted")[0]?.session_id).toBe("codex-session");
    expect(sink.events.filter((event) => event.event_type === "rejected")[0]?.session_id).toBe("codex-session");
  });
});

describe("PromptIQCapture turn diffs around steered prompts", () => {
  function snapshotCapture() {
    const sink = new InMemorySink();
    let n = 0;
    const diffs: Array<[string, string]> = [];
    const snapshotter = {
      snapshot: async () => `tree-${++n}`,
      diff: async (base: string, head: string) => { diffs.push([base, head]); return { files: [`${base}..${head}`] }; }
    };
    const capture = new PromptIQCapture(sink, { sessionId: "ext", userId: "u1" }, false, true, { snapshotter });
    const agent = (type: "prompt_submitted" | "turn_completed", timestamp: string, payload: Record<string, unknown> = {}) =>
      capture.onAgentEvent({ id: `${type}-${timestamp}`, sessionId: "codex-1", turnId: "turn-1", provider: "codex", type, timestamp, payload });
    return { sink, diffs, agent };
  }

  it("a prompt that arrives before the turn completed first records the diff so far under the previous turn", async () => {
    const { sink, diffs, agent } = snapshotCapture();
    await agent("prompt_submitted", "2026-11-13T10:00:00.000Z", { text: "build it" });
    await agent("prompt_submitted", "2026-11-13T10:00:05.000Z", { text: "use sqlite", delivery: "steer" });
    await agent("turn_completed", "2026-11-13T10:00:09.000Z");
    expect(diffs).toEqual([["tree-1", "tree-2"], ["tree-2", "tree-3"]]);
    expect(sink.events.map((e) => [e.event_type, e.turn_index, e.timestamp])).toEqual([
      ["prompt_submitted", 1, "2026-11-13T10:00:00.000Z"],
      ["diff_snapshot", 1, "2026-11-13T10:00:04.999Z"], // just before the steer, still the first turn
      ["prompt_submitted", 2, "2026-11-13T10:00:05.000Z"],
      ["diff_snapshot", 2, "2026-11-13T10:00:09.000Z"],
      ["turn_completed", 2, "2026-11-13T10:00:09.000Z"]
    ]);
    const [, first, , second] = sink.events;
    expect(first.payload).toMatchObject({ files: ["tree-1..tree-2"], source: "agent" });
    expect(second.payload).toMatchObject({ files: ["tree-2..tree-3"], source: "agent" });
  });

  it("a prompt after a completed turn records no extra diff", async () => {
    const { sink, agent } = snapshotCapture();
    await agent("prompt_submitted", "2026-11-13T10:00:00.000Z");
    await agent("turn_completed", "2026-11-13T10:00:01.000Z");
    await agent("prompt_submitted", "2026-11-13T10:00:02.000Z", { delivery: "queued" });
    await agent("turn_completed", "2026-11-13T10:00:03.000Z");
    expect(sink.events.map((e) => [e.event_type, e.turn_index])).toEqual([
      ["prompt_submitted", 1], ["diff_snapshot", 1], ["turn_completed", 1],
      ["prompt_submitted", 2], ["diff_snapshot", 2], ["turn_completed", 2]
    ]);
  });

  it("keeps the original timestamp when the prompt's timestamp is not parseable", async () => {
    const { sink, agent } = snapshotCapture();
    await agent("prompt_submitted", "2026-11-13T10:00:00.000Z");
    await agent("prompt_submitted", "not-a-date", { delivery: "steer" });
    const diff = sink.events.find((e) => e.event_type === "diff_snapshot")!;
    expect([diff.turn_index, diff.timestamp]).toEqual([1, "not-a-date"]);
  });
});

describe("PromptIQCapture stale bases (round 3)", () => {
  function snapshotCapture() {
    const sink = new InMemorySink();
    let n = 0;
    const diffs: Array<[string, string]> = [];
    const snapshotter = {
      snapshot: async () => `tree-${++n}`,
      diff: async (base: string, head: string) => { diffs.push([base, head]); return { files: [`${base}..${head}`] }; }
    };
    const capture = new PromptIQCapture(sink, { sessionId: "ext", userId: "u1" }, false, true, { snapshotter });
    const agent = (type: "prompt_submitted" | "turn_completed", sessionId: string, payload: Record<string, unknown> = {}) =>
      capture.onAgentEvent({ id: Math.random().toString(), sessionId, provider: "codex", type, timestamp: "2026-11-13T10:00:00.000Z", payload });
    return { sink, diffs, agent };
  }

  it("a non-steer prompt over a turn that never completed drops the stale base (no diff for it)", async () => {
    for (const delivery of [undefined, "queued"]) {
      const { sink, diffs, agent } = snapshotCapture();
      await agent("prompt_submitted", "s1");
      await agent("prompt_submitted", "s1", delivery ? { delivery } : {});
      await agent("turn_completed", "s1");
      expect(diffs).toEqual([["tree-2", "tree-3"]]); // the new turn diffs from its own base
      expect(sink.events.map((e) => [e.event_type, e.turn_index])).toEqual([
        ["prompt_submitted", 1], ["prompt_submitted", 2], ["diff_snapshot", 2], ["turn_completed", 2]
      ]);
    }
  });

  it("a steer from a different agent session does not take the other session's pending diff", async () => {
    const { sink, diffs, agent } = snapshotCapture();
    await agent("prompt_submitted", "codex-A");
    await agent("prompt_submitted", "codex-B", { delivery: "steer" });
    expect(diffs).toEqual([]);
    expect(sink.events.filter((e) => e.event_type === "diff_snapshot")).toEqual([]);
    await agent("turn_completed", "codex-B");
    expect(diffs).toEqual([["tree-2", "tree-3"]]);
    expect(sink.events.find((e) => e.event_type === "diff_snapshot")?.session_id).toBe("codex-B");
  });

  it("a steer from the same session still records the diff so far under the previous turn", async () => {
    const { sink, diffs, agent } = snapshotCapture();
    await agent("prompt_submitted", "s1");
    await agent("prompt_submitted", "s1", { delivery: "steer" });
    expect(diffs).toEqual([["tree-1", "tree-2"]]);
    expect(sink.events.map((e) => [e.event_type, e.turn_index])).toEqual([["prompt_submitted", 1], ["diff_snapshot", 1], ["prompt_submitted", 2]]);
  });
});
