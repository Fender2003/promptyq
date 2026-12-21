import { mkdtempSync, statSync, utimesSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentAdapter, AgentEvent, AgentRegistry, ResumeState } from "../src/agents";
import { codexPromptInput } from "../src/agents";
import { AttachmentStore, MAX_ATTACHMENT_BYTES, acceptAttachments, sanitizeFileName, type Attachment } from "../src/attachments";
import { ChatSession, type AttachmentPort, type ChatUiMessage } from "../src/chat";
import { ChatHistoryStore } from "../src/history";

const tmp = () => mkdtempSync(path.join(tmpdir(), "piq-att-"));

describe("attachment helpers", () => {
  it("sanitizes file names", () => {
    expect(sanitizeFileName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFileName("..\\secret\\.env")).toBe("env");
    expect(sanitizeFileName("a,b.png")).toBe("a_b.png");
    expect(sanitizeFileName("...")).toBe("attachment");
    const long = sanitizeFileName(`${"x".repeat(300)}.png`);
    expect(long.length).toBeLessThanOrEqual(100);
    expect(long.endsWith(".png")).toBe(true);
  });

  it("stores pasted data privately, rejects oversized data and cleans up old folders", async () => {
    const store = new AttachmentStore(path.join(tmp(), "attachments"));
    const file = await store.saveBase64("../shot.png", Buffer.from("png-bytes").toString("base64"));
    expect(path.basename(file)).toBe("shot.png");
    expect(store.contains(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    await expect(store.saveBase64("big.bin", "A".repeat(Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 8))).rejects.toThrow(/larger than 20 MB/);

    const old = new Date(Date.now() - 8 * 86_400_000);
    utimesSync(path.dirname(file), old, old);
    const fresh = await store.saveBase64("new.txt", "aGk=");
    expect(await store.cleanup()).toBe(1);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it("copies outside files privately, rejects empty/invalid data and enforces the store quota", async () => {
    const dir = tmp();
    const source = path.join(dir, "notes.txt");
    writeFileSync(source, "hello", { mode: 0o644 });
    const store = new AttachmentStore(path.join(dir, "attachments"), Date.now, 12);
    const copy = await store.copyIn(source);
    expect(store.contains(copy)).toBe(true);
    expect(path.basename(copy)).toBe("notes.txt");
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    expect(statSync(store.root).mode & 0o777).toBe(0o700);
    await expect(store.saveBase64("x.bin", "!!!!@@@@")).rejects.toThrow(/could not be read/);
    await expect(store.saveBase64("x.bin", "")).rejects.toThrow(/could not be read/);
    await expect(store.copyIn(source)).resolves.toBeTruthy(); // 10 of 12 bytes used
    await expect(store.saveBase64("more.txt", Buffer.from("abc").toString("base64"))).rejects.toThrow(/storage is full/);
  });

  it("only accepts paths the extension offered, at most 10", () => {
    const offered = new Map<string, Attachment>();
    for (let i = 0; i < 12; i++) offered.set(`/w/f${i}.txt`, { path: `/w/f${i}.txt`, name: `f${i}.txt`, kind: "file" });
    expect(acceptAttachments([{ path: "/etc/passwd", name: "passwd", kind: "file" }], offered)).toEqual([]);
    expect(acceptAttachments("nope", offered)).toEqual([]);
    expect(acceptAttachments([{ path: "/w/f1.txt", name: "evil", kind: "image" }], offered)).toEqual([{ path: "/w/f1.txt", name: "f1.txt", kind: "file" }]);
    expect(acceptAttachments([...offered.values()], offered)).toHaveLength(10);
  });

  it("passes images to Codex as localImage inputs and lists other files in the prompt", () => {
    const out = codexPromptInput("look", [
      { path: "/a/shot.png", name: "shot.png", kind: "image" },
      { path: "/a/odd,name.png", name: "odd,name.png", kind: "image" },
      { path: "/a/notes.md", name: "notes.md", kind: "file" }
    ]);
    expect(out.images).toEqual(["/a/shot.png", "/a/odd,name.png"]);
    expect(out.text).toBe("look\n\nAttached files:\n- /a/notes.md");
  });
});

class FakeAdapter implements AgentAdapter {
  readonly provider = "codex" as const;
  readonly capabilities = { prompts: true, responses: true, streaming: true, toolCalls: true, fileChanges: true, permissions: true, acceptance: false };
  sent: Array<{ prompt: string; attachments?: Attachment[] }> = [];
  async connect(): Promise<void> {}
  async sendPrompt(prompt: string, attachments?: Attachment[]): Promise<void> { this.sent.push({ prompt, attachments }); }
  async disconnect(): Promise<void> {}
  onEvent(_listener: (event: AgentEvent) => void): void {}
  resumeState(): ResumeState { return { sessionId: "t" }; }
}

describe("ChatSession attachments", () => {
  it("offers picked files, sends only offered ones and allows attachment-only prompts", async () => {
    const dir = tmp();
    mkdirSync(path.join(dir, "ws"));
    const picked = path.join(dir, "ws", "diagram.png");
    writeFileSync(picked, "img");
    const port: AttachmentPort = { pick: async () => [picked], save: async () => "", resolveUris: async () => [], preview: () => "https://preview/diagram.png" };
    const adapter = new FakeAdapter();
    const ui: ChatUiMessage[] = [];
    const setupPort = { current: () => ({ signedIn: true, recording: true, canOpenAdmin: false }), onChange: () => ({ dispose: () => undefined }), signIn: () => undefined, enableCapture: () => undefined, open: () => undefined, signOut: () => undefined };
    const chat = new ChatSession({ create: () => adapter } as unknown as AgentRegistry, () => undefined, (m) => ui.push(m), setupPort, undefined, port);

    await chat.handle({ type: "pickAttachments" });
    expect(ui).toContainEqual({ type: "attachments", items: [{ path: picked, name: "diagram.png", kind: "image", preview: "https://preview/diagram.png" }] });

    await chat.handle({ type: "prompt", text: "", attachments: [{ path: picked, name: "diagram.png", kind: "image" }, { path: "/etc/hosts", name: "hosts", kind: "file" }] });
    expect(adapter.sent).toEqual([{ prompt: "", attachments: [{ path: picked, name: "diagram.png", kind: "image", size: 3 }] }]);
  });

  it("forgets offered paths on new chat and gives text and chips back when sending fails", async () => {
    const dir = tmp();
    const file = path.join(dir, "a.txt");
    writeFileSync(file, "x");
    const port: AttachmentPort = { pick: async () => [file], save: async () => "", resolveUris: async () => [], preview: () => undefined };
    let fail = true;
    const adapter = new FakeAdapter();
    adapter.sendPrompt = async (prompt, attachments) => { if (fail) throw new Error("spawn failed"); adapter.sent.push({ prompt, attachments }); };
    const ui: ChatUiMessage[] = [];
    const setupPort = { current: () => ({ signedIn: true, recording: true, canOpenAdmin: false }), onChange: () => ({ dispose: () => undefined }), signIn: () => undefined, enableCapture: () => undefined, open: () => undefined, signOut: () => undefined };
    const history = new ChatHistoryStore(path.join(dir, "h.json"));
    const chat = new ChatSession({ create: () => adapter } as unknown as AgentRegistry, () => undefined, (m) => ui.push(m), setupPort, history, port);
    const att = [{ path: file, name: "a.txt", kind: "file" }];

    await chat.handle({ type: "pickAttachments" });
    await chat.handle({ type: "prompt", text: "read it", attachments: att });
    expect(ui.at(-1)).toEqual({ type: "restoreAttachments", text: "read it", items: [{ path: file, name: "a.txt", kind: "file" }] });
    // The new chat is written with the message, then removed again; wait for the final (empty) file, not a fixed delay.
    await vi.waitFor(async () => {
      expect(existsSync(path.join(dir, "h.json"))).toBe(true);
      expect(await new ChatHistoryStore(path.join(dir, "h.json")).list()).toEqual([]); // the failed message is not kept
    }, { timeout: 2_000, interval: 10 });

    // Retrying the restored attachment works and is stored once.
    fail = false;
    await chat.handle({ type: "prompt", text: "read it", attachments: att });
    expect(adapter.sent).toEqual([{ prompt: "read it", attachments: [{ path: file, name: "a.txt", kind: "file", size: 1 }] }]);
    // History is written fire-and-forget (mkdir + write + rename); poll instead of a fixed delay, which flaked under load.
    const [saved] = await vi.waitFor(async () => {
      const listed = await new ChatHistoryStore(path.join(dir, "h.json")).list();
      expect(listed.map((c) => c.messageCount)).toEqual([1]);
      return listed;
    }, { timeout: 2_000, interval: 10 });
    expect((await history.get(saved.id))!.messages.map((m) => m.text)).toEqual(["read it"]);
    adapter.sent = [];
    fail = true;

    await chat.handle({ type: "newChat" });
    fail = false;
    await chat.handle({ type: "prompt", text: "read it", attachments: att });
    expect(adapter.sent).toEqual([{ prompt: "read it", attachments: undefined }]);
  });
});
