import { describe, expect, it } from "vitest";
import { ActivityTracker, changedLineCount } from "../src/activity";
import { PromptIQCapture } from "../src/capture";
import type { AgentEvent } from "../src/agents";
import type { SessionEvent } from "../src/types";

class Sink {
  events: SessionEvent[] = [];
  async enqueue(event: SessionEvent): Promise<void> {
    this.events.push(event);
  }
}

function manualTimers() {
  const pending: Array<{ fn: () => void; cancelled: boolean }> = [];
  return {
    setTimer: (fn: () => void) => { const t = { fn, cancelled: false }; pending.push(t); return t; },
    clearTimer: (t: unknown) => { (t as { cancelled: boolean }).cancelled = true; },
    runAll: () => pending.splice(0).forEach((t) => !t.cancelled && t.fn())
  };
}

const agentEvent = (type: AgentEvent["type"], payload: Record<string, unknown> = {}): AgentEvent => ({
  id: `${type}-${Math.random()}`, sessionId: "codex-1", provider: "codex", type, timestamp: new Date().toISOString(), payload
});

describe("ActivityTracker", () => {
  it("debounces scrolls, aggregates hand edits and ignores edits while unfocused", async () => {
    const sink = new Sink();
    const capture = new PromptIQCapture(sink, { sessionId: "s", userId: "u" }, false);
    const timers = manualTimers();
    const tracker = new ActivityTracker(capture, timers);

    tracker.activeEditor("src/app.ts");
    tracker.activeEditor("src/app.ts");
    tracker.visibleRange("src/app.ts", 0, 40);
    tracker.visibleRange("src/app.ts", 40, 80);
    tracker.humanEdit("src/app.ts", 2);
    tracker.humanEdit("src/app.ts", 3);
    tracker.windowFocus(false);
    tracker.humanEdit("src/app.ts", 50);
    timers.runAll();
    await Promise.resolve();

    const views = sink.events.filter((e) => e.event_type === "file_viewed");
    expect(views.map((e) => e.payload.kind)).toEqual(["open", "scroll"]);
    expect(views[1].payload.range).toEqual([40, 80]);
    expect(sink.events.find((e) => e.event_type === "human_edit")?.payload.lines_changed).toBe(5);
    expect(sink.events.filter((e) => e.event_type === "window_focus").map((e) => e.payload.focused)).toEqual([false]);
  });

  it("counts changed lines for inserts and replacements", () => {
    expect(changedLineCount([{ text: "a\nb\nc", range: { start: { line: 1 }, end: { line: 1 } } }])).toBe(3);
    expect(changedLineCount([{ text: "", range: { start: { line: 1 }, end: { line: 4 } } }])).toBe(4);
  });
});

describe("PromptIQCapture turn snapshots", () => {
  it("emits the turn diff before turn_completed and tags every event with the project", async () => {
    const sink = new Sink();
    const trees = ["tree-a", "tree-b"];
    let release!: () => void;
    const slow = new Promise<void>((r) => { release = r; });
    const capture = new PromptIQCapture(sink, { sessionId: "s", userId: "u" }, false, true, {
      project: { id: "p1", name: "shop" },
      snapshotter: {
        snapshot: async () => { if (trees.length === 2) await slow; return trees.shift() ?? null; },
        diff: async (base, head) => ({ base, head, files: [{ path: "a.ts", added: 3, removed: 0 }] })
      }
    });

    const prompt = capture.onAgentEvent(agentEvent("prompt_submitted", { text: "do it" }));
    const done = capture.onAgentEvent(agentEvent("turn_completed"));
    release();
    await Promise.all([prompt, done]);

    expect(sink.events.map((e) => e.event_type)).toEqual(["prompt_submitted", "diff_snapshot", "turn_completed"]);
    expect(sink.events[1].payload).toMatchObject({ base: "tree-a", head: "tree-b", source: "agent", provider: "codex" });
    expect(sink.events.every((e) => (e.payload.project as { name: string }).name === "shop")).toBe(true);
  });
});
