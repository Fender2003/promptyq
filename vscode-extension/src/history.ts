import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { AgentProvider, ResumeState } from "./agents";

/** What the developer saw in a chat, so it can be reopened and continued later (like Codex's history). */
export interface ChatMessage {
  role: "user" | "assistant" | "error";
  text: string;
  /** Collapsed progress shown above an answer: earlier agent messages and actions ("Ran npm test"). */
  steps?: string[];
  /** Files attached to a user message (names only, shown as read-only chips when the chat is reopened). */
  attachments?: Array<{ name: string; kind: "image" | "file" }>;
  at: string;
}

export interface ChatRecord {
  id: string;
  provider: AgentProvider;
  title: string;
  createdAt: string;
  updatedAt: string;
  resume?: ResumeState;
  messages: ChatMessage[];
}

export interface ChatSummary {
  id: string;
  provider: AgentProvider;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  archived: boolean;
}

export const ARCHIVE_AFTER_DAYS = 90;
const MAX_CHATS = 500;
const MAX_MESSAGES = 2000;

/** The last chat the developer had open per agent, so switching agents brings back that agent's own conversation. */
export type LastChats = Partial<Record<AgentProvider, string>>;

interface HistoryState {
  chats: ChatRecord[];
  last: LastChats;
}

/** A view (ChatSession) that may have a chat open. */
export interface ChatHolder {
  isBusy(): boolean;
  /** Another view deleted this holder's chat: drop it. */
  releaseChat?(notice: string): void;
}

/**
 * Which chat each view (sidebar, editor tabs) has open, shared by all views of one workspace. A chat open in one view
 * is not restored into another by an agent switch, and one running in a view can't be opened or continued elsewhere,
 * so two views never run the same agent conversation at once or write into the same record concurrently.
 */
export class OpenChats {
  private readonly open = new Map<ChatHolder, string>();

  set(holder: ChatHolder, id: string | undefined): void {
    if (id) {
      this.open.set(holder, id);
    } else {
      this.open.delete(holder);
    }
  }

  /** Whether a view other than `holder` has chat `id` open. */
  openElsewhere(id: string, holder: ChatHolder): boolean {
    return [...this.open].some(([other, open]) => other !== holder && open === id);
  }

  /**
   * Every other (idle) view holding chat `id` drops it, with `notice` (the chat was deleted), so none of them can save
   * it back. Callers refuse first when the chat is running elsewhere.
   */
  releaseElsewhere(id: string, holder: ChatHolder, notice: string): void {
    for (const [other, open] of [...this.open]) {
      if (other !== holder && open === id) {
        this.open.delete(other);
        other.releaseChat?.(notice);
      }
    }
  }

  /** Whether a view other than `holder` has chat `id` open with a turn running. */
  runningElsewhere(id: string, holder: ChatHolder): boolean {
    return [...this.open].some(([other, open]) => other !== holder && open === id && other.isBusy());
  }
}

/**
 * One JSON file per workspace in the extension's global storage. The backend keeps the full record of
 * every event for scoring; this file only holds what the chat view needs to render and resume.
 */
export class ChatHistoryStore {
  /** Chats open in this workspace's views (not persisted). */
  readonly openChats = new OpenChats();
  private cache?: HistoryState;
  /** The one in-flight (or finished) read of the file; every caller shares it, so a stale read can never replace the cache. */
  private loading?: Promise<void>;
  /** Mutations (cache update + file write) run strictly one after another. */
  private queue: Promise<void> = Promise.resolve();
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly file: string, private readonly now: () => Date = () => new Date()) {}

  static forWorkspace(storageDir: string, workspaceKey: string): ChatHistoryStore {
    return new ChatHistoryStore(path.join(storageDir, "chats", `${workspaceKey}.json`));
  }

  create(provider: AgentProvider, firstPrompt: string): ChatRecord {
    const at = this.now().toISOString();
    const title = firstPrompt.replace(/\s+/g, " ").trim().slice(0, 80) || "New chat";
    return { id: randomUUID(), provider, title, createdAt: at, updatedAt: at, messages: [] };
  }

  /** Chats newest first; with `provider`, only that agent's chats (each agent has its own history). */
  async list(includeArchived = false, provider?: AgentProvider): Promise<ChatSummary[]> {
    return (await this.load()).chats
      .filter((c) => !provider || c.provider === provider)
      .map((c) => ({ id: c.id, provider: c.provider, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt,
        messageCount: c.messages.length, archived: this.isArchived(c) }))
      .filter((c) => includeArchived || !c.archived)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async get(id: string): Promise<ChatRecord | undefined> {
    return (await this.load()).chats.find((c) => c.id === id);
  }

  /** The chat last open for `provider`, if it still exists, belongs to that agent and isn't archived. */
  async lastChat(provider: AgentProvider): Promise<ChatRecord | undefined> {
    await this.queue; // see every remembered chat and removal made so far
    const state = await this.load();
    const id = state.last[provider];
    const record = id ? state.chats.find((c) => c.id === id && c.provider === provider) : undefined;
    return record && !this.isArchived(record) ? record : undefined;
  }

  /** Remembers the chat open for `provider` (undefined: an empty new chat). */
  async setLastChat(provider: AgentProvider, id: string | undefined): Promise<void> {
    await this.mutate((state) => {
      if (state.last[provider] === id) {
        return undefined; // unchanged: no write
      }
      const last = { ...state.last };
      if (id) {
        last[provider] = id;
      } else {
        delete last[provider];
      }
      return { chats: state.chats, last };
    });
  }

  async save(record: ChatRecord): Promise<void> {
    record.updatedAt = this.now().toISOString();
    if (record.messages.length > MAX_MESSAGES) {
      record.messages = record.messages.slice(-MAX_MESSAGES);
    }
    await this.mutate((state) => {
      const chats = state.chats.filter((c) => c.id !== record.id);
      chats.push(record);
      chats.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return { chats: chats.slice(0, MAX_CHATS), last: state.last };
    });
  }

  async remove(id: string): Promise<void> {
    await this.mutate((state) => ({
      chats: state.chats.filter((c) => c.id !== id),
      last: Object.fromEntries(Object.entries(state.last).filter(([, last]) => last !== id)) as LastChats
    }));
  }

  private isArchived(chat: ChatRecord): boolean {
    return Date.parse(chat.updatedAt) < this.now().getTime() - ARCHIVE_AFTER_DAYS * 86_400_000;
  }

  /** The loaded state. Reads the file at most once per store; concurrent first calls share that read. */
  private async load(): Promise<HistoryState> {
    this.loading ??= this.readFile().then((state) => {
      this.cache = state;
    });
    await this.loading;
    return this.cache ?? { chats: [], last: {} };
  }

  private async readFile(): Promise<HistoryState> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, "utf8")) as { chats?: ChatRecord[]; last?: unknown };
      const last: LastChats = {};
      if (typeof parsed.last === "object" && parsed.last !== null) {
        for (const [provider, id] of Object.entries(parsed.last)) {
          if (typeof id === "string") {
            last[provider as AgentProvider] = id;
          }
        }
      }
      return { chats: Array.isArray(parsed.chats) ? parsed.chats : [], last };
    } catch {
      return { chats: [], last: {} };
    }
  }

  /**
   * Applies one change to the loaded state and writes it, after every earlier change has been applied and written.
   * The cache update is synchronous inside the queue step, so changes can never interleave or be lost.
   * A change that returns undefined leaves the state (and the file) as it is.
   */
  private mutate(change: (state: HistoryState) => HistoryState | undefined): Promise<void> {
    const step = this.queue.then(async () => {
      const next = change(await this.load());
      if (next) {
        this.cache = next;
        await this.persist();
      }
    });
    this.queue = step.catch(() => undefined);
    return step;
  }

  /** Writes are serialised and atomic (temp file + rename) so a crash never leaves a half-written history. */
  private persist(): Promise<void> {
    const data = JSON.stringify({ version: 1, chats: this.cache?.chats ?? [], last: this.cache?.last ?? {} });
    this.writing = this.writing.catch(() => undefined).then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, data, "utf8");
      await fs.rename(tmp, this.file);
    });
    return this.writing;
  }
}
