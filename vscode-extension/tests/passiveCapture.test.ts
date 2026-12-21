import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PromptIQCapture,
  detectExternalCliAgent,
  isRecognizedTestCommand,
  type CapturedAgentEvent
} from "../src/capture";
import { GitWorkspace, parseUnifiedDiffHunks } from "../src/git";
import type { ImageAttachmentMeta, SessionEvent } from "../src/types";

class InMemorySink {
  events: SessionEvent[] = [];
  async enqueue(event: SessionEvent): Promise<void> {
    this.events.push(event);
  }
}

const tempDirs: string[] = [];
function makeTempRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "pq-passive-git-"));
  tempDirs.push(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q");
  git("config", "user.email", "qa@example.com");
  git("config", "user.name", "qa");
  writeFileSync(path.join(dir, "app.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n");
  git("add", "-A");
  git("commit", "-qm", "initial");
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Architecture decoupling invariants", () => {
  const srcDir = path.resolve(__dirname, "../src");

  it("capture.ts has ZERO dependency on agents.ts and ZERO runtime vscode imports", () => {
    const captureSource = readFileSync(path.join(srcDir, "capture.ts"), "utf8");
    expect(captureSource).not.toMatch(/from\s+["']\.\/agents["']/);
    expect(captureSource).not.toMatch(/require\(["']\.\/agents["']\)/);
    expect(captureSource).not.toMatch(/from\s+["']vscode["']/);
  });

  it("all passive v2.0 core modules have ZERO runtime vscode imports", () => {
    const coreModules = [
      "lspBridge.ts",
      "ownershipTracker.ts",
      "activity.ts",
      "statusBar.ts",
      "hudPanel.ts",
      "capture.ts",
      "git.ts",
      "types.ts"
    ];
    for (const mod of coreModules) {
      const content = readFileSync(path.join(srcDir, mod), "utf8");
      expect(content, `${mod} must not import vscode`).not.toMatch(/^\s*import\s+(?!type\b).*from\s+["']vscode["']/m);
    }
  });

  it("PromptIQCapture accepts structural CapturedAgentEvent without importing agents.ts", async () => {
    const sink = new InMemorySink();
    const capture = new PromptIQCapture(sink, { sessionId: "ext-1", userId: "u-1" }, false);
    const structural: CapturedAgentEvent = {
      id: "ev-1",
      sessionId: "cli-sess-1",
      turnId: "t-1",
      provider: "claude",
      model: "claude-sonnet",
      type: "prompt_submitted",
      timestamp: "2026-12-19T12:00:00Z",
      payload: { text: "refactor parser" }
    };
    await capture.onAgentEvent(structural);
    expect(sink.events).toHaveLength(1);
    expect(sink.events[0]).toMatchObject({
      id: "ev-1",
      session_id: "cli-sess-1",
      event_type: "prompt_submitted",
      turn_index: 1
    });
  });
});

describe("PromptIQCapture passive v3.2 event methods", () => {
  it("records onFileViewed with viewport overlap metadata and preserves non-overlap shape", async () => {
    const sink = new InMemorySink();
    const capture = new PromptIQCapture(sink, { sessionId: "s1", userId: "u1" }, false, true, {
      project: { id: "p1", name: "cockpit" }
    });

    await capture.onFileViewed("src/a.ts", "scroll", [10, 40], {
      hunkOverlapRatio: 0.75,
      viewedHunkLines: 15,
      totalHunkLines: 20
    });
    await capture.onFileViewed("src/b.ts", "open");
    await capture.onFileViewed("src/c.ts", "scroll", [1, 30]);

    expect(sink.events[0].event_type).toBe("file_viewed");
    expect(sink.events[0].payload).toMatchObject({
      path: "src/a.ts",
      kind: "scroll",
      source: "user",
      range: { startLine: 10, endLine: 40 },
      start_line: 10,
      end_line: 40,
      hunkOverlapRatio: 0.75,
      viewedHunkLines: 15,
      totalHunkLines: 20,
      project: { id: "p1", name: "cockpit" }
    });
    expect(sink.events[1].payload).toMatchObject({ path: "src/b.ts", kind: "open", source: "user" });
    expect(sink.events[2].payload).toMatchObject({ path: "src/c.ts", kind: "scroll", range: [1, 30] });
  });

  it("records external file changes, passive diff snapshots, undo reverts, and edit-after-AI events", async () => {
    const sink = new InMemorySink();
    const capture = new PromptIQCapture(sink, { sessionId: "s1", userId: "u1" }, true);

    await capture.onExternalFileChanged("src/api.ts", 12);
    await capture.onExternalFileChanged("src/api.ts", 45, "bulk_replace");
    await capture.onPassiveDiffSnapshot({ files: [{ path: "src/api.ts", added: 45, removed: 5 }] }, "terminal_cli", "claude");
    await capture.onUndoRevert("src/api.ts", [10, 20], 8);
    await capture.onEditAfterAi("src/api.ts", [15, 16], "const apiKey = 'sk-1234567890abcdefghijklmnop';", "human_edit_on_ai_lines", 2);
    await capture.onEditAfterAi("src/api.ts", [15, 16], "const ok = true;", "redo", 2);

    expect(sink.events.map((e) => e.event_type)).toEqual([
      "file_changed",
      "file_changed",
      "diff_snapshot",
      "revert",
      "edit_after_accept",
      "edit_after_accept"
    ]);
    expect(sink.events[0].payload).toMatchObject({ path: "src/api.ts", lines_changed: 12, kind: "disk_write", source: "external_ai" });
    expect(sink.events[1].payload).toMatchObject({ kind: "bulk_replace", source: "external_ai" });
    expect(sink.events[2].payload).toMatchObject({ source: "terminal_cli", cli_agent: "claude" });
    expect(sink.events[3].payload).toMatchObject({
      path: "src/api.ts",
      range: [10, 20],
      reason: "undo",
      ai_overlap_lines: 8,
      source: "user"
    });
    // Secret redaction active on new_text!
    expect(String(sink.events[4].payload.new_text)).toContain("[REDACTED]");
    expect(String(sink.events[4].payload.new_text)).not.toContain("sk-1234567890");
    expect(sink.events[5].payload).toMatchObject({ reason: "redo", ai_overlap_lines: 2 });
  });

  it("records diagnostics_snapshot with diagnostics_delta & symbol_anchors, plus circuit breaker, clarity card, micro probe & policy events", async () => {
    const sink = new InMemorySink();
    const capture = new PromptIQCapture(sink, { sessionId: "s1", userId: "u1" }, false);

    const recorded = await capture.onDiagnosticsSnapshot(
      [{ severity: "error", message: "Bad type", file: "src/app.ts", line: 12 }],
      ["src/app.ts"],
      {
        diagnostics_delta: [
          {
            file: "src/app.ts",
            errors_before: 2,
            errors_after: 1,
            warnings_before: 0,
            warnings_after: 0,
            resolved_codes: ["TS2322"],
            new_codes: []
          }
        ],
        symbol_anchors: [{ name: "handler", kind: "function", file: "src/app.ts", startLine: 1, endLine: 25 }]
      }
    );
    expect(recorded).toBe(true);
    expect(sink.events[0].payload).toMatchObject({
      files: ["src/app.ts"],
      diagnostics_delta: [{ file: "src/app.ts", errors_before: 2, errors_after: 1 }],
      symbol_anchors: [{ name: "handler", kind: "function", startLine: 1, endLine: 25 }]
    });

    // Empty extra arrays are omitted cleanly.
    await capture.onDiagnosticsSnapshot([], ["src/app.ts"], { diagnostics_delta: [], symbol_anchors: [] });
    expect(sink.events[1].payload).not.toHaveProperty("diagnostics_delta");
    expect(sink.events[1].payload).not.toHaveProperty("symbol_anchors");

    expect(await capture.onCircuitBreakerTriggered({ breaker_type: "suppression_laundering", file_path: "src/app.ts" })).toBe(true);
    expect(await capture.onClarityCardShown({ id: "cc-1", changed_lines: 150 })).toBe(true);
    expect(await capture.onMicroProbeAnswered({ probe_id: "sp-1", passed: true })).toBe(true);
    expect(await capture.onPolicyApplied({ policy_id: "guardrails", rule_count: 2 })).toBe(true);

    expect(sink.events.slice(2).map((e) => e.event_type)).toEqual([
      "circuit_breaker_triggered",
      "clarity_card_shown",
      "micro_probe_answered",
      "policy_applied"
    ]);
  });

  it("enforces pixel-free privacy invariant on onImageAttachment (strips any base64/pixel/dataUrl fields)", async () => {
    const sink = new InMemorySink();
    const capture = new PromptIQCapture(sink, { sessionId: "s1", userId: "u1" }, true);

    // Adversarial caller passing raw pixel/base64 fields beyond the TypeScript interface.
    const adversarialMeta = {
      mime: "image/png",
      bytes: 48_120,
      width: 1280.9,
      height: 720.2,
      intent_hint: "UI layout screenshot " + "x".repeat(300),
      base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
      dataUrl: "data:image/png;base64,AAAA",
      pixels: [255, 0, 0, 255],
      rawBuffer: Buffer.from("secret-pixels")
    } as unknown as ImageAttachmentMeta;

    expect(await capture.onImageAttachment(adversarialMeta)).toBe(true);
    const payload = sink.events[0].payload;
    expect(Object.keys(payload).sort()).toEqual(["bytes", "height", "intent_hint", "mime", "width"]);
    expect(payload).toEqual({
      mime: "image/png",
      bytes: 48_120,
      width: 1280,
      height: 720,
      intent_hint: ("UI layout screenshot " + "x".repeat(300)).slice(0, 200)
    });
    const serialized = JSON.stringify(sink.events[0]);
    expect(serialized).not.toContain("iVBORw0KGgo");
    expect(serialized).not.toContain("data:image");
    expect(serialized).not.toContain("secret-pixels");

    // Negative/missing dimensions clamp safely.
    await capture.onImageAttachment({ mime: "", bytes: -5, width: -10, height: null });
    expect(sink.events[1].payload).toEqual({
      mime: "image/unknown",
      bytes: 0,
      width: null,
      height: null,
      intent_hint: ""
    });
  });

  it("respects capture consent toggle (enabled=false drops all passive events)", async () => {
    const sink = new InMemorySink();
    const capture = new PromptIQCapture(sink, { sessionId: "s1", userId: "u1" }, false, false);

    expect(await capture.onPassiveDiffSnapshot({ files: [] })).toBe(false);
    expect(await capture.onCircuitBreakerTriggered({ breaker_type: "spin_lock" })).toBe(false);
    expect(await capture.onClarityCardShown({ id: "c1" })).toBe(false);
    expect(await capture.onMicroProbeAnswered({ probe_id: "p1" })).toBe(false);
    expect(await capture.onPolicyApplied({ policy_id: "g1" })).toBe(false);
    expect(await capture.onImageAttachment({ mime: "image/png", bytes: 100 })).toBe(false);
    await capture.onUndoRevert("a.ts", [1, 2], 1);
    expect(sink.events).toHaveLength(0);
  });
});

describe("detectExternalCliAgent & isRecognizedTestCommand", () => {
  it("detects native CLI agents (claude, codex, gemini, aider, cursor-agent) including shell-wrapped & chained invocations", () => {
    expect(detectExternalCliAgent("claude")).toBe("claude");
    expect(detectExternalCliAgent("npx claude -p 'fix auth'")).toBe("claude");
    expect(detectExternalCliAgent("ANTHROPIC_LOG=debug claude --continue")).toBe("claude");
    expect(detectExternalCliAgent("/bin/zsh -lc 'cd repo && codex exec \"add tests\"'")).toBe("codex");
    expect(detectExternalCliAgent("bash -c \"gemini -p 'explain diff'\"")).toBe("gemini");
    expect(detectExternalCliAgent("npx gemini")).toBe("gemini");
    expect(detectExternalCliAgent("aider --yes src/app.py")).toBe("aider");
    expect(detectExternalCliAgent("cursor-agent --model sonnet")).toBe("cursor");

    // Must not false-positive on ordinary commands mentioning agent names as arguments.
    expect(detectExternalCliAgent("echo claude")).toBeNull();
    expect(detectExternalCliAgent("git commit -m 'codex fix'")).toBeNull();
    expect(detectExternalCliAgent("pytest -q tests/test_gemini.py")).toBeNull();
    expect(detectExternalCliAgent("ls -la")).toBeNull();
  });

  it("recognizes test commands including pq-run wrapped invocations and rejects non-tests", () => {
    expect(isRecognizedTestCommand("pytest -q")).toBe(true);
    expect(isRecognizedTestCommand("python3.12 -m pytest tests/")).toBe(true);
    expect(isRecognizedTestCommand("pq-run pytest -q")).toBe(true);
    expect(isRecognizedTestCommand("pq run --profile pytest python3 -m unittest")).toBe(true);
    expect(isRecognizedTestCommand("cd vscode-extension && npx vitest run")).toBe(true);
    expect(isRecognizedTestCommand("cargo test --workspace")).toBe(true);
    expect(isRecognizedTestCommand("go test ./...")).toBe(true);
    expect(isRecognizedTestCommand("./gradlew test")).toBe(true);

    expect(isRecognizedTestCommand("echo pytest")).toBe(false);
    expect(isRecognizedTestCommand("git status")).toBe(false);
    expect(isRecognizedTestCommand(null)).toBe(false);
    expect(isRecognizedTestCommand(42)).toBe(false);
  });
});

describe("parseUnifiedDiffHunks & GitWorkspace.workingTreeSummary", () => {
  it("parses multi-file, multi-hunk, single-line, CRLF, and quoted paths while skipping /dev/null deleted files", () => {
    expect(parseUnifiedDiffHunks("")).toEqual([]);

    const patch = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -10,2 +10,4 @@ function a() {",
      "-const old1 = 1;",
      "-const old2 = 2;",
      "+const n1 = 1;",
      "+const n2 = 2;",
      "+const n3 = 3;",
      "+const n4 = 4;",
      "@@ -40 +42 @@",
      "-return false;",
      "+return true;",
      "diff --git a/src/deleted.ts b/src/deleted.ts",
      "--- a/src/deleted.ts",
      "+++ /dev/null",
      "@@ -1,3 +0,0 @@",
      "-gone1",
      "-gone2",
      "-gone3",
      "diff --git \"a/src/my file.ts\" \"b/src/my file.ts\"",
      "--- \"a/src/my file.ts\"",
      "+++ \"b/src/my file.ts\"",
      "@@ -0,0 +1,2 @@",
      "+export const hi = 1;",
      "+export const bye = 2;"
    ].join("\r\n");

    expect(parseUnifiedDiffHunks(patch)).toEqual([
      { file_path: "src/app.ts", start_line: 10, end_line: 13, added: 4, removed: 2 },
      { file_path: "src/app.ts", start_line: 42, end_line: 42, added: 1, removed: 1 },
      { file_path: "src/my file.ts", start_line: 1, end_line: 2, added: 2, removed: 0 }
    ]);
  });

  it("does not double-count removed lines on pure-deletion hunks (@@ -10,3 +9,0 @@)", () => {
    const pureDeletionPatch = [
      "diff --git a/src/cleanup.ts b/src/cleanup.ts",
      "--- a/src/cleanup.ts",
      "+++ b/src/cleanup.ts",
      "@@ -10,3 +9,0 @@",
      "-const dead1 = 1;",
      "-const dead2 = 2;",
      "-const dead3 = 3;"
    ].join("\n");

    expect(parseUnifiedDiffHunks(pureDeletionPatch)).toEqual([
      { file_path: "src/cleanup.ts", start_line: 9, end_line: 9, added: 0, removed: 3 }
    ]);
  });

  it("preserves removed counts for header-only pure-deletion hunks alongside body-present pure-deletion hunks", () => {
    const headerOnlyAndBodyPatch = [
      "diff --git a/src/trim.ts b/src/trim.ts",
      "--- a/src/trim.ts",
      "+++ b/src/trim.ts",
      "@@ -10,3 +9,0 @@",
      "@@ -30,2 +26,0 @@",
      "-const unusedA = 1;",
      "-const unusedB = 2;",
      "diff --git a/src/tail.ts b/src/tail.ts",
      "--- a/src/tail.ts",
      "+++ b/src/tail.ts",
      "@@ -5 +4,0 @@"
    ].join("\n");

    expect(parseUnifiedDiffHunks(headerOnlyAndBodyPatch)).toEqual([
      { file_path: "src/trim.ts", start_line: 9, end_line: 9, added: 0, removed: 3 },
      { file_path: "src/trim.ts", start_line: 26, end_line: 26, added: 0, removed: 2 },
      { file_path: "src/tail.ts", start_line: 4, end_line: 4, added: 0, removed: 1 }
    ]);
  });

  it("computes read-only workingTreeSummary across modified tracked and untracked source files", async () => {
    const dir = makeTempRepo();
    const ws = new GitWorkspace(dir);

    // Clean working tree returns null.
    expect(await ws.workingTreeSummary()).toBeNull();

    // Modify tracked file + add untracked source file + add ignored binary/lockfile.
    writeFileSync(path.join(dir, "app.ts"), "export const a = 10;\nexport const b = 2;\nexport const c = 30;\nexport const d = 40;\n");
    writeFileSync(path.join(dir, "feature.ts"), "export function feat() {\n  return 42;\n}\n");
    writeFileSync(path.join(dir, "package-lock.json"), "{\"lockfileVersion\":3}\n");

    const summary = await ws.workingTreeSummary(true);
    expect(summary).not.toBeNull();
    expect(summary!.files.map((f) => [f.path, f.status])).toEqual([
      ["app.ts", "modified"],
      ["feature.ts", "added"]
    ]);
    expect(summary!.hunks.some((h) => h.file_path === "app.ts")).toBe(true);
    expect(summary!.hunks.some((h) => h.file_path === "feature.ts" && h.start_line === 1)).toBe(true);
    expect(summary!.totalChangedLines).toBeGreaterThanOrEqual(6);
    expect(summary!.patch).toContain("app.ts");
  });
});
