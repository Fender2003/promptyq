import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { ChatHistoryStore } from "../src/history";

const dir = () => mkdtempSync(path.join(tmpdir(), "piq-history-"));

describe("ChatHistoryStore", () => {
  it("persists chats per workspace, newest first, and survives a restart", async () => {
    const root = dir();
    let clock = new Date("2026-10-21T09:00:00Z");
    const store = new ChatHistoryStore(path.join(root, "chats", "ws1.json"), () => clock);

    const first = store.create("codex", "  build   the orders endpoint\nwith pagination ");
    first.messages.push({ role: "user", text: "build the orders endpoint", at: clock.toISOString() });
    first.resume = { sessionId: "thread-1" };
    await store.save(first);
    clock = new Date("2026-10-22T09:00:00Z");
    const second = store.create("claude", "fix the login bug");
    await store.save(second);

    const reopened = ChatHistoryStore.forWorkspace(root, "ws1");
    const list = await reopened.list();
    expect(list.map((c) => c.title)).toEqual(["fix the login bug", "build the orders endpoint with pagination"]);
    expect((await reopened.get(first.id))?.resume).toEqual({ sessionId: "thread-1" });
    expect(JSON.parse(readFileSync(path.join(root, "chats", "ws1.json"), "utf8")).version).toBe(1);
  });

  it("archives chats untouched for 90 days (hidden by default) and can remove chats", async () => {
    let clock = new Date("2026-01-01T00:00:00Z");
    const store = new ChatHistoryStore(path.join(dir(), "h.json"), () => clock);
    const old = store.create("codex", "old work");
    await store.save(old);
    clock = new Date("2026-05-01T00:00:00Z");
    const recent = store.create("codex", "recent work");
    await store.save(recent);

    expect((await store.list()).map((c) => c.title)).toEqual(["recent work"]);
    const all = await store.list(true);
    expect(all.map((c) => [c.title, c.archived])).toEqual([["recent work", false], ["old work", true]]);

    await store.remove(recent.id);
    expect((await store.list(true)).map((c) => c.title)).toEqual(["old work"]);
  });
});
