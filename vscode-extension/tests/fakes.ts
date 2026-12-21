import { PassThrough } from "node:stream";

export type RpcMessage = Record<string, unknown>;
export type RpcResponder = (params: RpcMessage) => { result?: unknown; error?: unknown } | undefined;

/**
 * A fake `codex app-server` child: it records every client→server message on `sent` and, while
 * `autoAnswer` is on, replies to requests through `responders` ({ result } for a reply, { error }
 * for an error reply, undefined for silence). Notifications and server→client requests are pushed
 * with `send()`; `finish`/`fail` fire the process listeners.
 */
export class AppServerProcess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly sent: RpcMessage[] = [];
  readonly responders = new Map<string, RpcResponder>();
  autoAnswer = true;
  private readonly listeners = new Map<string, (...args: unknown[]) => void>();

  constructor(threadId = "thread-1", model = "gpt-test") {
    this.responders.set("initialize", () => ({ result: { userAgent: "codex/fake" } }));
    this.responders.set("thread/start", () => ({ result: { thread: { id: threadId }, model } }));
    this.responders.set("thread/resume", (params) => ({ result: { thread: { id: params.threadId }, model } }));
    this.responders.set("turn/start", () => ({ result: { turn: { id: "turn-1" } } }));
  }

  readonly stdin = {
    write: (data: string): boolean => {
      for (const line of data.split("\n")) {
        if (!line.trim()) continue;
        const message = JSON.parse(line) as RpcMessage;
        this.sent.push(message);
        this.answer(message);
      }
      return true;
    },
    end: () => undefined
  };

  once(event: string, listener: (...args: unknown[]) => void): this {
    this.listeners.set(event, listener);
    return this;
  }

  kill(): void {}

  /** Push one outbound line (notification, server request or response) to the adapter. */
  send(message: RpcMessage): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  finish(code: number | null): void {
    this.listeners.get("close")?.(code);
  }

  fail(error: unknown): void {
    this.listeners.get("error")?.(error);
  }

  calls(method: string): RpcMessage[] {
    return this.sent.filter((message) => message.method === method);
  }

  private answer(message: RpcMessage): void {
    if (!this.autoAnswer || typeof message.method !== "string" || message.id === undefined || message.id === null) {
      return;
    }
    const responder = this.responders.get(message.method);
    const reply = responder ? responder((message.params as RpcMessage) ?? {}) : { result: {} };
    if (reply === undefined) {
      return;
    }
    if (reply.error !== undefined) {
      this.send({ id: message.id, error: reply.error });
    } else {
      this.send({ id: message.id, result: "result" in reply ? reply.result : {} });
    }
  }
}

/** Spawn stub that records calls and hands out AppServerProcess fakes. */
export function appSpawn() {
  const calls: Array<{ command: string; args: string[]; cwd?: string }> = [];
  const procs: AppServerProcess[] = [];
  const spawn = (command: string, args: string[], options: { cwd?: string }) => {
    calls.push({ command, args, cwd: options?.cwd });
    const proc = new AppServerProcess();
    procs.push(proc);
    return proc;
  };
  return { calls, procs, spawn };
}

export const flush = () => new Promise((resolve) => setTimeout(resolve, 20));
