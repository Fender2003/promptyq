import type { DiffHunk, LineRange, ViewportOverlapResult } from "./types";

export type EditClassification = "human" | "external_ai" | "undo" | "redo" | "ignored";

export interface DocumentChangeLike {
  text: string;
  range: { start: { line: number }; end: { line: number } };
  rangeLength?: number;
}

export interface DocumentEditInput {
  file: string;
  focused: boolean;
  isActiveEditor: boolean;
  /** Mapped from vscode.TextDocumentChangeReason (Undo / Redo / undefined). */
  reason?: "undo" | "redo" | "normal";
  changes: ReadonlyArray<DocumentChangeLike>;
  /** 1-based flag: set true if ranges are already 1-based; defaults to false (VS Code 0-based lines). */
  oneBased?: boolean;
  timestampMs?: number;
}

export interface ClassifiedEdit {
  classification: EditClassification;
  file: string;
  linesChanged: number;
  /** 1-based inclusive [startLine, endLine] span of the edit. */
  affectedRange: [number, number];
  overlapsRecentAiLines: boolean;
  aiOverlapLines: number;
  shouldEmitEditAfterAccept: boolean;
  newText: string;
}

export interface AiModifiedRegion {
  file: string;
  startLine: number;
  endLine: number;
  recordedAtMs: number;
  source: "external_ai" | "git_diff" | "agent_event";
}

export interface OwnershipTrackerOptions {
  /** Window after an external CLI agent command where disk/bulk writes strongly implicate AI. */
  externalAgentWindowMs?: number;
  /** Window to remember AI-modified line spans for Undo/Redo & edit_after_accept attribution. */
  aiMemoryWindowMs?: number;
  /** Grace window after a human save so FileSystemWatcher does not misclassify Ctrl+S as external AI. */
  humanSaveGraceMs?: number;
  /** Line threshold for classifying a single focused edit burst as external AI replacement. */
  largeReplacementLineThreshold?: number;
  /** Character threshold paired with largeReplacementLineThreshold for focused bulk replacements. */
  largeReplacementCharThreshold?: number;
  /** Cooldown between repeated edit_after_accept emissions on the same file while typing. */
  editAfterAcceptCooldownMs?: number;
  /** Optional clock for deterministic tests. */
  now?: () => number;
}

type Interval = [number, number];

export function normalizeRepoPath(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

function mergeIntervals(intervals: ReadonlyArray<Interval>): Interval[] {
  if (intervals.length === 0) {
    return [];
  }
  const sorted = intervals
    .map(([s, e]): Interval => (s <= e ? [s, e] : [e, s]))
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Interval[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i += 1) {
    const [s, e] = sorted[i];
    const last = merged[merged.length - 1];
    if (s <= last[1] + 1) {
      last[1] = Math.max(last[1], e);
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

function intervalLength(intervals: ReadonlyArray<Interval>): number {
  let total = 0;
  for (const [s, e] of intervals) {
    total += Math.max(0, e - s + 1);
  }
  return total;
}

function intersectIntervals(a: ReadonlyArray<Interval>, b: ReadonlyArray<Interval>): Interval[] {
  const out: Interval[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const lo = Math.max(a[i][0], b[j][0]);
    const hi = Math.min(a[i][1], b[j][1]);
    if (lo <= hi) {
      out.push([lo, hi]);
    }
    if (a[i][1] < b[j][1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return out;
}

/**
 * Intersects editor visibleRanges against a file's active git diff hunks.
 * Both visibleRanges and hunks should use the same inclusive line coordinate space (1-based).
 */
export function computeViewportHunkOverlap(
  visibleRanges: ReadonlyArray<LineRange>,
  hunks: ReadonlyArray<Pick<DiffHunk, "start_line" | "end_line">>,
  slack = 0
): ViewportOverlapResult | null {
  if (visibleRanges.length === 0 || hunks.length === 0) {
    return null;
  }
  const hunkIntervals = mergeIntervals(
    hunks.map((h): Interval => [Math.max(1, h.start_line), Math.max(1, h.end_line)])
  );
  const totalHunkLines = intervalLength(hunkIntervals);
  if (totalHunkLines <= 0) {
    return null;
  }

  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = Number.NEGATIVE_INFINITY;
  const viewRaw: Interval[] = [];
  for (const r of visibleRanges) {
    const s = Math.min(r.startLine, r.endLine);
    const e = Math.max(r.startLine, r.endLine);
    minStart = Math.min(minStart, s);
    maxEnd = Math.max(maxEnd, e);
    viewRaw.push([Math.max(1, s - slack), Math.max(1, e + slack)]);
  }
  const viewIntervals = mergeIntervals(viewRaw);
  const covered = intersectIntervals(hunkIntervals, viewIntervals);
  const viewedHunkLines = intervalLength(covered);
  const hunkOverlapRatio = Math.min(1, Math.round((viewedHunkLines / totalHunkLines) * 10000) / 10000);

  return {
    range: { startLine: minStart, endLine: maxEnd },
    hunkOverlapRatio,
    viewedHunkLines,
    totalHunkLines
  };
}

function editLineCount(changes: ReadonlyArray<DocumentChangeLike>): number {
  return changes.reduce(
    (sum, c) => sum + Math.max(c.range.end.line - c.range.start.line, c.text.split("\n").length - 1) + 1,
    0
  );
}

/**
 * Tracks active git diff hunks, viewport overlap coverage, human vs external AI edit attribution,
 * and Undo/Redo on recently AI-modified lines. Kept free of `vscode` for deterministic unit testing.
 */
export class OwnershipTracker {
  private readonly hunksByFile = new Map<string, DiffHunk[]>();
  private readonly cumulativeViewedByFile = new Map<string, Interval[]>();
  private readonly aiRegionsByFile = new Map<string, AiModifiedRegion[]>();
  private readonly lastHumanSaveByFile = new Map<string, number>();
  private readonly lastHumanEditByFile = new Map<string, number>();
  private readonly lastEditAfterAcceptByFile = new Map<string, number>();
  private activeExternalAgents = 0;
  private lastExternalAgentAtMs = Number.NEGATIVE_INFINITY;
  private lastExternalAgentName: string | undefined;

  private readonly externalAgentWindowMs: number;
  private readonly aiMemoryWindowMs: number;
  private readonly humanSaveGraceMs: number;
  private readonly largeReplacementLineThreshold: number;
  private readonly largeReplacementCharThreshold: number;
  private readonly editAfterAcceptCooldownMs: number;
  private readonly now: () => number;

  constructor(options: OwnershipTrackerOptions = {}) {
    this.externalAgentWindowMs = options.externalAgentWindowMs ?? 120_000;
    this.aiMemoryWindowMs = options.aiMemoryWindowMs ?? 15 * 60 * 1000;
    this.humanSaveGraceMs = options.humanSaveGraceMs ?? 1_500;
    this.largeReplacementLineThreshold = options.largeReplacementLineThreshold ?? 25;
    this.largeReplacementCharThreshold = options.largeReplacementCharThreshold ?? 600;
    this.editAfterAcceptCooldownMs = options.editAfterAcceptCooldownMs ?? 5_000;
    this.now = options.now ?? Date.now;
  }

  /** Replaces active git diff hunks (and optionally attributes new hunks as AI-modified when external agent is active). */
  setDiffHunks(
    hunks: ReadonlyArray<DiffHunk>,
    options: { attributeToAi?: boolean; source?: AiModifiedRegion["source"] } = {}
  ): void {
    const next = new Map<string, DiffHunk[]>();
    for (const hunk of hunks) {
      const key = normalizeRepoPath(hunk.file_path);
      if (!key) {
        continue;
      }
      const list = next.get(key) ?? [];
      list.push({ ...hunk, file_path: key });
      next.set(key, list);
    }

    // Reset cumulative viewed coverage only for files whose hunk spans changed.
    for (const [file, list] of next) {
      const prev = this.hunksByFile.get(file);
      if (!prev || !sameHunkSpans(prev, list)) {
        this.cumulativeViewedByFile.delete(file);
        if (options.attributeToAi || (this.isExternalAgentActive() && !this.isRecentHumanEdit(file))) {
          for (const h of list) {
            this.recordAiModifiedLines(file, h.start_line, h.end_line, options.source ?? "git_diff");
          }
        }
      }
    }
    for (const file of this.hunksByFile.keys()) {
      if (!next.has(file)) {
        this.cumulativeViewedByFile.delete(file);
      }
    }
    this.hunksByFile.clear();
    for (const [file, list] of next) {
      this.hunksByFile.set(file, list);
    }
  }

  getFileHunks(file: string): DiffHunk[] {
    return this.hunksByFile.get(normalizeRepoPath(file)) ?? [];
  }

  getAllHunks(): DiffHunk[] {
    const all: DiffHunk[] = [];
    for (const list of this.hunksByFile.values()) {
      all.push(...list);
    }
    return all;
  }

  /** Computes viewport overlap for a file's visible ranges and updates cumulative diff coverage. */
  computeViewportOverlap(file: string, visibleRanges: ReadonlyArray<LineRange>, slack = 0): ViewportOverlapResult | null {
    const key = normalizeRepoPath(file);
    const hunks = this.hunksByFile.get(key);
    if (!hunks || hunks.length === 0) {
      return null;
    }
    const result = computeViewportHunkOverlap(visibleRanges, hunks, slack);
    if (!result) {
      return null;
    }
    const hunkIntervals = mergeIntervals(hunks.map((h): Interval => [h.start_line, h.end_line]));
    const viewIntervals = mergeIntervals(
      visibleRanges.map((r): Interval => [
        Math.max(1, Math.min(r.startLine, r.endLine) - slack),
        Math.max(1, Math.max(r.startLine, r.endLine) + slack)
      ])
    );
    const coveredNow = intersectIntervals(hunkIntervals, viewIntervals);
    if (coveredNow.length > 0) {
      const prior = this.cumulativeViewedByFile.get(key) ?? [];
      this.cumulativeViewedByFile.set(key, mergeIntervals([...prior, ...coveredNow]));
    }
    return result;
  }

  getCumulativeOverlap(file: string): { hunkOverlapRatio: number; viewedHunkLines: number; totalHunkLines: number } {
    const key = normalizeRepoPath(file);
    const hunks = this.hunksByFile.get(key) ?? [];
    const hunkIntervals = mergeIntervals(hunks.map((h): Interval => [h.start_line, h.end_line]));
    const totalHunkLines = intervalLength(hunkIntervals);
    if (totalHunkLines === 0) {
      return { hunkOverlapRatio: 0, viewedHunkLines: 0, totalHunkLines: 0 };
    }
    const viewed = intersectIntervals(hunkIntervals, this.cumulativeViewedByFile.get(key) ?? []);
    const viewedHunkLines = intervalLength(viewed);
    return {
      hunkOverlapRatio: Math.min(1, Math.round((viewedHunkLines / totalHunkLines) * 10000) / 10000),
      viewedHunkLines,
      totalHunkLines
    };
  }

  markExternalAgentStarted(agent: string, nowMs = this.now()): void {
    this.activeExternalAgents += 1;
    this.lastExternalAgentAtMs = nowMs;
    this.lastExternalAgentName = agent;
  }

  markExternalAgentEnded(agent?: string, nowMs = this.now()): void {
    this.activeExternalAgents = Math.max(0, this.activeExternalAgents - 1);
    this.lastExternalAgentAtMs = nowMs;
    if (agent) {
      this.lastExternalAgentName = agent;
    }
  }

  markExternalAgentActive(agent: string, nowMs = this.now()): void {
    this.lastExternalAgentAtMs = nowMs;
    this.lastExternalAgentName = agent;
  }

  isExternalAgentActive(nowMs = this.now()): boolean {
    return this.activeExternalAgents > 0 || nowMs - this.lastExternalAgentAtMs <= this.externalAgentWindowMs;
  }

  activeAgentName(): string | undefined {
    return this.isExternalAgentActive() ? this.lastExternalAgentName : undefined;
  }

  recordHumanSave(file: string, nowMs = this.now()): void {
    this.lastHumanSaveByFile.set(normalizeRepoPath(file), nowMs);
  }

  isRecentHumanSave(file: string, nowMs = this.now()): boolean {
    const at = this.lastHumanSaveByFile.get(normalizeRepoPath(file));
    return at !== undefined && nowMs - at <= this.humanSaveGraceMs;
  }

  private isRecentHumanEdit(file: string, nowMs = this.now()): boolean {
    const at = this.lastHumanEditByFile.get(normalizeRepoPath(file));
    return at !== undefined && nowMs - at <= this.humanSaveGraceMs * 2;
  }

  recordAiModifiedLines(
    file: string,
    startLine: number,
    endLine: number,
    source: AiModifiedRegion["source"] = "external_ai",
    nowMs = this.now()
  ): void {
    const key = normalizeRepoPath(file);
    if (!key) {
      return;
    }
    const s = Math.max(1, Math.min(startLine, endLine));
    const e = Math.max(s, Math.max(startLine, endLine));
    const existing = this.pruneAiRegions(key, nowMs);
    existing.push({ file: key, startLine: s, endLine: e, recordedAtMs: nowMs, source });
    // Keep bounded so long sessions don't grow unbounded.
    if (existing.length > 200) {
      existing.splice(0, existing.length - 200);
    }
    this.aiRegionsByFile.set(key, existing);
  }

  getAiModifiedRegions(file: string, nowMs = this.now()): AiModifiedRegion[] {
    return [...this.pruneAiRegions(normalizeRepoPath(file), nowMs)];
  }

  /**
   * Called from FileSystemWatcher onDidChange / onDidCreate.
   * Returns true if the disk write is attributed to an external AI agent rather than the user's own save.
   */
  recordExternalDiskWrite(
    file: string,
    hunks?: ReadonlyArray<LineRange>,
    nowMs = this.now()
  ): { isExternalAi: boolean; file: string } {
    const key = normalizeRepoPath(file);
    if (!key || this.isRecentHumanSave(key, nowMs)) {
      return { isExternalAi: false, file: key };
    }
    if (hunks && hunks.length > 0) {
      for (const h of hunks) {
        this.recordAiModifiedLines(key, h.startLine, h.endLine, "external_ai", nowMs);
      }
    } else {
      // Unknown exact lines until git diff refreshes: mark broad active region that git diff will refine.
      const existingHunks = this.hunksByFile.get(key);
      if (existingHunks && existingHunks.length > 0) {
        for (const h of existingHunks) {
          this.recordAiModifiedLines(key, h.start_line, h.end_line, "external_ai", nowMs);
        }
      } else {
        this.recordAiModifiedLines(key, 1, 100_000, "external_ai", nowMs);
      }
    }
    this.lastExternalAgentAtMs = nowMs;
    return { isExternalAi: true, file: key };
  }

  /**
   * Classifies a VS Code `onDidChangeTextDocument` event as human keyboard edit, external AI replacement,
   * Undo, Redo, or ignored noise, and measures overlap with recently AI-modified lines.
   */
  classifyDocumentEdit(input: DocumentEditInput): ClassifiedEdit {
    const key = normalizeRepoPath(input.file);
    const nowMs = input.timestampMs ?? this.now();
    const offset = input.oneBased ? 0 : 1;

    if (input.changes.length === 0) {
      return {
        classification: "ignored",
        file: key,
        linesChanged: 0,
        affectedRange: [1, 1],
        overlapsRecentAiLines: false,
        aiOverlapLines: 0,
        shouldEmitEditAfterAccept: false,
        newText: ""
      };
    }

    let minStart = Number.POSITIVE_INFINITY;
    let maxEnd = 0;
    let charsAdded = 0;
    let totalRangeLength = 0;
    const newParts: string[] = [];

    for (const c of input.changes) {
      const s = c.range.start.line + offset;
      const insertedLines = c.text.split("\n").length - 1;
      const e = Math.max(c.range.end.line + offset, s + insertedLines);
      minStart = Math.min(minStart, s);
      maxEnd = Math.max(maxEnd, e);
      charsAdded += c.text.length;
      totalRangeLength += c.rangeLength ?? 0;
      if (c.text) {
        newParts.push(c.text);
      }
    }

    const linesChanged = editLineCount(input.changes);
    const affectedRange: [number, number] = [Math.max(1, minStart), Math.max(1, maxEnd)];
    const newText = newParts.join("\n").slice(0, 4000);
    const aiOverlapLines = this.overlapWithAiRegions(key, affectedRange[0], affectedRange[1], nowMs);
    const overlapsRecentAiLines = aiOverlapLines > 0;

    // 1. Explicit Undo / Redo from editor history.
    if (input.reason === "undo") {
      return {
        classification: "undo",
        file: key,
        linesChanged,
        affectedRange,
        overlapsRecentAiLines,
        aiOverlapLines,
        shouldEmitEditAfterAccept: false,
        newText
      };
    }
    if (input.reason === "redo") {
      return {
        classification: "redo",
        file: key,
        linesChanged,
        affectedRange,
        overlapsRecentAiLines,
        aiOverlapLines,
        shouldEmitEditAfterAccept: overlapsRecentAiLines,
        newText
      };
    }

    // 2. Unfocused or non-active editor edits (typically external CLI disk reload or Cursor Composer applying edits).
    const externalActive = this.isExternalAgentActive(nowMs);
    if (!input.focused || !input.isActiveEditor) {
      if (externalActive || linesChanged >= 5 || charsAdded >= 120 || totalRangeLength >= 120) {
        this.recordAiModifiedLines(key, affectedRange[0], affectedRange[1], "external_ai", nowMs);
        return {
          classification: "external_ai",
          file: key,
          linesChanged,
          affectedRange,
          overlapsRecentAiLines: true,
          aiOverlapLines: Math.max(aiOverlapLines, linesChanged),
          shouldEmitEditAfterAccept: false,
          newText
        };
      }
      return {
        classification: "ignored",
        file: key,
        linesChanged,
        affectedRange,
        overlapsRecentAiLines,
        aiOverlapLines,
        shouldEmitEditAfterAccept: false,
        newText
      };
    }

    // 3. Focused active editor: detect large rapid bulk replacement (e.g. disk sync while viewing file or AI inline apply).
    const isWholeDocReplacement =
      input.changes.length === 1 &&
      input.changes[0].range.start.line === 0 &&
      linesChanged >= this.largeReplacementLineThreshold &&
      charsAdded >= this.largeReplacementCharThreshold;
    const isBulkWhileExternalActive =
      externalActive &&
      linesChanged >= Math.min(15, this.largeReplacementLineThreshold) &&
      charsAdded >= Math.min(400, this.largeReplacementCharThreshold);

    if (isWholeDocReplacement || isBulkWhileExternalActive) {
      this.recordAiModifiedLines(key, affectedRange[0], affectedRange[1], "external_ai", nowMs);
      return {
        classification: "external_ai",
        file: key,
        linesChanged,
        affectedRange,
        overlapsRecentAiLines: true,
        aiOverlapLines: Math.max(aiOverlapLines, linesChanged),
        shouldEmitEditAfterAccept: false,
        newText
      };
    }

    // 4. Incremental human keyboard edit.
    this.lastHumanEditByFile.set(key, nowMs);
    let shouldEmitEditAfterAccept = false;
    if (overlapsRecentAiLines) {
      const lastEmitted = this.lastEditAfterAcceptByFile.get(key) ?? Number.NEGATIVE_INFINITY;
      if (nowMs - lastEmitted >= this.editAfterAcceptCooldownMs) {
        this.lastEditAfterAcceptByFile.set(key, nowMs);
        shouldEmitEditAfterAccept = true;
      }
    }
    return {
      classification: "human",
      file: key,
      linesChanged,
      affectedRange,
      overlapsRecentAiLines,
      aiOverlapLines,
      shouldEmitEditAfterAccept,
      newText
    };
  }

  private pruneAiRegions(file: string, nowMs: number): AiModifiedRegion[] {
    const existing = this.aiRegionsByFile.get(file);
    if (!existing) {
      return [];
    }
    const kept = existing.filter((r) => nowMs - r.recordedAtMs <= this.aiMemoryWindowMs);
    if (kept.length !== existing.length) {
      if (kept.length === 0) {
        this.aiRegionsByFile.delete(file);
      } else {
        this.aiRegionsByFile.set(file, kept);
      }
    }
    return kept;
  }

  private overlapWithAiRegions(file: string, startLine: number, endLine: number, nowMs: number): number {
    const regions = this.pruneAiRegions(file, nowMs);
    if (regions.length === 0) {
      return 0;
    }
    const merged = mergeIntervals(regions.map((r): Interval => [r.startLine, r.endLine]));
    const hit = intersectIntervals(merged, [[Math.min(startLine, endLine), Math.max(startLine, endLine)]]);
    return intervalLength(hit);
  }
}

function sameHunkSpans(a: ReadonlyArray<DiffHunk>, b: ReadonlyArray<DiffHunk>): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].start_line !== b[i].start_line || a[i].end_line !== b[i].end_line) {
      return false;
    }
  }
  return true;
}
