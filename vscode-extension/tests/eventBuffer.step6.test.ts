// Engine step 6: FileEventBuffer in-memory index + `.done` sidecar + compaction (multi-window, crash recovery).
import { describe, expect, it } from "vitest";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileEventBuffer } from "../src/eventBuffer";
import type { SessionEvent } from "../src/types";

function ev(id: string, text = "hello"): SessionEvent {
  return {
    id,
    session_id: "s",
    user_id: "u",
    turn_index: 1,
    event_type: "prompt_submitted",
    timestamp: new Date().toISOString(),
    payload: { text }
  };
}

function file(): string {
  return join(mkdtempSync(join(tmpdir(), "promptyq-buf6-")), "events.jsonl");
}

async function allIds(buffer: FileEventBuffer): Promise<string[]> {
  return (await buffer.fetchBatch(1_000_000)).map((b) => b.id);
}

const range = (prefix: string, n: number, from = 0) => Array.from({ length: n }, (_, i) => `${prefix}${i + from}`);

describe("FileEventBuffer step 6", () => {
  it("two windows on one file append and delete concurrently without loss or duplicates", async () => {
    const path = file();
    const a = new FileEventBuffer(path);
    const b = new FileEventBuffer(path);
    const aIds = range("a", 60);
    const bIds = range("b", 60);
    await Promise.all([...aIds.map((id) => a.enqueue(ev(id))), ...bIds.map((id) => b.enqueue(ev(id)))]);
    expect(await a.count()).toBe(120);
    expect(await b.count()).toBe(120);

    // Each window uploads a batch and deletes it while the other keeps appending.
    const [batchA, batchB] = await Promise.all([a.fetchBatch(25), b.fetchBatch(25)]);
    const extra = range("c", 30);
    await Promise.all([
      a.deleteByIds(batchA.map((x) => x.id)),
      b.deleteByIds(batchB.map((x) => x.id)),
      ...extra.map((id, i) => (i % 2 ? a : b).enqueue(ev(id)))
    ]);
    const deleted = new Set([...batchA, ...batchB].map((x) => x.id));
    const expected = [...aIds, ...bIds, ...extra].filter((id) => !deleted.has(id)).sort();
    for (const w of [a, b, new FileEventBuffer(path)]) {
      const ids = await allIds(w);
      expect(new Set(ids).size).toBe(ids.length);
      expect([...ids].sort()).toEqual(expected);
    }
  });

  it("compaction keeps undone events in order and a stale second window re-indexes", async () => {
    const path = file();
    const a = new FileEventBuffer(path);
    const b = new FileEventBuffer(path);
    const ids = range("e", 2_200);
    for (const id of ids) await a.enqueue(ev(id, "x".repeat(50)));
    expect(await b.count()).toBe(2_200); // b builds its index over the uncompacted file
    const before = statSync(path).size;
    await a.deleteByIds(ids.slice(0, 2_100)); // >= 2,000 done and >= live part -> compacts
    expect(statSync(path).size).toBeLessThan(before / 10);
    expect(readFileSync(`${path}.done`, "utf8")).toBe("");
    expect(await allIds(a)).toEqual(ids.slice(2_100));
    expect(await allIds(b)).toEqual(ids.slice(2_100)); // byte offsets changed under b
    expect(await allIds(new FileEventBuffer(path))).toEqual(ids.slice(2_100));
    const payloads = (await b.fetchBatch(3)).map((x) => (x.payload as SessionEvent).payload);
    expect(payloads).toEqual([{ text: "x".repeat(50) }, { text: "x".repeat(50) }, { text: "x".repeat(50) }]);
  });

  // Regression: compact() used to lose events another window appended between its snapshot and the rename
  // (≈10 of 300 here). Writers now share a cross-process `.lock` and compaction copies any late tail over.
  it("an append by another window during compaction is not lost", async () => {
    for (let round = 0; round < 3; round++) {
      const path = file();
      const a = new FileEventBuffer(path);
      const b = new FileEventBuffer(path);
      const ids = range("e", 2_100);
      for (const id of ids) await a.enqueue(ev(id, "y".repeat(400)));
      const late = range(`late${round}-`, 300);
      await Promise.all([a.deleteByIds(ids.slice(0, 2_050)), ...late.map((id) => b.enqueue(ev(id)))]);
      const left = await allIds(new FileEventBuffer(path));
      expect(left.filter((id) => id.startsWith("late")).sort()).toEqual([...late].sort());
      expect(left.filter((id) => id.startsWith("e"))).toEqual(ids.slice(2_050));
    }
  });

  it("ids with newlines or edge whitespace round-trip through .done without deleting other events", async () => {
    const path = file();
    const a = new FileEventBuffer(path);
    const odd = ["x\nkeep", " pad ", '"quoted"', "plain"];
    for (const id of [...odd, "keep"]) await a.enqueue(ev(id));
    await a.deleteByIds(odd);
    expect(await allIds(a)).toEqual(["keep"]);
    expect(await allIds(new FileEventBuffer(path))).toEqual(["keep"]);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it("a stale lock left by a crashed window is removed; a fresh one is waited for", async () => {
    const path = file();
    const a = new FileEventBuffer(path);
    writeFileSync(`${path}.lock`, "");
    const { utimesSync, unlinkSync } = await import("node:fs");
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${path}.lock`, old, old);
    await a.enqueue(ev("one"));
    expect(existsSync(`${path}.lock`)).toBe(false);
    writeFileSync(`${path}.lock`, "");
    let finished = false;
    const pending = a.enqueue(ev("two")).then(() => (finished = true));
    await new Promise((r) => setTimeout(r, 60));
    expect(finished).toBe(false);
    unlinkSync(`${path}.lock`);
    await pending;
    expect(await allIds(a)).toEqual(["one", "two"]);
  });

  it("a crash between upload and .done recovers on restart without loss or duplicates", async () => {
    const path = file();
    const ids = Array.from({ length: 8 }, () => randomUUID());
    const first = new FileEventBuffer(path);
    for (const id of ids) await first.enqueue(ev(id));
    const uploaded = await first.fetchBatch(5);
    expect(uploaded.map((x) => x.id)).toEqual(ids.slice(0, 5));
    // "crash": the instance is dropped before deleteByIds ran -> everything is still pending after restart.
    const second = new FileEventBuffer(path);
    expect(await allIds(second)).toEqual(ids);
    await second.deleteByIds(ids.slice(0, 5));
    // A crash in the middle of the .done write leaves a torn id (no newline) — it must not delete anything.
    appendFileSync(`${path}.done`, "\n" + ids[5].slice(0, 20));
    const third = new FileEventBuffer(path);
    expect(await allIds(third)).toEqual(ids.slice(5));
    await third.deleteByIds([ids[6]]);
    expect(await allIds(new FileEventBuffer(path))).toEqual([ids[5], ids[7]]);
    // Re-enqueueing an already buffered event (retry after a crash) doesn't duplicate it.
    await third.enqueue(ev(ids[5]));
    expect(await allIds(new FileEventBuffer(path))).toEqual([ids[5], ids[7]]);
  });

  it("skips a corrupted line and a partial last line, before and after a restart", async () => {
    const path = file();
    const a = new FileEventBuffer(path);
    await a.enqueue(ev("one"));
    appendFileSync(path, "not json at all\n");
    await a.enqueue(ev("two"));
    appendFileSync(path, '{"id":"three","session_id":"s"'); // torn: no newline
    expect(await allIds(a)).toEqual(["one", "two"]);
    expect(await allIds(new FileEventBuffer(path))).toEqual(["one", "two"]);
    const b = new FileEventBuffer(path);
    await b.enqueue(ev("four"));
    expect(await allIds(b)).toEqual(["one", "two", "four"]);
    expect(await allIds(a)).toEqual(["one", "two", "four"]);
  });

  it("re-indexes when the file is truncated or deleted externally", async () => {
    const path = file();
    const a = new FileEventBuffer(path);
    for (const id of range("t", 5)) await a.enqueue(ev(id));
    expect(await a.count()).toBe(5);
    writeFileSync(path, JSON.stringify(ev("new")) + "\n");
    expect(await allIds(a)).toEqual(["new"]);
    const { unlinkSync } = await import("node:fs");
    unlinkSync(path);
    expect(existsSync(path)).toBe(false);
    expect(await a.count()).toBe(0);
    await a.enqueue(ev("after"));
    expect(await allIds(a)).toEqual(["after"]);
  });
});
