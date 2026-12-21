import type { PendingBufferedEvent } from "./types";

export interface EventBufferPort {
  fetchBatch(limit: number): Promise<PendingBufferedEvent[]>;
  deleteByIds(ids: string[]): Promise<void>;
}

export interface UploadOptions {
  endpoint: string;
  accessToken?: string;
  maxBatchSize?: number;
  maxRetries?: number;
  backoffBaseMs?: number;
  fetchImpl?: typeof fetch;
}

/** HTTPS, or plain HTTP only to this machine, so tokens, prompts and code never cross a network unencrypted. */
export function isSafeEndpoint(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || (parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname));
  } catch {
    return false;
  }
}

class PermanentUploadError extends Error {}

/**
 * "split": the server refused the batch as sent. `droppable` says whether a single event that gets this answer may be
 * dropped: always for 413, and for 400/422 only when the body is PromptyQ/FastAPI JSON (`{"detail": ...}`), so a
 * proxy or WAF answering every request with a blanket 400 never makes us throw events away.
 */
type UploadOutcome = { kind: "ok"; rejected: number } | { kind: "split"; status: number; droppable: boolean };

/** Statuses where splitting the batch can help: 413 = too large; 400/422 = an older server failing the whole batch for one bad event. */
const SPLIT_STATUSES = [400, 413, 422];
/** At most this many single events are dropped per flush; after that the rest stays queued for a later flush. */
export const MAX_DROPS_PER_FLUSH = 20;

export interface FlushOptions {
  /** Override the retry count for this flush (0 on deactivate: one attempt, no backoff). */
  maxRetries?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class BatchUploader {
  private readonly maxBatchSize: number;
  private readonly maxRetries: number;
  private readonly backoffBaseMs: number;
  private readonly fetchImpl: typeof fetch;
  private retriesThisFlush: number;
  private dropsThisFlush = 0;
  /** Events the server rejected as invalid (permanently; they are removed from the queue). */
  rejectedCount = 0;
  /** Single events the server still refused as too large / invalid after splitting (removed from the queue). */
  droppedCount = 0;

  constructor(
    private readonly buffer: EventBufferPort,
    private readonly options: UploadOptions
  ) {
    this.maxBatchSize = options.maxBatchSize ?? 200;
    this.maxRetries = options.maxRetries ?? 5;
    this.backoffBaseMs = options.backoffBaseMs ?? 500;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.retriesThisFlush = this.maxRetries;
  }

  async flushOnce(options: FlushOptions = {}): Promise<number> {
    this.beginFlush(options);
    return this.flushBatch();
  }

  async flushAll(options: FlushOptions = {}): Promise<number> {
    this.beginFlush(options);
    let total = 0;
    while (true) {
      const sent = await this.flushBatch();
      total += sent;
      if (sent === 0) {
        return total;
      }
    }
  }

  private beginFlush(options: FlushOptions): void {
    this.retriesThisFlush = options.maxRetries ?? this.maxRetries;
    this.dropsThisFlush = 0;
  }

  private async flushBatch(): Promise<number> {
    if (!this.options.endpoint) {
      throw new Error("No PromptyQ server configured. Run ‘PromptyQ: Sign In’.");
    }
    if (!isSafeEndpoint(this.options.endpoint)) {
      throw new Error("Refusing to upload over plain HTTP to a remote server. Use an https:// server URL.");
    }
    const rows = await this.buffer.fetchBatch(this.maxBatchSize);
    if (rows.length === 0) {
      return 0;
    }
    await this.uploadRows(rows);
    return rows.length;
  }

  /** Uploads rows and removes them from the buffer once the server has answered for them. */
  private async uploadRows(rows: PendingBufferedEvent[]): Promise<void> {
    const outcome = await this.uploadWithRetry(rows);
    if (outcome.kind === "split") {
      if (rows.length === 1) {
        if (!outcome.droppable) {
          // Not an answer from PromptyQ (e.g. a proxy): keep everything and try again on the next flush.
          throw new Error(`Upload failed with HTTP ${outcome.status}; events kept for a later upload`);
        }
        if (this.dropsThisFlush >= MAX_DROPS_PER_FLUSH) {
          throw new Error(`Upload failed with HTTP ${outcome.status}; too many unusable events in one upload, the rest are kept`);
        }
        // One event the server will never accept (too large or invalid): drop it so it cannot block the queue.
        this.dropsThisFlush += 1;
        this.droppedCount += 1;
        await this.buffer.deleteByIds([rows[0].id]);
        return;
      }
      const mid = Math.ceil(rows.length / 2);
      await this.uploadRows(rows.slice(0, mid));
      await this.uploadRows(rows.slice(mid));
      return;
    }
    // 200: valid events are stored; rejected ones are permanently invalid, so the whole batch leaves the queue.
    this.rejectedCount += outcome.rejected;
    await this.buffer.deleteByIds(rows.map((r) => r.id));
  }

  private async uploadWithRetry(rows: PendingBufferedEvent[]): Promise<UploadOutcome> {
    const body = JSON.stringify(rows.map((row) => row.payload));
    let attempt = 0;
    // Never delete events on failure; the caller only deletes after this returns.
    while (true) {
      try {
        const response = await this.fetchImpl(this.options.endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(this.options.accessToken ? { Authorization: `Bearer ${this.options.accessToken}` } : {})
          },
          body
        });
        if (response.ok) {
          const json = await jsonBody(response);
          const rejected = (json as { rejected?: unknown } | null)?.rejected;
          return { kind: "ok", rejected: Array.isArray(rejected) ? rejected.length : 0 };
        }
        if (SPLIT_STATUSES.includes(response.status)) {
          const droppable = response.status === 413 || hasDetail(await jsonBody(response));
          return { kind: "split", status: response.status, droppable };
        }
        const message = `Upload failed with HTTP ${response.status}`;
        // Auth failures won't fix themselves by retrying; keep the events for after the next sign-in.
        throw [401, 403].includes(response.status) ? new PermanentUploadError(message) : new Error(message);
      } catch (error) {
        if (attempt >= this.retriesThisFlush || error instanceof PermanentUploadError) {
          throw error;
        }
        const waitMs = this.backoffBaseMs * 2 ** attempt;
        await sleep(waitMs);
        attempt += 1;
      }
    }
  }
}

async function jsonBody(response: Response): Promise<unknown> {
  if (typeof response.json !== "function") {
    return null;
  }
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function hasDetail(body: unknown): boolean {
  return typeof body === "object" && body !== null && !Array.isArray(body) && "detail" in body;
}
