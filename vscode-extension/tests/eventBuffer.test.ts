import { describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileEventBuffer } from "../src/eventBuffer";
import type { SessionEvent } from "../src/types";

function sampleEvent(id: string): SessionEvent {
  return {
    id,
    session_id: "s",
    user_id: "u",
    turn_index: 1,
    event_type: "prompt_submitted",
    timestamp: new Date().toISOString(),
    payload: { text: "hello" }
  };
}

describe("FileEventBuffer", () => {
  it("enqueues/fetches/deletes events in order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "promptyq-ext-"));
    const buffer = new FileEventBuffer(join(dir, "events.jsonl"));
    await Promise.all(["1", "2", "3"].map((id) => buffer.enqueue(sampleEvent(id))));
    expect(await buffer.count()).toBe(3);

    const batch = await buffer.fetchBatch(2);
    expect(batch.map((b) => b.id)).toEqual(["1", "2"]);
    await buffer.deleteByIds(batch.map((b) => b.id));
    expect((await buffer.fetchBatch(10)).map((b) => b.id)).toEqual(["3"]);
  });

  it("is private to the user and survives a torn last line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "promptyq-ext-"));
    const file = join(dir, "events.jsonl");
    const buffer = new FileEventBuffer(file);
    await buffer.enqueue(sampleEvent("a"));
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    appendFileSync(file, '{"id":"half');
    await buffer.enqueue(sampleEvent("b"));
    expect((await buffer.fetchBatch(10)).map((b) => b.id)).toEqual(["a", "b"]);
  });

  it("returns an empty batch before anything is written", async () => {
    const buffer = new FileEventBuffer(join(mkdtempSync(join(tmpdir(), "promptyq-ext-")), "none.jsonl"));
    expect(await buffer.fetchBatch(5)).toEqual([]);
    expect(await buffer.count()).toBe(0);
  });
});
