import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ChatHistoryStore } from "../src/history";

const tmp = () => mkdtempSync(path.join(tmpdir(), "piq-hist-race-"));

/**
 * Concurrent calls before the first read finishes (list/get/remove/save racing the first save) must share one load and
 * apply mutations in call order, so no chat is lost from memory or disk and no removed chat comes back.
 * Twenty fresh stores per test make any ordering-dependent race show up reliably.
 */
describe("ChatHistoryStore concurrent first load", () => {
  it("a list() racing the first save() never loses the saved chat (no history file yet)", async () => {
    for (let i = 0; i < 20; i++) {
      const store = new ChatHistoryStore(path.join(tmp(), "h.json"));
      const record = store.create("codex", `chat ${i}`);
      await Promise.all([store.save(record), store.list()]);
      expect((await store.list()).map((c) => c.id)).toEqual([record.id]);
    }
  });

  it("a list() racing the first save() never drops the new chat from an existing history file", async () => {
    for (let i = 0; i < 20; i++) {
      const file = path.join(tmp(), "h.json");
      const seed = new ChatHistoryStore(file);
      const old = seed.create("codex", "old chat");
      await seed.save(old);
      const store = new ChatHistoryStore(file);
      const fresh = store.create("codex", "new chat");
      await Promise.all([store.save(fresh), store.list()]);
      // A later save (any chat) must not write the file without the new chat.
      await store.save(old);
      const onDisk = await new ChatHistoryStore(file).list();
      expect(onDisk.map((c) => c.id).sort()).toEqual([old.id, fresh.id].sort());
    }
  });

  it("save, save, remove started together (a failed first send) never leave a ghost chat behind", async () => {
    for (let i = 0; i < 20; i++) {
      const file = path.join(tmp(), "h.json");
      const store = new ChatHistoryStore(file);
      const record = store.create("codex", "failed send");
      record.messages.push({ role: "user", text: "failed send", at: new Date().toISOString() });
      const first = store.save(record);
      const second = store.save(record);
      record.messages.splice(0);
      await Promise.all([first, second, store.remove(record.id)]);
      expect(await store.list()).toEqual([]);
      expect(await new ChatHistoryStore(file).list()).toEqual([]);
    }
  });

  it("control: sequential calls keep every chat", async () => {
    const file = path.join(tmp(), "h.json");
    writeFileSync(file, JSON.stringify({ version: 1, chats: [] }));
    const store = new ChatHistoryStore(file);
    const a = store.create("codex", "a");
    const b = store.create("codex", "b");
    await store.save(a);
    await store.list();
    await store.save(b);
    expect((await new ChatHistoryStore(file).list()).map((c) => c.id).sort()).toEqual([a.id, b.id].sort());
  });
});
