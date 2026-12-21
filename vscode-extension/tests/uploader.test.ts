import { describe, expect, it, vi } from "vitest";
import { BatchUploader } from "../src/uploader";
import type { PendingBufferedEvent, SessionEvent } from "../src/types";

class FakeBuffer {
  rows: PendingBufferedEvent[];

  constructor(events: SessionEvent[]) {
    this.rows = events.map((e) => ({ id: e.id, payload: e }));
  }

  async fetchBatch(limit: number): Promise<PendingBufferedEvent[]> {
    return this.rows.slice(0, limit);
  }

  async deleteByIds(ids: string[]): Promise<void> {
    this.rows = this.rows.filter((r) => !ids.includes(r.id));
  }
}

function event(id: string): SessionEvent {
  return {
    id,
    session_id: "s1",
    user_id: "u1",
    turn_index: 1,
    event_type: "prompt_submitted",
    timestamp: new Date().toISOString(),
    payload: { text: id }
  };
}

describe("BatchUploader", () => {
  it("uploads in batches of maxBatchSize", async () => {
    const buffer = new FakeBuffer([event("1"), event("2"), event("3")]);
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const uploader = new BatchUploader(buffer, {
      endpoint: "http://localhost/events/batch",
      maxBatchSize: 2,
      fetchImpl: fetchMock as unknown as typeof fetch
    });

    const total = await uploader.flushAll();
    expect(total).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(buffer.rows.length).toBe(0);
  });

  it("retries with backoff and preserves buffer on repeated failure", async () => {
    const buffer = new FakeBuffer([event("1")]);
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("network"))
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValue({ ok: true, status: 200 });

    const uploader = new BatchUploader(buffer, {
      endpoint: "http://localhost/events/batch",
      maxRetries: 2,
      backoffBaseMs: 0,
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    await uploader.flushOnce();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(buffer.rows.length).toBe(0);
  });

  it("sends the stored bearer token with an upload", async () => {
    const buffer = new FakeBuffer([event("1")]);
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const uploader = new BatchUploader(buffer, {
      endpoint: "https://api.promptiq.test/events/batch",
      accessToken: "secret-token",
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    await uploader.flushOnce();
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ Authorization: "Bearer secret-token" });
  });

  it("removes the whole batch on 200 even when some events were rejected, and counts them", async () => {
    const buffer = new FakeBuffer([event("1"), event("2"), event("3")]);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ received: 3, stored: 2, rejected: [{ index: 1, error: "timestamp must be ISO 8601" }] })
    });
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", fetchImpl: fetchMock as unknown as typeof fetch });
    expect(await uploader.flushAll()).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(buffer.rows.length).toBe(0);
    expect(uploader.rejectedCount).toBe(1);
  });

  it("splits a batch in half on 413 and drops a single event that is still too large", async () => {
    const buffer = new FakeBuffer([event("1"), event("2"), event("huge"), event("4")]);
    const sizes: number[] = [];
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init: { body: string }) => {
      const batch = JSON.parse(init.body) as SessionEvent[];
      sizes.push(batch.length);
      const tooBig = batch.length > 2 || batch.some((e) => e.id === "huge");
      return tooBig ? { ok: false, status: 413 } : { ok: true, status: 200, json: async () => ({ rejected: [] }) };
    });
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", backoffBaseMs: 0, fetchImpl: fetchMock as unknown as typeof fetch });
    expect(await uploader.flushAll()).toBe(4);
    expect(sizes).toEqual([4, 2, 2, 1, 1]);
    expect(buffer.rows.length).toBe(0);
    expect(uploader.droppedCount).toBe(1);
    const uploaded = fetchMock.mock.calls.filter((_, i) => [1, 4].includes(i)).flatMap((c) => JSON.parse(c[1].body).map((e: SessionEvent) => e.id));
    expect(uploaded).toEqual(["1", "2", "4"]);
  });

  it("isolates a bad event when an older server answers 400 for the whole batch", async () => {
    const buffer = new FakeBuffer([event("1"), event("bad"), event("3")]);
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init: { body: string }) => {
      const batch = JSON.parse(init.body) as SessionEvent[];
      return batch.some((e) => e.id === "bad")
        ? { ok: false, status: 400, json: async () => ({ detail: { validation_errors: [{ index: 0, error: "bad" }] } }) }
        : { ok: true, status: 200 };
    });
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", fetchImpl: fetchMock as unknown as typeof fetch });
    expect(await uploader.flushAll()).toBe(3);
    expect(buffer.rows.length).toBe(0);
    expect(uploader.droppedCount).toBe(1);
  });

  it("never drops events when a proxy answers 400/422 without a PromptyQ body; keeps them for later", async () => {
    for (const reply of [{ ok: false, status: 400 }, { ok: false, status: 422, json: async () => ({ error: "blocked" }) },
      { ok: false, status: 400, json: async () => { throw new SyntaxError("html"); } }]) {
      const buffer = new FakeBuffer([event("1"), event("2"), event("3")]);
      const fetchMock = vi.fn().mockResolvedValue(reply);
      const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", fetchImpl: fetchMock as unknown as typeof fetch });
      await expect(uploader.flushAll()).rejects.toThrow(`HTTP ${reply.status}`);
      expect(buffer.rows.length).toBe(3);
      expect(uploader.droppedCount).toBe(0);
    }
  });

  it("drops at most 20 unusable events per flush and keeps the rest for the next flush", async () => {
    const buffer = new FakeBuffer(Array.from({ length: 30 }, (_, i) => event(`bad-${i}`)));
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 413 });
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", fetchImpl: fetchMock as unknown as typeof fetch });
    await expect(uploader.flushAll()).rejects.toThrow("too many unusable events");
    expect(uploader.droppedCount).toBe(20);
    expect(buffer.rows.length).toBe(10);
    expect(await uploader.flushAll()).toBe(10); // a new flush has a new budget
    expect(buffer.rows.length).toBe(0);
  });

  it("flushAll({ maxRetries: 0 }) makes a single attempt (used on deactivate)", async () => {
    const buffer = new FakeBuffer([event("1")]);
    const fetchMock = vi.fn().mockRejectedValue(new Error("network"));
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", backoffBaseMs: 60_000, fetchImpl: fetchMock as unknown as typeof fetch });
    await expect(uploader.flushAll({ maxRetries: 0 })).rejects.toThrow("network");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(buffer.rows.length).toBe(1);
  });

  it("keeps the batch and reports HTTP 401 so the extension can sign out", async () => {
    const buffer = new FakeBuffer([event("1"), event("2")]);
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", backoffBaseMs: 0, fetchImpl: fetchMock as unknown as typeof fetch });
    await expect(uploader.flushAll()).rejects.toThrow("HTTP 401");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(buffer.rows.length).toBe(2);
  });

  it("keeps the batch after repeated network errors so it is retried later", async () => {
    const buffer = new FakeBuffer([event("1")]);
    const fetchMock = vi.fn().mockRejectedValue(new Error("network"));
    const uploader = new BatchUploader(buffer, { endpoint: "http://localhost/events/batch", maxRetries: 1, backoffBaseMs: 0, fetchImpl: fetchMock as unknown as typeof fetch });
    await expect(uploader.flushOnce()).rejects.toThrow("network");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(buffer.rows.length).toBe(1);
  });
});
