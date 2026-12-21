import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkingTreeSummary } from "../src/git";
import {
  HudController,
  HudPanelManager,
  compileGuardrailAction,
  detectAgentHookStatus,
  gradeLocalDiffSpotter,
  hudHtml,
  parseLearningResponse,
  shouldTriggerClarityCard,
  synthesizeLocalClarityCard,
  synthesizeLocalDiffSpotter,
  writeLocalGuardrailPolicy,
  type HudHostPort,
  type WebviewPanelLike
} from "../src/hudPanel";
import type { RawDiagnostic } from "../src/lspBridge";
import { emptyQuotaStats } from "../src/statusBar";
import type { HudState, SuppressionAlert, SymbolAnchor } from "../src/types";

const tempDirs: string[] = [];
function makeTempDir(prefix = "pq-hud-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("hudHtml strict CSP & XSS escaping", () => {
  it("enforces strict nonce-based CSP with default-src 'none', zero inline scripts, zero on*= handlers, and external hud.css/hud.js", () => {
    const cspSource = "https://file+.vscode-resource.vscode-cdn.net";
    const scriptUri = `${cspSource}/ext/media/hud.js`;
    const styleUri = `${cspSource}/ext/media/hud.css`;

    const html1 = hudHtml(cspSource, scriptUri, styleUri);
    const html2 = hudHtml(cspSource, scriptUri, styleUri);

    const cspMatch = html1.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
    expect(cspMatch).not.toBeNull();
    const csp = cspMatch![1];
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain(`style-src ${cspSource}`);
    expect(csp).toContain(`img-src ${cspSource}`);
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");

    const nonce1 = csp.match(/script-src 'nonce-([^']+)'/)?.[1];
    const nonce2 = html2.match(/script-src 'nonce-([^']+)'/)?.[1];
    expect(nonce1).toBeTruthy();
    expect(nonce2).toBeTruthy();
    expect(nonce1).not.toBe(nonce2); // unique cryptographic nonce per render

    // External stylesheet and script URIs present with matching nonce.
    expect(html1).toContain(`<link rel="stylesheet" href="${styleUri}">`);
    expect(html1).toContain(`<script nonce="${nonce1}" src="${scriptUri}"></script>`);

    // ZERO inline <script> code: every <script> tag must have src= and empty body.
    const scripts = [...html1.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0][1]).toContain(`nonce="${nonce1}"`);
    expect(scripts[0][1]).toContain(`src="${scriptUri}"`);
    expect(scripts[0][2].trim()).toBe("");

    // ZERO inline on*= event handler attributes and ZERO javascript: URIs.
    expect(html1).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
    expect(html1).not.toMatch(/javascript:/i);
  });

  it("properly HTML-escapes special characters in cspSource, hud.css, and hud.js URIs so attributes cannot be broken", () => {
    const maliciousCsp = `https://cdn.example.com" data-injected="1`;
    const maliciousStyle = `https://cdn.example.com/media/hud.css?v=1&x="><img src=x onerror=alert(1)>`;
    const maliciousScript = `https://cdn.example.com/media/hud.js?v=1&x="><script>alert(1)</script>`;

    const html = hudHtml(maliciousCsp, maliciousScript, maliciousStyle);

    // Must never allow attribute breakout or injected inline scripts / on*= handlers.
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0][2].trim()).toBe("");
    // Escaped forms should appear safely inside attributes.
    expect(html).toContain("&quot;");
    expect(html).toContain("&amp;");
    expect(html).toContain("&lt;");
    expect(html).toContain("&gt;");
  });
});

describe("shouldTriggerClarityCard", () => {
  it("triggers ONLY when changed lines > 120 OR modified files >= 3", () => {
    expect(shouldTriggerClarityCard({ totalChangedLines: 0, filesCount: 0 })).toBe(false);
    expect(shouldTriggerClarityCard({ totalChangedLines: 15, filesCount: 1 })).toBe(false);
    expect(shouldTriggerClarityCard({ totalChangedLines: 120, filesCount: 1 })).toBe(false);
    expect(shouldTriggerClarityCard({ totalChangedLines: 120, filesCount: 2 })).toBe(false);

    expect(shouldTriggerClarityCard({ totalChangedLines: 121, filesCount: 1 })).toBe(true);
    expect(shouldTriggerClarityCard({ totalChangedLines: 5, filesCount: 3 })).toBe(true);
    expect(shouldTriggerClarityCard({ totalChangedLines: 200, filesCount: 4 })).toBe(true);

    // Custom thresholds.
    expect(shouldTriggerClarityCard({ totalChangedLines: 50, filesCount: 1 }, 50, 3)).toBe(false);
    expect(shouldTriggerClarityCard({ totalChangedLines: 51, filesCount: 1 }, 50, 3)).toBe(true);
    expect(shouldTriggerClarityCard({ totalChangedLines: 5, filesCount: 2 }, 120, 2)).toBe(true);
  });
});

describe("synthesizeLocalClarityCard", () => {
  it("generates a 3-part plain-English Clarity Card with LSP symbol anchors and risk hints", () => {
    const summary: WorkingTreeSummary = {
      files: [
        { path: "src/auth/session.ts", added: 95, removed: 20, status: "modified", binary: false },
        { path: "src/api/routes.ts", added: 35, removed: 5, status: "modified", binary: false },
        { path: "src/utils/format.ts", added: 10, removed: 0, status: "modified", binary: false }
      ],
      hunks: [
        { file_path: "src/auth/session.ts", start_line: 12, end_line: 45, added: 95, removed: 20 },
        { file_path: "src/api/routes.ts", start_line: 5, end_line: 30, added: 35, removed: 5 }
      ],
      totalChangedLines: 165,
      patch: ""
    };
    const symbols: SymbolAnchor[] = [
      {
        name: "verifySession",
        kind: "method",
        file: "src/auth/session.ts",
        startLine: 10,
        endLine: 40,
        containerName: "SessionManager"
      },
      {
        name: "registerRoutes",
        kind: "function",
        file: "src/api/routes.ts",
        startLine: 1,
        endLine: 50
      }
    ];
    const diagnostics: RawDiagnostic[] = [
      { severity: "error", message: "Property missing", code: "TS2339", line: 22 }
    ];

    const card = synthesizeLocalClarityCard(summary, symbols, diagnostics, []);
    expect(card.source).toBe("local");
    expect(card.filesCount).toBe(3);
    expect(card.changedLines).toBe(165);
    expect(card.filePath).toBe("src/auth/session.ts");
    expect(card.lineStart).toBe(12);
    expect(card.whatChanged).toContain("Modified 3 files (165 changed lines)");
    expect(card.whatChanged).toContain("SessionManager.verifySession");
    expect(card.whatChanged).toContain("registerRoutes");
    expect(card.hiddenAssumptionsRisks.length).toBeGreaterThanOrEqual(2);
    expect(card.hiddenAssumptionsRisks.length).toBeLessThanOrEqual(3);
    expect(card.hiddenAssumptionsRisks.some((r) => r.includes("security/state-sensitive"))).toBe(true);
    expect(card.hiddenAssumptionsRisks.some((r) => r.includes("1 unresolved LSP error"))).toBe(true);
    expect(card.oneThingToCheck).toContain("src/auth/session.ts:12");
    expect(card.oneThingToCheck).toContain("`verifySession`");
  });

  it("prioritizes suppression laundering alerts in risks and oneThingToCheck", () => {
    const summary: WorkingTreeSummary = {
      files: [{ path: "src/worker.ts", added: 130, removed: 10, status: "modified", binary: false }],
      hunks: [{ file_path: "src/worker.ts", start_line: 50, end_line: 90, added: 130, removed: 10 }],
      totalChangedLines: 140,
      patch: ""
    };
    const alert: SuppressionAlert = {
      kind: "suppression_laundering",
      breaker_type: "suppression_laundering",
      file_path: "src/worker.ts",
      diagnostics_delta: {
        file: "src/worker.ts",
        errors_before: 2,
        errors_after: 0,
        warnings_before: 0,
        warnings_after: 0,
        resolved_codes: ["TS2322"],
        new_codes: []
      },
      findings: [{ kind: "ts_ignore", directive: "@ts-ignore", line: 52, snippet: "// @ts-ignore" }],
      directives: ["@ts-ignore"],
      message: "Suppression laundering detected",
      detected_at: "2026-12-19T12:00:00Z"
    };

    const card = synthesizeLocalClarityCard(summary, [], [], [alert]);
    expect(card.hiddenAssumptionsRisks[0]).toContain("Suppression laundering flagged in src/worker.ts");
    expect(card.oneThingToCheck).toContain("remove @ts-ignore");
  });
});

describe("synthesizeLocalDiffSpotter & gradeLocalDiffSpotter", () => {
  it("builds a clickable diff spotter centered on the highest-risk line and grades right vs wrong selections", () => {
    const patch = [
      "diff --git a/src/auth/query.py b/src/auth/query.py",
      "--- a/src/auth/query.py",
      "+++ b/src/auth/query.py",
      "@@ -1,0 +1,8 @@",
      "+def fetch_user(db, user_id):",
      "+    normalized = str(user_id).strip()",
      "+    # quick lookup",
      "+    sql = 'SELECT * FROM users WHERE id = ' + normalized",
      "+    cursor = db.execute(sql)",
      "+    row = cursor.fetchone()",
      "+    return dict(row) if row else None",
      "+# end"
    ].join("\n");

    const summary: WorkingTreeSummary = {
      files: [{ path: "src/auth/query.py", added: 8, removed: 0, status: "added", binary: false }],
      hunks: [{ file_path: "src/auth/query.py", start_line: 1, end_line: 8, added: 8, removed: 0 }],
      totalChangedLines: 8,
      patch
    };

    const probe = synthesizeLocalDiffSpotter(summary);
    expect(probe).not.toBeNull();
    expect(probe!.filePath).toBe("src/auth/query.py");
    expect(probe!.skillKey).toBe("authn_authz_idor");
    expect(probe!.targetLineNo).toBe(4);
    expect(probe!.lines.map((l) => l.line_no)).toContain(4);
    expect(probe!.source).toBe("local");

    const right = gradeLocalDiffSpotter(probe!, 4);
    expect(right).toMatchObject({
      probeId: probe!.id,
      passed: true,
      selectedLine: 4,
      targetLineNo: 4
    });
    expect(right.feedback).toContain("Spot on");

    const wrong = gradeLocalDiffSpotter(probe!, 2);
    expect(wrong).toMatchObject({
      probeId: probe!.id,
      passed: false,
      selectedLine: 2,
      targetLineNo: 4
    });
    expect(wrong.feedback).toContain("line 4");
  });

  it("returns null for empty patches, test-only patches, or tiny (<3 line) source additions", () => {
    expect(
      synthesizeLocalDiffSpotter({ files: [], hunks: [], totalChangedLines: 0, patch: "" })
    ).toBeNull();

    const testOnlyPatch = [
      "+++ b/tests/auth.test.ts",
      "@@ -1,0 +1,5 @@",
      "+it('works', () => {",
      "+  const token = 'abc';",
      "+  expect(token).toBeTruthy();",
      "+  expect(1).toBe(1);",
      "+});"
    ].join("\n");
    expect(
      synthesizeLocalDiffSpotter({ files: [], hunks: [], totalChangedLines: 5, patch: testOnlyPatch })
    ).toBeNull();

    const twoLinesPatch = [
      "+++ b/src/small.ts",
      "@@ -1,0 +1,2 @@",
      "+const a = 1;",
      "+const b = 2;"
    ].join("\n");
    expect(
      synthesizeLocalDiffSpotter({ files: [], hunks: [], totalChangedLines: 2, patch: twoLinesPatch })
    ).toBeNull();
  });

  it("does not drift line numbers on '\\ No newline at end of file' markers in unified patches", () => {
    const patchWithNoNewline = [
      "diff --git a/src/parser.ts b/src/parser.ts",
      "--- a/src/parser.ts",
      "+++ b/src/parser.ts",
      "@@ -1,3 +1,5 @@",
      " export function parse(raw: string) {",
      "   const trimmed = raw.trim();",
      "-  return trimmed;",
      "\\ No newline at end of file",
      "+  const parsed = eval(trimmed);",
      "+  return parsed;",
      "+}",
      "\\ No newline at end of file"
    ].join("\n");

    const probe = synthesizeLocalDiffSpotter({
      files: [{ path: "src/parser.ts", added: 3, removed: 1, status: "modified", binary: false }],
      hunks: [{ file_path: "src/parser.ts", start_line: 1, end_line: 5, added: 3, removed: 1 }],
      totalChangedLines: 4,
      patch: patchWithNoNewline
    });

    expect(probe).not.toBeNull();
    // Line 1: context, Line 2: context, Line 3: `+  const parsed = eval(trimmed);` (NOT line 4!)
    expect(probe!.targetLineNo).toBe(3);
    expect(probe!.lines).toEqual([
      { line_no: 3, code: "  const parsed = eval(trimmed);" },
      { line_no: 4, code: "  return parsed;" },
      { line_no: 5, code: "}" }
    ]);
  });
});

describe("detectAgentHookStatus", () => {
  it("detects connected, partial, and not_configured states across Claude Code, Codex CLI, and Gemini CLI", async () => {
    const emptyHome = makeTempDir("pq-home-empty-");
    const emptyStatuses = await detectAgentHookStatus(emptyHome);
    expect(emptyStatuses).toHaveLength(3);
    expect(emptyStatuses.every((s) => s.status === "not_configured" && !s.configExists)).toBe(true);

    const home = makeTempDir("pq-home-hooks-");
    // 1. Claude Code: all 12 expected events installed (using nested hooks format)
    const claudeEvents = [
      "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SubagentStart", "SubagentStop",
      "PreCompact", "InstructionsLoaded", "PermissionRequest", "Notification", "SessionStart", "SessionEnd"
    ];
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({
        hooks: Object.fromEntries(
          claudeEvents.map((ev) => [ev, [{ matcher: "*", hooks: [{ type: "command", command: `pq hook claude ${ev}` }] }]])
        )
      })
    );

    // 2. Codex CLI: 2 PromptyQ events + 1 unrelated non-PromptyQ event -> partial (2/7)
    mkdirSync(path.join(home, ".codex"), { recursive: true });
    writeFileSync(
      path.join(home, ".codex", "hooks.json"),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [{ command: "python3 -m promptiq.pq_cli hook codex UserPromptSubmit" }],
          PostToolUse: [{ command: "pq hook codex PostToolUse" }],
          Stop: [{ command: "echo unrelated-hook" }]
        }
      })
    );

    // 3. Gemini CLI: corrupt JSON -> not_configured (configExists: true)
    mkdirSync(path.join(home, ".gemini"), { recursive: true });
    writeFileSync(path.join(home, ".gemini", "settings.json"), "{ invalid json");

    const statuses = await detectAgentHookStatus(home);
    const byAgent = Object.fromEntries(statuses.map((s) => [s.agent, s]));

    expect(byAgent.claude).toMatchObject({
      status: "connected",
      configExists: true,
      expectedEvents: 12
    });
    expect(byAgent.claude.installedEvents).toHaveLength(12);

    expect(byAgent.codex).toMatchObject({
      status: "partial",
      configExists: true,
      expectedEvents: 7,
      installedEvents: ["UserPromptSubmit", "PostToolUse"]
    });

    expect(byAgent.gemini).toMatchObject({
      status: "not_configured",
      configExists: true,
      installedEvents: []
    });
  });
});

describe("writeLocalGuardrailPolicy & compileGuardrailAction path safety", () => {
  it("writes valid JSON policy rules strictly inside .promptyq/policies/", async () => {
    const workspace = makeTempDir("pq-ws-");
    const defaultRes = await writeLocalGuardrailPolicy(workspace);

    expect(defaultRes.filePath).toBe(path.join(workspace, ".promptyq", "policies", "guardrails.json"));
    expect(defaultRes.ruleCount).toBe(2);
    const defaultDoc = JSON.parse(readFileSync(defaultRes.filePath, "utf8")) as {
      version: number;
      rules: Array<{ id: string; action: string }>;
    };
    expect(defaultDoc.version).toBe(1);
    expect(defaultDoc.rules.map((r) => r.id)).toEqual(["no-eval-in-python", "warn-suppression-directives"]);

    const alert: SuppressionAlert = {
      kind: "suppression_laundering",
      breaker_type: "suppression_laundering",
      file_path: "../../etc/passwd",
      diagnostics_delta: {
        file: "src/a.ts",
        errors_before: 1,
        errors_after: 0,
        warnings_before: 0,
        warnings_after: 0,
        resolved_codes: ["TS2322"],
        new_codes: []
      },
      findings: [],
      directives: ["@ts-ignore", "# type: ignore"],
      message: "suppression",
      detected_at: "2026-12-19T00:00:00Z"
    };
    const suppRes = await writeLocalGuardrailPolicy(workspace, [alert]);
    expect(suppRes.filePath).toBe(path.join(workspace, ".promptyq", "policies", "block-suppression-laundering.json"));
    expect(suppRes.ruleCount).toBe(1);
    const suppDoc = JSON.parse(readFileSync(suppRes.filePath, "utf8")) as {
      rules: Array<{ action: string; message: string }>;
    };
    expect(suppDoc.rules[0].action).toBe("deny");
    expect(suppDoc.rules[0].message).toContain("@ts-ignore");
  });

  it("blocks path traversal attempts in remote compiled policy responses and never writes outside .promptyq/policies/", async () => {
    const outer = makeTempDir("pq-outer-");
    const workspace = path.join(outer, "repo");
    mkdirSync(workspace, { recursive: true });

    // Malicious server returns traversal keys in `files` map.
    const traversalFilesFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          policy_id: "../../../evil",
          files: {
            "../../escape1.json": "{\"pwn\":true}",
            ".promptyq/policies/../../escape2.json": "{\"pwn\":true}",
            ".promptyq\\policies\\..\\..\\escape3.json": "{\"pwn\":true}",
            ".promptyq/policies/nested/escape4.json": "{\"pwn\":true}",
            "/tmp/escape5.json": "{\"pwn\":true}"
          }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const res1 = await compileGuardrailAction({
      workspaceRoot: workspace,
      serverUrl: "https://api.promptyq.dev",
      accessToken: "tok",
      fetchImpl: traversalFilesFetch as unknown as typeof fetch
    });
    // All traversal entries skipped -> cleanly fell back to safe local policy inside .promptyq/policies/.
    expect(res1.source).toBe("local");
    expect(res1.filePath.startsWith(path.join(workspace, ".promptyq", "policies") + path.sep)).toBe(true);
    expect(existsSync(path.join(outer, "escape1.json"))).toBe(false);
    expect(existsSync(path.join(workspace, "escape2.json"))).toBe(false);
    expect(existsSync(path.join(workspace, "escape3.json"))).toBe(false);
    expect(existsSync(path.join(workspace, ".promptyq", "policies", "nested", "escape4.json"))).toBe(false);

    // Malicious `policy_id` with `../` traversal when returning `rules` is slug-sanitized inside `.promptyq/policies/`.
    const traversalSlugFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          policy_id: "../../../../etc/cron-pwn",
          rules: [{ id: "r1", action: "warn", pattern: "eval\\(" }]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    const res2 = await compileGuardrailAction({
      workspaceRoot: workspace,
      serverUrl: "https://api.promptyq.dev",
      accessToken: "tok",
      fetchImpl: traversalSlugFetch as unknown as typeof fetch
    });
    expect(res2.source).toBe("remote");
    expect(path.dirname(res2.filePath)).toBe(path.join(workspace, ".promptyq", "policies"));
    expect(path.basename(res2.filePath)).toBe("etc-cron-pwn.json");
    expect(existsSync(path.join(outer, "cron-pwn.json"))).toBe(false);

    // Non-localhost plain HTTP server is refused and falls back to local without calling fetch.
    const httpFetch = vi.fn();
    const res3 = await compileGuardrailAction({
      workspaceRoot: workspace,
      serverUrl: "http://evil.example.com",
      accessToken: "tok",
      fetchImpl: httpFetch as unknown as typeof fetch
    });
    expect(httpFetch).not.toHaveBeenCalled();
    expect(res3.source).toBe("local");
  });

  it("rejects symlink escapes via symlinked .promptyq, symlinked .promptyq/policies, and dangling target symlinks", async () => {
    // 1. Symlinked `.promptyq` pointing outside the workspace
    const outer1 = makeTempDir("pq-sym-outer1-");
    const ws1 = path.join(outer1, "workspace");
    const outside1 = path.join(outer1, "outside");
    mkdirSync(ws1, { recursive: true });
    mkdirSync(outside1, { recursive: true });
    symlinkSync(outside1, path.join(ws1, ".promptyq"));

    await expect(writeLocalGuardrailPolicy(ws1)).rejects.toThrow(/symlink|outside/i);
    expect(existsSync(path.join(outside1, "policies", "guardrails.json"))).toBe(false);

    // 2. Symlinked `.promptyq/policies` pointing outside the workspace
    const outer2 = makeTempDir("pq-sym-outer2-");
    const ws2 = path.join(outer2, "workspace");
    const outside2 = path.join(outer2, "outside");
    mkdirSync(path.join(ws2, ".promptyq"), { recursive: true });
    mkdirSync(outside2, { recursive: true });
    symlinkSync(outside2, path.join(ws2, ".promptyq", "policies"));

    await expect(writeLocalGuardrailPolicy(ws2)).rejects.toThrow(/symlink|outside/i);
    expect(existsSync(path.join(outside2, "guardrails.json"))).toBe(false);

    // 3. Dangling target symlink `.promptyq/policies/guardrails.json -> <outside>/pwned.json`
    const outer3 = makeTempDir("pq-sym-outer3-");
    const ws3 = path.join(outer3, "workspace");
    const outside3 = path.join(outer3, "outside");
    mkdirSync(path.join(ws3, ".promptyq", "policies"), { recursive: true });
    mkdirSync(outside3, { recursive: true });
    const danglingTarget = path.join(outside3, "pwned.json");
    symlinkSync(danglingTarget, path.join(ws3, ".promptyq", "policies", "guardrails.json"));

    await expect(writeLocalGuardrailPolicy(ws3)).rejects.toThrow(/outside/i);
    expect(existsSync(danglingTarget)).toBe(false);
  });

  it("supports exact v3.2 /api/v3/policies/compile response shapes (exports.files and policy_rules)", async () => {
    // Shape A: `exports.files` with `.promptyq/policies/*.json` + `policy_rules` metadata
    const wsA = makeTempDir("pq-v3-exports-");
    const exportsFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          policy_rules: [{ id: "pr-1", rule_key: "no-eval-guardrail" }],
          exports: {
            files: {
              ".promptyq/policies/no-eval-guardrail.json": JSON.stringify({
                version: 1,
                rules: [
                  { id: "r1", action: "deny", scope: "ast", ast_pattern: "eval_call" },
                  { id: "r2", action: "warn", scope: "diff", pattern: "@ts-ignore" }
                ]
              })
            }
          }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const resA = await compileGuardrailAction({
      workspaceRoot: wsA,
      serverUrl: "https://api.promptyq.dev",
      accessToken: "tok",
      fetchImpl: exportsFetch as unknown as typeof fetch
    });
    expect(resA).toMatchObject({
      source: "remote",
      policyId: "no-eval-guardrail",
      ruleCount: 2,
      filePath: path.join(wsA, ".promptyq", "policies", "no-eval-guardrail.json")
    });
    expect(JSON.parse(readFileSync(resA.filePath, "utf8")).rules).toHaveLength(2);

    // Shape B: `policy_rules` only with structured `pattern_json` and `pattern` objects
    const wsB = makeTempDir("pq-v3-rules-");
    const rulesFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          policy_rules: [
            {
              id: "pr-2",
              rule_key: "sql-concat-ban",
              pattern_json: JSON.stringify({
                version: 1,
                rules: [{ id: "sql-1", action: "deny", scope: "diff", pattern: "SELECT .+\\+" }]
              })
            },
            {
              id: "pr-3",
              rule_key: "bare-except-ban",
              pattern: {
                version: 1,
                rules: [
                  { id: "exc-1", action: "warn", scope: "diff", pattern: "except:\\s*pass" },
                  { id: "exc-2", action: "warn", scope: "diff", pattern: "# type: ignore" }
                ]
              }
            }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const resB = await compileGuardrailAction({
      workspaceRoot: wsB,
      serverUrl: "https://api.promptyq.dev",
      accessToken: "tok",
      fetchImpl: rulesFetch as unknown as typeof fetch
    });
    expect(resB).toMatchObject({
      source: "remote",
      policyId: "sql-concat-ban",
      ruleCount: 3,
      filePath: path.join(wsB, ".promptyq", "policies", "sql-concat-ban.json")
    });
    expect(existsSync(path.join(wsB, ".promptyq", "policies", "bare-except-ban.json"))).toBe(true);
  });
});

describe("parseLearningResponse, HudController & HudPanelManager", () => {
  it("parses exact v3.2 /api/v3/me/learning envelope (clarity_cards + micro_probes), filters dismissed, and prioritizes active items", () => {
    const v3Learning = {
      clarity_cards: [
        {
          id: "cc-dismissed",
          status: "dismissed",
          title: "Old Dismissed Card",
          file_path: "src/old.ts",
          payload: { what_changed: "Should be ignored." }
        },
        {
          id: "cc-completed",
          status: "completed",
          title: "Completed Card",
          file_path: "src/done.ts",
          payload: { what_changed: "Already done." }
        },
        {
          id: "cc-active",
          status: "active",
          title: "Active Auth Diff",
          file_path: "src/auth.ts",
          line_start: 12,
          line_end: 44,
          payload: {
            changed_lines: 155,
            modified_source_files: ["src/auth.ts", "src/session.ts", "src/csrf.ts"],
            what_changed: "Updated CSRF verification middleware.",
            hidden_assumptions_risks: ["Assumes Origin header is present on POST."],
            one_thing_to_check: "Confirm bearer-only requests remain exempt."
          }
        }
      ],
      daily_micro_lesson: { id: "ml-1", title: "CSRF invariants" },
      micro_probes: [
        {
          id: "mp-dismissed",
          status: "dismissed",
          kind: "diff_spotter",
          payload: { lines: [{ line_no: 1, code: "skip()" }], target_line_no: 1 }
        },
        {
          id: "mp-completed",
          status: "completed",
          kind: "diff_spotter",
          file_path: "src/old.ts",
          payload: { lines: [{ line_no: 5, code: "done()" }], target_line_no: 5 }
        },
        {
          id: "mp-active",
          status: "unread",
          kind: "diff_spotter",
          title: "Spot CSRF bypass",
          skill_key: "authn_authz_idor",
          file_path: "src/csrf.ts",
          payload: {
            prompt: "Select the line that weakens CSRF enforcement:",
            lines: [
              { line_no: 20, code: "const origin = req.headers.origin;" },
              { line_no: 21, code: "if (!origin) return next();" }
            ],
            target_line_no: 21,
            accepted_lines: [21],
            explanation: "Allowing missing Origin lets non-CORS form submissions bypass CSRF."
          }
        }
      ],
      catches_log: []
    };

    const parsed = parseLearningResponse(v3Learning);
    expect(parsed.clarityCard).toMatchObject({
      id: "cc-active",
      title: "Active Auth Diff",
      filePath: "src/auth.ts",
      filesCount: 3,
      changedLines: 155,
      source: "remote"
    });
    expect(parsed.diffSpotter).toMatchObject({
      id: "mp-active",
      title: "Spot CSRF bypass",
      skillKey: "authn_authz_idor",
      filePath: "src/csrf.ts",
      targetLineNo: 21,
      source: "remote"
    });

    // Also supports nested `{ learning: { clarity_cards, micro_probes } }` envelope.
    const nested = parseLearningResponse({ learning: { micro_probes: [v3Learning.micro_probes[2]] } });
    expect(nested.diffSpotter?.id).toBe("mp-active");
  });
  it("parses remote learning artifacts and handles HudController probe answer/dismiss + HudPanelManager lifecycle", async () => {
    const parsed = parseLearningResponse({
      artifacts: [
        {
          id: "cc-1",
          kind: "clarity_card",
          title: "Auth Refactor",
          file_path: "src/auth.ts",
          line_start: 10,
          line_end: 50,
          payload: {
            changed_lines: 145,
            modified_source_files: ["src/auth.ts", "src/token.ts"],
            what_changed: "Refactored JWT checks.",
            hidden_assumptions_risks: ["Assumes clock skew < 30s"],
            one_thing_to_check: "Verify aud claim."
          }
        },
        {
          id: "sp-1",
          kind: "diff_spotter",
          title: "Spot JWT bug",
          file_path: "src/auth.ts",
          payload: {
            prompt: "Pick the risky line:",
            lines: [
              { line_no: 10, code: "const header = parse(tok);" },
              { line_no: 11, code: "if (alg === 'none') return true;" }
            ],
            target_line_no: 11,
            accepted_lines: [11],
            explanation: "alg=none bypasses signature verification."
          }
        }
      ]
    });
    expect(parsed.clarityCard?.id).toBe("cc-1");
    expect(parsed.diffSpotter?.id).toBe("sp-1");
    expect(parseLearningResponse(null)).toEqual({ clarityCard: null, diffSpotter: null });

    const workspace = makeTempDir("pq-hud-ctrl-");
    const home = makeTempDir("pq-hud-home-");
    const posted: Array<{ type: "state"; state: HudState }> = [];
    const recorded: string[] = [];
    let msgListener: ((raw: unknown) => void) | undefined;
    let disposeListener: (() => void) | undefined;

    const patch = [
      "+++ b/src/auth/verify.ts",
      "@@ -1,0 +1,6 @@",
      "+export function check(raw: string) {",
      "+  const parts = raw.split('.');",
      "+  const decoded = eval(parts[1]);",
      "+  if (!decoded) return false;",
      "+  return decoded.valid === true;",
      "+}"
    ].join("\n");

    const host: HudHostPort = {
      getMode: () => "passive",
      getAuthState: () => ({ signedIn: false, recording: false, serverUrl: "" }),
      getProject: () => ({ id: "p1", name: "demo" }),
      getWorkspaceRoot: () => workspace,
      getShowClarityCards: () => true,
      getClarityCardMinLines: () => 120,
      getStats: async () => emptyQuotaStats(),
      getWorkingTreeSummary: async () => ({
        files: [{ path: "src/auth/verify.ts", added: 130, removed: 0, status: "added", binary: false }],
        hunks: [{ file_path: "src/auth/verify.ts", start_line: 1, end_line: 6, added: 6, removed: 0 }],
        totalChangedLines: 130,
        patch
      }),
      getSymbolAnchors: () => [],
      getCurrentDiagnostics: () => [],
      getSuppressionAlerts: () => [],
      dismissSuppressionAlert: () => recorded.push("dismissSuppression"),
      recordClarityCardShown: async () => {
        recorded.push("clarityCardShown");
      },
      recordMicroProbeAnswered: async (_probe, grade) => {
        recorded.push(`probeAnswered:${grade.passed}`);
      },
      recordPolicyApplied: async () => {
        recorded.push("policyApplied");
      },
      runPqInit: () => recorded.push("runPqInit"),
      openDashboard: () => recorded.push("openDashboard"),
      copyQuotaReceipt: async () => {
        recorded.push("copyReceipt");
      },
      openFileAtLine: async (fp, line) => {
        recorded.push(`openFile:${fp}:${line}`);
      },
      signIn: () => recorded.push("signIn"),
      enableCapture: () => recorded.push("enableCapture"),
      homeDir: home
    };

    const panel: WebviewPanelLike & { revealed: number } = {
      revealed: 0,
      webview: {
        cspSource: "vscode-resource:",
        html: "",
        postMessage: (m) => {
          posted.push(m as { type: "state"; state: HudState });
          return true;
        },
        onDidReceiveMessage: (fn) => {
          msgListener = fn;
          return { dispose: () => undefined };
        }
      },
      reveal: () => {
        panel.revealed += 1;
      },
      onDidDispose: (fn) => {
        disposeListener = fn;
        return { dispose: () => undefined };
      },
      dispose: () => {
        disposeListener?.();
      }
    };

    const manager = new HudPanelManager(host, () => ({
      panel,
      scriptUri: "vscode-resource:/hud.js",
      styleUri: "vscode-resource:/hud.css"
    }));
    expect(manager.isOpen()).toBe(false);
    await manager.open();
    expect(manager.isOpen()).toBe(true);
    expect(panel.webview.html).toContain("default-src 'none'");
    expect(posted.at(-1)?.state.clarityCard).not.toBeNull();
    expect(posted.at(-1)?.state.diffSpotter?.targetLineNo).toBe(3);
    expect(recorded).toContain("clarityCardShown");

    // Second open reveals existing panel instead of creating a new one.
    await manager.open(true);
    expect(panel.revealed).toBe(1);

    // Answer the probe via direct controller interaction.
    const ctrl = new HudController(host, (m) => posted.push(m));
    await ctrl.refresh();
    await ctrl.handleMessage({ type: "answerProbe", selectedLine: 3 });
    expect(recorded).toContain("probeAnswered:true");
    // Double-answering same probe is idempotent (no duplicate recording).
    const countBefore = recorded.filter((r) => r.startsWith("probeAnswered")).length;
    await ctrl.handleMessage({ type: "answerProbe", selectedLine: 1 });
    expect(recorded.filter((r) => r.startsWith("probeAnswered")).length).toBe(countBefore);

    await ctrl.handleMessage({ type: "compileGuardrail" });
    expect(recorded).toContain("policyApplied");
    await ctrl.handleMessage({ type: "openFile", filePath: "src/auth/verify.ts", line: 3 });
    expect(recorded).toContain("openFile:src/auth/verify.ts:3");

    expect(msgListener).toBeDefined();
    manager.dispose();
    expect(manager.isOpen()).toBe(false);
  });
});
