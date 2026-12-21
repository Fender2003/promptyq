import { describe, expect, it } from "vitest";
import { DiagnosticsSnapshotter, PromptIQCapture, type DiagnosticItem } from "../src/capture";
import type { SessionEvent } from "../src/types";

/** Manual clock + timers so the 10 s throttle can be tested without waiting. */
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
    this.t += ms;
    const due = this.timers.filter((x) => x.at <= this.t);
    this.timers = this.timers.filter((x) => x.at > this.t);
    for (const timer of due) timer.fn();
    await new Promise((r) => setTimeout(r, 0));
  }
}

function setup() {
  const clock = new FakeClock();
  const state = new Map<string, DiagnosticItem[]>();
  const events: SessionEvent[] = [];
  const capture = new PromptIQCapture({ enqueue: async (e) => void events.push(e) }, { sessionId: "s1", userId: "u1" }, false);
  const snap = new DiagnosticsSnapshotter<string>({
    key: (f) => f,
    read: (f) => state.get(f) ?? [],
    record: (d, files) => capture.onDiagnosticsSnapshot(d, files),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer
  });
  const set = (file: string, ...items: Array<[string, string, number?]>) =>
    state.set(file, items.map(([severity, message, line]) => ({ severity, message, file, line: line ?? 0 })));
  const snapshots = () => events.filter((e) => e.event_type === "diagnostics_snapshot").map((e) => e.payload as { diagnostics: DiagnosticItem[]; files: string[] });
  return { clock, snap, set, snapshots, capture };
}

describe("DiagnosticsSnapshotter", () => {
  it("records only when errors/warnings change, ignoring hints, information and moved lines", async () => {
    const { clock, snap, set, snapshots } = setup();
    set("/a.ts", ["error", "x is not defined", 3], ["hint", "unused"]);
    snap.notify(["/a.ts"]);
    await clock.advance(1_000);
    expect(snapshots()).toHaveLength(1);
    expect(snapshots()[0]).toMatchObject({ files: ["/a.ts"], diagnostics: [{ severity: "error", message: "x is not defined" }] });

    // Same error on another line + a new information message: nothing actually changed.
    set("/a.ts", ["error", "x is not defined", 9], ["information", "fyi"]);
    snap.notify(["/a.ts"]);
    await clock.advance(20_000);
    expect(snapshots()).toHaveLength(1);

    // Hint-only file never produces a snapshot.
    set("/b.ts", ["hint", "could be const"]);
    snap.notify(["/b.ts"]);
    await clock.advance(20_000);
    expect(snapshots()).toHaveLength(1);

    // Fixing the error is a change: the file is listed with no diagnostics so the server clears it.
    set("/a.ts");
    snap.notify(["/a.ts"]);
    await clock.advance(20_000);
    expect(snapshots()).toHaveLength(2);
    expect(snapshots()[1]).toEqual(expect.objectContaining({ files: ["/a.ts"], diagnostics: [] }));
  });

  it("records at most one snapshot per 10 s per window and merges the changes in between", async () => {
    const { clock, snap, set, snapshots } = setup();
    set("/a.ts", ["error", "e1"]);
    snap.notify(["/a.ts"]);
    await clock.advance(1_000);
    expect(snapshots()).toHaveLength(1);
    for (let i = 2; i <= 50; i++) {
      set("/a.ts", ["error", `e${i}`]);
      set("/c.ts", ["warning", `w${i}`]);
      snap.notify(["/a.ts", "/c.ts"]);
      await clock.advance(100);
    }
    expect(snapshots()).toHaveLength(1);
    await clock.advance(10_000);
    expect(snapshots()).toHaveLength(2);
    expect(snapshots()[1].files.sort()).toEqual(["/a.ts", "/c.ts"]);
    expect(snapshots()[1].diagnostics.map((d) => d.message).sort()).toEqual(["e50", "w50"]);
    await clock.advance(60_000);
    expect(snapshots()).toHaveLength(2);
  });

  it("dispose cancels a pending snapshot", async () => {
    const { clock, snap, set, snapshots } = setup();
    set("/a.ts", ["error", "e1"]);
    snap.notify(["/a.ts"]);
    snap.dispose();
    await clock.advance(20_000);
    expect(snapshots()).toHaveLength(0);
  });

  it("resync after enabling capture sends existing errors and clears files fixed while it was off", async () => {
    const { clock, snap, set, snapshots, capture } = setup();
    set("/a.ts", ["error", "a1"]);
    snap.notify(["/a.ts"]);
    await clock.advance(1_000);
    expect(snapshots()).toHaveLength(1);
    capture.setEnabled(false);
    set("/a.ts"); // fixed while off; the change event fires but nothing is recorded
    set("/b.ts", ["warning", "b1"]);
    snap.notify(["/a.ts", "/b.ts"]);
    await clock.advance(20_000);
    expect(snapshots()).toHaveLength(1);
    capture.setEnabled(true);
    snap.resync(["/b.ts"]); // extension passes every file that has diagnostics right now
    await clock.advance(20_000);
    expect(snapshots()).toHaveLength(2);
    expect(snapshots()[1].files.sort()).toEqual(["/a.ts", "/b.ts"]);
    expect(snapshots()[1].diagnostics.map((d) => d.message)).toEqual(["b1"]);
  });

  it("uses the path option for the files list while keying state by the target", async () => {
    const clock = new FakeClock();
    const recorded: string[][] = [];
    const snap = new DiagnosticsSnapshotter<string>({
      key: (uri) => uri,
      path: (uri) => uri.replace("file:///ws/", ""),
      read: (uri) => [{ severity: "error", message: "e", file: uri.replace("file:///ws/", ""), line: 1 }],
      record: async (_d, files) => void recorded.push(files),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer
    });
    snap.notify(["file:///ws/src/a.ts"]);
    await clock.advance(1_000);
    expect(recorded).toEqual([["src/a.ts"]]);
  });
});
