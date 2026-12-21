import { describe, expect, it } from "vitest";
import { ActivityTracker, type FileViewOverlap } from "../src/activity";
import { PromptIQCapture } from "../src/capture";
import { OwnershipTracker, computeViewportHunkOverlap, normalizeRepoPath } from "../src/ownershipTracker";
import type { DiffHunk, SessionEvent } from "../src/types";

class RecordingSink {
  events: SessionEvent[] = [];
  async enqueue(event: SessionEvent): Promise<void> {
    this.events.push(event);
  }
}

function manualTimers() {
  const pending: Array<{ fn: () => void; cancelled: boolean }> = [];
  return {
    setTimer: (fn: () => void) => {
      const t = { fn, cancelled: false };
      pending.push(t);
      return t;
    },
    clearTimer: (handle: unknown) => {
      (handle as { cancelled: boolean }).cancelled = true;
    },
    runAll: () => pending.splice(0).forEach((t) => !t.cancelled && t.fn())
  };
}

describe("computeViewportHunkOverlap", () => {
  it("computes exact partial overlap, full overlap, and 0% overlap", () => {
    const hunks = [{ start_line: 10, end_line: 29 }]; // 20 lines inclusive

    const partial = computeViewportHunkOverlap([{ startLine: 20, endLine: 50 }], hunks);
    expect(partial).toEqual({
      range: { startLine: 20, endLine: 50 },
      hunkOverlapRatio: 0.5,
      viewedHunkLines: 10,
      totalHunkLines: 20
    });

    const full = computeViewportHunkOverlap([{ startLine: 1, endLine: 40 }], hunks);
    expect(full).toEqual({
      range: { startLine: 1, endLine: 40 },
      hunkOverlapRatio: 1,
      viewedHunkLines: 20,
      totalHunkLines: 20
    });

    const zero = computeViewportHunkOverlap([{ startLine: 40, endLine: 80 }], hunks);
    expect(zero).toEqual({
      range: { startLine: 40, endLine: 80 },
      hunkOverlapRatio: 0,
      viewedHunkLines: 0,
      totalHunkLines: 20
    });
  });

  it("merges overlapping/adjacent multi-ranges and multi-hunks without double-counting", () => {
    // Adjacent hunks [10..15] (6) + [16..19] (4) merge to [10..19] (10), plus [30..39] (10) => 20 total lines
    const hunks = [
      { start_line: 10, end_line: 15 },
      { start_line: 16, end_line: 19 },
      { start_line: 30, end_line: 39 }
    ];
    // Split/folded visible ranges with overlap: [12..18] & [15..20] => [12..20] covers 8 lines of [10..19];
    // [35..39] covers 5 lines of [30..39]. Total viewed = 13/20 = 0.65.
    const res = computeViewportHunkOverlap(
      [
        { startLine: 12, endLine: 18 },
        { startLine: 15, endLine: 20 },
        { startLine: 39, endLine: 35 } // intentionally reversed to test normalization
      ],
      hunks
    );
    expect(res).toEqual({
      range: { startLine: 12, endLine: 39 },
      hunkOverlapRatio: 0.65,
      viewedHunkLines: 13,
      totalHunkLines: 20
    });
  });

  it("supports slack and returns null for empty hunks or empty visibleRanges", () => {
    expect(computeViewportHunkOverlap([], [{ start_line: 1, end_line: 5 }])).toBeNull();
    expect(computeViewportHunkOverlap([{ startLine: 1, endLine: 5 }], [])).toBeNull();

    const withSlack = computeViewportHunkOverlap([{ startLine: 1, endLine: 8 }], [{ start_line: 10, end_line: 13 }], 2);
    expect(withSlack).toEqual({
      range: { startLine: 1, endLine: 8 },
      hunkOverlapRatio: 0.25,
      viewedHunkLines: 1,
      totalHunkLines: 4
    });
  });

  it("normalizes Windows and relative repo paths", () => {
    expect(normalizeRepoPath("./src\\api\\routes.ts ")).toBe("src/api/routes.ts");
  });
});

describe("OwnershipTracker", () => {
  it("tracks cumulative viewport overlap across scrolls and resets only when hunk spans change", () => {
    const tracker = new OwnershipTracker();
    const hunks: DiffHunk[] = [
      { file_path: "src/a.ts", start_line: 1, end_line: 20 },
      { file_path: "src/b.ts", start_line: 1, end_line: 10 }
    ];
    tracker.setDiffHunks(hunks);

    const first = tracker.computeViewportOverlap("src/a.ts", [{ startLine: 1, endLine: 10 }]);
    expect(first?.hunkOverlapRatio).toBe(0.5);
    expect(tracker.getCumulativeOverlap("src/a.ts")).toEqual({
      hunkOverlapRatio: 0.5,
      viewedHunkLines: 10,
      totalHunkLines: 20
    });

    tracker.computeViewportOverlap("src/a.ts", [{ startLine: 11, endLine: 20 }]);
    expect(tracker.getCumulativeOverlap("src/a.ts")).toEqual({
      hunkOverlapRatio: 1,
      viewedHunkLines: 20,
      totalHunkLines: 20
    });
    tracker.computeViewportOverlap("src/b.ts", [{ startLine: 1, endLine: 10 }]);

    // Update src/a.ts hunk span while keeping src/b.ts unchanged.
    tracker.setDiffHunks([
      { file_path: "src/a.ts", start_line: 1, end_line: 30 },
      { file_path: "src/b.ts", start_line: 1, end_line: 10 }
    ]);
    expect(tracker.getCumulativeOverlap("src/a.ts").viewedHunkLines).toBe(0);
    expect(tracker.getCumulativeOverlap("src/b.ts").hunkOverlapRatio).toBe(1);
  });

  it("distinguishes focused incremental human keyboard edits from unfocused and bulk AI edits", () => {
    let clock = 10_000;
    const tracker = new OwnershipTracker({ now: () => clock });

    // 1. Focused incremental keyboard edit -> human
    const human = tracker.classifyDocumentEdit({
      file: "src/app.ts",
      focused: true,
      isActiveEditor: true,
      changes: [{ text: "const x = 1;", range: { start: { line: 4 }, end: { line: 4 } } }]
    });
    expect(human.classification).toBe("human");
    expect(human.affectedRange).toEqual([5, 5]);
    expect(human.overlapsRecentAiLines).toBe(false);
    expect(human.shouldEmitEditAfterAccept).toBe(false);

    // 2. Unfocused multi-line reload (e.g. Claude Code / Cursor Composer writing to disk) -> external_ai
    clock += 1_000;
    const unfocusedAi = tracker.classifyDocumentEdit({
      file: "src/service.ts",
      focused: false,
      isActiveEditor: false,
      changes: [
        {
          text: "line1\nline2\nline3\nline4\nline5\nline6",
          range: { start: { line: 9 }, end: { line: 9 } }
        }
      ]
    });
    expect(unfocusedAi.classification).toBe("external_ai");
    expect(unfocusedAi.affectedRange).toEqual([10, 15]);
    expect(tracker.getAiModifiedRegions("src/service.ts")).toHaveLength(1);

    // 3. Tiny unfocused noise when no external agent active -> ignored
    const unfocusedNoise = tracker.classifyDocumentEdit({
      file: "src/other.ts",
      focused: false,
      isActiveEditor: false,
      changes: [{ text: " ", range: { start: { line: 0 }, end: { line: 0 } }, rangeLength: 1 }]
    });
    expect(unfocusedNoise.classification).toBe("ignored");

    // 4. Focused whole-document bulk replacement (>=25 lines and >=600 chars starting at line 0) -> external_ai
    const bulkText = Array.from({ length: 30 }, (_, i) => `export const value${i} = "padding_text_${i}";`).join("\n");
    const bulkReplace = tracker.classifyDocumentEdit({
      file: "src/generated.ts",
      focused: true,
      isActiveEditor: true,
      changes: [{ text: bulkText, range: { start: { line: 0 }, end: { line: 29 } } }]
    });
    expect(bulkReplace.classification).toBe("external_ai");
    expect(bulkReplace.linesChanged).toBe(30);
    expect(tracker.getAiModifiedRegions("src/generated.ts")).toHaveLength(1);

    // 5. Focused medium bulk edit while external CLI agent is active -> external_ai
    tracker.markExternalAgentStarted("claude", clock);
    expect(tracker.isExternalAgentActive(clock)).toBe(true);
    expect(tracker.activeAgentName()).toBe("claude");
    const mediumBulk = Array.from({ length: 16 }, (_, i) => `const item_${i} = computeValue(${i}, "payload");`).join("\n");
    const activeCliBulk = tracker.classifyDocumentEdit({
      file: "src/cli_edited.ts",
      focused: true,
      isActiveEditor: true,
      changes: [{ text: mediumBulk, range: { start: { line: 10 }, end: { line: 10 } } }]
    });
    expect(activeCliBulk.classification).toBe("external_ai");
    tracker.markExternalAgentEnded("claude", clock);
  });

  it("handles FileSystemWatcher external CLI disk writes while respecting human Ctrl+S save grace window", () => {
    let clock = 50_000;
    const tracker = new OwnershipTracker({ humanSaveGraceMs: 1_500, now: () => clock });

    // Human saves file -> immediate watcher event must NOT be misclassified as external AI.
    tracker.recordHumanSave("src/app.ts", clock);
    clock += 300;
    expect(tracker.recordExternalDiskWrite("src/app.ts", [{ startLine: 10, endLine: 20 }], clock)).toEqual({
      isExternalAi: false,
      file: "src/app.ts"
    });
    expect(tracker.getAiModifiedRegions("src/app.ts", clock)).toEqual([]);

    // After grace period expires, watcher write IS attributed to external AI.
    clock += 2_000;
    expect(tracker.recordExternalDiskWrite("src/app.ts", [{ startLine: 10, endLine: 20 }], clock)).toEqual({
      isExternalAi: true,
      file: "src/app.ts"
    });
    expect(tracker.getAiModifiedRegions("src/app.ts", clock)).toMatchObject([
      { file: "src/app.ts", startLine: 10, endLine: 20, source: "external_ai" }
    ]);

    // Watcher write with no explicit hunks falls back to active diff hunks or broad range.
    const broad = tracker.recordExternalDiskWrite("src/new_ai_file.ts", undefined, clock);
    expect(broad.isExternalAi).toBe(true);
    expect(tracker.getAiModifiedRegions("src/new_ai_file.ts", clock)[0]).toMatchObject({
      startLine: 1,
      endLine: 100_000
    });
  });

  it("classifies Undo/Redo and human edits on AI-modified regions for revert / edit_after_accept attribution", async () => {
    let clock = 100_000;
    const tracker = new OwnershipTracker({
      editAfterAcceptCooldownMs: 5_000,
      aiMemoryWindowMs: 60_000,
      now: () => clock
    });
    const sink = new RecordingSink();
    const capture = new PromptIQCapture(sink, { sessionId: "s-own", userId: "u-1" }, false);

    // External CLI wrote lines 20..35.
    tracker.recordExternalDiskWrite("src/handler.ts", [{ startLine: 20, endLine: 35 }], clock);

    // 1. Undo overlapping AI lines (0-based lines 21..24 => 1-based 22..25, 4 lines overlap) -> revert
    clock += 1_000;
    const undoAi = tracker.classifyDocumentEdit({
      file: "src/handler.ts",
      focused: true,
      isActiveEditor: true,
      reason: "undo",
      changes: [{ text: "", range: { start: { line: 21 }, end: { line: 24 } } }]
    });
    expect(undoAi).toMatchObject({
      classification: "undo",
      overlapsRecentAiLines: true,
      aiOverlapLines: 4,
      shouldEmitEditAfterAccept: false
    });
    if (undoAi.classification === "undo" && undoAi.overlapsRecentAiLines) {
      await capture.onUndoRevert(undoAi.file, undoAi.affectedRange, undoAi.aiOverlapLines);
    }

    // 2. Redo overlapping AI lines -> shouldEmitEditAfterAccept = true -> edit_after_accept
    clock += 500;
    const redoAi = tracker.classifyDocumentEdit({
      file: "src/handler.ts",
      focused: true,
      isActiveEditor: true,
      reason: "redo",
      changes: [{ text: "return sanitize(input);", range: { start: { line: 22 }, end: { line: 22 } } }]
    });
    expect(redoAi).toMatchObject({
      classification: "redo",
      overlapsRecentAiLines: true,
      aiOverlapLines: 1,
      shouldEmitEditAfterAccept: true
    });
    if (redoAi.classification === "redo" && redoAi.overlapsRecentAiLines) {
      await capture.onEditAfterAi(redoAi.file, redoAi.affectedRange, redoAi.newText, "redo", redoAi.aiOverlapLines);
    }

    // 3. Human edit on AI-modified line -> shouldEmitEditAfterAccept = true, then cooled down for 5s.
    clock += 500;
    const humanOnAi1 = tracker.classifyDocumentEdit({
      file: "src/handler.ts",
      focused: true,
      isActiveEditor: true,
      changes: [{ text: "if (!input) throw new Error();", range: { start: { line: 24 }, end: { line: 24 } } }]
    });
    expect(humanOnAi1.classification).toBe("human");
    expect(humanOnAi1.overlapsRecentAiLines).toBe(true);
    expect(humanOnAi1.shouldEmitEditAfterAccept).toBe(true);
    await capture.onEditAfterAi(
      humanOnAi1.file,
      humanOnAi1.affectedRange,
      humanOnAi1.newText,
      "human_edit_on_ai_lines",
      humanOnAi1.aiOverlapLines
    );

    clock += 1_000;
    const humanOnAi2 = tracker.classifyDocumentEdit({
      file: "src/handler.ts",
      focused: true,
      isActiveEditor: true,
      changes: [{ text: "extra", range: { start: { line: 25 }, end: { line: 25 } } }]
    });
    expect(humanOnAi2.overlapsRecentAiLines).toBe(true);
    expect(humanOnAi2.shouldEmitEditAfterAccept).toBe(false); // within 5s cooldown

    // 4. Undo on non-AI line -> does NOT overlap AI lines.
    const undoUnrelated = tracker.classifyDocumentEdit({
      file: "src/handler.ts",
      focused: true,
      isActiveEditor: true,
      reason: "undo",
      changes: [{ text: "", range: { start: { line: 1 }, end: { line: 2 } } }]
    });
    expect(undoUnrelated.classification).toBe("undo");
    expect(undoUnrelated.overlapsRecentAiLines).toBe(false);
    expect(undoUnrelated.aiOverlapLines).toBe(0);

    // 5. After aiMemoryWindowMs expires, AI region is pruned.
    clock += 70_000;
    const afterExpiry = tracker.classifyDocumentEdit({
      file: "src/handler.ts",
      focused: true,
      isActiveEditor: true,
      reason: "undo",
      changes: [{ text: "", range: { start: { line: 22 }, end: { line: 22 } } }]
    });
    expect(afterExpiry.overlapsRecentAiLines).toBe(false);

    expect(sink.events.map((e) => e.event_type)).toEqual(["revert", "edit_after_accept", "edit_after_accept"]);
    expect(sink.events[0].payload).toMatchObject({ path: "src/handler.ts", reason: "undo", ai_overlap_lines: 4 });
    expect(sink.events[1].payload).toMatchObject({ path: "src/handler.ts", reason: "redo", ai_overlap_lines: 1 });
    expect(sink.events[2].payload).toMatchObject({ path: "src/handler.ts", reason: "human_edit_on_ai_lines" });
  });

  it("ignores empty change lists", () => {
    const tracker = new OwnershipTracker();
    const res = tracker.classifyDocumentEdit({
      file: "src/empty.ts",
      focused: true,
      isActiveEditor: true,
      changes: []
    });
    expect(res.classification).toBe("ignored");
    expect(res.linesChanged).toBe(0);
  });
});

describe("ActivityTracker integration with setDiffHunks & visibleRanges", () => {
  it("emits viewport overlap metadata via setDiffHunks and preserves backward compatibility without hunks", async () => {
    const views: Array<{ path: string; kind: string; range?: [number, number]; overlap?: FileViewOverlap }> = [];
    const timers = manualTimers();
    const activity = new ActivityTracker(
      {
        onFileViewed: async (path, kind, range, overlap) => {
          views.push({ path, kind, range, overlap });
        },
        onHumanEdit: async () => undefined,
        onWindowFocus: async () => undefined
      },
      timers
    );

    // Backward compatible scroll when no diff hunks exist.
    activity.visibleRange("src/plain.ts", 1, 50);
    timers.runAll();
    expect(views).toEqual([{ path: "src/plain.ts", kind: "scroll", range: [1, 50], overlap: undefined }]);

    // Set diff hunks and emit multi-range visibleRanges.
    activity.setDiffHunks([
      { file_path: "src/api.ts", start_line: 10, end_line: 29 },
      { file_path: "src/api.ts", start_line: 60, end_line: 69 }
    ]);
    activity.visibleRanges("src/api.ts", []); // empty is ignored
    activity.visibleRanges("src/api.ts", [
      { startLine: 15, endLine: 29 }, // 15 of 20
      { startLine: 60, endLine: 64 }  // 5 of 10 => 20 of 30 total
    ]);
    timers.runAll();

    expect(views[1]).toEqual({
      path: "src/api.ts",
      kind: "scroll",
      range: [15, 64],
      overlap: {
        hunkOverlapRatio: 0.6667,
        viewedHunkLines: 20,
        totalHunkLines: 30
      }
    });
  });

  it("delegates setDiffHunks & visibleRanges to OwnershipTracker and emits rich file_viewed payload via PromptIQCapture", async () => {
    const sink = new RecordingSink();
    const capture = new PromptIQCapture(sink, { sessionId: "s-act", userId: "u-act" }, false);
    const ownership = new OwnershipTracker();
    const timers = manualTimers();
    const activity = new ActivityTracker(capture, { ...timers, ownership });

    activity.setDiffHunks([{ file_path: "src/core.ts", start_line: 10, end_line: 19 }]);
    activity.visibleRanges("src/core.ts", [{ startLine: 10, endLine: 14 }]);
    timers.runAll();
    await Promise.resolve();

    expect(ownership.getCumulativeOverlap("src/core.ts")).toEqual({
      hunkOverlapRatio: 0.5,
      viewedHunkLines: 5,
      totalHunkLines: 10
    });
    const ev = sink.events.find((e) => e.event_type === "file_viewed");
    expect(ev?.payload).toMatchObject({
      path: "src/core.ts",
      kind: "scroll",
      range: { startLine: 10, endLine: 14 },
      start_line: 10,
      end_line: 14,
      hunkOverlapRatio: 0.5,
      viewedHunkLines: 5,
      totalHunkLines: 10
    });
  });
});
