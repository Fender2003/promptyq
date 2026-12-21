import { describe, expect, it } from "vitest";
import { DiagnosticsSnapshotter, PromptIQCapture, type DiagnosticItem } from "../src/capture";
import type { SessionEvent } from "../src/types";

/** Manual clock + timers so the 1 s settle and 10 s throttle can be tested without waiting. */
class FakeClock {
  t = 0;
  timers: Array<{ at: number; fn: () => void; id: number }> = [];
  private next = 1;
  now = () => this.t;
  setTimer = (fn: () => void, ms: number) => {
    const id = this.next++;
    this.timers.push({ at: this.t + ms, fn, id });
    return id;
  };
  clearTimer = (id: unknown) => {
    this.timers = this.timers.filter((x) => x.id !== id);
  };
  async advance(ms: number) {
    const end = this.t + ms;
    // Fire timers in time order, including timers scheduled by earlier timers within the window.
    for (;;) {
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = Math.max(this.t, due.at);
      due.fn();
      await new Promise((r) => setTimeout(r, 0));
    }
    this.t = end;
    await new Promise((r) => setTimeout(r, 0));
  }
}

type Snapshot = { diagnostics: DiagnosticItem[]; files: string[] };

function byFileOf(s: Snapshot): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const f of s.files) out[f] = [];
  for (const d of s.diagnostics) (out[d.file] ??= []).push(`${d.severity}:${d.message}`);
  for (const f of Object.keys(out)) out[f].sort();
  return out;
}

function setup(captureEnabled = true) {
  const clock = new FakeClock();
  const state = new Map<string, DiagnosticItem[]>();
  const events: SessionEvent[] = [];
  const reads: string[] = [];
  const capture = new PromptIQCapture({ enqueue: async (e) => void events.push(e) }, { sessionId: "s1", userId: "u1" }, false, captureEnabled);
  const snap = new DiagnosticsSnapshotter<string>({
    key: (f) => f,
    read: (f) => {
      reads.push(f);
      return state.get(f) ?? [];
    },
    record: (d, files) => capture.onDiagnosticsSnapshot(d, files),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer
  });
  const set = (file: string, ...items: Array<[string, string, number?]>) =>
    state.set(file, items.map(([severity, message, line]) => ({ severity, message, file, line: line ?? 0 })));
  const snapshots = () => events.filter((e) => e.event_type === "diagnostics_snapshot").map((e) => e.payload as Snapshot);
  const byFile = (s: Snapshot) => {
    const out: Record<string, string[]> = {};
    for (const f of s.files) out[f] = [];
    for (const d of s.diagnostics) (out[d.file] ??= []).push(`${d.severity}:${d.message}`);
    for (const f of Object.keys(out)) out[f].sort();
    return out;
  };
  return { clock, snap, set, snapshots, byFile, capture, reads, timers: () => clock.timers.length };
}

describe("DiagnosticsSnapshotter edge cases", () => {
  it("waits ~1 s for diagnostics to settle and reads them at snapshot time, not at notify time", async () => {
    const { clock, snap, set, snapshots } = setup();
    set("/a.ts", ["error", "draft"]);
    snap.notify(["/a.ts"]);
    await clock.advance(999);
    expect(snapshots()).toHaveLength(0);
    set("/a.ts", ["error", "final"]);
    await clock.advance(1);
    expect(snapshots()).toHaveLength(1);
    expect(snapshots()[0].diagnostics.map((d) => d.message)).toEqual(["final"]);
  });

  it("with several files only the files whose errors/warnings changed are included", async () => {
    const { clock, snap, set, snapshots, byFile } = setup();
    set("/a.ts", ["error", "a1"]);
    set("/b.ts", ["warning", "b1"], ["error", "b2"]);
    set("/c.ts", ["information", "c-info"]);
    snap.notify(["/a.ts", "/b.ts", "/c.ts"]);
    await clock.advance(1_000);
    expect(snapshots()).toHaveLength(1);
    expect(byFile(snapshots()[0])).toEqual({ "/a.ts": ["error:a1"], "/b.ts": ["error:b2", "warning:b1"] });

    // b reorders its problems and moves lines (same set) while a really changes; c stays clean.
    set("/b.ts", ["error", "b2", 40], ["warning", "b1", 41]);
    set("/a.ts", ["error", "a1"], ["warning", "a2"]);
    snap.notify(["/b.ts", "/a.ts", "/c.ts"]);
    await clock.advance(10_000);
    expect(snapshots()).toHaveLength(2);
    expect(snapshots()[1].files).toEqual(["/a.ts"]);
    expect(byFile(snapshots()[1])).toEqual({ "/a.ts": ["error:a1", "warning:a2"] });
  });

  it("a severity change of the same message is a change (error -> warning)", async () => {
    const { clock, snap, set, snapshots } = setup();
    set("/a.ts", ["error", "x"]);
    snap.notify(["/a.ts"]);
    await clock.advance(1_000);
    set("/a.ts", ["warning", "x"]);
    snap.notify(["/a.ts"]);
    await clock.advance(10_000);
    expect(snapshots().map((s) => s.diagnostics.map((d) => d.severity))).toEqual([["error"], ["warning"]]);
  });

  it("duplicate identical messages count: going from two copies to one is a change", async () => {
    const { clock, snap, set, snapshots } = setup();
    set("/a.ts", ["error", "dup", 1], ["error", "dup", 2]);
    snap.notify(["/a.ts"]);
    await clock.advance(1_000);
    set("/a.ts", ["error", "dup", 1]);
    snap.notify(["/a.ts"]);
    await clock.advance(10_000);
    expect(snapshots()).toHaveLength(2);
    expect(snapshots()[1].diagnostics).toHaveLength(1);
  });

  it("a file cleared and then re-broken with the same error is recorded each time (cleared = empty list)", async () => {
    const { clock, snap, set, snapshots, byFile } = setup();
    set("/a.ts", ["error", "boom"]);
    set("/b.ts", ["warning", "keep"]);
    snap.notify(["/a.ts", "/b.ts"]);
    await clock.advance(1_000);

    set("/a.ts");
    snap.notify(["/a.ts"]);
    await clock.advance(10_000);
    set("/a.ts", ["error", "boom"]);
    snap.notify(["/a.ts"]);
    await clock.advance(10_000);

    expect(snapshots()).toHaveLength(3);
    expect(byFile(snapshots()[1])).toEqual({ "/a.ts": [] });
    expect(snapshots()[1].diagnostics).toEqual([]);
    expect(byFile(snapshots()[2])).toEqual({ "/a.ts": ["error:boom"] });
  });

  it("cleared and re-broken inside one throttle window nets out to no snapshot", async () => {
    const { clock, snap, set, snapshots } = setup();
    set("/a.ts", ["error", "boom"]);
    snap.notify(["/a.ts"]);
    await clock.advance(1_000);
    set("/a.ts");
    snap.notify(["/a.ts"]);
    await clock.advance(2_000);
    set("/a.ts", ["error", "boom", 7]);
    snap.notify(["/a.ts"]);
    await clock.advance(20_000);
    expect(snapshots()).toHaveLength(1);
  });

  it("a file that was never broken produces nothing when it is notified clean", async () => {
    const { clock, snap, snapshots, timers } = setup();
    snap.notify(["/clean.ts"]);
    await clock.advance(20_000);
    expect(snapshots()).toHaveLength(0);
    snap.notify([]);
    expect(timers()).toBe(0);
  });

  it("schedules a single timer for a burst of notifications and the throttle starts after the last snapshot", async () => {
    const { clock, snap, set, snapshots, timers } = setup();
    set("/a.ts", ["error", "e1"]);
    for (let i = 0; i < 20; i++) snap.notify(["/a.ts"]);
    expect(timers()).toBe(1);
    await clock.advance(1_000);
    expect(snapshots()).toHaveLength(1);

    // Quiet for 30 s, then a change: only the 1 s settle applies (throttle window has passed).
    await clock.advance(30_000);
    set("/a.ts", ["error", "e2"]);
    snap.notify(["/a.ts"]);
    await clock.advance(1_000);
    expect(snapshots()).toHaveLength(2);

    // Change 2 s later: waits until 10 s after the previous snapshot.
    await clock.advance(2_000);
    set("/a.ts", ["error", "e3"]);
    snap.notify(["/a.ts"]);
    await clock.advance(7_999); // previous snapshot at t=32 s, now t=34 s -> fires at t=42 s
    expect(snapshots()).toHaveLength(2);
    await clock.advance(1);
    expect(snapshots()).toHaveLength(3);
  });

  it("a failing record does not break later snapshots and the failed change is retried", async () => {
    const clock = new FakeClock();
    const state = new Map<string, DiagnosticItem[]>([["/a.ts", [{ severity: "error", message: "e1", file: "/a.ts", line: 0 }]]]);
    const recorded: string[][] = [];
    let fail = true;
    const snap = new DiagnosticsSnapshotter<string>({
      key: (f) => f,
      read: (f) => state.get(f) ?? [],
      record: async (d) => {
        if (fail) throw new Error("disk full");
        recorded.push(d.map((x) => x.message));
      },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer
    });
    snap.notify(["/a.ts"]);
    await expect(snap.flush()).rejects.toThrow("disk full");
    expect(clock.timers).toHaveLength(0);
    snap.notify(["/a.ts"]); // nothing changed since: the failed state must still count as unrecorded
    fail = false;
    await clock.advance(20_000);
    expect(recorded).toEqual([["e1"]]);
  });

  it("records nothing while capture is disabled", async () => {
    const { clock, snap, set, snapshots } = setup(false);
    set("/a.ts", ["error", "e1"]);
    snap.notify(["/a.ts"]);
    await clock.advance(1_000);
    set("/a.ts");
    snap.notify(["/a.ts"]);
    await clock.advance(20_000);
    expect(snapshots()).toHaveLength(0);
  });

  it("after enabling capture, resync sends errors that appeared while it was off (no new notification needed)", async () => {
    const { clock, snap, set, snapshots, capture } = setup(false);
    set("/a.ts", ["error", "e1"]);
    set("/b.ts", ["warning", "w1"]);
    snap.notify(["/a.ts"]); // only /a.ts was notified while off; /b.ts already had its warning
    await clock.advance(20_000);
    expect(snapshots()).toHaveLength(0);
    capture.setEnabled(true);
    snap.resync(["/a.ts", "/b.ts"]); // extension.ts passes every file that currently has diagnostics
    await clock.advance(1_000);
    expect(snapshots()).toHaveLength(1);
    expect(byFileOf(snapshots()[0])).toEqual({ "/a.ts": ["error:e1"], "/b.ts": ["warning:w1"] });
    // Nothing changed afterwards: no repeat.
    snap.resync(["/a.ts", "/b.ts"]);
    await clock.advance(20_000);
    expect(snapshots()).toHaveLength(1);
  });

  it("changes notified while capture is off do not start the 10 s throttle (nothing was recorded)", async () => {
    const { clock, snap, set, snapshots, capture } = setup(false);
    set("/a.ts", ["error", "e1"]);
    snap.notify(["/a.ts"]);
    await clock.advance(1_000);
    capture.setEnabled(true);
    snap.resync(["/a.ts"]);
    await clock.advance(1_000); // only the settle delay, not 10 s after the unrecorded attempt
    expect(snapshots()).toHaveLength(1);
  });

  it("a file fixed while capture was paused is cleared by resync once capture is re-enabled", async () => {
    const { clock, snap, set, snapshots, capture } = setup(true);
    set("/a.ts", ["error", "e1"]);
    set("/b.ts", ["error", "b1"]);
    snap.notify(["/a.ts", "/b.ts"]);
    await clock.advance(1_000);
    capture.setEnabled(false);
    set("/a.ts");
    snap.notify(["/a.ts"]);
    await clock.advance(20_000);
    expect(snapshots()).toHaveLength(1);
    capture.setEnabled(true);
    // VS Code no longer reports /a.ts (it has no diagnostics), so only the snapshotter knows to re-check it.
    snap.resync(["/b.ts"]);
    await clock.advance(20_000);
    expect(snapshots()).toHaveLength(2);
    expect(snapshots()[1]).toEqual(expect.objectContaining({ files: ["/a.ts"], diagnostics: [] }));
  });

  it("a file broken, fixed and broken again while paused is sent once with its final state", async () => {
    const { clock, snap, set, snapshots, capture } = setup(true);
    set("/a.ts", ["error", "old"]);
    snap.notify(["/a.ts"]);
    await clock.advance(1_000);
    capture.setEnabled(false);
    set("/a.ts");
    snap.notify(["/a.ts"]);
    await clock.advance(20_000);
    set("/a.ts", ["error", "new"]);
    snap.notify(["/a.ts"]);
    await clock.advance(20_000);
    capture.setEnabled(true);
    snap.resync([]);
    await clock.advance(20_000);
    expect(snapshots()).toHaveLength(2);
    expect(snapshots()[1].diagnostics.map((d) => d.message)).toEqual(["new"]);
  });
});
