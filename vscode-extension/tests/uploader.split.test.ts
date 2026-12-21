import { describe, expect, it, vi } from "vitest";
import { BatchUploader, MAX_DROPS_PER_FLUSH } from "../src/uploader";
import type { PendingBufferedEvent, SessionEvent } from "../src/types";

class FakeBuffer {
  rows: PendingBufferedEvent[];
  deletes: string[][] = [];

  constructor(ids: string[]) {
    this.rows = ids.map((id) => ({ id, payload: event(id) }));
  }

  async fetchBatch(limit: number): Promise<PendingBufferedEvent[]> {
    return this.rows.slice(0, limit);
  }

  async deleteByIds(ids: string[]): Promise<void> {
    this.deletes.push(ids);
    this.rows = this.rows.filter((r) => !ids.includes(r.id));
  }
}

function event(id: string): SessionEvent {
  return { id, session_id: "s1", user_id: "u1", turn_index: 1, event_type: "prompt_submitted", timestamp: "2026-01-01T00:00:00Z", payload: { text: id } };
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1));
const ok = (rejected: unknown[] = []) => ({ ok: true, status: 200, json: async () => ({ received: 0, stored: 0, rejected }) });

/** A fake server: `respond(batch)` decides; every request body is recorded. */
function server(respond: (batch: SessionEvent[]) => unknown) {
  const batches: string[][] = [];
  const fetchMock = vi.fn().mockImplementation(async (_url: string, init: { body: string }) => {
    const batch = JSON.parse(init.body) as SessionEvent[];
    batches.push(batch.map((e) => e.id));
    const result = respond(batch);
    if (result instanceof Error) throw result;
    return result;
  });
  return { batches, fetchMock: fetchMock as unknown as typeof fetch, calls: fetchMock };
}

/** Ids of the batches that the server accepted (200), in upload order. */
function accepted(batches: string[][], statuses: number[]): string[] {
  return batches.filter((_, i) => statuses[i] === 200).flat();
}

describe("BatchUploader split on 413 (nested)", () => {
  it("splits recursively, keeps upload order, drops only the single oversized event and loses nothing else", async () => {
    const buffer = new FakeBuffer(ids(8));
    const statuses: number[] = [];
    const { batches, fetchMock } = server((batch) => {
      const status = batch.length > 2 || batch.some((e) => e.id === "6") ? 413 : 200;
      statuses.push(status);
      return status === 200 ? ok() : { ok: false, status };
    });
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", backoffBaseMs: 0, fetchImpl: fetchMock });
    expect(await uploader.flushAll()).toBe(8);
    expect(batches.map((b) => b.length)).toEqual([8, 4, 2, 2, 4, 2, 1, 1, 2]);
    expect(accepted(batches, statuses)).toEqual(["1", "2", "3", "4", "5", "7", "8"]);
    expect(buffer.rows).toEqual([]);
    expect(uploader.droppedCount).toBe(1);
    expect(uploader.rejectedCount).toBe(0);
    // Deletions happen per accepted sub-batch, in order; the dropped event is deleted on its own.
    expect(buffer.deletes).toEqual([["1", "2"], ["3", "4"], ["5"], ["6"], ["7", "8"]]);
  });

  it("uploads every event exactly once when the server only takes single events (odd sizes, 2n-1 requests)", async () => {
    const buffer = new FakeBuffer(ids(5));
    const statuses: number[] = [];
    const { batches, fetchMock } = server((batch) => {
      const status = batch.length > 1 ? 413 : 200;
      statuses.push(status);
      return status === 200 ? ok() : { ok: false, status };
    });
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", backoffBaseMs: 0, fetchImpl: fetchMock });
    expect(await uploader.flushAll()).toBe(5);
    expect(batches.length).toBe(9);
    expect(batches[1]).toEqual(["1", "2", "3"]); // ceil split: first half is the larger one
    expect(accepted(batches, statuses)).toEqual(["1", "2", "3", "4", "5"]);
    expect(uploader.droppedCount).toBe(0);
    expect(buffer.rows).toEqual([]);
  });

  it("sums rejected counts across sub-batches and mixes 413, 422 and 400 answers", async () => {
    const buffer = new FakeBuffer(ids(6));
    const { fetchMock } = server((batch) => {
      if (batch.length === 6) return { ok: false, status: 413 };
      if (batch.length === 3 && batch[0].id === "1") return { ok: false, status: 422 };
      if (batch.length === 3) return ok([{ index: 0, error: "bad" }]); // ["4","5","6"]
      if (batch.length === 2) return { ok: false, status: 400 }; // ["1","2"]
      return ok(batch[0].id === "2" ? [{ index: 0, error: "bad" }] : []);
    });
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", backoffBaseMs: 0, fetchImpl: fetchMock });
    expect(await uploader.flushAll()).toBe(6);
    expect(uploader.rejectedCount).toBe(2);
    expect(uploader.droppedCount).toBe(0);
    expect(buffer.rows).toEqual([]);
  });

  it("keeps the not-yet-uploaded half when the token expires (401) in the middle of a split", async () => {
    const buffer = new FakeBuffer(ids(4));
    let signedIn = true;
    const { batches, fetchMock } = server((batch) => {
      if (!signedIn) return { ok: false, status: 401 };
      if (batch.length > 2) return { ok: false, status: 413 };
      signedIn = false; // first half goes through, then the token expires
      return ok();
    });
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", backoffBaseMs: 0, fetchImpl: fetchMock });
    await expect(uploader.flushAll()).rejects.toThrow("HTTP 401");
    expect(buffer.rows.map((r) => r.id)).toEqual(["3", "4"]);
    expect(batches).toEqual([["1", "2", "3", "4"], ["1", "2"], ["3", "4"]]);

    // After signing in again only the remaining events are sent (no duplicates of the first half).
    signedIn = true;
    batches.length = 0;
    expect(await uploader.flushAll()).toBe(2);
    expect(batches).toEqual([["3", "4"]]);
    expect(buffer.rows).toEqual([]);
  });

  it("keeps the remaining half after a network failure during a split and never drops it", async () => {
    const buffer = new FakeBuffer(ids(4));
    const { fetchMock } = server((batch) => {
      if (batch.length > 2) return { ok: false, status: 413 };
      return batch[0].id === "1" ? ok() : new Error("network down");
    });
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", maxRetries: 1, backoffBaseMs: 0, fetchImpl: fetchMock });
    await expect(uploader.flushAll()).rejects.toThrow("network down");
    expect(buffer.rows.map((r) => r.id)).toEqual(["3", "4"]);
    expect(uploader.droppedCount).toBe(0);
  });

  it("does not split or drop on 5xx: retries the whole batch and keeps it", async () => {
    const buffer = new FakeBuffer(ids(3));
    const { batches, fetchMock } = server(() => ({ ok: false, status: 503 }));
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", maxRetries: 2, backoffBaseMs: 0, fetchImpl: fetchMock });
    await expect(uploader.flushOnce()).rejects.toThrow("HTTP 503");
    expect(batches.map((b) => b.length)).toEqual([3, 3, 3]);
    expect(buffer.rows.length).toBe(3);
    expect(uploader.droppedCount).toBe(0);
  });

  it("keeps a sub-batch on 403 during a split (auth failures are never treated as bad events)", async () => {
    const buffer = new FakeBuffer(ids(2));
    const { batches, fetchMock } = server((batch) => (batch.length > 1 ? { ok: false, status: 413 } : { ok: false, status: 403 }));
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", backoffBaseMs: 0, fetchImpl: fetchMock });
    await expect(uploader.flushAll()).rejects.toThrow("HTTP 403");
    expect(batches).toEqual([["1", "2"], ["1"]]);
    expect(buffer.rows.length).toBe(2);
    expect(uploader.droppedCount).toBe(0);
  });

  it("continues with the next buffer batch after a split batch (maxBatchSize)", async () => {
    const buffer = new FakeBuffer(ids(6));
    const { batches, fetchMock } = server((batch) => (batch.length > 2 ? { ok: false, status: 413 } : ok()));
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", maxBatchSize: 4, backoffBaseMs: 0, fetchImpl: fetchMock });
    expect(await uploader.flushAll()).toBe(6);
    expect(batches).toEqual([["1", "2", "3", "4"], ["1", "2"], ["3", "4"], ["5", "6"]]);
    expect(buffer.rows).toEqual([]);
  });

  it("treats a 200 without a usable JSON body as fully accepted (rejected = 0) and still deletes the batch", async () => {
    const buffer = new FakeBuffer(ids(3));
    const responses = [
      { ok: true, status: 200, json: async () => { throw new SyntaxError("not json"); } },
      { ok: true, status: 200, json: async () => ({ rejected: "two" }) },
      { ok: true, status: 200, json: async () => null }
    ];
    let i = 0;
    const { fetchMock } = server(() => responses[i++]);
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", maxBatchSize: 1, fetchImpl: fetchMock });
    expect(await uploader.flushAll()).toBe(3);
    expect(uploader.rejectedCount).toBe(0);
    expect(buffer.rows).toEqual([]);
  });
});

describe("BatchUploader: proxy answers and the per-flush drop limit", () => {
  const detail = (status: number) => ({ ok: false, status, json: async () => ({ detail: "bad event" }) });

  it("a proxy 400 without a JSON detail body keeps the bad event and everything after it, in order, after uploading the good part", async () => {
    const buffer = new FakeBuffer(ids(4));
    const { batches, fetchMock } = server((batch) =>
      batch.some((e) => e.id === "2") ? { ok: false, status: 400, json: async () => { throw new SyntaxError("<html>"); } } : ok()
    );
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", backoffBaseMs: 0, fetchImpl: fetchMock });
    await expect(uploader.flushAll()).rejects.toThrow("HTTP 400");
    expect(batches).toEqual([["1", "2", "3", "4"], ["1", "2"], ["1"], ["2"]]);
    expect(buffer.rows.map((r) => r.id)).toEqual(["2", "3", "4"]);
    expect(uploader.droppedCount).toBe(0);
  });

  it.each([
    ["no body", { ok: false, status: 422 }],
    ["JSON array body", { ok: false, status: 422, json: async () => ["detail"] }],
    ["JSON null body", { ok: false, status: 400, json: async () => null }],
    ["JSON object without detail", { ok: false, status: 400, json: async () => ({ error: "blocked by WAF" }) }]
  ])("a single event answered 400/422 with %s is kept, never dropped", async (_label, answer) => {
    const buffer = new FakeBuffer(ids(1));
    const { fetchMock } = server(() => answer);
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", backoffBaseMs: 0, fetchImpl: fetchMock });
    await expect(uploader.flushAll()).rejects.toThrow(/HTTP 4(00|22)/);
    expect(buffer.rows.length).toBe(1);
    expect(uploader.droppedCount).toBe(0);
  });

  it("400 and 422 with a PromptyQ/FastAPI {detail} body drop the single bad event; 413 drops even without a body", async () => {
    const buffer = new FakeBuffer(ids(5));
    const { fetchMock } = server((batch) => {
      if (batch.length > 1) return { ok: false, status: 413 };
      return ({ "2": detail(400), "3": detail(422), "4": { ok: false, status: 413 } } as Record<string, unknown>)[batch[0].id] ?? ok();
    });
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", backoffBaseMs: 0, fetchImpl: fetchMock });
    expect(await uploader.flushAll()).toBe(5);
    expect(uploader.droppedCount).toBe(3);
    expect(buffer.rows).toEqual([]);
  });

  it(`drops at most ${MAX_DROPS_PER_FLUSH} events per flush in nested splits, uploading the good events before the limit and keeping the rest in order`, async () => {
    const buffer = new FakeBuffer(ids(50));
    const isBad = (id: string) => Number(id) % 2 === 1;
    const statuses: number[] = [];
    const { batches, fetchMock } = server((batch) => {
      const status = batch.some((e) => isBad(e.id)) ? 413 : 200;
      statuses.push(status);
      return status === 200 ? ok() : { ok: false, status };
    });
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", maxBatchSize: 50, backoffBaseMs: 0, fetchImpl: fetchMock });
    await expect(uploader.flushAll()).rejects.toThrow(/too many unusable events/);
    expect(uploader.droppedCount).toBe(MAX_DROPS_PER_FLUSH);
    // Bad events 1,3,...,39 dropped; good 2..40 uploaded; 41 (21st bad) stopped the flush; 41..50 kept in order.
    expect(accepted(batches, statuses)).toEqual(ids(40).filter((id) => !isBad(id)));
    expect(buffer.rows.map((r) => r.id)).toEqual(ids(50).slice(40));

    // The limit is per flush: the next flush finishes the queue.
    batches.length = 0;
    statuses.length = 0;
    expect(await uploader.flushAll()).toBe(10);
    expect(uploader.droppedCount).toBe(MAX_DROPS_PER_FLUSH + 5);
    expect(accepted(batches, statuses)).toEqual(["42", "44", "46", "48", "50"]);
    expect(buffer.rows).toEqual([]);
  });

  it("the drop limit counts across buffer batches within one flushAll", async () => {
    const buffer = new FakeBuffer(ids(30));
    const { fetchMock } = server((batch) => (batch.length > 1 || Number(batch[0].id) <= 25 ? { ok: false, status: 413 } : ok()));
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", maxBatchSize: 10, backoffBaseMs: 0, fetchImpl: fetchMock });
    await expect(uploader.flushAll()).rejects.toThrow(/too many unusable events/);
    expect(uploader.droppedCount).toBe(MAX_DROPS_PER_FLUSH);
    expect(buffer.rows.map((r) => r.id)).toEqual(ids(30).slice(20));
  });
});
