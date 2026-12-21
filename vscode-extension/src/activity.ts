import type { DiffHunk, LineRange, ViewportOverlapResult } from "./types";
import { computeViewportHunkOverlap, normalizeRepoPath, type OwnershipTracker } from "./ownershipTracker";

export interface FileViewOverlap {
  hunkOverlapRatio: number;
  viewedHunkLines: number;
  totalHunkLines: number;
}

/**
 * Debounces raw editor activity into a few meaningful events: which files the developer looked at
 * (with viewport-to-diff-hunk overlap when active diff hunks exist), how much they edited by hand,
 * and when the window lost focus. Kept free of `vscode` and `agents.ts` for passive monitoring & testing.
 */
export interface ActivitySink {
  onFileViewed(
    path: string,
    kind: "open" | "scroll",
    range?: [number, number],
    overlap?: FileViewOverlap
  ): Promise<void>;
  onHumanEdit(path: string, linesChanged: number): Promise<void>;
  onWindowFocus(focused: boolean): Promise<void>;
}

export interface ActivityOptions {
  scrollDebounceMs?: number;
  editFlushMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Optional ownership tracker used to intersect visibleRanges with active git diff hunks. */
  ownership?: OwnershipTracker;
  /** Optional callback returning active diff hunks for a file (used when `ownership` is not passed). */
  getDiffHunks?: (filePath: string) => ReadonlyArray<Pick<DiffHunk, "start_line" | "end_line">>;
}

export class ActivityTracker {
  private readonly scrollTimers = new Map<string, unknown>();
  private readonly pendingEdits = new Map<string, number>();
  private readonly localHunks = new Map<string, DiffHunk[]>();
  private editTimer: unknown;
  private lastOpened?: string;
  private focused = true;
  private readonly scrollDebounceMs: number;
  private readonly editFlushMs: number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly ownership?: OwnershipTracker;
  private readonly getDiffHunks?: (filePath: string) => ReadonlyArray<Pick<DiffHunk, "start_line" | "end_line">>;

  constructor(private readonly sink: ActivitySink, options: ActivityOptions = {}) {
    this.scrollDebounceMs = options.scrollDebounceMs ?? 1500;
    this.editFlushMs = options.editFlushMs ?? 4000;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    this.ownership = options.ownership;
    this.getDiffHunks = options.getDiffHunks;
  }

  /** Updates active git diff hunks for viewport overlap calculation when not delegating to OwnershipTracker. */
  setDiffHunks(hunks: ReadonlyArray<DiffHunk>): void {
    if (this.ownership) {
      this.ownership.setDiffHunks(hunks);
      return;
    }
    this.localHunks.clear();
    for (const h of hunks) {
      const key = normalizeRepoPath(h.file_path);
      if (!key) {
        continue;
      }
      const list = this.localHunks.get(key) ?? [];
      list.push({ ...h, file_path: key });
      this.localHunks.set(key, list);
    }
  }

  activeEditor(path: string | undefined): void {
    if (!path || path === this.lastOpened) {
      return;
    }
    this.lastOpened = path;
    void this.sink.onFileViewed(path, "open");
  }

  /** Scrolling a file is a stronger "I'm reading this" signal than merely opening it. */
  visibleRange(path: string, start: number, end: number): void {
    this.scheduleVisibleRanges(path, [{ startLine: start, endLine: end }]);
  }

  /**
   * Multi-range viewport update (directly from `onDidChangeTextEditorVisibleRanges`).
   * Intersects all visible ranges against active git diff hunks when present.
   */
  visibleRanges(path: string, ranges: ReadonlyArray<LineRange>): void {
    if (ranges.length === 0) {
      return;
    }
    this.scheduleVisibleRanges(path, ranges);
  }

  private scheduleVisibleRanges(path: string, ranges: ReadonlyArray<LineRange>): void {
    const existing = this.scrollTimers.get(path);
    if (existing !== undefined) {
      this.clearTimer(existing);
    }
    const snapshot = ranges.map((r) => ({ startLine: r.startLine, endLine: r.endLine }));
    this.scrollTimers.set(path, this.setTimer(() => {
      this.scrollTimers.delete(path);
      const overlap = this.computeOverlap(path, snapshot);
      if (overlap) {
        void this.sink.onFileViewed(
          path,
          "scroll",
          [overlap.range.startLine, overlap.range.endLine],
          {
            hunkOverlapRatio: overlap.hunkOverlapRatio,
            viewedHunkLines: overlap.viewedHunkLines,
            totalHunkLines: overlap.totalHunkLines
          }
        );
        return;
      }
      let minStart = snapshot[0].startLine;
      let maxEnd = snapshot[0].endLine;
      for (const r of snapshot) {
        minStart = Math.min(minStart, r.startLine);
        maxEnd = Math.max(maxEnd, r.endLine);
      }
      void this.sink.onFileViewed(path, "scroll", [minStart, maxEnd]);
    }, this.scrollDebounceMs));
  }

  private computeOverlap(path: string, ranges: ReadonlyArray<LineRange>): ViewportOverlapResult | null {
    if (this.ownership) {
      return this.ownership.computeViewportOverlap(path, ranges);
    }
    const hunks = this.getDiffHunks ? this.getDiffHunks(path) : this.localHunks.get(normalizeRepoPath(path));
    if (!hunks || hunks.length === 0) {
      return null;
    }
    return computeViewportHunkOverlap(ranges, hunks);
  }

  humanEdit(path: string, lines: number): void {
    if (!this.focused || lines <= 0) {
      return;
    }
    this.pendingEdits.set(path, (this.pendingEdits.get(path) ?? 0) + lines);
    if (this.editTimer === undefined) {
      this.editTimer = this.setTimer(() => this.flushEdits(), this.editFlushMs);
    }
  }

  windowFocus(focused: boolean): void {
    if (focused === this.focused) {
      return;
    }
    this.focused = focused;
    void this.sink.onWindowFocus(focused);
  }

  flushEdits(): void {
    if (this.editTimer !== undefined) {
      this.clearTimer(this.editTimer);
      this.editTimer = undefined;
    }
    for (const [path, lines] of this.pendingEdits) {
      void this.sink.onHumanEdit(path, lines);
    }
    this.pendingEdits.clear();
  }

  dispose(): void {
    this.flushEdits();
    for (const handle of this.scrollTimers.values()) {
      this.clearTimer(handle);
    }
    this.scrollTimers.clear();
  }
}

export function changedLineCount(changes: ReadonlyArray<{ text: string; range: { start: { line: number }; end: { line: number } } }>): number {
  return changes.reduce((sum, c) => sum + Math.max(c.range.end.line - c.range.start.line, c.text.split("\n").length - 1) + 1, 0);
}
