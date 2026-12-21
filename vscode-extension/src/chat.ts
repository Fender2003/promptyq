import { randomBytes } from "node:crypto";
import * as path from "node:path";
import type {
  AdapterUiUpdate, AgentAdapter, AgentControls, AgentEvent, AgentMode, AgentOptions, AgentProvider, AgentRegistry, ApprovalPrompt, ModelOption,
  SlashCommand, TodoItem, UsageInfo
} from "./agents";
import { AGENT_CONTROLS, eventText } from "./agents";
import { acceptAttachments, attachmentKind, MAX_ATTACHMENTS, withSizes, type Attachment, type AttachmentKind } from "./attachments";
import type { ChatHistoryStore, ChatHolder, ChatMessage, ChatRecord, ChatSummary } from "./history";

/** An attachment offered to the webview as a chip; `preview` is a webview URI for image thumbnails. */
export interface AttachmentChip {
  path: string;
  name: string;
  kind: AttachmentKind;
  preview?: string;
}

/** Messages the chat webview understands. Raw agent events never reach the UI; they only go to capture. */
export type ChatUiMessage =
  | { type: "assistant"; text: string }
  /** A step of the running turn; `parent`: it belongs to that subagent's group. */
  | { type: "activity"; label: string; parent?: string }
  | { type: "error"; text: string }
  | { type: "turnDone" }
  | { type: "reset"; provider: AgentProvider }
  | ({ type: "setup" } & SetupState)
  /** The History panel: only `provider`'s chats (each agent has its own history). */
  | { type: "history"; provider: AgentProvider; chats: ChatSummary[]; includeArchived: boolean; currentId?: string }
  /** The agent picker must show `provider` (a switch was refused while a turn runs). */
  | { type: "provider"; provider: AgentProvider }
  /** A chat's transcript; `running`: a turn of it is still running (the view was re-shown mid-turn). */
  | { type: "load"; provider: AgentProvider; title: string; messages: ChatMessage[]; running?: boolean }
  | { type: "attachments"; items: AttachmentChip[] }
  | { type: "attachError"; text: string }
  /** A prompt could not be sent: give the developer their text and chips back. */
  | { type: "restoreAttachments"; text: string; items: AttachmentChip[] }
  /** An agent approval/permission request, shown as a card until it is answered. */
  | { type: "approval"; prompt: ApprovalPrompt }
  /** An open approval card was answered or resolved elsewhere; `label` is what the card shows. */
  | { type: "approvalResolved"; requestId: string; label: string; decision?: string }
  /** Live text of message `itemId` (append); the final `assistant` message replaces it. */
  | { type: "delta"; itemId: string; text: string }
  | { type: "usage"; usage: UsageInfo }
  /** What the composer offers for this agent; `followUp` is what Enter does while the agent works. */
  | ({ type: "controls"; followUp: FollowUpMode; permissionMode?: AgentMode } & AgentControls)
  /** Model / effort pickers and slash commands of the current agent. */
  | ({ type: "agentSettings" } & AgentSettingsView)
  /** The agent's task list (replaces the shown one). */
  | { type: "todos"; items: TodoItem[] }
  /** A subagent's group in the running turn (created, or marked done). */
  | { type: "subagent"; id: string; label: string; done?: boolean }
  /** An informational line (e.g. the conversation was compacted). */
  | { type: "info"; text: string }
  /** Follow-ups waiting for the running turn to finish. */
  | { type: "queue"; items: string[] }
  /** The running turn was stopped. */
  | { type: "stopped" }
  /**
   * A follow-up was sent: show it as the next user message (and a new turn). `idle`: the agent already finished,
   * so only the message is shown.
   */
  | { type: "userTurn"; text: string; delivery?: "queued" | "steer"; idle?: boolean }
  | { type: "notice"; text: string }
  /** Stop halts everything: queued follow-ups come back as composer text (appended to what is typed). */
  | { type: "restoreText"; text: string };

export type FollowUpMode = "queue" | "steer";

/** What the model / effort pickers and the slash-command menu show for the current agent. */
export interface AgentSettingsView {
  provider: AgentProvider;
  models: ModelOption[];
  /** The picked model id ("" = the agent's default). */
  model: string;
  /** The model the agent reports it is using, when known. */
  activeModel?: string;
  /** Effort levels of the picked (or default) model; empty: no effort setting. */
  efforts: string[];
  effort: string;
  commands: SlashCommand[];
  /** Whether the pickers stay usable while a turn runs. */
  live: boolean;
}

/** The developer's model / effort choice per agent (remembered per workspace). */
export interface AgentPrefs {
  model?: string;
  effort?: string;
}

export interface AgentPrefsPort {
  get(provider: AgentProvider): AgentPrefs;
  set(provider: AgentProvider, prefs: AgentPrefs): void | Thenable<void>;
}

/** Per-agent preferences kept in a VS Code Memento (workspaceState). */
export function mementoPrefs(memento: { get<T>(key: string): T | undefined; update(key: string, value: unknown): Thenable<void> }): AgentPrefsPort {
  const key = (provider: AgentProvider): string => `promptyq.agentPrefs.${provider}`;
  return {
    get: (provider) => {
      const value = memento.get<AgentPrefs>(key(provider));
      return value && typeof value === "object" ? {
        ...(typeof value.model === "string" && value.model ? { model: value.model } : {}),
        ...(typeof value.effort === "string" && value.effort ? { effort: value.effort } : {})
      } : {};
    },
    set: (provider, prefs) => memento.update(key(provider), prefs)
  };
}

/** `/name args` at the start of a prompt, when `name` is one of the agent's commands. */
export function parseSlashCommand(text: string, commands: SlashCommand[]): { command: SlashCommand; args: string } | undefined {
  const match = text.trim().match(/^\/([\w:.-]+)(?:\s+([\s\S]*))?$/);
  const command = match ? commands.find((c) => c.name === match[1]) : undefined;
  return command && match ? { command, args: (match[2] ?? "").trim() } : undefined;
}

/** Merges what a running agent reports into what was known: commands by name (keeping descriptions), models replaced. */
function mergeOptions(known: AgentOptions | undefined, update: Partial<AgentOptions>): AgentOptions {
  const commands = [...(known?.commands ?? [])];
  for (const command of update.commands ?? []) {
    const index = commands.findIndex((c) => c.name === command.name);
    if (index < 0) commands.push(command);
    else commands[index] = { ...command, ...commands[index], ...(command.description ? { description: command.description } : {}) };
  }
  return {
    models: update.models?.length ? update.models : known?.models ?? [],
    commands,
    ...(update.modes?.length ? { modes: update.modes } : known?.modes ? { modes: known.modes } : {})
  };
}

/** Editor-side file access for attachments (native picker, private storage, workspace checks). */
export interface AttachmentPort {
  /**
   * Native file picker; resolves to absolute paths (empty when cancelled), optionally with user-facing errors
   * for files that could not be attached (e.g. an outside file too large to copy).
   */
  pick(): Promise<string[] | { paths: string[]; errors: string[] }>;
  /** Stores pasted / dropped data privately and returns its absolute path. Throws errors with user-facing text. */
  save(name: string, base64: string): Promise<string>;
  /** Absolute paths of the given URIs that are existing files inside the workspace; everything else is dropped. */
  resolveUris(uris: string[]): Promise<string[]>;
  /** Webview URI for an image thumbnail, when the file can be shown in the webview. */
  preview(file: string): string | undefined;
}

const PROVIDERS: AgentProvider[] = ["codex", "claude", "gemini"];
const PROVIDER_NAMES: Record<AgentProvider, string> = { codex: "Codex", claude: "Claude", gemini: "Gemini" };
/**
 * Changes any view made to each (shared, cached) chat record. A view whose live agent missed a change (another view
 * continued the chat meanwhile) resumes the conversation afresh instead of splitting it.
 */
const revisions = new WeakMap<ChatRecord, number>();
function bumpRevision(record: ChatRecord): number {
  const revision = (revisions.get(record) ?? 0) + 1;
  revisions.set(record, revision);
  return revision;
}

const RUNNING_ELSEWHERE = "This chat is running in another PromptyQ view. Wait for it to finish there (or stop it), then try again.";
const NO_CONTROLS: AgentControls = { stop: false, steer: "none" };
/** Live text forwarded per message; the rest arrives with the final message. */
const MAX_LIVE_CHARS = 200_000;
const MAX_FEEDBACK_CHARS = 10_000;
/** Paths offered to one webview are remembered so a prompt can only reference files the extension produced. */
const MAX_OFFERED = 200;

/** Sign-in and consent state shown in the chat, with the actions its setup buttons trigger. */
export interface SetupState {
  signedIn: boolean;
  recording: boolean;
  /** Signed-in account, once known. */
  email?: string;
  /** Personal owners are their own admin; team members need the team admin's separate login. */
  canOpenAdmin: boolean;
}

export type WebPage = "dashboard" | "admin" | "settings";
const WEB_PAGES: WebPage[] = ["dashboard", "admin", "settings"];

export interface SetupPort {
  current(): SetupState;
  onChange(listener: () => void): { dispose(): void };
  signIn(): void;
  enableCapture(): void;
  open(page: WebPage): void;
  signOut(): void;
  /** Remembers each agent's model / effort choice (workspaceState); without it choices last for this view only. */
  agentPrefs?: AgentPrefsPort;
  /** Opens an http/https link (e.g. an MCP elicitation url) in the system browser. */
  openExternal?(url: string): void;
  /** The `promptyq.followUpBehavior` setting (default "queue"). */
  followUpBehavior?(): FollowUpMode;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function shorten(text: string, max = 80): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/** Turns one agent event into at most one user-facing chat update. */
export function toChatMessage(event: AgentEvent): ChatUiMessage | undefined {
  const payload = event.payload;
  const item = asRecord(payload.item);
  switch (event.type) {
    case "response_received": {
      const text = typeof payload.text === "string" ? payload.text.trim() : "";
      if (text && typeof payload.parent_tool_use_id === "string") {
        return { type: "activity", label: shorten(text, 200), parent: payload.parent_tool_use_id }; // a subagent's message
      }
      return text ? { type: "assistant", text } : undefined;
    }
    case "command_completed": {
      const command = item.command ?? asRecord(asRecord(payload.tool).input).command ?? payload.command;
      return { type: "activity", label: typeof command === "string" ? `Ran ${shorten(command, 60)}` : "Ran a command", ...parentOf(payload) };
    }
    case "tool_completed":
      // Codex reports commands twice (command_* and tool_*); count them once.
      return item.type === "command_execution" || item.type === "commandExecution" ? undefined : { type: "activity", label: "Used a tool", ...parentOf(payload) };
    case "file_changed": {
      const changes = Array.isArray(item.changes) ? item.changes.length : 1;
      return { type: "activity", label: `Edited ${changes} file${changes === 1 ? "" : "s"}`, ...parentOf(payload) };
    }
    case "error": {
      const text = eventText(event).replace(/^error:\s*/, "") || "The agent reported an error.";
      return { type: "error", text: event.detail ? `${text}: ${event.detail}` : text }; // detail (stderr) is UI-only
    }
    case "turn_completed":
      return { type: "turnDone" };
    case "permission_request": {
      return typeof payload.prompt === "object" && payload.prompt !== null
        ? { type: "approval", prompt: payload.prompt as ApprovalPrompt }
        : undefined;
    }
    case "permission_decision":
      return {
        type: "approvalResolved",
        requestId: String(payload.request_id ?? ""),
        label: decisionVerb(payload),
        decision: String(payload.decision ?? "")
      };
    default:
      return undefined;
  }
}

function parentOf(payload: Record<string, unknown>): { parent?: string } {
  return typeof payload.parent_tool_use_id === "string" && payload.parent_tool_use_id ? { parent: payload.parent_tool_use_id } : {};
}

/** The verb a decision shows on the resolved card and in the turn's history steps. */
function decisionVerb(payload: Record<string, unknown>): string {
  const decision = String(payload.decision ?? "");
  if (decision === "submit") return "Answered";
  if (decision.startsWith("applyNetworkPolicyAmendment")) return "Always";
  return {
    accept: "Allowed",
    approved: "Allowed",
    acceptForSession: "Allowed for this chat",
    approved_for_session: "Allowed for this chat",
    acceptWithExecpolicyAmendment: "Always allowed",
    turn: "Allowed for this turn",
    session: "Allowed for this chat",
    decline: "Declined",
    denied: "Declined",
    declined: "Declined",
    cancel: "Cancelled",
    abort: "Cancelled",
    abandoned: "Abandoned",
    resolved: "Resolved",
    allow: "Allowed",
    allowAlways: "Always allowed",
    deny: "Declined",
    denyWithFeedback: "Declined with feedback",
    planAcceptEdits: "Plan approved (edit automatically)",
    planManual: "Plan approved (approve edits manually)",
    planKeep: "Kept planning",
    planImplement: "Plan approved (implement)"
  }[decision] ?? decision;
}

/** One history step for an answered approval, e.g. "Allowed: npm test". */
function approvalStepText(payload: Record<string, unknown>): string {
  const verb = decisionVerb(payload);
  const command = typeof payload.command === "string" ? payload.command : "";
  const host = typeof payload.host === "string" ? payload.host : "";
  if (payload.decision === "submit") return "Answered a question";
  if (command) return `${verb}: ${shorten(command, 60)}`;
  if (host) return `${verb} ${host}`;
  return verb;
}

function isFatal(event: AgentEvent): boolean {
  const native = asRecord(event.payload.native_event);
  const message = String(event.payload.message ?? "");
  return native.type === "turn.failed" || /exited with code|Could not find/.test(message);
}

/**
 * Owns the agent adapter for one chat view and translates between the webview and the agent.
 * Chats never end: "New chat" or closing the view only detaches, and any chat in the history can be
 * reopened and continued later, also after VS Code restarts.
 */
export class ChatSession implements ChatHolder {
  private adapter?: AgentAdapter;
  private provider: AgentProvider = "codex";
  private lastAssistantText = "";
  private running = false;
  private chat?: ChatRecord;
  /** `steps` is chronological; the current answer holds a slot at `answerSlot` until a later message supersedes it. */
  private turn = { answer: "", answerSlot: -1, steps: [] as string[], errors: [] as string[] };
  /** Allow-list of attachment paths this extension handed to this webview, keyed by absolute path. */
  private readonly offered = new Map<string, Attachment>();
  /** Approval cards Codex opened and this webview may still answer; value = the card's url when it is an mcpUrl card. */
  private readonly openApprovals = new Map<string, string | undefined>();
  /** Follow-ups sent one by one after the running turn; a pending Claude steer is first. */
  private readonly queue: Array<{ text: string; steer?: boolean }> = [];
  private steering = false;
  /** The developer pressed Stop: the queue is not sent after this turn. */
  private stopping = false;
  /** Live (streamed) text of the current message, kept so a stopped turn still records it. */
  private live?: { itemId: string; text: string };
  /** Claude's current permission mode; `pickedMode` is the developer's choice, applied to a new adapter. */
  private permissionMode?: AgentMode;
  private pickedMode?: AgentMode;
  /** What each agent offers (probed once, then updated by the running agent). */
  private readonly agentOptions = new Map<AgentProvider, AgentOptions>();
  /** Model / effort choice per agent (also kept in `setup.agentPrefs`). */
  private readonly prefs = new Map<AgentProvider, AgentPrefs>();
  /** The model the current agent reports. */
  private activeModel?: string;
  /** Subagent tool calls of this turn (their own completion is shown by the group, not as a step). */
  private readonly subagentIds = new Set<string>();
  /** The task list changed during this turn: its summary becomes a history step. */
  private todos?: TodoItem[];

  constructor(
    private readonly registry: AgentRegistry,
    private readonly onAdapter: (adapter: AgentAdapter) => void,
    private readonly post: (message: ChatUiMessage) => void,
    private readonly setup: SetupPort,
    private readonly history?: ChatHistoryStore,
    private readonly attachments?: AttachmentPort
  ) {
    this.setupSubscription = setup.onChange(() => {
      this.post({ type: "setup", ...setup.current() });
      this.post(this.controlsMessage()); // e.g. promptyq.followUpBehavior changed
    });
  }

  private readonly setupSubscription: { dispose(): void };

  async handle(message: unknown): Promise<void> {
    const msg = asRecord(message);
    if (msg.type === "ready") {
      this.post(this.chat ? this.loadMessage(this.chat) : { type: "reset", provider: this.provider });
      this.post(this.controlsMessage());
      this.postQueue();
      this.post({ type: "setup", ...this.setup.current() });
      this.postSettings();
    } else if (msg.type === "signIn") {
      this.setup.signIn();
    } else if (msg.type === "enableCapture") {
      this.setup.enableCapture();
    } else if (msg.type === "signOut") {
      this.setup.signOut();
    } else if (msg.type === "open" && WEB_PAGES.includes(msg.page as WebPage)) {
      this.setup.open(msg.page as WebPage);
    } else if (msg.type === "provider" && PROVIDERS.includes(msg.provider as AgentProvider)) {
      await this.switchProvider(msg.provider as AgentProvider);
    } else if (msg.type === "newChat") {
      await this.newChat();
      void this.history?.setLastChat(this.provider, undefined).catch(() => undefined); // switching back shows this empty chat
    } else if (msg.type === "history") {
      await this.showHistory(Boolean(msg.includeArchived));
    } else if (msg.type === "openChat" && typeof msg.id === "string" && !this.running) {
      await this.openChat(msg.id);
    } else if (msg.type === "deleteChat" && typeof msg.id === "string") {
      if (this.history?.openChats.runningElsewhere(msg.id, this)) {
        this.post({ type: "notice", text: "This chat is running in another PromptyQ view. Stop it there (or wait for it to finish) before removing it." });
        await this.showHistory(Boolean(msg.includeArchived));
        return;
      }
      // A view that still shows it drops it, so its next save can't bring the chat back.
      this.history?.openChats.releaseElsewhere(msg.id, this, "This chat was removed from History in another PromptyQ view.");
      await this.history?.remove(msg.id);
      if (this.chat?.id === msg.id) {
        await this.newChat();
      }
      await this.showHistory(Boolean(msg.includeArchived));
    } else if (msg.type === "pickAttachments") {
      await this.withAttachments(async (port) => {
        const picked = await port.pick();
        const { paths, errors } = Array.isArray(picked) ? { paths: picked, errors: [] } : picked;
        this.offer(paths);
        for (const text of errors) {
          this.post({ type: "attachError", text });
        }
      });
    } else if (msg.type === "attachData" && typeof msg.name === "string" && typeof msg.data === "string") {
      const { name, data } = msg;
      await this.withAttachments(async (port) => this.offer([await port.save(name, data)]));
    } else if (msg.type === "attachUris" && Array.isArray(msg.uris)) {
      const uris = msg.uris.filter((u): u is string => typeof u === "string").slice(0, MAX_ATTACHMENTS);
      await this.withAttachments(async (port) => {
        const paths = await port.resolveUris(uris);
        this.offer(paths);
        if (paths.length < uris.length) {
          this.post({ type: "attachError", text: "Only files inside this workspace can be dropped from VS Code. Use the paperclip to attach other files." });
        }
      });
    } else if (msg.type === "approvalAnswer" && typeof msg.requestId === "string" && typeof msg.optionId === "string") {
      // Only cards this adapter opened may be answered; a stale webview message is dropped.
      if (this.adapter && this.openApprovals.has(msg.requestId)) {
        this.openApprovals.delete(msg.requestId); // answered: a second message for it is stale
        const answers: Record<string, string[]> = {};
        for (const [key, value] of Object.entries(asRecord(msg.answers))) {
          if (Array.isArray(value)) {
            answers[key] = value.filter((v): v is string => typeof v === "string");
          }
        }
        this.adapter.answerApproval?.(msg.requestId, {
          optionId: msg.optionId,
          ...(Object.keys(answers).length ? { answers } : {}),
          ...(typeof msg.content === "object" && msg.content !== null ? { content: asRecord(msg.content) } : {}),
          ...(typeof msg.feedback === "string" && msg.feedback.trim() ? { feedback: msg.feedback.slice(0, MAX_FEEDBACK_CHARS) } : {})
        });
      }
    } else if (msg.type === "openExternal" && typeof msg.url === "string" && /^https?:\/\//i.test(msg.url)) {
      // Only a link belonging to a currently open card may be opened; anything else is dropped.
      if ([...this.openApprovals.values()].includes(msg.url)) {
        this.setup.openExternal?.(msg.url);
      }
    } else if (msg.type === "stop") {
      if (this.running) {
        this.stopping = true;
        this.restoreQueue();
        await this.adapter?.interrupt?.();
      }
    } else if (msg.type === "followUp" && typeof msg.text === "string" && msg.text.trim()) {
      await this.followUp(msg.text, msg.mode === "steer" ? "steer" : "queue");
    } else if (msg.type === "removeQueued" && typeof msg.index === "number" && typeof msg.text === "string") {
      if (this.queue[msg.index]?.text === msg.text) {
        this.queue.splice(msg.index, 1);
        this.postQueue();
      }
    } else if (msg.type === "permissionMode" && typeof msg.mode === "string") {
      await this.pickPermissionMode(msg.mode);
    } else if (msg.type === "model" && typeof msg.model === "string") {
      await this.pickModel(msg.model);
    } else if (msg.type === "effort" && typeof msg.effort === "string") {
      await this.pickEffort(msg.effort);
    } else if (msg.type === "prompt" && typeof msg.text === "string" && !this.running) {
      const text = msg.text;
      if (parseSlashCommand(text, this.commands())?.command.action === "newChat") {
        await this.newChat(); // e.g. /clear: a fresh conversation, like the agent's own
        void this.history?.setLastChat(this.provider, undefined).catch(() => undefined);
        return;
      }
      let attachments = acceptAttachments(msg.attachments, this.offered);
      if (!text.trim() && !attachments.length) {
        return;
      }
      // A sent path is used up: it has to be offered again (re-picked) to be sent again.
      for (const attachment of attachments) {
        this.offered.delete(attachment.path);
      }
      this.running = true;
      if (attachments.length) {
        const { ready, missing } = await withSizes(attachments);
        attachments = ready;
        for (const gone of missing) {
          this.post({ type: "attachError", text: `“${gone.name}” is no longer available and was not sent.` });
        }
        if (!text.trim() && !attachments.length) {
          this.running = false;
          this.post({ type: "turnDone" });
          return;
        }
      }
      await this.submit(text, attachments);
    }
  }

  /** Sends one prompt to the agent and records it; on failure the text and chips go back to the composer. */
  private async submit(text: string, attachments: Attachment[], delivery?: "queued" | "steer", announce = Boolean(delivery)): Promise<void> {
    if (this.chat && this.history?.openChats.runningElsewhere(this.chat.id, this)) {
      // The same agent conversation is running in another view: never run it twice at once.
      this.running = false;
      this.post({ type: "notice", text: RUNNING_ELSEWHERE });
      if (delivery) {
        this.restoreQueue(text);
      } else {
        this.post({ type: "restoreAttachments", text, items: this.remember(attachments.map((a) => a.path)) });
      }
      this.post({ type: "turnDone" });
      return;
    }
    this.running = true;
    this.beginTurn();
    if (announce) {
      this.post({ type: "userTurn", text, ...(delivery ? { delivery } : {}) });
    }
    const createdChat = !this.chat;
    if (!this.chat) {
      this.setChat(this.history?.create(this.provider, text.trim() ? text : attachments.map((a) => a.name).join(", ")));
    }
    if (this.adapter && this.chat && this.seen?.record === this.chat && (revisions.get(this.chat) ?? 0) !== this.seen.revision) {
      await this.dispose(); // another view continued this chat: this view's live agent missed that turn
    }
    const firstNew = this.chat?.messages.length ?? 0;
    this.recordUser(text, attachments);
    if (createdChat && this.chat) {
      this.rememberLast(this.chat);
    }
    try {
      await this.ensureAdapter();
      const slash = parseSlashCommand(text, this.commands());
      if (slash?.command.action === "native" && this.adapter?.runCommand && !attachments.length) {
        await this.adapter.runCommand(slash.command.name, slash.args);
      } else if (delivery) {
        await this.adapter?.sendPrompt(text, [], { delivery, ...(slash ? { slashCommand: slash.command.name } : {}) });
      } else if (slash) {
        await this.adapter?.sendPrompt(text, attachments, { slashCommand: slash.command.name });
      } else {
        await (attachments.length ? this.adapter?.sendPrompt(text, attachments) : this.adapter?.sendPrompt(text));
      }
      // Stop (or a Claude steer) came while the turn was starting.
      if (this.stopping) {
        await this.adapter?.interrupt?.();
      } else if (this.queue[0]?.steer) {
        await this.adapter?.interrupt?.({ reason: "steer" });
      }
    } catch (error) {
      this.finish({ type: "error", text: error instanceof Error ? error.message : String(error) });
      // Nothing reached the agent: hand the text and chips back so the developer can retry, and take this
      // turn (the user message and its error) out of the history so the retry doesn't duplicate it.
      // finish() has only queued its save; the record is serialised after this synchronous edit.
      const chat = this.chat;
      if (chat) {
        chat.messages.splice(firstNew);
        if (createdChat && !chat.messages.length) {
          this.setChat(undefined); // the chat only existed for this failed message
          await this.history?.remove(chat.id).catch(() => undefined);
        }
      }
      if (delivery) {
        // A queued/steered send (never with attachments) failed: it comes back first, then the rest of the queue,
        // appended to whatever is in the composer.
        this.restoreQueue(text);
      } else {
        this.post({ type: "restoreAttachments", text, items: this.remember(attachments.map((a) => a.path)) });
      }
    }
  }

  private recordUser(text: string, attachments: Attachment[] = []): void {
    if (this.chat) {
      this.chat.messages.push({
        role: "user",
        text,
        ...(attachments.length ? { attachments: attachments.map((a) => ({ name: a.name, kind: a.kind })) } : {}),
        at: new Date().toISOString()
      });
      this.seen = { record: this.chat, revision: bumpRevision(this.chat) };
    }
    void this.persist();
  }

  /** Starts collecting a new turn (answer, steps, errors). */
  private beginTurn(): void {
    this.lastAssistantText = "";
    this.live = undefined;
    this.todos = undefined;
    this.subagentIds.clear();
    this.turn = { answer: "", answerSlot: -1, steps: [], errors: [] };
  }

  /**
   * A message typed while the agent works: Codex steers natively; for Claude the turn is interrupted and the
   * message goes first in the queue (sent with delivery "steer" when the turn ends); otherwise it is queued.
   */
  private async followUp(text: string, mode: FollowUpMode): Promise<void> {
    if (!this.running) {
      await this.submit(text, [], undefined, true); // the turn ended just before: a normal prompt
      return;
    }
    const adapter = this.adapter;
    // An agent command (e.g. Codex /compact) is a turn of its own: it waits in the queue, never steers.
    const native = parseSlashCommand(text, this.commands())?.command.action === "native";
    const steer = mode === "steer" && !native ? this.controls().steer : "none";
    if (steer === "interrupt-and-send" && adapter?.interrupt) {
      const pending = this.queue[0]?.steer ? this.queue[0] : undefined;
      if (pending) {
        pending.text = `${pending.text}\n\n${text}`; // one steer per interrupted turn
      } else {
        this.queue.unshift({ text, steer: true });
      }
      this.postQueue();
      if (!pending) {
        await adapter.interrupt({ reason: "steer" });
      }
      return;
    }
    if (steer === "native" && adapter?.steer && !this.steering) {
      this.steering = true;
      let steered = false;
      try {
        steered = await adapter.steer(text);
      } catch {
        steered = false;
      } finally {
        this.steering = false;
      }
      if (adapter !== this.adapter) {
        return;
      }
      if (steered) {
        if (this.running) {
          // The turn keeps running: what came before is committed, a message still streaming moves to the new part.
          const live = this.live;
          this.live = undefined;
          this.commitTurn();
          this.live = live;
          this.post({ type: "userTurn", text, delivery: "steer" });
        } else {
          this.post({ type: "userTurn", text, delivery: "steer", idle: true }); // the turn ended meanwhile
        }
        this.recordUser(text);
        this.drainQueue(); // anything queued while the steer was in flight
        return;
      }
      this.post({ type: "notice", text: "That message could not be added to the running turn, so it was queued." });
    }
    this.queue.push({ text });
    this.postQueue();
    this.drainQueue();
  }

  /** Sends the next queued follow-up once the agent is idle. */
  private drainQueue(): void {
    if (this.running || this.steering || !this.queue.length) {
      return;
    }
    const item = this.queue.shift() as { text: string; steer?: boolean };
    this.postQueue();
    void this.submit(item.text, [], item.steer ? "steer" : "queued");
  }

  /** Clears the queue and hands its messages (after `first`, if given) back to the composer, joined with blank lines. */
  private restoreQueue(first?: string): void {
    const queued = this.queue.splice(0).map((item) => item.text);
    const texts = [...(first?.trim() ? [first] : []), ...queued];
    if (queued.length) {
      this.postQueue();
    }
    if (texts.length) {
      this.post({ type: "restoreText", text: texts.join("\n\n") });
    }
  }

  private postQueue(): void {
    this.post({ type: "queue", items: this.queue.map((item) => item.text) });
  }

  private controls(): AgentControls {
    return this.adapter ? this.adapter.controls ?? NO_CONTROLS : AGENT_CONTROLS[this.provider];
  }

  /** The mode picker's choices: the agent's fixed ones (Claude) or what it reported (Codex). */
  private permissionModes(): AgentMode[] | undefined {
    return this.controls().permissionModes ?? this.agentOptions.get(this.provider)?.modes;
  }

  private controlsMessage(): ChatUiMessage {
    const controls = this.controls();
    const modes = this.permissionModes();
    return {
      type: "controls",
      stop: controls.stop,
      steer: controls.steer,
      followUp: this.setup.followUpBehavior?.() === "steer" ? "steer" : "queue",
      ...(modes ? { permissionModes: modes } : {}),
      ...(modes && this.permissionMode ? { permissionMode: this.permissionMode } : {})
    };
  }

  private async pickPermissionMode(mode: string): Promise<void> {
    const modes = this.permissionModes();
    if (!modes || !(modes.includes(mode) || mode === this.permissionMode)) {
      return;
    }
    if (this.running && this.adapter && this.adapter.liveSettings === false) {
      this.post(this.controlsMessage()); // applied when a message starts: the picker is locked during a turn
      return;
    }
    try {
      await this.adapter?.setPermissionMode?.(mode);
      this.pickedMode = mode;
      this.permissionMode = mode;
    } catch (error) {
      // Refused: the picker keeps showing the mode the agent is in.
      this.post({ type: "notice", text: `${PROVIDER_NAMES[this.provider]} did not switch modes: ${error instanceof Error ? error.message : String(error)}` });
    }
    this.post(this.controlsMessage());
  }

  private commands(): SlashCommand[] {
    return this.agentOptions.get(this.provider)?.commands ?? [];
  }

  private prefsFor(provider: AgentProvider): AgentPrefs {
    let prefs = this.prefs.get(provider);
    if (!prefs) {
      prefs = { ...(this.setup.agentPrefs?.get(provider) ?? {}) };
      this.prefs.set(provider, prefs);
    }
    return prefs;
  }

  private savePrefs(provider: AgentProvider, prefs: AgentPrefs): void {
    this.prefs.set(provider, prefs);
    void Promise.resolve(this.setup.agentPrefs?.set(provider, prefs)).catch(() => undefined);
  }

  /** The model whose effort levels apply: the picked one, else the agent's default. */
  private selectedModel(provider = this.provider): ModelOption | undefined {
    const models = this.agentOptions.get(provider)?.models ?? [];
    const picked = this.prefsFor(provider).model;
    return (picked ? models.find((m) => m.id === picked) : undefined) ?? models.find((m) => m.isDefault)
      ?? (this.activeModel ? models.find((m) => m.id === this.activeModel) : undefined);
  }

  private settingsView(): AgentSettingsView {
    const options = this.agentOptions.get(this.provider);
    const prefs = this.prefsFor(this.provider);
    const efforts = this.selectedModel()?.efforts ?? [];
    return {
      provider: this.provider,
      models: options?.models ?? [],
      model: prefs.model ?? "",
      ...(this.activeModel ? { activeModel: this.activeModel } : {}),
      efforts,
      effort: prefs.effort && efforts.includes(prefs.effort) ? prefs.effort : "",
      commands: options?.commands ?? [],
      live: this.adapter ? this.adapter.liveSettings !== false : this.provider !== "codex"
    };
  }

  private postSettings(): void {
    this.post({ type: "agentSettings", ...this.settingsView() });
    void this.loadOptions(this.provider);
  }

  /** Asks the agent once what it offers; the pickers update when it answers. */
  private async loadOptions(provider: AgentProvider): Promise<void> {
    if (this.agentOptions.has(provider) || !this.registry.describe) {
      return;
    }
    let options: AgentOptions;
    try {
      options = await this.registry.describe(provider);
    } catch {
      return;
    }
    this.agentOptions.set(provider, mergeOptions(this.agentOptions.get(provider), options));
    if (provider === this.provider) {
      this.post({ type: "agentSettings", ...this.settingsView() });
      if (!this.controls().permissionModes && options.modes) {
        this.post(this.controlsMessage());
      }
    }
  }

  private async pickModel(model: string): Promise<void> {
    const options = this.agentOptions.get(this.provider);
    if (model && !options?.models.some((m) => m.id === model)) {
      return;
    }
    if (this.running && this.adapter?.liveSettings === false) {
      this.post({ type: "agentSettings", ...this.settingsView() });
      return;
    }
    const prefs = this.prefsFor(this.provider);
    const next: AgentPrefs = { ...prefs, model: model || undefined };
    const efforts = (model ? options?.models.find((m) => m.id === model) : options?.models.find((m) => m.isDefault))?.efforts ?? [];
    const effortChanged = Boolean(next.effort && !efforts.includes(next.effort));
    if (effortChanged) {
      next.effort = undefined; // the new model has no such level: back to its default
    }
    try {
      await this.adapter?.setModel?.(next.model);
      if (effortChanged) {
        await this.adapter?.setEffort?.(undefined);
      }
      this.savePrefs(this.provider, next);
    } catch (error) {
      this.post({ type: "notice", text: `${PROVIDER_NAMES[this.provider]} did not switch models: ${error instanceof Error ? error.message : String(error)}` });
    }
    this.post({ type: "agentSettings", ...this.settingsView() });
  }

  private async pickEffort(effort: string): Promise<void> {
    if (effort && !(this.selectedModel()?.efforts ?? []).includes(effort)) {
      return;
    }
    if (this.running && this.adapter?.liveSettings === false) {
      this.post({ type: "agentSettings", ...this.settingsView() });
      return;
    }
    try {
      await this.adapter?.setEffort?.(effort || undefined);
      this.savePrefs(this.provider, { ...this.prefsFor(this.provider), effort: effort || undefined });
    } catch (error) {
      this.post({ type: "notice", text: `${PROVIDER_NAMES[this.provider]} did not change its effort: ${error instanceof Error ? error.message : String(error)}` });
    }
    this.post({ type: "agentSettings", ...this.settingsView() });
  }

  /** UI-only updates from the adapter: live text, usage, permission mode. */
  private onUi(adapter: AgentAdapter, update: AdapterUiUpdate): void {
    if (adapter !== this.adapter) {
      return;
    }
    if (update.kind === "delta") {
      if (!this.running || !update.text) {
        return;
      }
      if (this.live && this.live.itemId !== update.itemId) {
        this.applyAssistant(this.live.text); // a message that never got its final text
      }
      if (this.live?.itemId !== update.itemId) {
        this.live = { itemId: update.itemId, text: "" };
      }
      const text = update.text.slice(0, MAX_LIVE_CHARS - this.live.text.length);
      if (text) {
        this.live.text += text;
        this.post({ type: "delta", itemId: update.itemId, text });
      }
    } else if (update.kind === "usage") {
      this.post({ type: "usage", usage: update.usage });
    } else if (update.kind === "mode" && update.mode !== this.permissionMode) {
      this.permissionMode = update.mode || undefined;
      if (this.pickedMode !== undefined && this.provider === "codex") {
        this.pickedMode = update.mode || undefined; // Codex left plan mode (its plan was approved)
      }
      this.post(this.controlsMessage());
    } else if (update.kind === "options") {
      this.agentOptions.set(this.provider, mergeOptions(this.agentOptions.get(this.provider), update.options));
      this.post({ type: "agentSettings", ...this.settingsView() });
    } else if (update.kind === "model" && update.model !== this.activeModel) {
      this.activeModel = update.model;
      this.post({ type: "agentSettings", ...this.settingsView() });
    } else if (update.kind === "todos") {
      this.todos = update.items;
      this.post({ type: "todos", items: update.items });
    } else if (update.kind === "subagent") {
      if (!update.done) {
        this.subagentIds.add(update.id);
        if (this.running) this.turn.steps.push(`Subagent ${shorten(update.label, 120)}`);
      }
      if (this.running) this.post({ type: "subagent", id: update.id, label: update.label, ...(update.done ? { done: true } : {}) });
    } else if (update.kind === "info") {
      this.post({ type: "info", text: update.text });
      if (this.running) this.turn.steps.push(update.text);
    } else if (update.kind === "followUp") {
      void this.followUp(update.text, "queue");
    }
  }

  /** Records `text` as the turn's latest message; an earlier one becomes a progress step. */
  private applyAssistant(text: string): void {
    this.live = undefined;
    this.lastAssistantText = text;
    if (this.turn.answer) {
      this.turn.steps[this.turn.answerSlot] = shorten(this.turn.answer, 200); // it was progress, not the answer
    }
    this.turn.answer = text;
    this.turn.answerSlot = this.turn.steps.push("") - 1;
  }

  private async withAttachments(action: (port: AttachmentPort) => Promise<void>): Promise<void> {
    if (!this.attachments) {
      this.post({ type: "attachError", text: "Attachments are not available in this view." });
      return;
    }
    try {
      await action(this.attachments);
    } catch (error) {
      this.post({ type: "attachError", text: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Remembers paths the extension produced for this webview and shows them as chips. */
  private offer(paths: string[]): void {
    const items = this.remember(paths);
    if (items.length) {
      this.post({ type: "attachments", items });
    }
  }

  private remember(paths: string[]): AttachmentChip[] {
    const items: AttachmentChip[] = [];
    for (const file of paths) {
      const absolute = path.resolve(file);
      const attachment: Attachment = { path: absolute, name: path.basename(absolute), kind: attachmentKind(absolute) };
      this.offered.delete(absolute);
      this.offered.set(absolute, attachment);
      const preview = attachment.kind === "image" ? this.attachments?.preview(absolute) : undefined;
      items.push({ ...attachment, ...(preview ? { preview } : {}) });
    }
    while (this.offered.size > MAX_OFFERED) {
      this.offered.delete(this.offered.keys().next().value as string);
    }
    return items;
  }

  /** The view is gone for good: stop listening for sign-in/consent changes. */
  close(): void {
    this.setupSubscription.dispose();
    this.history?.openChats.set(this, undefined);
  }

  /** Detach from the agent. The conversation is kept and stays resumable. */
  async dispose(): Promise<void> {
    const adapter = this.adapter;
    this.adapter = undefined;
    this.openApprovals.clear();
    await adapter?.disconnect();
  }

  /** A different conversation is shown: its queue, mode and controls start fresh. */
  private resetControls(): void {
    this.queue.length = 0;
    this.stopping = false;
    this.live = undefined;
    this.permissionMode = undefined;
    this.pickedMode = undefined;
    this.activeModel = undefined;
    this.post(this.controlsMessage());
    this.postQueue();
    this.postSettings();
  }

  /** Remembers `record` as its agent's open chat in this workspace (restored when switching back, also after a reload). */
  private rememberLast(record: ChatRecord): void {
    void this.history?.setLastChat(record.provider, record.id).catch(() => undefined);
  }

  /**
   * Each agent keeps its own conversations: switching shows the new agent's last chat in this workspace (or an empty
   * one) and nothing of the other agent's conversation is sent to it. Never while a turn runs: the switch is refused
   * and the picker is set back.
   */
  private async switchProvider(provider: AgentProvider): Promise<void> {
    if (this.isBusy()) {
      this.post({ type: "provider", provider: this.provider });
      this.post({ type: "notice", text: "Stop the running turn (or wait for it to finish) before switching agents." });
      return;
    }
    if (provider === this.provider) {
      return;
    }
    // Detach from the old agent and show the new agent's empty chat right away, so nothing sent from here on can
    // reach the old agent or land under its messages; its last chat replaces the empty one once it is read.
    const switchId = ++this.switches;
    this.provider = provider;
    const disposing = this.dispose();
    this.clearView();
    await disposing;
    let restored: ChatRecord | undefined;
    try {
      restored = await this.history?.lastChat(provider);
    } catch {
      restored = undefined; // history is a convenience
    }
    if (switchId !== this.switches || this.provider !== provider || this.chat || this.isBusy()) {
      return; // another switch, New chat, an opened chat or a prompt to the new agent came first
    }
    // A chat open in another view stays there (two views must not continue one agent conversation).
    if (restored?.provider === provider && !this.history?.openChats.openElsewhere(restored.id, this)) {
      this.show(restored);
    }
  }

  /** The chat revision this view's live agent has seen (see `revisions`). */
  private seen?: { record: ChatRecord; revision: number };

  /** Increments on every switch of the shown chat; a pending agent switch only restores if nothing came after it. */
  private switches = 0;

  /** The open chat; every view's open chat is known to the shared registry. */
  private setChat(record: ChatRecord | undefined): void {
    this.chat = record;
    this.history?.openChats.set(this, record?.id);
  }

  /** Another view deleted this chat: detach from its agent and show an empty chat. */
  releaseChat(notice: string): void {
    if (this.isBusy()) {
      return; // never happens: callers refuse a chat that is running elsewhere
    }
    this.switches++; // a pending agent switch must not bring it back
    void this.dispose().catch(() => undefined);
    this.clearView();
    this.post({ type: "notice", text: notice });
  }

  /** Whether a turn (or a steer) is in flight in this view. */
  isBusy(): boolean {
    return this.running || this.steering;
  }

  /** An empty chat for the current agent: view, chips, queue, mode and controls start fresh. */
  private clearView(): void {
    this.running = false;
    this.setChat(undefined);
    this.offered.clear(); // the webview drops its chips on reset
    this.post({ type: "reset", provider: this.provider });
    this.resetControls();
  }

  private async newChat(): Promise<void> {
    this.switches++; // a pending agent switch must not replace this empty chat
    await this.dispose();
    this.clearView();
  }

  private async showHistory(includeArchived: boolean): Promise<void> {
    const provider = this.provider;
    const chats = this.history ? await this.history.list(includeArchived, provider) : [];
    this.post({ type: "history", provider, chats, includeArchived, currentId: this.chat?.id });
  }

  private async openChat(id: string): Promise<void> {
    this.switches++; // a pending agent switch must not replace the chat opened here
    const record = await this.history?.get(id);
    if (!record || this.isBusy()) {
      return;
    }
    if (this.history?.openChats.runningElsewhere(record.id, this)) {
      this.post({ type: "notice", text: RUNNING_ELSEWHERE });
      return;
    }
    await this.dispose();
    if (this.isBusy() || this.history?.openChats.runningElsewhere(record.id, this)) {
      return; // a prompt started here, or there, while the old agent was detaching
    }
    this.show(record);
    this.rememberLast(record);
  }

  /** Shows `record` (detached: its agent conversation resumes with the next prompt). */
  private show(record: ChatRecord): void {
    this.setChat(record);
    this.provider = record.provider;
    this.offered.clear(); // the webview drops its chips on load
    this.post(this.loadMessage(record));
    this.resetControls();
  }

  private loadMessage(record: ChatRecord): ChatUiMessage {
    return { type: "load", provider: record.provider, title: record.title, messages: record.messages, ...(this.isBusy() ? { running: true } : {}) };
  }

  private async ensureAdapter(): Promise<void> {
    if (this.adapter) {
      return;
    }
    // Reopened chats continue the agent's own conversation (Codex thread, Claude/Gemini session).
    const adapter = this.registry.create(this.provider, this.chat?.resume);
    this.seen = this.chat ? { record: this.chat, revision: revisions.get(this.chat) ?? 0 } : undefined;
    adapter.onEvent((event) => this.onEvent(adapter, event));
    adapter.onUi?.((update) => this.onUi(adapter, update));
    this.onAdapter(adapter);
    this.adapter = adapter;
    if (this.pickedMode && adapter.setPermissionMode) {
      await adapter.setPermissionMode(this.pickedMode); // not started yet: becomes --permission-mode
    }
    const prefs = this.prefsFor(this.provider);
    if (prefs.model) {
      await adapter.setModel?.(prefs.model); // not started yet: becomes --model / the next turn's model
    }
    if (prefs.effort && (this.selectedModel()?.efforts ?? [prefs.effort]).includes(prefs.effort)) {
      await adapter.setEffort?.(prefs.effort);
    }
    this.post(this.controlsMessage());
    await adapter.connect();
  }

  private onEvent(adapter: AgentAdapter, event: AgentEvent): void {
    if (adapter !== this.adapter) {
      return; // events from a chat that was switched away from
    }
    const message = toChatMessage(event);
    if (!message) {
      return;
    }
    if (message.type === "assistant") {
      if (message.text === this.lastAssistantText) {
        this.live = undefined;
        return; // Claude repeats the final answer in its `result` event
      }
      this.applyAssistant(message.text);
    } else if (message.type === "activity") {
      const tool = asRecord(event.payload.tool);
      if (!message.parent && this.subagentIds.has(String(tool.tool_use_id ?? ""))) {
        return; // the subagent's group already shows that it finished
      }
      if (!message.parent) {
        this.turn.steps.push(message.label); // a subagent's own steps stay in its group
      }
    } else if (message.type === "approval") {
      this.openApprovals.set(message.prompt.requestId, message.prompt.kind === "mcpUrl" ? message.prompt.url : undefined);
    } else if (message.type === "approvalResolved") {
      this.openApprovals.delete(message.requestId);
      this.turn.steps.push(approvalStepText(event.payload));
    } else if (message.type === "error") {
      this.turn.errors.push(message.text);
    }
    const steerOnly = event.payload.interrupt_reason === "steer" || (this.queue[0]?.steer && !this.stopping);
    if (message.type === "turnDone" && event.payload.interrupted === true && !steerOnly) {
      this.turn.steps.push("(stopped)"); // a steer's interrupt is not a stop
      this.post({ type: "stopped" });
    }
    if (message.type === "turnDone" || (message.type === "error" && isFatal(event))) {
      const stopped = this.stopping;
      this.finish(message);
      if (stopped || message.type === "error") {
        this.restoreQueue(); // Stop halts everything (also what was queued while stopping); so does a fatal error
      } else {
        this.drainQueue();
      }
      return;
    }
    this.post(message);
  }

  private finish(message: ChatUiMessage): void {
    this.post(message);
    if (message.type !== "turnDone") {
      this.post({ type: "turnDone" });
    }
    this.running = false;
    this.stopping = false;
    if (message.type === "error" && !this.turn.errors.includes(message.text)) {
      this.turn.errors.push(message.text);
    }
    if (this.live) {
      this.applyAssistant(this.live.text); // stopped mid-message: the partial answer stays
    }
    this.commitTurn();
  }

  /** Saves the collected turn (answer with its steps, errors) to the chat history and starts a fresh one. */
  private commitTurn(): void {
    if (this.chat) {
      const at = new Date().toISOString();
      if (this.todos?.length) {
        const done = this.todos.filter((todo) => todo.status === "completed").length;
        this.turn.steps.push(`Tasks: ${done} of ${this.todos.length} done`);
      }
      if (this.turn.answer) {
        const steps = this.turn.steps.filter((_, i) => i !== this.turn.answerSlot);
        this.chat.messages.push({ role: "assistant", text: this.turn.answer, steps, at });
      }
      for (const text of this.turn.errors) {
        this.chat.messages.push({ role: "error", text, at });
      }
      this.chat.resume = this.adapter?.resumeState() ?? this.chat.resume;
      this.seen = { record: this.chat, revision: bumpRevision(this.chat) };
      void this.persist();
    }
    this.beginTurn();
  }

  private async persist(): Promise<void> {
    if (this.chat && this.history) {
      try {
        await this.history.save(this.chat);
      } catch {
        // History is a convenience; capture and scoring never depend on it.
      }
    }
  }
}

/** The chat webview shell; behaviour lives in media/chat.js, styling in media/chat.css. */
export function chatHtml(cspSource: string, script: string, style: string): string {
  const nonce = randomBytes(16).toString("base64");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource}; img-src ${cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="${style}">
</head>
<body>
  <header>
    <select id="provider" aria-label="Agent">
      <option value="codex">Codex</option>
      <option value="claude">Claude Code</option>
      <option value="gemini">Gemini CLI</option>
    </select>
    <button id="historyBtn" class="ghost" title="Earlier chats in this project">History</button>
    <button id="newChat" class="ghost" title="Start a new conversation">New chat</button>
  </header>
  <section id="historyPanel" hidden>
    <div class="history-head"><b id="historyHeading">Chats in this project</b><button id="closeHistory" class="ghost">Close</button></div>
    <label class="muted"><input type="checkbox" id="showArchived"> Show archived (untouched for 90+ days)</label>
    <div id="historyList"></div>
  </section>
  <div id="setup" hidden>
    <div id="setupText"></div>
    <button id="setupAction" type="button"></button>
  </div>
  <div id="chatTitle" class="muted" hidden></div>
  <main id="messages" aria-live="polite"></main>
  <footer>
    <div id="status" hidden>
      <span class="spinner"></span>
      <button type="button" class="icon" id="stopBtn" title="Stop (Esc)" aria-label="Stop" hidden>
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor"/></svg>
      </button>
      <span id="statusText">Working…</span>
    </div>
    <div id="todos" class="todos" aria-label="Agent task list" hidden></div>
    <form id="composer">
      <div id="queue" class="chips" aria-label="Queued messages" hidden></div>
      <div id="attachments" class="chips" aria-label="Attached files" hidden></div>
      <div class="prompt-wrap">
        <div id="slashMenu" class="slash-menu" role="listbox" aria-label="Slash commands" hidden></div>
        <textarea id="prompt" rows="3" placeholder="Ask the agent… (Enter to send, Shift+Enter for a new line, / for commands)" aria-autocomplete="list" aria-controls="slashMenu"></textarea>
      </div>
      <div id="agentControls" class="agent-controls">
        <select id="permissionMode" aria-label="Mode" title="How the agent asks for permission" hidden></select>
        <select id="model" aria-label="Model" hidden></select>
        <select id="effort" aria-label="Effort" hidden></select>
      </div>
      <div class="composer-bar">
        <div class="tools" id="tools" hidden>
          <button type="button" class="icon" id="openDashboard" title="Open your PromptyQ dashboard" aria-label="Dashboard">
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M2 14h12v1H2zM3 8h2v5H3zM7 4h2v9H7zM11 6h2v7h-2z"/></svg>
          </button>
          <button type="button" class="icon" id="openAdmin" title="Open the admin page" aria-label="Admin">
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" d="M8 1.5l5.5 2.2v3.8c0 3.3-2.3 5.9-5.5 7-3.2-1.1-5.5-3.7-5.5-7V3.7z"/><path fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" d="M5.6 8.1l1.7 1.7 3.2-3.4"/></svg>
          </button>
          <button type="button" class="icon" id="openSettings" title="Account settings" aria-label="Settings">
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="2.3" fill="none" stroke="currentColor" stroke-width="1.3"/><path fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4"/></svg>
          </button>
          <span id="account" class="account" hidden>
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="5.5" r="2.8" fill="none" stroke="currentColor" stroke-width="1.3"/><path fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" d="M2.8 14c.6-2.6 2.7-4.2 5.2-4.2s4.6 1.6 5.2 4.2"/></svg>
            <span id="accountName"></span>
          </span>
          <button type="button" class="icon" id="signOutBtn" title="Sign out of PromptyQ" aria-label="Sign out">
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" d="M9.5 2.5h-6v11h6M7 8h7.5M12 5.5L14.5 8 12 10.5"/></svg>
          </button>
        </div>
        <div class="actions">
          <span id="usage" class="usage muted" hidden></span>
          <button type="button" class="icon" id="attach" title="Attach files or images (you can also paste images, or hold Shift and drop files here)" aria-label="Attach files">
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" d="M13.2 7.6l-5.3 5.3a3.2 3.2 0 0 1-4.5-4.5l5.6-5.6a2.1 2.1 0 0 1 3 3L6.4 11.4a1 1 0 0 1-1.5-1.5l5-5"/></svg>
          </button>
          <button id="send" type="submit">Send</button>
        </div>
      </div>
    </form>
    <div id="recording" class="muted"></div>
  </footer>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}
