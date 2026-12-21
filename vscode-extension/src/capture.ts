import { createHash, randomUUID as uuidv4 } from "node:crypto";
import type { DiagnosticsDelta, ImageAttachmentMeta, PromptIQEventType, SessionEvent, SymbolAnchor } from "./types";
import { maybeRedactPayload } from "./redaction";
import type { FileViewOverlap } from "./activity";

/** Structural event shape accepted by `PromptIQCapture.onAgentEvent` (decoupled from `agents.ts`). */
export interface CapturedAgentEvent {
  id: string;
  sessionId: string;
  turnId?: string;
  provider: string;
  model?: string;
  type: PromptIQEventType;
  timestamp: string;
  payload: Record<string, unknown>;
}

/** Recognizes test-runner shell commands (including commands wrapped in `pq-run`) without depending on `agents.ts`. */
export function isRecognizedTestCommand(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const unwrapped = unwrapShellCommand(value).trim();
  return unwrapped
    .split(/&&|\|\||;/)
    .map((part) => part.trim().replace(/^['"]|['"]$/g, "").replace(/^(?:pq-run|pq\s+run)\s+(?:--\S+\s+)*/, ""))
    .some((part) => /^(?:pytest|python(?:3(?:\.\d+)?)?\s+-m\s+(?:pytest|unittest))(?:\s|$)/.test(part)
      || /^(?:(?:npx|pnpm|yarn|bunx)\s+)?(?:vitest|jest)(?:\s|$)/.test(part)
      || /^(?:npm\s+(?:run\s+)?test|yarn\s+test|pnpm\s+test|bun\s+test|cargo\s+test|go\s+test)(?:\s|$)/.test(part)
      || /^(?:mvn|\.\/mvnw|gradle|\.\/gradlew)(?:\s+\S+)*\s+test(?:\s|$)/.test(part));
}

/** Detects native CLI coding agent invocations in terminal commands (Claude Code, Codex CLI, Gemini CLI, etc.). */
export function detectExternalCliAgent(command: string): "claude" | "codex" | "gemini" | "aider" | "cursor" | null {
  const unwrapped = unwrapShellCommand(command).trim();
  const segments = unwrapped.split(/&&|\|\||;/).map((s) => s.trim().replace(/^(?:[A-Za-z_]\w*=\S+\s+)*/, ""));
  for (const seg of segments) {
    if (/^(?:npx\s+)?claude(?:\s|$)/.test(seg)) return "claude";
    if (/^(?:npx\s+)?codex(?:\s|$)/.test(seg)) return "codex";
    if (/^(?:npx\s+)?gemini(?:\s|$)/.test(seg)) return "gemini";
    if (/^aider(?:\s|$)/.test(seg)) return "aider";
    if (/^cursor-agent(?:\s|$)/.test(seg)) return "cursor";
  }
  return null;
}

function unwrapShellCommand(command: string): string {
  const match = command.trim().match(/^(?:\/(?:bin\/)?(?:zsh|bash|sh)|(?:zsh|bash|sh))\s+-[a-z]*c\s+([\s\S]+)$/);
  if (!match) {
    return command;
  }
  const inner = match[1].trim();
  return (inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith("\"") && inner.endsWith("\""))
    ? inner.slice(1, -1)
    : inner;
}

export interface EventSink {
  enqueue(event: SessionEvent): Promise<void>;
}

export interface CaptureContext {
  sessionId: string;
  userId: string;
}

/** Takes working-tree snapshots so each agent turn's diff can be attributed to that turn. */
export interface TurnSnapshotter {
  snapshot(): Promise<string | null>;
  diff(base: string, head: string): Promise<Record<string, unknown> | null>;
}

export interface CaptureOptions {
  project?: { id: string; name: string };
  snapshotter?: TurnSnapshotter;
}

interface EditRange {
  start_line: number;
  end_line: number;
}

export class PromptIQCapture {
  private turnIndex = 0;
  private activeAgentSessionId: string | undefined;
  private lastAcceptedRange: EditRange | null = null;
  private acceptedSinceLastPrompt = false;
  private pendingBaseTree: string | null = null;
  /** The agent session whose prompt took `pendingBaseTree`. */
  private pendingBaseSession?: string;
  private agentChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly sink: EventSink,
    private readonly ctx: CaptureContext,
    private readonly redactEnabled: boolean,
    private enabled = true,
    private readonly options: CaptureOptions = {}
  ) {}

  /** Consent can be given or withdrawn at any time; takes effect immediately. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  setProject(project: { id: string; name: string }): void {
    this.options.project = project;
  }

  project(): { id: string; name: string } | undefined {
    return this.options.project;
  }

  private withProject(payload: Record<string, unknown>): Record<string, unknown> {
    return this.options.project ? { ...payload, project: this.options.project } : payload;
  }

  /** Returns false when capture is off (nothing was recorded). */
  async record(eventType: PromptIQEventType, payload: Record<string, unknown>): Promise<boolean> {
    if (!this.enabled) {
      return false;
    }
    const event: SessionEvent = {
      id: uuidv4(),
      session_id: this.activeAgentSessionId ?? this.ctx.sessionId,
      user_id: this.ctx.userId,
      turn_index: this.turnIndex,
      event_type: eventType,
      timestamp: new Date().toISOString(),
      payload: maybeRedactPayload(this.withProject(payload), this.redactEnabled)
    };
    await this.sink.enqueue(event);
    return true;
  }

  /** Agent events are processed strictly in order so a slow snapshot can't reorder a turn's events. */
  onAgentEvent(event: CapturedAgentEvent): Promise<void> {
    // Without snapshots nothing awaits before enqueue, so events are already stored in order.
    if (!this.options.snapshotter) {
      return this.handleAgentEvent(event);
    }
    const run = this.agentChain.then(() => this.handleAgentEvent(event));
    this.agentChain = run.catch(() => undefined);
    return run;
  }

  private async handleAgentEvent(event: CapturedAgentEvent): Promise<void> {
    if (!this.enabled) {
      return;
    }
    this.activeAgentSessionId = event.sessionId;
    const snapshotter = this.options.snapshotter;
    if (event.type === "prompt_submitted") {
      const head = snapshotter ? await snapshotter.snapshot().catch(() => null) : null;
      const steer = event.payload.delivery === "steer" && this.pendingBaseSession === event.sessionId;
      if (snapshotter && this.pendingBaseTree && head && steer) {
        // A steer arrives before the steered turn completed: its changes so far belong to that turn, so its
        // diff is recorded first, just before this prompt, under the previous turn index. Any other stale base
        // (a turn that never completed) is dropped.
        const at = Date.parse(event.timestamp);
        await this.recordDiff(Number.isNaN(at) ? event : { ...event, timestamp: new Date(at - 1).toISOString() }, this.pendingBaseTree, head);
      }
      this.turnIndex += 1;
      this.acceptedSinceLastPrompt = false;
      this.lastAcceptedRange = null;
      this.pendingBaseTree = head;
      this.pendingBaseSession = event.sessionId;
    }
    if (event.type === "turn_completed" && snapshotter && this.pendingBaseTree) {
      const base = this.pendingBaseTree;
      this.pendingBaseTree = null;
      const head = await snapshotter.snapshot().catch(() => null);
      if (head) {
        await this.recordDiff(event, base, head);
      }
    }
    await this.enqueueAgent(event, event.type, event.id, event.payload);
  }

  private async recordDiff(event: CapturedAgentEvent, base: string, head: string): Promise<void> {
    const diff = await this.options.snapshotter?.diff(base, head).catch(() => null);
    if (diff) {
      await this.enqueueAgent(event, "diff_snapshot", uuidv4(), { ...diff, source: "agent" });
    }
  }

  private async enqueueAgent(event: CapturedAgentEvent, type: PromptIQEventType, id: string, payload: Record<string, unknown>): Promise<void> {
    const eventPayload = this.withProject({
      ...payload,
      provider: event.provider,
      ...(event.model ? { model: event.model } : {}),
      ...(event.turnId ? { turn_id: event.turnId } : {})
    });
    await this.sink.enqueue({
      id,
      session_id: event.sessionId,
      user_id: this.ctx.userId,
      turn_index: this.turnIndex,
      event_type: type,
      timestamp: event.timestamp,
      payload: maybeRedactPayload(eventPayload, this.redactEnabled)
    });
  }

  async onFileViewed(
    filePath: string,
    kind: "open" | "scroll",
    range?: [number, number],
    overlap?: FileViewOverlap
  ): Promise<void> {
    if (range && overlap) {
      await this.record("file_viewed", {
        path: filePath,
        kind,
        source: "user",
        range: { startLine: range[0], endLine: range[1] },
        start_line: range[0],
        end_line: range[1],
        hunkOverlapRatio: overlap.hunkOverlapRatio,
        viewedHunkLines: overlap.viewedHunkLines,
        totalHunkLines: overlap.totalHunkLines
      });
      return;
    }
    await this.record("file_viewed", { path: filePath, kind, source: "user", ...(range ? { range } : {}) });
  }

  async onHumanEdit(filePath: string, linesChanged: number): Promise<void> {
    await this.record("human_edit", { path: filePath, lines_changed: linesChanged, source: "user" });
  }

  async onExternalFileChanged(filePath: string, linesChanged: number, kind: "disk_write" | "bulk_replace" = "disk_write"): Promise<void> {
    await this.record("file_changed", {
      path: filePath,
      lines_changed: linesChanged,
      kind,
      source: "external_ai"
    });
  }

  async onPassiveDiffSnapshot(
    diff: Record<string, unknown>,
    source: "external_ai" | "terminal_cli" | "passive" = "passive",
    cliAgent?: string
  ): Promise<boolean> {
    return this.record("diff_snapshot", {
      ...diff,
      source,
      ...(cliAgent ? { cli_agent: cliAgent } : {})
    });
  }

  async onWindowFocus(focused: boolean): Promise<void> {
    await this.record("window_focus", { focused });
  }

  async onUserCommand(command: string, exitCode: number | undefined, isTest: boolean, cliAgent?: string | null): Promise<void> {
    await this.record("command_completed", {
      command,
      exit_code: exitCode ?? null,
      source: "user",
      ...(cliAgent ? { cli_agent: cliAgent } : {})
    });
    if (isTest && exitCode !== undefined) {
      await this.record("test_run", { command, exit_code: exitCode, source: "user" });
    }
  }

  async onUndoRevert(filePath: string, range: [number, number], aiOverlapLines: number): Promise<void> {
    await this.record("revert", {
      path: filePath,
      range: [range[0], range[1]],
      reason: "undo",
      ai_overlap_lines: aiOverlapLines,
      source: "user"
    });
  }

  async onEditAfterAi(
    filePath: string,
    range: [number, number],
    newText: string,
    reason: "redo" | "human_edit_on_ai_lines",
    aiOverlapLines: number
  ): Promise<void> {
    await this.record("edit_after_accept", {
      path: filePath,
      range: [range[0], range[1]],
      new_text: newText,
      reason,
      ai_overlap_lines: aiOverlapLines,
      source: "user"
    });
  }

  async onCircuitBreakerTriggered(payload: Record<string, unknown>): Promise<boolean> {
    return this.record("circuit_breaker_triggered", payload);
  }

  async onClarityCardShown(payload: Record<string, unknown>): Promise<boolean> {
    return this.record("clarity_card_shown", payload);
  }

  async onMicroProbeAnswered(payload: Record<string, unknown>): Promise<boolean> {
    return this.record("micro_probe_answered", payload);
  }

  async onPolicyApplied(payload: Record<string, unknown>): Promise<boolean> {
    return this.record("policy_applied", payload);
  }

  /** Privacy invariant: stores only metadata {mime, bytes, width, height, intent_hint}; never pixels/base64. */
  async onImageAttachment(meta: ImageAttachmentMeta): Promise<boolean> {
    return this.record("image_attachment", {
      mime: String(meta.mime || "image/unknown").slice(0, 128),
      bytes: Math.max(0, Number(meta.bytes) || 0),
      width: typeof meta.width === "number" && meta.width >= 0 ? Math.trunc(meta.width) : null,
      height: typeof meta.height === "number" && meta.height >= 0 ? Math.trunc(meta.height) : null,
      intent_hint: String(meta.intent_hint || "").slice(0, 200)
    });
  }

  async onPromptSubmitted(text: string, activeFile: string, selectionText: string | null): Promise<void> {
    this.activeAgentSessionId = undefined;
    this.turnIndex += 1;
    this.acceptedSinceLastPrompt = false;
    this.lastAcceptedRange = null;
    await this.record("prompt_submitted", {
      text,
      active_file: activeFile,
      selection_text: selectionText
    });
  }

  async onResponseReceived(text: string, codeBlocks: string[]): Promise<void> {
    await this.record("response_received", {
      text,
      code_blocks: codeBlocks
    });
  }

  async onAccepted(suggestionId: string, insertedText: string | null): Promise<void> {
    this.acceptedSinceLastPrompt = true;
    await this.record("accepted", { suggestion_id: suggestionId, inserted_text: insertedText });
  }

  async onRejected(suggestionId: string): Promise<void> {
    this.acceptedSinceLastPrompt = false;
    this.lastAcceptedRange = null;
    await this.record("rejected", { suggestion_id: suggestionId, inserted_text: null });
  }

  async onEditAfterAccept(range: [number, number], newText: string): Promise<void> {
    this.lastAcceptedRange = { start_line: range[0], end_line: range[1] };
    await this.record("edit_after_accept", { range: [range[0], range[1]], new_text: newText });
  }

  async onRevert(range: [number, number]): Promise<void> {
    await this.record("revert", { range: [range[0], range[1]] });
  }

  async onDocumentChange(range: [number, number], newText: string): Promise<void> {
    if (this.lastAcceptedRange || this.acceptedSinceLastPrompt) {
      await this.onEditAfterAccept(range, newText);
      if (newText.trim().length === 0) {
        const revertRange = this.lastAcceptedRange
          ? [this.lastAcceptedRange.start_line, this.lastAcceptedRange.end_line]
          : [range[0], range[1]];
        await this.onRevert([revertRange[0], revertRange[1]]);
      }
    }
  }

  /** Returns false when capture is off, so the snapshotter knows the server did not get this state. */
  async onDiagnosticsSnapshot(
    diagnostics: DiagnosticItem[],
    files: string[] = [],
    extra?: { diagnostics_delta?: DiagnosticsDelta[]; symbol_anchors?: SymbolAnchor[] }
  ): Promise<boolean> {
    // `files` lists every URI covered, so files whose problems were fixed are cleared server-side.
    return this.record("diagnostics_snapshot", {
      diagnostics,
      files,
      ...(extra?.diagnostics_delta?.length ? { diagnostics_delta: extra.diagnostics_delta } : {}),
      ...(extra?.symbol_anchors?.length ? { symbol_anchors: extra.symbol_anchors } : {})
    });
  }

  async onTestRun(exitCode: number, command: string): Promise<void> {
    await this.record("test_run", { exit_code: exitCode, command, source: "user" });
  }
}

export interface DiagnosticItem {
  severity: string;
  message: string;
  file: string;
  line: number | null;
}

/** Only errors and warnings are scored (error counts over time); hints and information are noise. */
const RECORDED_SEVERITIES = new Set(["error", "warning"]);
export const DIAGNOSTICS_MIN_INTERVAL_MS = 10_000;
const DIAGNOSTICS_SETTLE_MS = 1_000;

export interface DiagnosticsSnapshotterOptions<T> {
  /** Stable key (the file path) for a target such as a vscode.Uri. */
  key: (target: T) => string;
  /** Path sent in the snapshot's `files` list (defaults to the key). */
  path?: (target: T) => string;
  /** The target's current diagnostics, read when the snapshot is taken (not when the change event fired). */
  read: (target: T) => DiagnosticItem[];
  /** Resolve to `false` when nothing was recorded (capture off); the baseline then stays at what was last sent. */
  record: (diagnostics: DiagnosticItem[], files: string[]) => Promise<boolean | void>;
  minIntervalMs?: number;
  settleMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

function diagnosticsHash(items: DiagnosticItem[]): string {
  // Line numbers are left out on purpose: typing above a problem moves it without changing it.
  const keys = items.map((d) => `${d.severity}\u0000${d.message}`).sort();
  return createHash("sha1").update(keys.join("\u0001")).digest("hex");
}

const EMPTY_HASH = diagnosticsHash([]);

/**
 * Turns VS Code's very chatty onDidChangeDiagnostics into few diagnostics_snapshot events:
 * - only errors and warnings are kept;
 * - a file is only included when its set of errors/warnings actually changed (per-file hash);
 * - at most one snapshot per `minIntervalMs` (10 s) per window; changes in between are merged.
 * Each snapshot lists the changed files in `files`, so the server clears files whose problems were fixed.
 * The per-file baseline is only advanced after a snapshot was actually recorded (capture on, no error), so it always
 * reflects what the server last received.
 */
export class DiagnosticsSnapshotter<T> {
  private readonly pending = new Map<string, T>();
  /** What the server last received per file (only files that had problems), with the target to re-read it. */
  private readonly sent = new Map<string, { hash: string; target: T }>();
  private timer: unknown = undefined;
  private lastRecordedAt = Number.NEGATIVE_INFINITY;
  private readonly minIntervalMs: number;
  private readonly settleMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private chain: Promise<number> = Promise.resolve(0);

  constructor(private readonly options: DiagnosticsSnapshotterOptions<T>) {
    this.minIntervalMs = options.minIntervalMs ?? DIAGNOSTICS_MIN_INTERVAL_MS;
    this.settleMs = options.settleMs ?? DIAGNOSTICS_SETTLE_MS;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  }

  /** Called from onDidChangeDiagnostics; cheap, never records directly. */
  notify(targets: readonly T[]): void {
    for (const target of targets) {
      this.pending.set(this.options.key(target), target);
    }
    if (this.pending.size === 0 || this.timer !== undefined) {
      return;
    }
    const wait = Math.max(this.settleMs, this.lastRecordedAt + this.minIntervalMs - this.now());
    this.timer = this.setTimer(() => {
      this.timer = undefined;
      void this.flush();
    }, wait);
  }

  /**
   * Re-check every file the server knows has problems plus `targets` (e.g. all files with diagnostics now), so that
   * after capture is turned on existing errors are sent and files fixed meanwhile are cleared.
   */
  resync(targets: readonly T[] = []): void {
    this.notify([...[...this.sent.values()].map((entry) => entry.target), ...targets]);
  }

  /** Records one snapshot of the changed files (if any). Returns how many files were included. */
  flush(): Promise<number> {
    const run = this.chain.then(() => this.flushNow());
    this.chain = run.catch(() => 0);
    return run;
  }

  private async flushNow(): Promise<number> {
    if (this.timer !== undefined) {
      this.clearTimer(this.timer);
      this.timer = undefined;
    }
    const targets = [...this.pending.entries()];
    this.pending.clear();
    const diagnostics: DiagnosticItem[] = [];
    const files: string[] = [];
    const updates: Array<[string, string, T]> = [];
    for (const [file, target] of targets) {
      const items = this.options.read(target).filter((d) => RECORDED_SEVERITIES.has(d.severity));
      const hash = items.length ? diagnosticsHash(items) : EMPTY_HASH;
      if ((this.sent.get(file)?.hash ?? EMPTY_HASH) === hash) {
        continue;
      }
      updates.push([file, hash, target]);
      files.push(this.options.path ? this.options.path(target) : file);
      diagnostics.push(...items);
    }
    if (files.length === 0) {
      return 0;
    }
    // A throw leaves the baseline untouched, so the next notification retries the change.
    const recorded = await this.options.record(diagnostics, files);
    if (recorded === false) {
      return 0;
    }
    this.lastRecordedAt = this.now();
    for (const [file, hash, target] of updates) {
      // Clean files are forgotten (unknown = clean), so the map only holds files that currently have problems.
      if (hash === EMPTY_HASH) {
        this.sent.delete(file);
      } else {
        this.sent.set(file, { hash, target });
      }
    }
    return files.length;
  }

  dispose(): void {
    if (this.timer !== undefined) {
      this.clearTimer(this.timer);
      this.timer = undefined;
    }
    this.pending.clear();
  }
}
