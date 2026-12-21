import { promises as fs, mkdirSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import type { PendingBufferedEvent, SessionEvent } from "./types";

/** Oldest events are dropped beyond this, so an offline machine can't fill the disk. */
const MAX_BUFFERED_EVENTS = 50_000;
/** The size cap is checked every this many appends (a cheap incremental read), not on a random 1% of them. */
const CAP_CHECK_EVERY = 1_000;
/** Uploaded events are compacted out of the file once at least this many are done and they are >= half the file. */
const COMPACT_MIN_DONE = 2_000;

interface Entry {
  start: number; // byte offset of the JSON line in the buffer file
  end: number; // exclusive, without the newline
}

const NEWLINE = 0x0a;
/** A `.lock` file older than this (by mtime) is treated as left behind by a crashed window and removed. */
const LOCK_STALE_MS = 30_000;
/** Ids that can't be written to the line-based `.done` file verbatim are stored JSON-encoded. */
const UNSAFE_DONE_ID = /[\r\n]|^\s|\s$|^"/;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function encodeDoneId(id: string): string {
  return UNSAFE_DONE_ID.test(id) ? JSON.stringify(id) : id;
}

function decodeDoneId(line: string): string | null {
  if (line.startsWith('"')) {
    try {
      const id: unknown = JSON.parse(line);
      return typeof id === "string" ? id : null;
    } catch {
      return null; // torn record
    }
  }
  const id = line.trim();
  return id || null;
}

/**
 * Local upload buffer: one JSON event per line in a file only the user can read (0600).
 * Plain files instead of SQLite keep the extension free of native modules, so one package works on every OS.
 * All operations run through one promise chain, so appends and rewrites never interleave.
 *
 * Cost per operation is independent of the buffer size (engine step 6):
 * - an in-memory index (event id -> byte range, in file order) is built once and then extended by reading only the
 *   bytes appended since (also picks up appends by other editor windows sharing the file);
 * - `fetchBatch` reads just the batch's lines; `deleteByIds` appends the uploaded ids to a sidecar `.done` file
 *   instead of rewriting the buffer, and the buffer is compacted only when the done part is large;
 * - the size cap is enforced on a counter, not by re-reading the whole file on a random append;
 * - writes (appends, `.done` records, compaction) hold a cross-process `<buffer>.lock`, so a compaction in one window
 *   can't drop an event or `.done` record another window writes meanwhile. Reads don't lock: they detect a replaced
 *   file and re-index.
 * Only ids and offsets stay in memory, never event payloads.
 */
export class FileEventBuffer {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly donePath: string;
  private readonly lockPath: string;
  private index = new Map<string, Entry>();
  private done = new Set<string>();
  private offset = 0;
  private doneOffset = 0;
  private fileId = "";
  private appendsSinceCheck = 0;

  constructor(private readonly filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    this.donePath = `${filePath}.done`;
    this.lockPath = `${filePath}.lock`;
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task, task);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private reset(): void {
    this.index = new Map();
    this.done = new Set();
    this.offset = 0;
    this.doneOffset = 0;
    this.fileId = "";
  }

  /** Bytes [from, size) of a file, or null if it doesn't exist. */
  private static async readFrom(path: string, from: number): Promise<{ data: Buffer; size: number; id: string } | null> {
    let handle: FileHandle;
    try {
      handle = await fs.open(path, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      const stat = await handle.stat();
      const id = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
      const length = Math.max(0, stat.size - from);
      const data = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const { bytesRead } = await handle.read(data, read, length - read, from + read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      return { data: data.subarray(0, read), size: stat.size, id };
    } finally {
      await handle.close();
    }
  }

  /** Complete lines of `data` (which starts at byte `base`); returns the bytes consumed (up to the last newline). */
  private static lines(data: Buffer, base: number, visit: (line: string, start: number, end: number) => void): number {
    const last = data.lastIndexOf(NEWLINE);
    if (last < 0) return 0; // a line still being written (or torn): wait for its newline
    let start = 0;
    while (start <= last) {
      const nl = data.indexOf(NEWLINE, start);
      if (nl > start) visit(data.toString("utf8", start, nl), base + start, base + nl);
      start = nl + 1;
    }
    return last + 1;
  }

  /** Bring the index up to date with the files (only new bytes are read unless the file was replaced). */
  private async sync(): Promise<void> {
    let main = await FileEventBuffer.readFrom(this.filePath, this.offset);
    if (main && (main.id !== this.fileId || main.size < this.offset)) {
      // Replaced (compacted, possibly by another window) or truncated: index it again from the start.
      const id = main.id;
      this.reset();
      this.fileId = id;
      main = await FileEventBuffer.readFrom(this.filePath, 0);
    }
    if (!main) {
      this.reset();
    } else {
      this.fileId = main.id;
      // Done ids first, so lines uploaded in the meantime aren't indexed.
      await this.syncDone();
      this.offset += FileEventBuffer.lines(main.data, this.offset, (line, start, end) => {
        let id: unknown;
        try {
          id = (JSON.parse(line) as SessionEvent).id;
        } catch {
          return; // a line cut short by a crash mid-write is skipped rather than blocking every later upload
        }
        if (typeof id !== "string" || this.index.has(id) || this.done.has(id)) return;
        this.index.set(id, { start, end });
      });
    }
    await this.syncDone();
  }

  private async syncDone(): Promise<void> {
    let done = await FileEventBuffer.readFrom(this.donePath, this.doneOffset);
    if (done && done.size < this.doneOffset) {
      this.doneOffset = 0;
      done = await FileEventBuffer.readFrom(this.donePath, 0);
    }
    if (!done) {
      this.doneOffset = 0;
      return;
    }
    this.doneOffset += FileEventBuffer.lines(done.data, this.doneOffset, (line) => {
      const id = decodeDoneId(line);
      if (!id) return;
      this.done.add(id);
      this.index.delete(id);
    });
  }

  /** The events at these index entries, read straight from their byte ranges. */
  private async readEntries(entries: Array<[string, Entry]>): Promise<SessionEvent[] | null> {
    if (entries.length === 0) return [];
    const handle = await fs.open(this.filePath, "r");
    try {
      const out: SessionEvent[] = [];
      const first = entries[0][1].start;
      const last = entries[entries.length - 1][1].end;
      const payload = entries.reduce((sum, [, e]) => sum + e.end - e.start, 0);
      const contiguous = last - first <= 2 * payload + 64 * 1024;
      const span = contiguous ? Buffer.alloc(last - first) : null;
      if (span) await handle.read(span, 0, span.length, first);
      for (const [id, entry] of entries) {
        let bytes: Buffer;
        if (span) {
          bytes = span.subarray(entry.start - first, entry.end - first);
        } else {
          bytes = Buffer.alloc(entry.end - entry.start);
          await handle.read(bytes, 0, bytes.length, entry.start);
        }
        try {
          const event = JSON.parse(bytes.toString("utf8")) as SessionEvent;
          if (event.id !== id) return null;
          out.push(event);
        } catch {
          return null; // the file changed under us: caller re-indexes
        }
      }
      return out;
    } finally {
      await handle.close();
    }
  }

  private async appendDone(ids: string[]): Promise<void> {
    // The leading newline keeps a record intact even if the previous write was torn by a crash.
    await fs.appendFile(this.donePath, "\n" + ids.map(encodeDoneId).join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
    for (const id of ids) {
      this.done.add(id);
      this.index.delete(id);
    }
  }

  /**
   * Run `task` holding the cross-process `<buffer>.lock` (created with O_EXCL), so a compaction in one editor window
   * never races an append or `.done` write in another. Waiters retry with backoff; a lock older than LOCK_STALE_MS
   * (a crashed window) is removed.
   */
  private async withLock<T>(task: () => Promise<T>): Promise<T> {
    let delay = 2;
    for (;;) {
      try {
        const handle = await fs.open(this.lockPath, "wx", 0o600);
        await handle.close();
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      try {
        const stat = await fs.stat(this.lockPath);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          await fs.unlink(this.lockPath).catch(() => undefined);
          continue;
        }
      } catch {
        continue; // released between our open and stat
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 50);
    }
    try {
      return await task();
    } finally {
      await fs.unlink(this.lockPath).catch(() => undefined);
    }
  }

  /**
   * Rewrite the buffer with only the live events and clear the done file (rare: see COMPACT_MIN_DONE).
   * Must run under `withLock`. As a second line of defence (e.g. a window running an older version that doesn't
   * take the lock), anything appended to the old file after the snapshot is copied into the new one after the rename.
   */
  private async compact(): Promise<void> {
    await this.sync();
    const tmp = `${this.filePath}.tmp`;
    let old: FileHandle | null = null;
    try {
      old = await fs.open(this.filePath, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
      const snapshot = this.offset;
      if (this.index.size === 0) {
        await fs.writeFile(tmp, "", { encoding: "utf8", mode: 0o600 });
      } else {
        const events = await this.readEntries([...this.index.entries()]);
        if (events === null) {
          this.reset();
          return;
        }
        await fs.writeFile(tmp, events.map((e) => JSON.stringify(e) + "\n").join(""), { encoding: "utf8", mode: 0o600 });
      }
      await fs.rename(tmp, this.filePath);
      if (old) await this.copyTail(old, snapshot);
      await fs.writeFile(this.donePath, "", { encoding: "utf8", mode: 0o600 });
    } finally {
      await old?.close();
    }
    this.reset();
    await this.sync();
  }

  /** Re-append complete, not-done lines written to the replaced file beyond `from` to the current buffer file. */
  private async copyTail(old: FileHandle, from: number): Promise<void> {
    const { size } = await old.stat();
    if (size <= from) return;
    const data = Buffer.alloc(size - from);
    let read = 0;
    while (read < data.length) {
      const { bytesRead } = await old.read(data, read, data.length - read, from + read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    const kept: string[] = [];
    FileEventBuffer.lines(data.subarray(0, read), from, (line) => {
      try {
        const id = (JSON.parse(line) as SessionEvent).id;
        if (typeof id === "string" && !this.done.has(id)) kept.push(line);
      } catch {
        // torn/corrupt line: skipped, as in sync()
      }
    });
    if (kept.length) {
      await fs.appendFile(this.filePath, "\n" + kept.join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
    }
  }

  private async maybeCompact(): Promise<void> {
    if (this.done.size >= COMPACT_MIN_DONE && this.done.size >= this.index.size) await this.compact();
  }

  enqueue(event: SessionEvent): Promise<void> {
    return this.serial(() => this.withLock(async () => {
      // The leading newline keeps a record intact even if the previous write was torn by a crash.
      await fs.appendFile(this.filePath, "\n" + JSON.stringify(event) + "\n", { encoding: "utf8", mode: 0o600 });
      this.appendsSinceCheck += 1;
      if (this.appendsSinceCheck >= CAP_CHECK_EVERY) {
        this.appendsSinceCheck = 0;
        await this.sync();
        if (this.index.size > MAX_BUFFERED_EVENTS) {
          const oldest = [...this.index.keys()].slice(0, this.index.size - MAX_BUFFERED_EVENTS);
          await this.appendDone(oldest);
          await this.compact();
        }
      }
    }));
  }

  fetchBatch(limit: number): Promise<PendingBufferedEvent[]> {
    return this.serial(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        await this.sync();
        const entries: Array<[string, Entry]> = [];
        for (const item of this.index) {
          if (entries.length >= limit) break;
          entries.push(item);
        }
        const events = await this.readEntries(entries);
        if (events !== null) return events.map((event) => ({ id: event.id, payload: event }));
        this.reset();
      }
      return [];
    });
  }

  deleteByIds(ids: string[]): Promise<void> {
    if (ids.length === 0) return Promise.resolve();
    return this.serial(() => this.withLock(async () => {
      await this.sync();
      await this.appendDone([...new Set(ids)]);
      await this.maybeCompact();
    }));
  }

  count(): Promise<number> {
    return this.serial(async () => {
      await this.sync();
      return this.index.size;
    });
  }
}
