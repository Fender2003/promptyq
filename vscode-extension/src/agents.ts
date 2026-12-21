import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import * as path from "node:path";
import type { EventSink, PromptIQCapture } from "./capture";
import type { PromptIQEventType, SessionEvent } from "./types";
import { attachmentMeta, outsideDirectories, promptWithFileList, type Attachment } from "./attachments";

export type AgentProvider = "codex" | "claude" | "gemini";

export interface AgentCapabilities {
  prompts: boolean;
  responses: boolean;
  streaming: boolean;
  toolCalls: boolean;
  fileChanges: boolean;
  permissions: boolean;
  acceptance: boolean;
}

export interface AgentEvent {
  id: string;
  sessionId: string;
  turnId?: string;
  provider: AgentProvider;
  model?: string;
  type: PromptIQEventType;
  timestamp: string;
  payload: Record<string, unknown>;
  /** Extra text for the chat UI only (e.g. a crashed agent's stderr); never captured. */
  detail?: string;
}

/** What is needed to continue a chat later (even after VS Code restarts): chats never end. */
export interface ResumeState {
  sessionId: string;
  /** Provider's own id when it differs from PromptIQ's chat id (Gemini). */
  nativeSessionId?: string;
}

export interface ApprovalOption {
  id: string;
  label: string;
  tone?: "primary" | "danger";
}

/** A Codex approval/permission request shown as a card in the chat. `options` are exactly what Codex proposed. */
export interface ApprovalPrompt {
  requestId: string;
  kind: "command" | "fileChange" | "permissions" | "question" | "mcpForm" | "mcpUrl" | "tool" | "plan";
  title: string;
  reason?: string;
  command?: string;
  cwd?: string;
  files?: Array<{ path: string; kind: string; diff?: string }>;
  permissions?: unknown;
  questions?: Array<{
    id: string;
    header: string;
    question: string;
    isOther: boolean;
    isSecret: boolean;
    multiSelect?: boolean;
    options: Array<{ label: string; description: string }> | null;
  }>;
  /** Claude's plan (markdown) on an ExitPlanMode card. */
  plan?: string;
  /** A free-text box whose value is sent as `feedback` with any of `optionIds`. */
  feedback?: { optionIds: string[]; placeholder: string };
  form?: { message: string; schema: unknown };
  url?: string;
  message?: string;
  options: ApprovalOption[];
}

export interface ApprovalAnswer {
  optionId: string;
  answers?: Record<string, string[]>;
  content?: Record<string, unknown>;
  feedback?: string;
}

export type ClaudePermissionMode = "default" | "acceptEdits" | "bypassPermissions" | "plan" | "dontAsk" | "auto";
/** The modes the Claude picker offers, in Claude Code's own order. */
export const CLAUDE_PERMISSION_MODES: ClaudePermissionMode[] = ["default", "acceptEdits", "plan", "auto", "bypassPermissions"];

export interface UsageInfo {
  contextTokens?: number;
  contextWindow?: number;
  contextPercent?: number;
  limits?: Array<{ label: string; usedPercent: number; resetsAt?: number }>;
  costUsd?: number;
}

/** A model the agent offers in the composer's model picker (`id` is what the agent is told). */
export interface ModelOption {
  id: string;
  label: string;
  description?: string;
  /** Effort / reasoning levels this model accepts (none: the model has no effort setting). */
  efforts?: string[];
  defaultEffort?: string;
  /** The model the agent uses when none is picked. */
  isDefault?: boolean;
}

/**
 * One of the agent's own slash commands. Without `action` the command is sent as the prompt text (Claude Code runs
 * it itself); `native` commands map to an agent method (Codex `thread/compact/start`, `review/start`); `newChat`
 * starts a new chat in this view.
 */
export interface SlashCommand {
  name: string;
  description?: string;
  argumentHint?: string;
  action?: "native" | "newChat";
}

/** What the agent offers besides its fixed controls: models, slash commands and (Codex) modes. */
export interface AgentOptions {
  models: ModelOption[];
  commands: SlashCommand[];
  /** Mode ids for the mode picker when they are only known at runtime (Codex: plan + its permission profiles). */
  modes?: string[];
}

/** One entry of the agent's live task list (Claude's tasks / TodoWrite, Codex's turn plan). */
export interface TodoItem {
  text: string;
  status: "pending" | "in_progress" | "completed";
}

/** A mode id: Claude's permission modes, or Codex's "plan" and permission profile ids (":read-only", …). */
export type AgentMode = string;

/** UI-only updates (live text, usage, permission mode); never sent to capture. */
export type AdapterUiUpdate =
  | { kind: "delta"; itemId: string; text: string }
  | { kind: "usage"; usage: UsageInfo }
  | { kind: "mode"; mode: AgentMode }
  /** Options the running agent reported (merged into what was probed before it started). */
  | { kind: "options"; options: Partial<AgentOptions> }
  /** The model the agent says it is using. */
  | { kind: "model"; model: string }
  | { kind: "todos"; items: TodoItem[] }
  /** A subagent (Claude's Agent/Task tool) started, or finished (`done`). */
  | { kind: "subagent"; id: string; label: string; done?: boolean }
  /** An informational line in the chat (e.g. the conversation was compacted). */
  | { kind: "info"; text: string }
  /** The agent asks the chat to send this as the next message (e.g. "Implement the plan." after a Codex plan). */
  | { kind: "followUp"; text: string };

export interface AgentControls {
  stop: boolean;
  steer: "native" | "interrupt-and-send" | "none";
  permissionModes?: AgentMode[];
}

/** What each agent's chat controls offer (known before an adapter exists). */
export const AGENT_CONTROLS: Record<AgentProvider, AgentControls> = {
  codex: { stop: true, steer: "native" },
  claude: { stop: true, steer: "interrupt-and-send", permissionModes: CLAUDE_PERMISSION_MODES },
  gemini: { stop: false, steer: "none" }
};

/** How a prompt reached the agent when it was not typed into an idle chat. */
export interface PromptOptions {
  delivery?: "queued" | "steer";
  /** The prompt starts with this agent slash command (name only, recorded for evaluation). */
  slashCommand?: string;
}

export interface AgentAdapter {
  readonly provider: AgentProvider;
  readonly capabilities: AgentCapabilities;
  connect(): Promise<void>;
  /** `attachments` are absolute paths the developer attached (images and other files); optional. */
  sendPrompt(prompt: string, attachments?: Attachment[], options?: PromptOptions): Promise<void>;
  /** Stops any running turn and detaches. The conversation itself stays resumable. */
  disconnect(): Promise<void>;
  onEvent(listener: (event: AgentEvent) => void): void;
  resumeState(): ResumeState | undefined;
  /** Answers an open approval card (`requestId` from the `permission_request` event). */
  answerApproval?(requestId: string, answer: ApprovalAnswer): void;
  /** Stops the running turn (no-op when idle); `reason: "steer"` when it is only stopped to send a steer next. */
  interrupt?(options?: { reason?: "steer" }): Promise<void>;
  /** Adds input to the running turn; resolves false if that is not possible. */
  steer?(text: string): Promise<boolean>;
  setPermissionMode?(mode: AgentMode): Promise<void>;
  /** The model for this chat (undefined: the agent's default); live where the agent allows it, else from the next turn. */
  setModel?(model: string | undefined): Promise<void>;
  /** The effort / reasoning level (undefined: the model's default). */
  setEffort?(effort: string | undefined): Promise<void>;
  /** Runs a `native` slash command (e.g. Codex `/compact`) as a turn of its own. */
  runCommand?(name: string, args: string): Promise<void>;
  /** Whether model, effort and mode changes reach a running turn (otherwise they apply from the next message). */
  readonly liveSettings?: boolean;
  readonly controls?: AgentControls;
  onUi?(listener: (update: AdapterUiUpdate) => void): void;
}

export interface ProcessLike {
  stdin: { write(data: string): boolean; end(): void; on?(event: "error", listener: (error: unknown) => void): unknown };
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  once(event: "error" | "close", listener: (...args: unknown[]) => void): this;
  kill(): void;
}

type SpawnLike = (
  command: string,
  args: string[],
  options: { cwd?: string; stdio: ["pipe", "pipe", "pipe"] }
) => ProcessLike;

function now(): string {
  return new Date().toISOString();
}

/** The `prompt_submitted` payload: what the developer typed plus attachment metadata (never contents or paths). */
function promptPayload(text: string, attachments: Attachment[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...(attachments.length ? { text, attachments: attachments.map(attachmentMeta) } : { text }), ...extra };
}

function deliveryPayload(options?: PromptOptions): Record<string, unknown> {
  return {
    ...(options?.delivery ? { delivery: options.delivery } : {}),
    ...(options?.slashCommand ? { slash_command: options.slashCommand } : {})
  };
}

/** The developer's model / effort choice recorded with each prompt (null: the agent's default). */
function settingsPayload(model: string | undefined, effort: string | undefined): Record<string, unknown> {
  return { model_choice: model ?? null, effort: effort ?? null };
}

/** Only the numeric part of a UsageInfo (for the recorded `turn_completed`). */
function usageNumbers(usage: UsageInfo): Record<string, number> {
  return Object.fromEntries(Object.entries(usage).filter((entry): entry is [string, number] => typeof entry[1] === "number"));
}

const STDERR_TAIL_CHARS = 2048;

/** Drains a child's stderr (so it never blocks) and keeps the last ~2KB for its exit message; also ignores EPIPE on stdin. */
function watchStreams(proc: ProcessLike): () => string {
  let tail = "";
  proc.stdin.on?.("error", () => undefined);
  proc.stderr?.on?.("data", (chunk: unknown) => {
    tail = (tail + String(chunk)).slice(-STDERR_TAIL_CHARS);
  });
  return () => tail.trim();
}

function limitLabel(minutes: unknown): string {
  if (typeof minutes !== "number" || minutes <= 0) return "Usage limit";
  if (minutes === 10080) return "Weekly limit";
  return minutes % 1440 === 0 ? `${minutes / 1440}d limit` : minutes % 60 === 0 ? `${minutes / 60}h limit` : `${minutes}m limit`;
}

/**
 * Codex app-server takes images natively as `localImage` turn inputs; every non-image file is listed in
 * the prompt text so the agent can open it with its own file tools.
 */
export function codexPromptInput(prompt: string, attachments: Attachment[]): { text: string; images: string[] } {
  const images = attachments.filter((a) => a.kind === "image");
  const listed = attachments.filter((a) => !images.includes(a));
  return {
    images: images.map((image) => image.path),
    text: listed.length ? promptWithFileList(prompt, listed) : prompt.trim() ? prompt : images.length ? "Please look at the attached files." : prompt
  };
}

function normalizeEvent(
  provider: AgentProvider,
  sessionId: string,
  type: PromptIQEventType,
  payload: Record<string, unknown>,
  turnId?: string,
  model?: string,
  detail?: string
): AgentEvent {
  return {
    ...(detail ? { detail } : {}),
    id: randomUUID(),
    sessionId,
    turnId,
    provider,
    model,
    type,
    timestamp: now(),
    payload: {
      provider,
      ...(model ? { model } : {}),
      ...(turnId ? { turn_id: turnId } : {}),
      ...payload,
    },
  };
}

type RpcId = string | number;

/** Rejection used when the app-server process goes away; the real cause was already emitted as an error event. */
const PROCESS_STOPPED = "Codex app-server stopped";

/** An error whose message was already emitted as an `error` event; callers rethrow it without re-emitting. */
class AlreadyEmittedError extends Error {}

interface PendingCall {
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

interface PendingApproval {
  rpcId: RpcId;
  requestId: string;
  method: string;
  kind: ApprovalPrompt["kind"];
  params: Record<string, unknown>;
  prompt: ApprovalPrompt;
  openedAt: number;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/**
 * Talks to one long-lived `codex app-server` (newline-delimited JSON-RPC over stdio). Codex itself picks
 * the approval policy and sandbox from its own config and project trust; PromptyQ only renders the exact
 * approval requests Codex sends and records each request and decision.
 */
export class CodexAdapter implements AgentAdapter {
  readonly provider = "codex" as const;
  readonly capabilities: AgentCapabilities = {
    prompts: true,
    responses: true,
    streaming: true,
    toolCalls: true,
    fileChanges: true,
    permissions: true,
    acceptance: false,
  };
  readonly controls = AGENT_CONTROLS.codex;

  private process?: ProcessLike;
  private lines?: Interface;
  private readonly listeners: Array<(event: AgentEvent) => void> = [];
  private readonly uiListeners: Array<(update: AdapterUiUpdate) => void> = [];
  /** The Codex thread id (a resumed chat's stored thread id until `thread/resume` confirms it). */
  private sessionId = "";
  private model?: string;
  private turnId?: string;
  /** The running turn's id as Codex reported it (needed by turn/interrupt and turn/steer). */
  private activeTurnId?: string;
  private interruptRequested = false;
  /** The turn id `turn/interrupt` is pending or was accepted for (sent once per turn unless refused). */
  private interruptedTurnId?: string;
  /** Codex reported `turn/started`: only then does it accept `turn/interrupt`. */
  private turnStarted = false;
  private interruptRetried = false;
  /** A prompt is being started (thread start/resume) but the turn isn't in flight yet. */
  private starting = false;
  private turnInFlight = false;
  private usage: UsageInfo = {};
  private lastUsageJson = "";
  private readonly rateLimits: Record<string, Record<string, unknown>> = {};
  /** Whether `thread/start` or `thread/resume` succeeded in this process. */
  private threadLoaded = false;
  private emittedSession = false;
  private closing = false;
  private failed = false;
  private ready?: Promise<void>;
  private nextRpcId = 1;
  private readonly pendingCalls = new Map<RpcId, PendingCall>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  /** fileChange items seen this turn, keyed by item id, so an approval card can show paths and diffs. */
  private readonly fileChangeItems = new Map<string, Record<string, unknown>>();
  readonly liveSettings = false;
  /** Picker choices, sent with every turn/start (Codex keeps them for later turns too). */
  private chosenModel?: string;
  private chosenEffort?: string;
  /** Permission profile id (":read-only", ":workspace", ":danger-full-access") once one was picked. */
  private access?: string;
  /** Collaboration mode once the developer touched it ("plan", or "default" after leaving plan). */
  private collaboration?: "plan" | "default";
  /** The plan Codex proposed in this (plan-mode) turn; offered for implementation when the turn ends. */
  private planText?: string;
  private readonly planCards = new Map<string, { prompt: ApprovalPrompt; openedAt: number }>();

  constructor(
    private readonly cwd: string,
    private readonly spawnImpl: SpawnLike = spawn as unknown as SpawnLike,
    private readonly command = "codex",
    private readonly modelName?: string,
    private readonly clientVersion = "",
    resume?: ResumeState
  ) {
    this.sessionId = resume?.sessionId ?? "";
  }

  onEvent(listener: (event: AgentEvent) => void): void {
    this.listeners.push(listener);
  }

  onUi(listener: (update: AdapterUiUpdate) => void): void {
    this.uiListeners.push(listener);
  }

  resumeState(): ResumeState | undefined {
    return this.sessionId ? { sessionId: this.sessionId } : undefined;
  }

  async connect(): Promise<void> {
    await this.ensureProcess();
  }

  async sendPrompt(prompt: string, attachments: Attachment[] = [], options?: PromptOptions): Promise<void> {
    await this.startTurn(promptPayload(prompt, attachments, deliveryPayload(options)), () => {
      const textInput = codexPromptInput(prompt, attachments);
      const input = [
        { type: "text", text: textInput.text, text_elements: [] },
        ...textInput.images.map((imagePath) => ({ type: "localImage", path: imagePath }))
      ];
      return { method: "turn/start", params: { threadId: this.sessionId, input, ...this.turnSettings() } };
    });
  }

  /**
   * Codex's own slash commands that are app-server methods: `/compact` (thread/compact/start) and `/review`
   * (review/start: uncommitted changes, or the instructions typed after it). Each runs as a turn of its own.
   */
  async runCommand(name: string, args: string): Promise<void> {
    if (name === "compact" && !this.sessionId) {
      throw new Error("There is no Codex conversation to compact yet. Send a message first.");
    }
    if (name !== "compact" && name !== "review") {
      throw new Error(`Codex has no /${name} command here.`);
    }
    const text = `/${name}${args.trim() ? ` ${args.trim()}` : ""}`;
    await this.startTurn(promptPayload(text, [], { slash_command: name }), () => name === "compact"
      ? { method: "thread/compact/start", params: { threadId: this.sessionId } }
      : {
        method: "review/start",
        params: { threadId: this.sessionId, target: args.trim() ? { type: "custom", instructions: args.trim() } : { type: "uncommittedChanges" }, delivery: "inline" }
      });
  }

  async setModel(model: string | undefined): Promise<void> {
    this.chosenModel = model || undefined;
  }

  async setEffort(effort: string | undefined): Promise<void> {
    this.chosenEffort = effort || undefined;
  }

  /** "plan" switches Codex's collaboration mode; any other id is a permission profile (and leaves plan mode). */
  async setPermissionMode(mode: AgentMode): Promise<void> {
    if (mode === "plan") {
      this.collaboration = "plan";
    } else {
      if (this.collaboration === "plan") {
        this.collaboration = "default";
      }
      this.access = mode;
    }
    this.emitUi({ kind: "mode", mode });
  }

  /** The mode the picker shows: plan, else the chosen permission profile. */
  private currentMode(): string | undefined {
    return this.collaboration === "plan" ? "plan" : this.access;
  }

  /** turn/start overrides for the developer's picks; nothing picked = Codex's own config. */
  private turnSettings(): Record<string, unknown> {
    const model = this.chosenModel ?? this.model;
    return {
      ...(this.chosenModel ? { model: this.chosenModel } : {}),
      ...(this.chosenEffort ? { effort: this.chosenEffort } : {}),
      ...(this.access ? { permissions: this.access, approvalPolicy: this.access === ":danger-full-access" ? "never" : "on-request" } : {}),
      ...(this.collaboration && model
        ? { collaborationMode: { mode: this.collaboration, settings: { model, reasoning_effort: this.chosenEffort ?? null, developer_instructions: null } } }
        : {})
    };
  }

  /** Mode/model/effort recorded with each prompt so the server can see how these features are used. */
  private settingsRecord(): Record<string, unknown> {
    return { ...settingsPayload(this.chosenModel, this.chosenEffort), permission_mode: this.access ?? null, collaboration_mode: this.collaboration ?? null };
  }

  /** Starts one turn: loads the thread, records the prompt, then sends `request()` (turn/start or a command). */
  private async startTurn(payload: Record<string, unknown>, request: () => { method: string; params: Record<string, unknown> }): Promise<void> {
    if (this.turnInFlight) {
      throw new Error("Codex is already processing a prompt");
    }
    this.turnId = randomUUID();
    this.activeTurnId = undefined;
    this.interruptRequested = false;
    this.turnStarted = false;
    this.interruptRetried = false;
    this.starting = true;
    this.planText = undefined;
    this.fileChangeItems.clear();
    try {
      await this.ensureProcess();
      if (!this.threadLoaded) {
        // PromptyQ adds no approval policy or sandbox of its own: Codex decides from its config/trust.
        const result = this.sessionId
          ? await this.call("thread/resume", { threadId: this.sessionId })
          : await this.call("thread/start", { cwd: this.cwd, ...(this.modelName ? { model: this.modelName } : {}) });
        const thread = isRecord(result.thread) ? result.thread : {};
        if (typeof thread.id === "string") {
          this.sessionId = thread.id;
        }
        if (typeof result.model === "string") {
          this.model = result.model;
          this.emitUi({ kind: "model", model: result.model });
        }
        this.threadLoaded = true;
        this.emitSession({ native_event: result });
      }
      if (this.chosenModel) {
        this.model = this.chosenModel; // events of this turn carry the model it runs on
      }
      this.emit("prompt_submitted", { ...payload, ...this.settingsRecord() }, this.turnId);
      this.starting = false;
      this.turnInFlight = true;
      const { method, params } = request();
      void this.call(method, params)
        .then((result) => {
          const turn = isRecord(result.turn) ? result.turn : {};
          if (typeof turn.id === "string") {
            this.turnId = turn.id;
            this.setActiveTurn(turn.id);
          }
        })
        .catch((error: unknown) => {
          this.turnInFlight = false;
          if (!this.isStoppedError(error)) {
            this.emit("error", { message: errorMessage(error) }, this.turnId);
            if (method !== "turn/start") {
              this.emit("turn_completed", { command_failed: true }, this.turnId); // a refused command starts no turn
            }
          }
        });
    } catch (error) {
      this.starting = false;
      this.interruptRequested = false;
      if (!this.isStoppedError(error) && !(error instanceof AlreadyEmittedError)) {
        this.emit("error", { message: errorMessage(error) }, this.turnId);
      }
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.closing = true;
    this.process?.kill();
    this.teardown();
    this.turnId = undefined;
  }

  /** `turn/interrupt`; Codex then ends the turn with status "interrupted". Sent once the turn id is known. */
  async interrupt(): Promise<void> {
    if (!this.turnInFlight && !this.starting) {
      return;
    }
    if (!this.activeTurnId) {
      this.interruptRequested = true;
      return;
    }
    const turnId = this.activeTurnId;
    if (this.interruptedTurnId === turnId) {
      return; // accepted, or still waiting for Codex's answer
    }
    this.interruptedTurnId = turnId;
    try {
      await this.call("turn/interrupt", { threadId: this.sessionId, turnId });
    } catch {
      this.interruptedTurnId = undefined; // refused: a later Stop tries again
      // Codex refuses ("no active turn") until the turn has started: retry once, at turn/started.
      if (this.interruptRetried || this.activeTurnId !== turnId) {
        return;
      }
      this.interruptRetried = true;
      if (this.turnStarted) {
        void this.interrupt();
      } else {
        this.interruptRequested = true;
      }
    }
  }

  /** `turn/steer` adds input to the running turn; false when there is no active turn or Codex refuses. */
  async steer(text: string): Promise<boolean> {
    const expectedTurnId = this.activeTurnId;
    if (!this.turnInFlight || !expectedTurnId) {
      return false;
    }
    try {
      const result = await this.call("turn/steer", {
        threadId: this.sessionId,
        input: [{ type: "text", text, text_elements: [] }],
        expectedTurnId
      });
      this.emit("prompt_submitted", { text, delivery: "steer" }, typeof result.turnId === "string" ? result.turnId : expectedTurnId);
      return true;
    } catch {
      return false;
    }
  }

  private setActiveTurn(turnId: string): void {
    if (!this.turnInFlight || this.activeTurnId === turnId) {
      return;
    }
    this.activeTurnId = turnId;
    if (this.interruptRequested) {
      this.interruptRequested = false;
      void this.interrupt();
    }
  }

  private emitUi(update: AdapterUiUpdate): void {
    for (const listener of this.uiListeners) {
      listener(update);
    }
  }

  private emitUsage(): void {
    const json = JSON.stringify(this.usage);
    if (json !== this.lastUsageJson) {
      this.lastUsageJson = json;
      this.emitUi({ kind: "usage", usage: JSON.parse(json) as UsageInfo });
    }
  }

  /** Plan limits; accounts without them (e.g. API keys) just answer with an error, which is ignored. */
  private readRateLimits(): void {
    void this.call("account/rateLimits/read", { excludeResetCreditDetails: true })
      .then((result) => this.mergeRateLimits(result.rateLimits))
      .catch(() => undefined);
  }

  /** `account/rateLimits/updated` is sparse: only windows it carries replace the known ones. */
  private mergeRateLimits(snapshot: unknown): void {
    if (!isRecord(snapshot)) {
      return;
    }
    for (const key of ["primary", "secondary"]) {
      const window = snapshot[key];
      if (isRecord(window) && typeof window.usedPercent === "number") {
        this.rateLimits[key] = window;
      }
    }
    const limits = Object.values(this.rateLimits).map((window) => ({
      label: limitLabel(window.windowDurationMins),
      usedPercent: window.usedPercent as number,
      ...(typeof window.resetsAt === "number" ? { resetsAt: window.resetsAt } : {})
    }));
    if (limits.length) {
      this.usage.limits = limits;
      this.emitUsage();
    }
  }

  private updateTokenUsage(params: Record<string, unknown>): void {
    const usage = isRecord(params.tokenUsage) ? params.tokenUsage : {};
    const last = isRecord(usage.last) ? usage.last : {};
    if (typeof last.totalTokens !== "number") {
      return;
    }
    const window = typeof usage.modelContextWindow === "number" && usage.modelContextWindow > 0 ? usage.modelContextWindow : undefined;
    this.usage.contextTokens = last.totalTokens;
    this.usage.contextWindow = window;
    this.usage.contextPercent = window ? Math.min(100, Math.round((last.totalTokens / window) * 100)) : undefined;
    this.emitUsage();
  }

  /** The webview's answer to an open approval card; the reply maps mechanically from the option id. */
  answerApproval(requestId: string, answer: ApprovalAnswer): void {
    if (this.planCards.has(requestId)) {
      this.answerPlan(requestId, answer);
      return;
    }
    const pending = this.pendingApprovals.get(requestId);
    if (!pending) {
      return;
    }
    this.pendingApprovals.delete(requestId);
    const result = approvalReply(pending, answer);
    if (result !== undefined) {
      this.write({ id: pending.rpcId, result });
    }
    this.emitDecision(pending, answer.optionId, answer);
  }

  /** One long-lived app-server per adapter; respawned by the next prompt if it died. */
  private ensureProcess(): Promise<void> {
    if (this.ready) {
      return this.ready;
    }
    this.closing = false;
    this.failed = false;
    const process = this.spawnImpl(this.command, ["app-server"], { cwd: this.cwd, stdio: ["pipe", "pipe", "pipe"] });
    this.process = process;
    const stderr = watchStreams(process);
    this.lines = createInterface({ input: process.stdout });
    this.lines.on("line", (line) => this.handleLine(line));
    process.once("error", (error) => {
      this.failed = true;
      this.emit("error", { message: describeSpawnError(error, this.command, "promptyq.codexPath") }, this.turnId);
      this.teardown();
    });
    process.once("close", (...closeArgs: unknown[]) => {
      if (!this.closing && !this.failed) {
        const exitCode = typeof closeArgs[0] === "number" ? closeArgs[0] : null;
        this.emit("error", { message: `Codex exited with code ${String(exitCode)}` }, this.turnId, stderr() || undefined);
      }
      this.teardown();
    });
    this.ready = (async () => {
      try {
        await this.call("initialize", {
          clientInfo: { name: "promptyq", title: "PromptyQ", version: this.clientVersion || "0" },
          capabilities: { experimentalApi: true, requestAttestation: false }
        });
        if (!this.process) {
          throw new Error(PROCESS_STOPPED);
        }
        this.write({ method: "initialized" });
        this.readRateLimits();
      } catch (error) {
        const stopped = !this.process;
        this.teardown();
        if (!stopped) {
          // A response error at handshake time usually means an old Codex that has no app-server.
          const message = `This Codex version may be too old for app-server; update Codex (${errorMessage(error)})`;
          this.emit("error", { message }, this.turnId);
          throw new AlreadyEmittedError(message);
        }
        throw error;
      }
    })();
    this.ready.catch(() => undefined); // callers attach their own handling
    return this.ready;
  }

  /** Clears all in-flight state after the process died or was killed. */
  private teardown(): void {
    const calls = [...this.pendingCalls.values()];
    this.pendingCalls.clear();
    for (const call of calls) {
      call.reject(new Error(PROCESS_STOPPED));
    }
    const approvals = [...this.pendingApprovals.values()];
    this.pendingApprovals.clear();
    for (const approval of approvals) {
      this.emitDecision(approval, "abandoned");
    }
    const plans = [...this.planCards];
    this.planCards.clear();
    for (const [requestId, card] of plans) {
      this.emitPlanDecision(requestId, card.openedAt, "abandoned");
    }
    this.turnInFlight = false;
    this.starting = false;
    this.activeTurnId = undefined;
    this.interruptRequested = false;
    this.threadLoaded = false;
    this.lines?.close();
    this.lines = undefined;
    this.process = undefined;
    this.ready = undefined;
  }

  private isStoppedError(error: unknown): boolean {
    return error instanceof Error && error.message === PROCESS_STOPPED;
  }

  private call(method: string, params: unknown): Promise<Record<string, unknown>> {
    const process = this.process;
    if (!process) {
      return Promise.reject(new Error(PROCESS_STOPPED));
    }
    const id = this.nextRpcId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      this.pendingCalls.set(id, { resolve, reject });
      try {
        process.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (error) {
        this.pendingCalls.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private write(message: Record<string, unknown>): void {
    try {
      this.process?.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      // The process is going away; the close handler reports it.
    }
  }

  private handleLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.emit("error", { message: "Codex emitted malformed JSONL" }, this.turnId);
      return;
    }
    if (typeof message.method === "string") {
      const params = isRecord(message.params) ? message.params : {};
      if (message.id !== undefined && message.id !== null) {
        this.handleServerRequest(message.id as RpcId, message.method, params);
      } else {
        this.handleNotification(message.method, params);
      }
      return;
    }
    if (message.id !== undefined && message.id !== null) {
      const pending = this.pendingCalls.get(message.id as RpcId);
      if (pending) {
        this.pendingCalls.delete(message.id as RpcId);
        if (isRecord(message.error)) {
          pending.reject(new Error(text(message.error.message) ?? "Codex request failed"));
        } else {
          pending.resolve(isRecord(message.result) ? message.result : {});
        }
      }
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    const turnId = text(params.turnId) ?? this.turnId;
    if (method === "thread/started") {
      const thread = isRecord(params.thread) ? params.thread : {};
      if (!this.sessionId && typeof thread.id === "string") {
        this.sessionId = thread.id;
      }
      this.emitSession({ native_event: params });
    } else if (method === "turn/started") {
      const turn = isRecord(params.turn) ? params.turn : {};
      if (typeof turn.id === "string") {
        this.turnId = turn.id;
      }
      this.turnInFlight = true;
      this.turnStarted = true;
      if (typeof turn.id === "string") {
        this.setActiveTurn(turn.id);
      }
      if (this.interruptRequested && this.activeTurnId) {
        this.interruptRequested = false;
        void this.interrupt();
      }
      this.emit("turn_started", { native_event: params }, this.turnId);
    } else if (method === "item/started" || method === "item/completed") {
      const item = isRecord(params.item) ? params.item : {};
      if (item.type === "fileChange" && typeof item.id === "string") {
        this.fileChangeItems.set(item.id, item);
      }
      this.emitItem(this.normalizeItem(item), turnId, method === "item/started");
    } else if (method === "turn/plan/updated") {
      const steps = Array.isArray(params.plan) ? params.plan.filter(isRecord) : [];
      this.emitUi({
        kind: "todos",
        items: steps.map((step) => ({
          text: String(step.step ?? ""),
          status: step.status === "completed" ? "completed" : step.status === "inProgress" ? "in_progress" : "pending"
        }))
      });
    } else if (method === "turn/completed") {
      const turn = isRecord(params.turn) ? params.turn : {};
      this.turnInFlight = false;
      this.activeTurnId = undefined;
      this.interruptRequested = false;
      if (turn.status === "failed") {
        const error = isRecord(turn.error) ? turn.error : {};
        this.emit("error", { message: text(error.message) ?? "Codex turn failed", native_event: params }, turnId);
      }
      const plan = this.planText;
      this.planText = undefined;
      if (plan && turn.status === "completed" && this.collaboration === "plan") {
        this.offerPlan(turnId);
      }
      const usage = usageNumbers(this.usage);
      this.emit("turn_completed", {
        native_event: params,
        ...(turn.status === "interrupted" ? { interrupted: true } : {}),
        ...(Object.keys(usage).length ? { context_usage: usage } : {})
      }, turnId);
      this.readRateLimits();
    } else if (method === "item/agentMessage/delta") {
      if (typeof params.itemId === "string" && typeof params.delta === "string" && params.delta) {
        this.emitUi({ kind: "delta", itemId: params.itemId, text: params.delta });
      }
    } else if (method === "thread/tokenUsage/updated") {
      this.updateTokenUsage(params);
    } else if (method === "account/rateLimits/updated") {
      this.mergeRateLimits(params.rateLimits);
    } else if (method === "error") {
      const error = isRecord(params.error) ? params.error : {};
      if (params.willRetry !== true) {
        this.emit("error", { message: text(error.message) ?? "Codex reported an error", native_event: params }, turnId);
      }
    } else if (method === "serverRequest/resolved") {
      const requestId = params.requestId;
      if (typeof requestId === "string" || typeof requestId === "number") {
        this.resolveApproval(requestId);
      }
    }
    // Everything else (reasoning deltas, plans…) is ignored.
  }

  /**
   * Codex's TUI asks "Implement this plan?" after a plan-mode turn proposed a plan; the app-server leaves that to the
   * client. The card is PromptyQ's, with Codex's own choices; implementing leaves plan mode and sends Codex's own
   * "Implement the plan." message.
   */
  private offerPlan(turnId: string | undefined): void {
    const requestId = `plan-${randomUUID()}`;
    const prompt: ApprovalPrompt = {
      requestId,
      kind: "plan",
      title: "Implement this plan?",
      feedback: { optionIds: ["planKeep"], placeholder: "What should Codex change? (optional)" },
      options: [
        { id: "planImplement", label: "Yes, implement this plan", tone: "primary" },
        { id: "planKeep", label: "No, stay in Plan mode", tone: "danger" }
      ]
    };
    this.planCards.set(requestId, { prompt, openedAt: Date.now() });
    this.emit("permission_request", { request_id: requestId, method: "plan/implement", request_kind: "plan", prompt }, turnId);
  }

  private answerPlan(requestId: string, answer: ApprovalAnswer): void {
    const card = this.planCards.get(requestId);
    if (!card) {
      return;
    }
    this.planCards.delete(requestId);
    const feedback = answer.feedback?.trim();
    this.emitPlanDecision(requestId, card.openedAt, answer.optionId, Boolean(feedback));
    if (answer.optionId === "planImplement") {
      this.collaboration = "default";
      this.emitUi({ kind: "mode", mode: this.access ?? "" });
      this.emitUi({ kind: "followUp", text: "Implement the plan." });
    } else if (feedback) {
      this.emitUi({ kind: "followUp", text: feedback });
    }
  }

  private emitPlanDecision(requestId: string, openedAt: number, decision: string, withFeedback = false): void {
    this.emit("permission_decision", {
      request_id: requestId,
      method: "plan/implement",
      request_kind: "plan",
      decision,
      scope: decision === "planImplement" ? "once" : "none",
      response_ms: Date.now() - openedAt,
      ...(withFeedback ? { with_feedback: true } : {})
    }, this.turnId);
  }

  /** `serverRequest/resolved`: Codex answered the card elsewhere (e.g. auto-review); just close it. */
  private resolveApproval(rpcId: RpcId): void {
    const pending = this.pendingApprovals.get(String(rpcId));
    if (!pending) {
      return;
    }
    this.pendingApprovals.delete(pending.requestId);
    this.emitDecision(pending, "resolved");
  }

  /** The app-server gives `exitCode` and structured change kinds; the engine reads `exit_code`/string `kind`. */
  private normalizeItem(item: Record<string, unknown>): Record<string, unknown> {
    if (item.type === "commandExecution") {
      return { ...item, exit_code: typeof item.exitCode === "number" ? item.exitCode : null };
    }
    if (item.type === "fileChange" && Array.isArray(item.changes)) {
      const changes = item.changes.map((change) => {
        if (!isRecord(change)) {
          return change;
        }
        const kind = isRecord(change.kind) ? String(change.kind.type ?? "update") : typeof change.kind === "string" ? change.kind : "update";
        return { ...change, kind_detail: change.kind, kind };
      });
      return { ...item, changes };
    }
    return item;
  }

  private handleServerRequest(rpcId: RpcId, method: string, params: Record<string, unknown>): void {
    const prompt = this.buildPrompt(rpcId, method, params);
    if (!prompt) {
      // Unknown requests must never hang Codex; decline MCP modes we can't render instead of erroring.
      if (method === "mcpServer/elicitation/request") {
        this.write({ id: rpcId, result: { action: "decline", content: null, _meta: null } });
        const requestId = String(rpcId);
        this.emit("permission_decision", {
          request_id: requestId, method, request_kind: "mcpForm", decision: "declined", scope: "none", response_ms: 0
        }, this.turnId);
      } else {
        this.write({ id: rpcId, error: { code: -32601, message: `PromptyQ does not implement "${method}"` } });
      }
      return;
    }
    const pending: PendingApproval = {
      rpcId,
      requestId: String(rpcId),
      method,
      kind: prompt.kind,
      params,
      prompt,
      openedAt: Date.now()
    };
    this.pendingApprovals.set(pending.requestId, pending);
    this.emit("permission_request", {
      request_id: pending.requestId, method, request_kind: prompt.kind, prompt, params
    }, this.turnId);
  }

  /** The card the webview shows for one server→client request; options are exactly Codex's choices. */
  private buildPrompt(rpcId: RpcId, method: string, params: Record<string, unknown>): ApprovalPrompt | undefined {
    const requestId = String(rpcId);
    const approve: ApprovalOption[] = [
      { id: "accept", label: "Yes", tone: "primary" },
      { id: "acceptForSession", label: "Yes, and don't ask again this chat" }
    ];
    const refuse: ApprovalOption[] = [
      { id: "decline", label: "No", tone: "danger" },
      { id: "cancel", label: "No, and stop this turn" }
    ];
    if (method === "item/commandExecution/requestApproval") {
      return {
        requestId,
        kind: "command",
        title: params.kind === "writeStdin" ? "Codex wants to write to a running command" : "Codex wants to run a command",
        reason: text(params.reason),
        command: text(params.command),
        cwd: text(params.cwd),
        options: decisionOptions(params, [...approve, ...amendmentOptions(params), ...refuse])
      };
    }
    if (method === "item/fileChange/requestApproval") {
      const item = typeof params.itemId === "string" ? this.fileChangeItems.get(params.itemId) : undefined;
      const changes = item && Array.isArray(item.changes) ? item.changes : [];
      // Diffs are shown collapsed and are already captured via diff_snapshot: cap them so the card and
      // the recorded permission_request stay well under the server's per-event size limit.
      const files = changes.filter(isRecord).slice(0, MAX_APPROVAL_FILES).map((change) => ({
        path: String(change.path ?? ""),
        kind: isRecord(change.kind) ? String(change.kind.type ?? "update") : typeof change.kind === "string" ? change.kind : "update",
        ...(typeof change.diff === "string" ? { diff: capDiff(change.diff) } : {})
      }));
      return { requestId, kind: "fileChange", title: "Codex wants to edit files", reason: text(params.reason), files, options: decisionOptions(params, [...approve, ...refuse]) };
    }
    if (method === "item/permissions/requestApproval") {
      return {
        requestId,
        kind: "permissions",
        title: "Codex is asking for additional permissions",
        reason: text(params.reason),
        cwd: text(params.cwd),
        permissions: params.permissions,
        options: [
          { id: "turn", label: "Allow for this turn", tone: "primary" },
          { id: "session", label: "Allow for this chat" },
          { id: "decline", label: "Decline", tone: "danger" }
        ]
      };
    }
    if (method === "item/tool/requestUserInput") {
      const questions = (Array.isArray(params.questions) ? params.questions : []).filter(isRecord).map((q) => ({
        id: String(q.id ?? ""),
        header: String(q.header ?? ""),
        question: String(q.question ?? ""),
        isOther: q.isOther === true,
        isSecret: q.isSecret === true,
        options: Array.isArray(q.options)
          ? q.options.filter(isRecord).map((o) => ({ label: String(o.label ?? ""), description: String(o.description ?? "") }))
          : null
      }));
      return {
        requestId,
        kind: "question",
        title: questions.length === 1 && questions[0].header ? questions[0].header : "Codex has a question",
        questions,
        options: [{ id: "submit", label: "Submit", tone: "primary" }]
      };
    }
    if (method === "mcpServer/elicitation/request") {
      const server = String(params.serverName ?? "An MCP server");
      if (params.mode === "url") {
        return {
          requestId,
          kind: "mcpUrl",
          title: `${server} wants to open a link`,
          message: text(params.message),
          url: text(params.url),
          options: [
            { id: "accept", label: "Accept", tone: "primary" },
            { id: "decline", label: "Decline" },
            { id: "cancel", label: "Cancel", tone: "danger" }
          ]
        };
      }
      if (params.mode === "form") {
        return {
          requestId,
          kind: "mcpForm",
          title: `${server} is asking for information`,
          form: { message: text(params.message) ?? "", schema: params.requestedSchema },
          options: [
            { id: "accept", label: "Accept", tone: "primary" },
            { id: "decline", label: "Decline" },
            { id: "cancel", label: "Cancel", tone: "danger" }
          ]
        };
      }
      return undefined;
    }
    // Legacy v1 approval methods (not expected on v2 threads, but Codex must never hang).
    if (method === "execCommandApproval") {
      const command = Array.isArray(params.command) ? params.command.join(" ") : text(params.command);
      return {
        requestId,
        kind: "command",
        title: "Codex wants to run a command",
        reason: text(params.reason),
        command,
        cwd: text(params.cwd),
        options: [
          { id: "approved", label: "Yes", tone: "primary" },
          { id: "approved_for_session", label: "Yes, and don't ask again this chat" },
          { id: "denied", label: "No", tone: "danger" },
          { id: "abort", label: "No, and stop this turn" }
        ]
      };
    }
    if (method === "applyPatchApproval") {
      const fileChanges = isRecord(params.fileChanges) ? params.fileChanges : {};
      const files = Object.entries(fileChanges).map(([filePath, change]) => ({
        path: filePath,
        kind: isRecord(change) ? String(change.type ?? "update") : "update"
      }));
      return {
        requestId,
        kind: "fileChange",
        title: "Codex wants to edit files",
        reason: text(params.reason),
        files,
        options: [
          { id: "approved", label: "Yes", tone: "primary" },
          { id: "approved_for_session", label: "Yes, and don't ask again this chat" },
          { id: "denied", label: "No", tone: "danger" },
          { id: "abort", label: "No, and stop this turn" }
        ]
      };
    }
    return undefined;
  }

  /** Records the developer's decision (or that the card was resolved/abandoned) for capture. */
  private emitDecision(pending: PendingApproval, decision: string, answer?: ApprovalAnswer): void {
    const payload: Record<string, unknown> = {
      request_id: pending.requestId,
      method: pending.method,
      request_kind: pending.kind,
      decision,
      scope: decisionScope(pending, decision),
      response_ms: Date.now() - pending.openedAt
    };
    const command = text(pending.params.command) ?? (Array.isArray(pending.params.command) ? pending.params.command.join(" ") : undefined);
    if (command) {
      payload.command = command;
    }
    const host = networkHost(decisionValue(pending, decision));
    if (typeof host === "string") {
      payload.host = host;
    }
    if (pending.kind === "question" && pending.prompt.questions && answer) {
      payload.answered_questions = Object.fromEntries(
        pending.prompt.questions.map((q) => [q.id, q.isSecret ? ["[secret]"] : answer.answers?.[q.id] ?? []])
      );
    }
    this.emit("permission_decision", payload, this.turnId);
  }

  private emitSession(payload: Record<string, unknown>): void {
    if (this.emittedSession) {
      return;
    }
    this.emittedSession = true;
    this.emit("session_started", payload, this.turnId);
  }

  private emitItem(item: Record<string, unknown>, turnId: string | undefined, started: boolean): void {
    const itemType = String(item.type ?? "");
    const payload = { item };
    if (itemType === "agent_message" || itemType === "agentMessage") {
      const text = typeof item.text === "string" ? item.text : "";
      if (text) {
        this.emit("response_received", { text, ...payload }, turnId);
      }
      return;
    }
    if (itemType === "command_execution" || itemType === "commandExecution") {
      this.emit(started ? "command_started" : "command_completed", payload, turnId);
      this.emit(started ? "tool_started" : "tool_completed", payload, turnId);
      if (!started && isRecognizedTestCommand(item.command) && typeof item.exit_code === "number") {
        this.emit("test_run", {
          command: item.command,
          exit_code: item.exit_code,
          item
        }, turnId);
      }
      return;
    }
    if (itemType === "file_change" || itemType === "fileChange") {
      this.emit("file_changed", payload, turnId);
      return;
    }
    if (itemType === "plan" && !started) {
      // A plan-mode turn's proposed plan is its answer.
      const plan = typeof item.text === "string" ? item.text.trim() : "";
      if (plan) {
        this.planText = plan;
        this.emit("response_received", { text: plan, ...payload }, turnId);
      }
      return;
    }
    if (itemType === "exitedReviewMode" && !started) {
      const review = typeof item.review === "string" ? item.review.trim() : "";
      if (review) {
        this.emit("response_received", { text: review, ...payload }, turnId);
      }
      return;
    }
    if (itemType === "contextCompaction" && !started) {
      this.emitUi({ kind: "info", text: "Codex compacted the conversation to free up context." });
      return;
    }
    if (itemType === "mcp_tool_call" || itemType === "mcpToolCall" || itemType === "web_search" || itemType === "webSearch") {
      this.emit(started ? "tool_started" : "tool_completed", payload, turnId);
      return;
    }
    if (itemType === "request_user_input" || itemType === "requestUserInput" || itemType === "approval") {
      this.emit("permission_request", payload, turnId);
    }
  }

  private emit(type: PromptIQEventType, payload: Record<string, unknown>, turnId?: string, detail?: string): void {
    // Before Codex reports its thread id only errors are surfaced (e.g. the binary failed to start),
    // under a placeholder session; everything else waits for the real session id.
    if (this.listeners.length === 0 || (!this.sessionId && type !== "error")) {
      return;
    }
    const event = normalizeEvent(this.provider, this.sessionId || "codex-startup", type, payload, turnId, this.model, detail);
    for (const listener of this.listeners) {
      listener(event);
    }
  }

}

/** Amendment options built from the proposal fields (used when the server sends no `availableDecisions`). */
function amendmentOptions(params: Record<string, unknown>): ApprovalOption[] {
  const options: ApprovalOption[] = [];
  const amendment = Array.isArray(params.proposedExecpolicyAmendment) ? params.proposedExecpolicyAmendment : null;
  if (amendment?.length) {
    options.push({ id: "acceptWithExecpolicyAmendment", label: `Yes, and always allow commands starting with "${amendment.join(" ")}"` });
  }
  const amendments = Array.isArray(params.proposedNetworkPolicyAmendments) ? params.proposedNetworkPolicyAmendments.filter(isRecord) : [];
  amendments.forEach((entry, index) => {
    const host = String(entry.host ?? "");
    const allow = entry.action !== "deny";
    options.push({ id: `applyNetworkPolicyAmendment:${index}`, label: allow ? `Always allow ${host}` : `Always block ${host}` });
  });
  return options;
}

const MAX_APPROVAL_FILES = 50;
const MAX_APPROVAL_DIFF_CHARS = 20_000;

function capDiff(diff: string): string {
  return diff.length > MAX_APPROVAL_DIFF_CHARS ? `${diff.slice(0, MAX_APPROVAL_DIFF_CHARS)}\n… (truncated)` : diff;
}

const DECISION_LABELS: Record<string, { label: string; tone?: "primary" | "danger" }> = {
  accept: { label: "Yes", tone: "primary" },
  acceptForSession: { label: "Yes, and don't ask again this chat" },
  decline: { label: "No", tone: "danger" },
  cancel: { label: "No, and stop this turn" }
};

/** One ApprovalOption per entry of the server's `availableDecisions` list, in Codex's own order. */
function decisionOptions(params: Record<string, unknown>, fallback: ApprovalOption[]): ApprovalOption[] {
  const available = Array.isArray(params.availableDecisions) ? params.availableDecisions : null;
  if (!available?.length) {
    return fallback;
  }
  return available.map((entry, index) => {
    if (typeof entry === "string") {
      const known = DECISION_LABELS[entry];
      return { id: entry, label: known?.label ?? entry, ...(known?.tone ? { tone: known.tone } : {}) };
    }
    let label = "Choose";
    if (isRecord(entry)) {
      const key = Object.keys(entry)[0] ?? "";
      const inner = isRecord(entry[key]) ? entry[key] : {};
      if (key === "acceptWithExecpolicyAmendment" && Array.isArray(inner.execpolicy_amendment)) {
        label = `Yes, and always allow commands starting with "${inner.execpolicy_amendment.join(" ")}"`;
      } else if (key === "applyNetworkPolicyAmendment" && isRecord(inner.network_policy_amendment)) {
        const amendment = inner.network_policy_amendment;
        label = amendment.action === "deny" ? `Always block ${String(amendment.host ?? "")}` : `Always allow ${String(amendment.host ?? "")}`;
      } else {
        label = key || "Choose";
      }
    }
    return { id: `decision:${index}`, label };
  });
}

/** Resolves an option id to the exact decision value Codex expects in the reply. */
function decisionValue(pending: PendingApproval, optionId: string): unknown {
  const { params } = pending;
  if (optionId.startsWith("decision:")) {
    const available = Array.isArray(params.availableDecisions) ? params.availableDecisions : [];
    const entry = available[Number(optionId.slice("decision:".length))];
    return entry === undefined ? optionId : entry;
  }
  if (optionId === "acceptWithExecpolicyAmendment") {
    return { acceptWithExecpolicyAmendment: { execpolicy_amendment: params.proposedExecpolicyAmendment } };
  }
  if (optionId.startsWith("applyNetworkPolicyAmendment:")) {
    const amendments = Array.isArray(params.proposedNetworkPolicyAmendments) ? params.proposedNetworkPolicyAmendments : [];
    const entry = amendments[Number(optionId.slice("applyNetworkPolicyAmendment:".length))];
    if (isRecord(entry)) {
      return { applyNetworkPolicyAmendment: { network_policy_amendment: entry } };
    }
  }
  return optionId;
}

/** The host of a network amendment decision, when the resolved decision is one. */
function networkHost(decision: unknown): unknown {
  if (!isRecord(decision)) {
    return undefined;
  }
  const amendment = isRecord(decision.applyNetworkPolicyAmendment) ? decision.applyNetworkPolicyAmendment : undefined;
  return isRecord(amendment?.network_policy_amendment) ? amendment.network_policy_amendment.host : undefined;
}

/** Maps an option id to the exact JSON-RPC result Codex expects for this request. */
function approvalReply(pending: PendingApproval, answer: ApprovalAnswer): Record<string, unknown> | undefined {
  const { method, params } = pending;
  if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
    return { decision: decisionValue(pending, answer.optionId) };
  }
  if (method === "item/permissions/requestApproval") {
    return answer.optionId === "decline"
      ? { permissions: {}, scope: "turn" }
      : { permissions: params.permissions, scope: answer.optionId };
  }
  if (method === "item/tool/requestUserInput") {
    const answers: Record<string, unknown> = {};
    for (const [questionId, value] of Object.entries(answer.answers ?? {})) {
      answers[questionId] = { answers: Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [] };
    }
    return { answers };
  }
  if (method === "mcpServer/elicitation/request") {
    const accepts = answer.optionId === "accept";
    return { action: answer.optionId, content: accepts && pending.kind === "mcpForm" ? answer.content ?? null : null, _meta: null };
  }
  if (method === "execCommandApproval" || method === "applyPatchApproval") {
    return { decision: answer.optionId === "denied" ? { denied: { rejection: "Declined by the user" } } : answer.optionId };
  }
  return undefined;
}

function decisionScope(pending: PendingApproval, decision: string): "once" | "turn" | "session" | "always" | "none" {
  if (pending.method === "item/permissions/requestApproval") {
    if (decision === "turn") return "turn";
    if (decision === "session") return "session";
    return "none";
  }
  const value = decisionValue(pending, decision);
  if (isRecord(value)) {
    return "always"; // object decisions are policy amendments, which persist
  }
  if (value === "accept" || value === "approved" || value === "submit") return "once";
  if (value === "acceptForSession" || value === "approved_for_session") return "session";
  return "none";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One-line text for the panel: response text, or the most specific error message available. */
export function eventText(event: AgentEvent): string {
  const p = event.payload;
  const nested = (value: unknown): string | undefined => {
    if (!isRecord(value)) return undefined;
    const message = value.message ?? (isRecord(value.error) ? value.error.message : undefined);
    return typeof message === "string" ? message : undefined;
  };
  const raw = p.text ?? p.message ?? nested(p.native_event) ?? nested(p.error) ?? nested(p.item) ?? "";
  const text = String(raw);
  // Codex wraps API errors as a JSON string; show the inner message.
  const inner = text.match(/"message":"([^"]+)"/);
  return `${event.type}: ${inner ? inner[1] : text}`.trim();
}

export interface FileProbe {
  exists(file: string): boolean;
  list(dir: string): string[];
}

const realFiles: FileProbe = {
  exists: (file) => existsSync(file),
  list: (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  }
};

/**
 * Which Codex executable to run. A configured absolute path wins while it exists; otherwise `codex` on PATH;
 * otherwise the copy bundled with OpenAI's ChatGPT extension, found through that extension's current install
 * folder, which changes on every update (so a pinned path to it goes stale).
 */
export function resolveCodexCommand(
  configured: string,
  openAiExtensionPath: string | undefined,
  files: FileProbe = realFiles,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const executable = platform === "win32" ? "codex.exe" : "codex";
  const wanted = configured.trim() || "codex";
  if (path.isAbsolute(wanted)) {
    if (files.exists(wanted)) return wanted;
  } else if ((env.PATH ?? "").split(path.delimiter).some((dir) => dir && files.exists(path.join(dir, wanted === "codex" ? executable : wanted)))) {
    return wanted;
  }
  if (openAiExtensionPath) {
    const bin = path.join(openAiExtensionPath, "bin");
    const bundled = files.list(bin).map((platformDir) => path.join(bin, platformDir, executable)).find((file) => files.exists(file));
    if (bundled) return bundled;
  }
  return wanted;
}

/**
 * What the chat says when an agent can't be started. `install` replaces the default hint for a missing executable.
 * The text must keep "Could not find": ChatSession treats it as fatal and ends the turn (a failed spawn has no turn end).
 */
export function describeSpawnError(error: unknown, command: string, setting: string, install?: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ENOENT") {
    return install
      ? `Could not find "${command}". ${install}`
      : `Could not find "${command}". Install it (for Codex: the Codex CLI or OpenAI's ChatGPT extension) or set "${setting}" to its absolute path.`;
  }
  return String(error);
}

/** How to install Claude Code, shown when the `claude` executable is missing. */
export const CLAUDE_INSTALL_HINT = "Claude Code isn't installed or isn't on the PATH VS Code uses (VS Code opened from the Dock often doesn't see nvm's bin folder). Install it with `npm install -g @anthropic-ai/claude-code` (or start VS Code from a terminal), then send your message again.";

/** Readable text for Claude's error results that carry no `result` text. */
const CLAUDE_RESULT_ERRORS: Record<string, string> = {
  error_max_turns: "Claude stopped: it reached the maximum number of turns for one message.",
  error_max_budget_usd: "Claude stopped: it reached the spending limit (max budget) for this message.",
  error_during_execution: "Claude stopped because of an error while it was working.",
  error_max_structured_output_retries: "Claude stopped: it could not produce the requested structured output."
};

/** The text of an error `result`: its own text, else a readable subtype, plus any `errors[]` details. */
function claudeResultError(message: Record<string, unknown>, resultText: string): string | undefined {
  const subtype = typeof message.subtype === "string" ? message.subtype : "";
  const details = Array.isArray(message.errors)
    ? message.errors.map((e) => (typeof e === "string" ? e : isRecord(e) && typeof e.message === "string" ? e.message : "")).map((e) => e.trim()).filter(Boolean)
    : [];
  const base = resultText || CLAUDE_RESULT_ERRORS[subtype] || (subtype && subtype !== "success" ? `Claude stopped (${subtype}).` : "");
  const extra = details.filter((detail) => detail !== base);
  if (!base && !extra.length) {
    return undefined;
  }
  const head = base || "Claude reported an error";
  return extra.length ? `${head.replace(/[.:]$/, "")}: ${extra.join("; ")}` : head;
}

/** Shown instead of Claude's own "Not logged in · Please run /login" (a slash command that means nothing in this view). */
export const CLAUDE_SIGN_IN_MESSAGE = "Claude Code isn't signed in. Run `claude auth login` in a terminal (or start `claude` and type /login), then send your message again.";

/** Claude Code's sign-in failures ("Not logged in · Please run /login", "Invalid API key · Please run /login", expired OAuth token, 401). */
const CLAUDE_AUTH_FAILURE = /not logged in|please run \/login|invalid api key|oauth token (?:has )?(?:expired|been revoked)|authentication[_ ](?:error|failed)|\b401\b.*\b(?:auth|unauthori[sz]ed)/i;

/** The error kind Claude Code puts on a synthetic assistant message (`authentication_failed`, `rate_limit`, …), if any. */
function claudeAssistantError(message: Record<string, unknown>, text: string): string | undefined {
  const inner = isRecord(message.message) ? message.message : {};
  const kind = message.error ?? inner.error;
  if (typeof kind === "string" && kind) {
    return kind;
  }
  // Older versions only mark it as a synthetic message (no model ran) carrying the sign-in text.
  return inner.model === "<synthetic>" && CLAUDE_AUTH_FAILURE.test(text) ? "authentication_failed" : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isRecognizedTestCommand(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const command = unwrapShellCommand(value).trim();
  return command
    .split(/&&|\|\||;/)
    .map((part) => part.trim().replace(/^['"]|['"]$/g, ""))
    .some((part) => /^(?:pytest|python(?:3(?:\.\d+)?)?\s+-m\s+pytest)(?:\s|$)/.test(part)
      || /^(?:npm\s+(?:run\s+)?test|yarn\s+test|pnpm\s+test|cargo\s+test|go\s+test)(?:\s|$)/.test(part)
      || /^(?:mvn|\.\/mvnw|gradle|\.\/gradlew)(?:\s+\S+)*\s+test(?:\s|$)/.test(part));
}

function unwrapShellCommand(command: string): string {
  const match = command.trim().match(/^(?:\/(?:bin\/)?(?:zsh|bash|sh)|(?:zsh|bash|sh))\s+-[a-z]*c\s+([\s\S]+)$/);
  if (!match) {
    return command;
  }
  return match[1].replace(/^(['"])([\s\S]*)\1$/, "$2");
}

/** Claude's tools that run a subagent (named "Agent" in current Claude Code, "Task" before). */
const CLAUDE_SUBAGENT_TOOLS = ["Agent", "Task"];

function text_(value: unknown): string | undefined {
  return text(value);
}

function todoStatus(value: unknown): TodoItem["status"] {
  return value === "completed" ? "completed" : value === "in_progress" ? "in_progress" : "pending";
}

/** Claude Code's `/clear` starts a fresh conversation: here that is New chat. */
function claudeCommand(entry: { name: string; description?: string; argumentHint?: string }): SlashCommand {
  return {
    name: entry.name,
    ...(entry.description ? { description: entry.description } : {}),
    ...(entry.argumentHint ? { argumentHint: entry.argumentHint } : {}),
    ...(entry.name === "clear" ? { action: "newChat" as const } : {})
  };
}

/** Claude's own model aliases, used until Claude itself reports its models. */
export const CLAUDE_FALLBACK_MODELS: ModelOption[] = [
  { id: "default", label: "Default", isDefault: true, efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "sonnet", label: "Sonnet", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "opus", label: "Opus", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "haiku", label: "Haiku" }
];

/** Models and commands from Claude's `initialize` control response (`models`, `commands`). */
export function claudeOptionsFrom(response: Record<string, unknown>): AgentOptions {
  const models = (Array.isArray(response.models) ? response.models : []).filter(isRecord).flatMap((model): ModelOption[] => {
    const id = text(model.value);
    if (!id) return [];
    const efforts = model.supportsEffort === true && Array.isArray(model.supportedEffortLevels)
      ? model.supportedEffortLevels.filter((e): e is string => typeof e === "string")
      : [];
    return [{
      id,
      label: text(model.displayName) ?? id,
      ...(text(model.description) ? { description: text(model.description) } : {}),
      ...(efforts.length ? { efforts } : {}),
      ...(id === "default" ? { isDefault: true } : {})
    }];
  });
  const commands = (Array.isArray(response.commands) ? response.commands : []).filter(isRecord).flatMap((command) => {
    const name = text(command.name);
    return name ? [claudeCommand({ name, description: text(command.description), argumentHint: text(command.argumentHint) })] : [];
  });
  return { models, commands };
}

/** Codex's slash commands that this chat runs through app-server methods (or as New chat). */
export const CODEX_COMMANDS: SlashCommand[] = [
  { name: "compact", description: "Summarize the conversation to free up context", action: "native" },
  { name: "review", description: "Review your uncommitted changes, or what you describe after /review", argumentHint: "[instructions]", action: "native" },
  { name: "new", description: "Start a new chat", action: "newChat" }
];

/** Codex's own modes when it can't be asked: plan, then its built-in permission profiles. */
export const CODEX_FALLBACK_MODES = ["plan", ":read-only", ":workspace", ":danger-full-access"];

/** Options from Codex's `model/list`, `collaborationMode/list` and `permissionProfile/list` results. */
export function codexOptionsFrom(models: unknown, collaborationModes: unknown, profiles: unknown): AgentOptions {
  const list = (value: unknown): Array<Record<string, unknown>> => (isRecord(value) && Array.isArray(value.data) ? value.data.filter(isRecord) : []);
  const options: ModelOption[] = list(models).filter((model) => model.hidden !== true).flatMap((model): ModelOption[] => {
    const id = text(model.model) ?? text(model.id);
    if (!id) return [];
    const efforts = (Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : [])
      .map((entry) => (isRecord(entry) ? entry.reasoningEffort : entry))
      .filter((e): e is string => typeof e === "string" && Boolean(e));
    return [{
      id,
      label: text(model.displayName) ?? id,
      ...(text(model.description) ? { description: text(model.description) } : {}),
      ...(efforts.length ? { efforts } : {}),
      ...(text(model.defaultReasoningEffort) ? { defaultEffort: text(model.defaultReasoningEffort) } : {}),
      ...(model.isDefault === true ? { isDefault: true } : {})
    }];
  });
  const plan = list(collaborationModes).some((mode) => mode.mode === "plan");
  const access = list(profiles).filter((profile) => profile.allowed !== false).map((profile) => text(profile.id)).filter((id): id is string => Boolean(id));
  const modes = [...(plan ? ["plan"] : []), ...access];
  return { models: options, commands: CODEX_COMMANDS, modes: modes.length ? modes : CODEX_FALLBACK_MODES };
}

/** Every mode Claude may report: the offered ones plus `dontAsk` (settable only in Claude's own settings). */
const CLAUDE_MODES: ClaudePermissionMode[] = [...CLAUDE_PERMISSION_MODES, "dontAsk"];
const CLAUDE_EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
const CLAUDE_DECLINED = "The user declined this action.";
const MAX_PLAN_CHARS = 50_000;
/** Plan-card option -> the mode Claude continues in. */
const PLAN_MODES: Record<string, ClaudePermissionMode> = { planAcceptEdits: "acceptEdits", planManual: "default" };

function isPermissionMode(value: unknown): value is ClaudePermissionMode {
  return CLAUDE_MODES.includes(value as ClaudePermissionMode);
}

/** Claude's reason/description texts may carry ANSI escapes. */
function plainText(value: unknown): string | undefined {
  return text(typeof value === "string" ? value.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").trim() : value);
}

interface ClaudeApproval {
  requestId: string;
  toolName: string;
  toolUseId?: string;
  input: Record<string, unknown>;
  suggestions: unknown[];
  prompt: ApprovalPrompt;
  openedAt: number;
}

/** The card for one `can_use_tool` request; Claude's own choices only ("don't ask again" only when it offers a rule). */
function claudePrompt(requestId: string, toolName: string, input: Record<string, unknown>, request: Record<string, unknown>): ApprovalPrompt {
  if (toolName === "AskUserQuestion") {
    const questions = (Array.isArray(input.questions) ? input.questions : []).filter(isRecord).map((q, index) => ({
      id: String(index),
      header: String(q.header ?? ""),
      question: String(q.question ?? ""),
      isOther: true,
      isSecret: false,
      multiSelect: q.multiSelect === true,
      options: Array.isArray(q.options)
        ? q.options.filter(isRecord).map((o) => ({ label: String(o.label ?? ""), description: String(o.description ?? "") }))
        : null
    }));
    return {
      requestId,
      kind: "question",
      title: questions.length === 1 && questions[0].header ? questions[0].header : "Claude has a question",
      questions,
      options: [{ id: "submit", label: "Submit", tone: "primary" }, { id: "deny", label: "Skip" }]
    };
  }
  if (toolName === "ExitPlanMode") {
    const plan = typeof input.plan === "string" ? input.plan : "";
    return {
      requestId,
      kind: "plan",
      title: "Claude's plan is ready",
      plan: plan.length > MAX_PLAN_CHARS ? `${plan.slice(0, MAX_PLAN_CHARS)}\n… (truncated)` : plan,
      feedback: { optionIds: ["planKeep"], placeholder: "What should Claude change? (optional)" },
      options: [
        { id: "planAcceptEdits", label: "Yes, and edit automatically", tone: "primary" },
        { id: "planManual", label: "Yes, and approve edits manually" },
        { id: "planKeep", label: "No, keep planning", tone: "danger" }
      ]
    };
  }
  const suggestions = Array.isArray(request.permission_suggestions) ? request.permission_suggestions : [];
  const file = CLAUDE_EDIT_TOOLS.includes(toolName) ? text(input.file_path) ?? text(input.notebook_path) : undefined;
  const blocked = text(request.blocked_path);
  const reason = [plainText(request.decision_reason), blocked && `Path: ${blocked}`].filter(Boolean).join("\n");
  return {
    requestId,
    kind: toolName === "Bash" ? "command" : CLAUDE_EDIT_TOOLS.includes(toolName) ? "fileChange" : "tool",
    title: plainText(request.title) ?? `Claude wants to use ${plainText(request.display_name) ?? toolName}`,
    ...(reason ? { reason } : {}),
    ...(plainText(request.description) ? { message: plainText(request.description) } : {}),
    ...(toolName === "Bash" && text(input.command) ? { command: text(input.command) } : {}),
    ...(file ? { files: [{ path: file, kind: toolName === "Write" ? "add" : "update" }] } : {}),
    feedback: { optionIds: ["denyWithFeedback"], placeholder: "Tell Claude what to do instead" },
    options: [
      { id: "allow", label: "Yes", tone: "primary" },
      ...(suggestions.length && request.suppress_always_allow_rule !== true ? [{ id: "allowAlways", label: "Yes, and don't ask again" }] : []),
      { id: "deny", label: "No", tone: "danger" },
      { id: "denyWithFeedback", label: "No, and tell Claude what to do" }
    ]
  };
}

/** The PermissionResult Claude expects for the chosen option. */
function claudeReply(pending: ClaudeApproval, answer: ApprovalAnswer): Record<string, unknown> {
  const { input } = pending;
  const feedback = answer.feedback?.trim();
  const mode = PLAN_MODES[answer.optionId];
  if (mode) {
    return { behavior: "allow", updatedInput: input, updatedPermissions: [{ type: "setMode", mode, destination: "session" }] };
  }
  if (answer.optionId === "allow") return { behavior: "allow", updatedInput: input };
  if (answer.optionId === "allowAlways") return { behavior: "allow", updatedInput: input, updatedPermissions: pending.suggestions };
  if (answer.optionId === "submit") {
    const answers: Record<string, string> = {};
    for (const q of pending.prompt.questions ?? []) {
      const values = answer.answers?.[q.id] ?? [];
      if (values.length) answers[q.question] = values.join(", ");
    }
    return { behavior: "allow", updatedInput: { ...input, answers } };
  }
  if (answer.optionId === "planKeep") return { behavior: "deny", message: feedback || "The user wants to keep planning." };
  // With feedback Claude continues with the developer's instruction; without, it is a plain "No".
  if (answer.optionId === "denyWithFeedback") return { behavior: "deny", message: feedback || CLAUDE_DECLINED };
  return { behavior: "deny", message: CLAUDE_DECLINED };
}

function claudeScope(pending: ClaudeApproval, decision: string): "once" | "session" | "always" | "none" {
  if (decision === "allowAlways") {
    return pending.suggestions.every((s) => isRecord(s) && s.destination === "session") ? "session" : "always";
  }
  return ["allow", "submit", "planAcceptEdits", "planManual"].includes(decision) ? "once" : "none";
}

/**
 * Talks to one long-lived `claude` process over stream-json stdin/stdout, started the way the Agent SDK starts it.
 * `--permission-prompt-tool=stdio` makes Claude ask PromptyQ whenever its own rules and mode would ask the
 * developer; PromptyQ shows exactly that ask as a card and adds no permission mode of its own.
 */
export class ClaudeAdapter implements AgentAdapter {
  readonly provider = "claude" as const;
  readonly capabilities: AgentCapabilities = {
    prompts: true,
    responses: true,
    streaming: true,
    toolCalls: true,
    fileChanges: true,
    permissions: true,
    acceptance: false,
  };
  readonly controls = AGENT_CONTROLS.claude;

  private process?: ProcessLike;
  private lines?: Interface;
  private readonly listeners: Array<(event: AgentEvent) => void> = [];
  private readonly uiListeners: Array<(update: AdapterUiUpdate) => void> = [];
  /** PromptIQ chooses the id (`--session-id`) so the chat id is known before Claude starts. */
  private readonly sessionId: string;
  private started: boolean;
  private model?: string;
  private turnId?: string;
  private turnRunning = false;
  private answered = false;
  /** This turn's error that Claude sent as an assistant message (reported once by the result). */
  private turnFailure?: { text: string; auth: boolean };
  private interrupting = false;
  private interruptReason?: "steer";
  /** --add-dir folders of the running process. */
  private readonly addDirs = new Set<string>();
  /** The mode Claude reports; `chosenMode` (set once the developer picks one) is passed as --permission-mode at spawn. */
  private mode?: ClaudePermissionMode;
  private chosenMode?: ClaudePermissionMode;
  private restartForMode = false;
  private liveItem?: string;
  private liveCount = 0;
  private readonly bashCommands = new Map<string, string>();
  private readonly pendingControls = new Map<string, PendingCall>();
  private readonly pendingApprovals = new Map<string, ClaudeApproval>();
  private stderr: () => string = () => "";
  readonly liveSettings = true;
  /** Picker choices: passed as --model / --effort at spawn, switched live (set_model / apply_flag_settings) while running. */
  private chosenModel?: string;
  private chosenEffort?: string;
  /** Claude's task list (TaskCreate/TaskUpdate, or TodoWrite), keyed by task id, in creation order. */
  private readonly todos = new Map<string, TodoItem>();
  /** TaskCreate calls waiting for their result (which carries the new task's id). */
  private readonly pendingTasks = new Map<string, TodoItem>();
  /** Agent/Task tool calls (subagents) still running. */
  private readonly subagents = new Set<string>();
  /** This turn's prompt is a slash command: Claude's local command output becomes the answer if there is no other. */
  private slashTurn = false;
  private localOutput = "";

  constructor(
    private readonly cwd: string,
    private readonly spawnImpl: SpawnLike = spawn as unknown as SpawnLike,
    private readonly command = "claude",
    resume?: ResumeState
  ) {
    this.sessionId = resume?.sessionId ?? randomUUID();
    this.started = Boolean(resume);
  }

  onEvent(listener: (event: AgentEvent) => void): void {
    this.listeners.push(listener);
  }

  onUi(listener: (update: AdapterUiUpdate) => void): void {
    this.uiListeners.push(listener);
  }

  resumeState(): ResumeState {
    return { sessionId: this.sessionId };
  }

  async connect(): Promise<void> {
    if (!this.started && !this.process) {
      this.emit("session_started", { cwd: this.cwd });
    }
  }

  async sendPrompt(prompt: string, attachments: Attachment[] = [], options?: PromptOptions): Promise<void> {
    await this.connect();
    if (this.turnRunning) {
      throw new Error("Claude is already processing a prompt");
    }
    // Attachments are listed by absolute path (Claude's Read tool opens images too); folders outside the
    // workspace are added with --add-dir so reading them needs no permission prompt.
    const text = attachments.length ? promptWithFileList(prompt, attachments) : prompt;
    const newDirs = outsideDirectories(attachments, this.cwd).filter((dir) => !this.addDirs.has(dir));
    if (this.process && (newDirs.length || this.restartForMode)) {
      // A running process can't gain folders (or bypass mode): restart it between turns on the same conversation.
      const dirs = [...this.addDirs, ...newDirs];
      this.stopProcess();
      this.spawnProcess(dirs);
    } else if (!this.process) {
      this.spawnProcess(newDirs);
    }
    this.turnId = randomUUID();
    this.turnRunning = true;
    this.answered = false;
    this.turnFailure = undefined;
    this.interrupting = false;
    this.interruptReason = undefined;
    this.liveItem = undefined;
    this.slashTurn = Boolean(options?.slashCommand);
    this.localOutput = "";
    this.emit("prompt_submitted", promptPayload(prompt, attachments, {
      permission_mode: this.mode ?? null,
      ...settingsPayload(this.chosenModel, this.chosenEffort),
      ...deliveryPayload(options)
    }));
    this.write({ type: "user", message: { role: "user", content: [{ type: "text", text }] }, parent_tool_use_id: null, session_id: this.sessionId });
  }

  async disconnect(): Promise<void> {
    this.stopProcess();
  }

  /** Control request `interrupt`; Claude then ends the turn with a `result`. */
  async interrupt(options?: { reason?: "steer" }): Promise<void> {
    if (!this.turnRunning || !this.process) {
      return;
    }
    // Only a turn stopped for steers alone counts as "steer"; any Stop makes it a real interruption.
    this.interruptReason = this.interrupting && this.interruptReason !== options?.reason ? undefined : options?.reason;
    this.interrupting = true;
    await this.control({ subtype: "interrupt" }).catch(() => undefined);
  }

  /** Sent with `set_permission_mode` while Claude runs; otherwise remembered for `--permission-mode` at spawn. */
  async setPermissionMode(mode: ClaudePermissionMode): Promise<void> {
    if (!this.process) {
      this.chosenMode = mode;
      this.setMode(mode);
      return;
    }
    try {
      await this.control({ subtype: "set_permission_mode", mode });
    } catch (error) {
      if (!this.process || mode === "bypassPermissions") {
        // Claude only switches to bypass if it was started in it: restart with it before the next prompt.
        this.restartForMode = Boolean(this.process);
        this.chosenMode = mode;
        this.setMode(mode);
        return;
      }
      throw error; // refused: Claude stays in its mode
    }
    this.chosenMode = mode;
    this.setMode(mode);
  }

  /** `set_model` while Claude runs (Claude reports "Set model to …"); otherwise `--model` at the next spawn. */
  async setModel(model: string | undefined): Promise<void> {
    const value = model && model !== "default" ? model : undefined;
    if (this.process) {
      await this.control({ subtype: "set_model", model: value ?? "default" });
    }
    this.chosenModel = value;
  }

  /** `apply_flag_settings {effortLevel}` while Claude runs; otherwise `--effort` at the next spawn. */
  async setEffort(effort: string | undefined): Promise<void> {
    const value = effort || undefined;
    if (this.process) {
      await this.control({ subtype: "apply_flag_settings", settings: { effortLevel: value ?? null } });
    }
    this.chosenEffort = value;
  }

  answerApproval(requestId: string, answer: ApprovalAnswer): void {
    const pending = this.pendingApprovals.get(requestId);
    if (!pending) {
      return;
    }
    this.pendingApprovals.delete(requestId);
    const response = { ...claudeReply(pending, answer), ...(pending.toolUseId ? { toolUseID: pending.toolUseId } : {}) };
    this.write({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
    this.emitDecision(pending, answer.optionId, answer);
    const mode = PLAN_MODES[answer.optionId];
    if (mode) {
      void this.setPermissionMode(mode).catch(() => undefined);
    }
  }

  private spawnProcess(dirs: string[]): void {
    const args = [
      "--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--permission-prompt-tool=stdio",
      ...(this.started ? [`--resume=${this.sessionId}`] : []),
      ...(this.chosenMode ? [`--permission-mode=${this.chosenMode}`] : []),
      ...(this.chosenModel ? [`--model=${this.chosenModel}`] : []),
      ...(this.chosenEffort ? [`--effort=${this.chosenEffort}`] : []),
      "--include-partial-messages",
      ...dirs.map((dir) => `--add-dir=${dir}`),
      ...(this.started ? [] : [`--session-id=${this.sessionId}`])
    ];
    this.started = true;
    this.restartForMode = false;
    const proc = this.spawnImpl(this.command, args, { cwd: this.cwd, stdio: ["pipe", "pipe", "pipe"] });
    this.process = proc;
    this.stderr = watchStreams(proc);
    for (const dir of dirs) {
      this.addDirs.add(dir);
    }
    this.lines = createInterface({ input: proc.stdout });
    this.lines.on("line", (line) => this.handleLine(line));
    proc.once("error", (error) => {
      if (proc === this.process) {
        this.teardown();
        this.emit("error", { message: describeSpawnError(error, this.command, "the claude CLI on PATH", CLAUDE_INSTALL_HINT) });
      }
    });
    proc.once("close", (...closeArgs: unknown[]) => {
      if (proc !== this.process) {
        return;
      }
      const exitCode = typeof closeArgs[0] === "number" ? closeArgs[0] : null;
      const running = this.turnRunning;
      this.teardown();
      if (running) {
        if (exitCode === 0) {
          this.emit("turn_completed", { exit_code: exitCode });
        } else {
          this.emit("error", { message: `Claude exited with code ${String(exitCode)}` }, this.stderr() || undefined);
        }
      }
    });
    void this.control({ subtype: "initialize" })
      .then((response) => {
        const options = claudeOptionsFrom(response);
        if (options.models.length || options.commands.length) {
          this.emitUi({ kind: "options", options });
        }
      })
      .catch(() => undefined);
  }

  private stopProcess(): void {
    const proc = this.process;
    this.teardown();
    proc?.kill();
  }

  /** Clears all in-flight state after the process died or was stopped. */
  private teardown(): void {
    this.process = undefined;
    this.lines?.close();
    this.lines = undefined;
    this.turnRunning = false;
    this.interrupting = false;
    this.interruptReason = undefined;
    this.addDirs.clear();
    this.subagents.clear();
    this.pendingTasks.clear();
    const calls = [...this.pendingControls.values()];
    this.pendingControls.clear();
    for (const call of calls) {
      call.reject(new Error("Claude stopped"));
    }
    const approvals = [...this.pendingApprovals.values()];
    this.pendingApprovals.clear();
    for (const approval of approvals) {
      this.emitDecision(approval, "abandoned");
    }
  }

  private write(message: Record<string, unknown>): void {
    try {
      this.process?.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      // The process is going away; the close handler reports it.
    }
  }

  private control(request: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.process) {
      return Promise.reject(new Error("Claude is not running"));
    }
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      this.pendingControls.set(requestId, { resolve, reject });
      this.write({ type: "control_request", request_id: requestId, request });
    });
  }

  private setMode(mode: ClaudePermissionMode): void {
    if (this.chosenMode && !this.restartForMode) {
      this.chosenMode = mode; // once picked, a restart keeps the mode Claude is in
    }
    if (mode !== this.mode) {
      this.mode = mode;
      this.emitUi({ kind: "mode", mode });
    }
  }

  private emitUi(update: AdapterUiUpdate): void {
    for (const listener of this.uiListeners) {
      listener(update);
    }
  }

  private handleLine(line: string): void {
    if (!line.trim()) {
      return;
    }
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.emit("error", { message: "Claude emitted malformed stream JSON" });
      return;
    }
    const type = String(message.type ?? "");
    const blocks = contentBlocks(message);
    if (type === "control_request") {
      this.handleControlRequest(message);
    } else if (type === "control_response") {
      const response = isRecord(message.response) ? message.response : {};
      const pending = this.pendingControls.get(String(response.request_id ?? ""));
      if (pending) {
        this.pendingControls.delete(String(response.request_id));
        if (response.subtype === "error") {
          pending.reject(new Error(text(response.error) ?? "Claude refused the request"));
        } else {
          pending.resolve(isRecord(response.response) ? response.response : {});
        }
      }
    } else if (type === "control_cancel_request") {
      // Claude withdrew an ask (e.g. the turn was interrupted): just close the card.
      const pending = this.pendingApprovals.get(String(message.request_id ?? ""));
      if (pending) {
        this.pendingApprovals.delete(pending.requestId);
        this.emitDecision(pending, "resolved");
      }
    } else if (type === "system") {
      this.handleSystem(message);
    } else if (type === "stream_event") {
      this.handleStreamEvent(message);
    } else if (type === "assistant") {
      const text = blocks.filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("").trim();
      const parent = text_(message.parent_tool_use_id);
      for (const block of blocks.filter((b) => b.type === "tool_use")) {
        this.emitToolUse(block, parent);
      }
      const failure = text ? claudeAssistantError(message, text) : undefined;
      if (failure) {
        // An error dressed as an answer (e.g. not signed in): held, and reported once, as an error, if the turn
        // ends in an error or never answers. A subagent's error goes back to the main agent; it is not the turn's.
        if (!message.parent_tool_use_id) {
          this.turnFailure = { text, auth: failure === "authentication_failed" || CLAUDE_AUTH_FAILURE.test(text) };
        }
      } else if (text) {
        if (!parent) {
          this.turnFailure = undefined; // Claude recovered (e.g. after a rate limit) and answered
          this.answered = true;
        }
        // A subagent's message is part of its work, shown in its group (the main agent answers the developer).
        this.emit("response_received", { text, ...(parent ? { parent_tool_use_id: parent } : {}) });
      }
    } else if (type === "user") {
      const parent = text_(message.parent_tool_use_id);
      const inner = isRecord(message.message) ? message.message : {};
      if (this.slashTurn && typeof inner.content === "string") {
        const output = inner.content.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
        if (output && output[1].trim()) {
          this.localOutput = this.localOutput ? `${this.localOutput}\n\n${output[1].trim()}` : output[1].trim();
        }
      }
      for (const block of blocks.filter((b) => b.type === "tool_result")) {
        this.trackToolResult(block, message);
        this.emit("tool_completed", { tool: block, ...(parent ? { parent_tool_use_id: parent } : {}) });
        const command = this.bashCommands.get(String(block.tool_use_id ?? ""));
        if (command !== undefined) {
          const exitCode = block.is_error ? 1 : 0;
          this.emit("command_completed", { command, exit_code: exitCode, ...(parent ? { parent_tool_use_id: parent } : {}) });
          if (isRecognizedTestCommand(command)) {
            this.emit("test_run", { command, exit_code: exitCode });
          }
        }
      }
    } else if (type === "result") {
      this.handleResult(message);
    } else if (type === "error") {
      this.emit("error", { error: message });
    }
  }

  /** Live text of the main conversation (subagent output is not streamed). */
  private handleStreamEvent(message: Record<string, unknown>): void {
    const event = isRecord(message.event) ? message.event : {};
    if (message.parent_tool_use_id) {
      return;
    }
    if (event.type === "message_start") {
      this.liveItem = (isRecord(event.message) ? text(event.message.id) : undefined) ?? `claude-${++this.liveCount}`;
    } else if (event.type === "content_block_delta" && isRecord(event.delta) && event.delta.type === "text_delta") {
      const delta = event.delta.text;
      if (typeof delta === "string" && delta) {
        this.liveItem ??= `claude-${++this.liveCount}`;
        this.emitUi({ kind: "delta", itemId: this.liveItem, text: delta });
      }
    }
  }

  /** `result` is the turn boundary; usage is read afterwards. */
  private handleResult(message: Record<string, unknown>): void {
    const interrupted = this.interrupting;
    const reason = this.interruptReason;
    this.turnRunning = false;
    this.interrupting = false;
    this.interruptReason = undefined;
    this.liveItem = undefined;
    const failure = this.turnFailure;
    this.turnFailure = undefined;
    const resultText = (typeof message.result === "string" ? message.result.trim() : "") || (message.is_error ? "" : this.localOutput);
    this.slashTurn = false;
    this.localOutput = "";
    const isError = Boolean(message.is_error);
    // A held failure is still set unless the main agent answered after it (recovered): then it is reported.
    const failed = isError || Boolean(failure);
    // An error result's text is the error, not an answer: it is shown once, as an error.
    if (!this.answered && resultText && !failed) {
      this.emit("response_received", { text: resultText });
    }
    if (failed && !interrupted) {
      const raw = (isError ? claudeResultError(message, resultText) : undefined) || failure?.text || "Claude reported an error";
      // Sign-in is judged from Claude's own signal only, never from errors[] details (a tool's "not logged in").
      const auth = Boolean(failure?.auth) || (isError && CLAUDE_AUTH_FAILURE.test(resultText));
      this.emit("error", auth ? { message: CLAUDE_SIGN_IN_MESSAGE, reason: "not_signed_in" } : { message: raw });
    }
    this.emit("turn_completed", {
      result: message,
      permission_mode: this.mode ?? null,
      ...(interrupted ? { interrupted: true, ...(reason ? { interrupt_reason: reason } : {}) } : {})
    });
    this.readUsage(message);
  }

  private readUsage(result: Record<string, unknown>): void {
    const cost = typeof result.total_cost_usd === "number" && result.total_cost_usd > 0 ? result.total_cost_usd : undefined;
    const window = Object.values(isRecord(result.modelUsage) ? result.modelUsage : {})
      .map((usage) => (isRecord(usage) ? usage.contextWindow : undefined))
      .find((value): value is number => typeof value === "number" && value > 0);
    void this.control({ subtype: "get_context_usage", detail: "summary" })
      .catch((): Record<string, unknown> => ({}))
      .then((context) => {
        const tokens = typeof context.totalTokens === "number" ? context.totalTokens : undefined;
        const max = typeof context.maxTokens === "number" && context.maxTokens > 0 ? context.maxTokens : window;
        const percent = tokens !== undefined && max
          ? Math.min(100, Math.round((tokens / max) * 100))
          : typeof context.percentage === "number" ? Math.round(context.percentage) : undefined;
        const usage: UsageInfo = {
          ...(tokens !== undefined ? { contextTokens: tokens } : {}),
          ...(max ? { contextWindow: max } : {}),
          ...(percent !== undefined ? { contextPercent: percent } : {}),
          ...(cost ? { costUsd: cost } : {})
        };
        if (Object.keys(usage).length) {
          this.emitUi({ kind: "usage", usage });
        }
      });
  }

  /** `can_use_tool` becomes an approval card; any other request from Claude gets an error so it never hangs. */
  private handleControlRequest(message: Record<string, unknown>): void {
    const requestId = String(message.request_id ?? "");
    const request = isRecord(message.request) ? message.request : {};
    if (request.subtype !== "can_use_tool") {
      this.write({ type: "control_response", response: { subtype: "error", request_id: requestId, error: `PromptyQ does not implement "${String(request.subtype)}"` } });
      return;
    }
    const toolName = String(request.tool_name ?? "");
    const input = isRecord(request.input) ? request.input : {};
    const prompt = claudePrompt(requestId, toolName, input, request);
    const suggestions = Array.isArray(request.permission_suggestions) ? request.permission_suggestions : [];
    const toolUseId = text(request.tool_use_id);
    this.pendingApprovals.set(requestId, { requestId, toolName, toolUseId, input, suggestions, prompt, openedAt: Date.now() });
    this.emit("permission_request", { request_id: requestId, method: "can_use_tool", request_kind: prompt.kind, tool_name: toolName, prompt });
  }

  private emitDecision(pending: ClaudeApproval, decision: string, answer?: ApprovalAnswer): void {
    const payload: Record<string, unknown> = {
      request_id: pending.requestId,
      method: "can_use_tool",
      request_kind: pending.prompt.kind,
      tool_name: pending.toolName,
      decision,
      scope: claudeScope(pending, decision),
      response_ms: Date.now() - pending.openedAt
    };
    if (pending.prompt.command) {
      payload.command = pending.prompt.command;
    }
    if (answer?.feedback?.trim()) {
      payload.with_feedback = true;
    }
    if (pending.prompt.kind === "question" && pending.prompt.questions && answer) {
      payload.answered_questions = Object.fromEntries(pending.prompt.questions.map((q) => [q.question, answer.answers?.[q.id] ?? []]));
    }
    this.emit("permission_decision", payload);
  }

  private emitToolUse(block: Record<string, unknown>, parent?: string): void {
    const nested = parent ? { parent_tool_use_id: parent } : {};
    this.emit("tool_started", { tool: block, ...nested });
    const input = isRecord(block.input) ? block.input : {};
    const name = String(block.name ?? "");
    const id = String(block.id ?? "");
    if (name === "Bash" && typeof input.command === "string") {
      this.bashCommands.set(id, input.command);
      this.emit("command_started", { command: input.command, ...nested });
    } else if (CLAUDE_EDIT_TOOLS.includes(name)) {
      const path = input.file_path ?? input.notebook_path;
      if (typeof path === "string") {
        this.emit("file_changed", { item: { changes: [{ path, kind: name === "Write" ? "add" : "update" }] }, ...nested });
      }
    }
    if (parent) {
      return; // the task list and subagent groups follow the main agent only
    }
    if (CLAUDE_SUBAGENT_TOOLS.includes(name)) {
      this.subagents.add(id);
      const kind = text(input.subagent_type) ?? "Subagent";
      const what = plainText(input.description);
      this.emitUi({ kind: "subagent", id, label: what ? `${kind}: ${what}` : kind });
    } else if (name === "TodoWrite" && Array.isArray(input.todos)) {
      this.todos.clear();
      input.todos.filter(isRecord).forEach((todo, index) => {
        this.todos.set(`todo-${index}`, { text: String(todo.content ?? todo.activeForm ?? ""), status: todoStatus(todo.status) });
      });
      this.emitTodos();
    } else if (name === "TaskCreate") {
      this.pendingTasks.set(id, { text: String(input.subject ?? input.description ?? ""), status: "pending" });
    } else if (name === "TaskUpdate" && input.taskId !== undefined) {
      const task = this.todos.get(String(input.taskId));
      if (task) {
        if (input.status === "deleted") {
          this.todos.delete(String(input.taskId));
        } else {
          if (typeof input.status === "string") task.status = todoStatus(input.status);
          if (typeof input.subject === "string" && input.subject) task.text = input.subject;
        }
        this.emitTodos();
      }
    }
  }

  /** A tool result closes a subagent group, or gives a created task its id. */
  private trackToolResult(block: Record<string, unknown>, message: Record<string, unknown>): void {
    const id = String(block.tool_use_id ?? "");
    if (this.subagents.delete(id)) {
      this.emitUi({ kind: "subagent", id, label: "", done: true });
    }
    const created = this.pendingTasks.get(id);
    if (created) {
      this.pendingTasks.delete(id);
      const result = isRecord(message.tool_use_result) ? message.tool_use_result : {};
      const task = isRecord(result.task) ? result.task : {};
      const content = typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
      const taskId = task.id !== undefined ? String(task.id) : content.match(/Task #(\w+)/)?.[1];
      if (taskId && !block.is_error) {
        this.todos.set(taskId, created);
        this.emitTodos();
      }
    }
  }

  private emitTodos(): void {
    this.emitUi({ kind: "todos", items: [...this.todos.values()].map((todo) => ({ ...todo })) });
  }

  private handleSystem(message: Record<string, unknown>): void {
    if (message.subtype === "compact_boundary") {
      const meta = isRecord(message.compact_metadata) ? message.compact_metadata : {};
      const before = typeof meta.pre_tokens === "number" ? meta.pre_tokens : undefined;
      const after = typeof meta.post_tokens === "number" ? meta.post_tokens : undefined;
      const sizes = before !== undefined && after !== undefined ? ` (${before.toLocaleString("en-US")} → ${after.toLocaleString("en-US")} tokens)` : "";
      this.emitUi({ kind: "info", text: `${meta.trigger === "auto" ? "Claude compacted the conversation automatically" : "Conversation compacted"}${sizes}.` });
      this.readUsage({}); // the context shrank: show the new size right away
      return;
    }
    if (typeof message.model === "string") {
      if (message.model !== this.model) {
        this.emitUi({ kind: "model", model: message.model });
      }
      this.model = message.model;
    }
    if (isPermissionMode(message.permissionMode) && !this.restartForMode) {
      this.setMode(message.permissionMode); // a process about to restart for bypass mode no longer counts
    }
    if (message.subtype === "init" && Array.isArray(message.slash_commands)) {
      const commands = message.slash_commands.filter((name): name is string => typeof name === "string" && Boolean(name)).map((name) => claudeCommand({ name }));
      if (commands.length) {
        this.emitUi({ kind: "options", options: { commands } });
      }
    }
  }

  private emit(type: PromptIQEventType, payload: Record<string, unknown>, detail?: string): void {
    const event = normalizeEvent(this.provider, this.sessionId, type, payload, this.turnId, this.model, detail);
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

function contentBlocks(message: Record<string, unknown>): Array<Record<string, unknown>> {
  const inner = isRecord(message.message) ? message.message : message;
  return Array.isArray(inner.content) ? inner.content.filter(isRecord) : [];
}

export class GeminiAdapter implements AgentAdapter {
  readonly provider = "gemini" as const;
  readonly capabilities: AgentCapabilities = {
    prompts: true,
    responses: true,
    streaming: true,
    toolCalls: true,
    fileChanges: false,
    permissions: false,
    acceptance: false,
  };

  private process?: ProcessLike;
  private lines?: Interface;
  private readonly listeners: Array<(event: AgentEvent) => void> = [];
  /** PromptIQ's chat id stays stable; Gemini's own session id is kept separately for `--resume`. */
  private sessionId: string;
  private nativeSessionId?: string;
  private model?: string;
  private turnId?: string;

  constructor(
    private readonly cwd: string,
    private readonly spawnImpl: SpawnLike = spawn as unknown as SpawnLike,
    private readonly command = "gemini",
    resume?: ResumeState
  ) {
    this.sessionId = resume?.sessionId ?? "";
    this.nativeSessionId = resume?.nativeSessionId;
  }

  onEvent(listener: (event: AgentEvent) => void): void {
    this.listeners.push(listener);
  }

  resumeState(): ResumeState | undefined {
    return this.sessionId ? { sessionId: this.sessionId, nativeSessionId: this.nativeSessionId } : undefined;
  }

  async connect(): Promise<void> {
    if (this.sessionId) {
      return;
    }
    this.sessionId = randomUUID();
    this.emit("session_started", { cwd: this.cwd });
  }

  async sendPrompt(prompt: string, attachments: Attachment[] = []): Promise<void> {
    await this.connect();
    this.turnId = randomUUID();
    this.emit("turn_started", {}, this.turnId);
    this.emit("prompt_submitted", promptPayload(prompt, attachments), this.turnId);
    // Attachments are listed by absolute path; Gemini only reads inside its workspace, so folders outside it
    // are added with --include-directories (comma-separated by Gemini, so paths with commas are skipped).
    const text = attachments.length ? promptWithFileList(prompt, attachments) : prompt;
    const includeDirs = outsideDirectories(attachments, this.cwd)
      .filter((dir) => !dir.includes(","))
      .flatMap((dir) => ["--include-directories", dir]);
    try {
      this.process = this.spawnImpl(
        this.command,
        ["-p", text, "--output-format", "stream-json", ...includeDirs, ...(this.nativeSessionId ? ["--resume", this.nativeSessionId] : [])],
        { cwd: this.cwd, stdio: ["pipe", "pipe", "pipe"] }
      );
      this.lines = createInterface({ input: this.process.stdout });
      this.lines.on("line", (line) => this.handleLine(line));
      this.process.once("error", (error) => {
        this.emit("error", { message: describeSpawnError(error, this.command, "the gemini CLI on PATH") }, this.turnId);
      });
      this.process.once("close", (...args: unknown[]) => {
        const exitCode = typeof args[0] === "number" ? args[0] : 0;
        this.emit("turn_completed", { exit_code: exitCode }, this.turnId);
        this.process = undefined;
        this.lines?.close();
        this.lines = undefined;
      });
    } catch (error) {
      this.emit("error", { message: String(error) }, this.turnId);
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.lines?.close();
    this.process?.kill();
    this.lines = undefined;
    this.process = undefined;
  }

  private handleLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.emit("error", { message: "Gemini emitted malformed stream JSON" }, this.turnId);
      return;
    }
    const type = String(message.type ?? "");
    if (type === "init") {
      if (typeof message.session_id === "string") {
        this.nativeSessionId = message.session_id;
      }
      this.model = typeof message.model === "string" ? message.model : undefined;
      this.emit("session_started", { native_event: message, native_session_id: this.nativeSessionId }, this.turnId);
    } else if (type === "message") {
      const role = String(message.role ?? "");
      const text = String(message.content ?? message.text ?? "");
      if (role === "assistant" || role === "model") {
        this.emit("response_received", { text, native_event: message }, this.turnId);
      }
    } else if (type === "tool_use") {
      this.emit("tool_started", { tool: message }, this.turnId);
      const toolName = String(message.name ?? message.tool_name ?? "").toLowerCase();
      if (toolName.includes("write") || toolName.includes("edit") || toolName.includes("patch")) {
        this.emit("file_changed", { tool: message }, this.turnId);
      }
      if (toolName.includes("shell") || toolName.includes("command") || toolName.includes("run")) {
        this.emit("command_started", { tool: message }, this.turnId);
      }
    } else if (type === "tool_result") {
      this.emit("tool_completed", { tool: message }, this.turnId);
      const toolName = String(message.name ?? message.tool_name ?? "").toLowerCase();
      if (toolName.includes("shell") || toolName.includes("command") || toolName.includes("run")) {
        this.emit("command_completed", { tool: message }, this.turnId);
        if (toolName.includes("test")) {
          this.emit("test_completed", { tool: message }, this.turnId);
        }
      }
    } else if (type === "error") {
      this.emit("error", { error: message }, this.turnId);
    } else if (type === "result") {
      this.emit("turn_completed", { result: message }, this.turnId);
    }
  }

  private emit(type: PromptIQEventType, payload: Record<string, unknown>, turnId?: string): void {
    const event = normalizeEvent(this.provider, this.sessionId, type, payload, turnId, this.model);
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

const PROBE_TIMEOUT_MS = 20_000;

/**
 * Runs a short-lived agent process that answers JSON lines, writes `requests`, and resolves with each reply (by
 * `key`) once all arrived, the process ended, or the timeout passed. The process is always killed afterwards.
 */
function probeLines(
  spawnImpl: SpawnLike,
  command: string,
  args: string[],
  cwd: string,
  requests: Array<{ key: string; line: Record<string, unknown> }>,
  replyKey: (message: Record<string, unknown>) => string | undefined,
  timeoutMs: number,
  after?: (write: (line: Record<string, unknown>) => void) => void
): Promise<Map<string, Record<string, unknown>>> {
  return new Promise((resolve) => {
    const replies = new Map<string, Record<string, unknown>>();
    let proc: ProcessLike;
    let done = false;
    let lines: Interface | undefined;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines?.close();
      try {
        proc?.kill();
      } catch {
        // already gone
      }
      resolve(replies);
    };
    const timer = setTimeout(finish, timeoutMs);
    try {
      proc = spawnImpl(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      finish();
      return;
    }
    watchStreams(proc);
    proc.once("error", finish);
    proc.once("close", finish);
    lines = createInterface({ input: proc.stdout });
    lines.on("line", (line) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      const key = isRecord(message) ? replyKey(message) : undefined;
      if (key && isRecord(message)) {
        replies.set(key, message);
        if (requests.every((request) => replies.has(request.key))) finish();
      }
    });
    const write = (line: Record<string, unknown>): void => {
      try {
        proc.stdin.write(`${JSON.stringify(line)}\n`);
      } catch {
        finish();
      }
    };
    for (const request of requests) write(request.line);
    after?.(write);
  });
}

/**
 * Asks Claude Code what it offers (models with their effort levels, slash commands) without starting a conversation:
 * a process that is only sent `initialize` and saves no session. Falls back to Claude's model aliases.
 */
export async function probeClaudeOptions(spawnImpl: SpawnLike, command: string, cwd: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<AgentOptions> {
  const replies = await probeLines(
    spawnImpl, command,
    ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--permission-prompt-tool=stdio", "--no-session-persistence"],
    cwd,
    [{ key: "init", line: { type: "control_request", request_id: "promptyq-probe", request: { subtype: "initialize" } } }],
    (message) => {
      const response = isRecord(message.response) ? message.response : {};
      return message.type === "control_response" && response.request_id === "promptyq-probe" ? "init" : undefined;
    },
    timeoutMs
  );
  const response = replies.get("init")?.response;
  const options = isRecord(response) && response.subtype === "success" && isRecord(response.response) ? claudeOptionsFrom(response.response) : { models: [], commands: [] };
  return { models: options.models.length ? options.models : CLAUDE_FALLBACK_MODELS, commands: options.commands };
}

/** Asks a short-lived `codex app-server` for its models, collaboration modes and permission profiles. */
export async function probeCodexOptions(spawnImpl: SpawnLike, command: string, cwd: string, clientVersion = "", timeoutMs = PROBE_TIMEOUT_MS): Promise<AgentOptions> {
  const methods: Array<[string, Record<string, unknown>]> = [
    ["model/list", {}],
    ["collaborationMode/list", {}],
    ["permissionProfile/list", { cwd }]
  ];
  const replies = await probeLines(
    spawnImpl, command, ["app-server"], cwd,
    [
      { key: "1", line: { id: 1, method: "initialize", params: { clientInfo: { name: "promptyq", title: "PromptyQ", version: clientVersion || "0" }, capabilities: { experimentalApi: true, requestAttestation: false } } } },
      ...methods.map(([method, params], index) => ({ key: String(index + 2), line: { id: index + 2, method, params } }))
    ],
    (message) => (message.method === undefined && (typeof message.id === "number" || typeof message.id === "string") ? String(message.id) : undefined),
    timeoutMs,
    (write) => write({ method: "initialized" })
  );
  const result = (key: string): unknown => replies.get(key)?.result;
  return codexOptionsFrom(result("2"), result("3"), result("4"));
}

export class AgentRegistry {
  private readonly options = new Map<AgentProvider, Promise<AgentOptions>>();

  constructor(
    private readonly cwd: string,
    private readonly codexCommand: string | (() => string) = "codex",
    private readonly codexModel?: string,
    private readonly clientVersion?: string,
    private readonly spawnImpl: SpawnLike = spawn as unknown as SpawnLike
  ) {}

  /** What `provider` offers (models, commands, modes), asked once per window; a failed probe is asked again later. */
  describe(provider: AgentProvider): Promise<AgentOptions> {
    const cached = this.options.get(provider);
    if (cached) {
      return cached;
    }
    const probe = provider === "claude"
      ? probeClaudeOptions(this.spawnImpl, "claude", this.cwd)
      : provider === "codex"
        ? probeCodexOptions(this.spawnImpl, typeof this.codexCommand === "function" ? this.codexCommand() : this.codexCommand, this.cwd, this.clientVersion)
        : Promise.resolve<AgentOptions>({ models: [], commands: [] });
    const result = probe.then((options) => {
      if (provider !== "gemini" && (!options.models.length || (provider === "claude" && !options.commands.length))) {
        this.options.delete(provider); // the agent didn't answer (not installed, not signed in): ask again next time
      }
      return options;
    }, (): AgentOptions => {
      this.options.delete(provider);
      return { models: provider === "claude" ? CLAUDE_FALLBACK_MODELS : [], commands: provider === "codex" ? CODEX_COMMANDS : [] };
    });
    this.options.set(provider, result);
    return result;
  }

  create(provider: AgentProvider, resume?: ResumeState): AgentAdapter {
    if (provider === "codex") {
      const command = typeof this.codexCommand === "function" ? this.codexCommand() : this.codexCommand;
      return new CodexAdapter(this.cwd, undefined, command, this.codexModel, this.clientVersion, resume);
    }
    if (provider === "claude") {
      return new ClaudeAdapter(this.cwd, undefined, "claude", resume);
    }
    return new GeminiAdapter(this.cwd, undefined, "gemini", resume);
  }
}

export function connectAdapterToCapture(adapter: AgentAdapter, capture: PromptIQCapture): void {
  adapter.onEvent((event) => {
    void capture.onAgentEvent(event);
  });
}
