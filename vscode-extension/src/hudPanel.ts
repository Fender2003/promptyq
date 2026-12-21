import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import type { WorkingTreeSummary } from "./git";
import type { RawDiagnostic } from "./lspBridge";
import { isSafeEndpoint } from "./uploader";
import type {
  AgentHookStatus,
  ClarityCardData,
  DiffSpotterGrade,
  DiffSpotterLine,
  DiffSpotterProbe,
  HudState,
  PromptyQMode,
  QuotaStatsSnapshot,
  SuppressionAlert,
  SymbolAnchor
} from "./types";

const AGENT_HOOK_SPECS: ReadonlyArray<{
  agent: "claude" | "codex" | "gemini";
  label: string;
  relPath: string[];
  expectedEvents: readonly string[];
}> = [
  {
    agent: "claude",
    label: "Claude Code",
    relPath: [".claude", "settings.json"],
    expectedEvents: [
      "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SubagentStart", "SubagentStop",
      "PreCompact", "InstructionsLoaded", "PermissionRequest", "Notification", "SessionStart", "SessionEnd"
    ]
  },
  {
    agent: "codex",
    label: "Codex CLI",
    relPath: [".codex", "hooks.json"],
    expectedEvents: [
      "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionStart", "SessionEnd", "PermissionRequest"
    ]
  },
  {
    agent: "gemini",
    label: "Gemini CLI",
    relPath: [".gemini", "settings.json"],
    expectedEvents: [
      "BeforeAgent", "BeforeModel", "BeforeTool", "AfterTool", "AfterAgent",
      "PreCompress", "Notification", "SessionStart", "SessionEnd"
    ]
  }
];

const SENSITIVE_PATH_RE = /(?:^|\/)(?:auth|security|token|session|payment|billing|migration|migrations|schema|sql|crypto|secret|permission|rbac|acl|middleware|webhook|oauth|login|password|admin|env)/i;
const TEST_PATH_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:\.test\.|\.spec\.|_test\.|test_[^/]+\.py$)/i;
const HIGH_RISK_CODE_RE = /(?:\beval\s*\(|\bexec\s*\(|shell\s*=\s*True|dangerouslySetInnerHTML|innerHTML\s*=|SELECT\s+.+\+|DELETE\s+FROM|DROP\s+TABLE|password|secret|token|jwt|auth|cors|origin|@ts-ignore|#\s*type:\s*ignore|eslint-disable|except\s*:\s*pass|chmod\s+777|verify\s*=\s*False)/i;

function isPromptyQHookEntry(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null) {
    return false;
  }
  const rec = entry as Record<string, unknown>;
  if (
    typeof rec.command === "string" &&
    (rec.command.includes("pq hook ") ||
      rec.command.includes("promptyq_client.cli hook ") ||
      rec.command.includes("promptiq.pq_cli hook "))
  ) {
    return true;
  }
  if (Array.isArray(rec.hooks)) {
    return rec.hooks.some((nested) => isPromptyQHookEntry(nested));
  }
  return false;
}

/**
 * Inspects local hook installation status for Claude Code, Codex CLI, and Gemini CLI.
 * Mirrors `check_hooks_installed` in `promptiq/pq_hooks.py` without mutating any files.
 */
export async function detectAgentHookStatus(
  homeDir: string = homedir(),
  readTextFile: (p: string) => Promise<string> = (p) => readFile(p, "utf8")
): Promise<AgentHookStatus[]> {
  const results: AgentHookStatus[] = [];
  for (const spec of AGENT_HOOK_SPECS) {
    const configPath = path.join(homeDir, ...spec.relPath);
    let configExists = false;
    const installedEvents: string[] = [];
    try {
      const raw = await readTextFile(configPath);
      configExists = true;
      const parsed = JSON.parse(raw) as { hooks?: Record<string, unknown> };
      const hooks = parsed && typeof parsed === "object" ? parsed.hooks : undefined;
      if (hooks && typeof hooks === "object") {
        for (const ev of spec.expectedEvents) {
          const entries = hooks[ev];
          if (Array.isArray(entries) && entries.some((entry) => isPromptyQHookEntry(entry))) {
            installedEvents.push(ev);
          }
        }
      }
    } catch {
      // Missing or invalid config file -> reported as not_configured.
    }
    const status: AgentHookStatus["status"] =
      installedEvents.length >= spec.expectedEvents.length
        ? "connected"
        : installedEvents.length > 0
          ? "partial"
          : "not_configured";
    results.push({
      agent: spec.agent,
      label: spec.label,
      configPath,
      configExists,
      installedEvents,
      expectedEvents: spec.expectedEvents.length,
      status
    });
  }
  return results;
}

/**
 * Clarity Cards trigger ONLY on complex diffs (>120 lines by default OR >=3 modified files)
 * so developers are never distracted on trivial edits.
 */
export function shouldTriggerClarityCard(
  diffStats: { totalChangedLines: number; filesCount: number },
  minLines = 120,
  minFiles = 3
): boolean {
  return diffStats.totalChangedLines > minLines || diffStats.filesCount >= minFiles;
}

function stableId(prefix: string, ...parts: Array<string | number>): string {
  const hash = createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 12);
  return `${prefix}_${hash}`;
}

/**
 * Synthesizes a 3-part Plain-English Clarity Card locally from git diff stats + LSP symbol anchors
 * when offline or when `/api/v3/me/learning` has no remote card.
 */
export function synthesizeLocalClarityCard(
  summary: WorkingTreeSummary,
  symbols: ReadonlyArray<SymbolAnchor> = [],
  diagnostics: ReadonlyArray<RawDiagnostic> = [],
  suppressionAlerts: ReadonlyArray<SuppressionAlert> = []
): ClarityCardData {
  const files = [...summary.files].sort((a, b) => (b.added + b.removed) - (a.added + a.removed));
  const sourceFiles = files.filter((f) => !TEST_PATH_RE.test(f.path));
  const testFiles = files.filter((f) => TEST_PATH_RE.test(f.path));
  const primary = sourceFiles[0] ?? files[0];
  const primaryPath = primary?.path ?? "workspace";
  const topFiles = files.slice(0, 3).map((f) => `${f.path} (+${f.added}/-${f.removed})`);

  // Identify LSP symbols overlapping changed diff hunks.
  const touchedSymbols: string[] = [];
  const seenSyms = new Set<string>();
  for (const hunk of summary.hunks) {
    for (const sym of symbols) {
      if (sym.file !== hunk.file_path) continue;
      if (sym.endLine >= hunk.start_line && sym.startLine <= hunk.end_line) {
        const label = sym.containerName ? `${sym.containerName}.${sym.name}` : sym.name;
        if (!seenSyms.has(label)) {
          seenSyms.add(label);
          touchedSymbols.push(label);
        }
      }
    }
  }

  // 1. What actually changed
  const symbolText = touchedSymbols.length > 0
    ? ` Touched symbols: ${touchedSymbols.slice(0, 5).join(", ")}${touchedSymbols.length > 5 ? "…" : ""}.`
    : "";
  const whatChanged =
    `Modified ${files.length} file${files.length === 1 ? "" : "s"} (${summary.totalChangedLines} changed lines): ` +
    `${topFiles.join(", ")}${files.length > 3 ? ` (+${files.length - 3} more)` : ""}.${symbolText}`;

  // 2. Hidden assumptions / risks
  const risks: string[] = [];
  if (suppressionAlerts.length > 0) {
    const topAlert = suppressionAlerts[0];
    risks.push(
      `Suppression laundering flagged in ${topAlert.file_path} (${topAlert.directives.join(", ")}) — diagnostics dropped without a verified fix.`
    );
  }
  const sensitiveFiles = files.filter((f) => SENSITIVE_PATH_RE.test(f.path)).map((f) => f.path);
  if (sensitiveFiles.length > 0) {
    risks.push(
      `Touches security/state-sensitive surface (${sensitiveFiles.slice(0, 2).join(", ")}); verify authorization, input validation, and rollback behavior.`
    );
  }
  const modifiedSet = new Set(files.map((f) => f.path));
  const activeErrors = diagnostics.filter((d) => d.severity === "error");
  if (activeErrors.length > 0) {
    risks.push(
      `${activeErrors.length} unresolved LSP error${activeErrors.length === 1 ? "" : "s"} currently active in the workspace.`
    );
  }
  if (sourceFiles.length > 0 && testFiles.length === 0 && risks.length < 3) {
    risks.push("No test files were modified alongside this complex diff — regressions in edge cases may go undetected.");
  }
  if (risks.length === 0) {
    risks.push(
      `Multi-hunk change (${summary.totalChangedLines} lines across ${files.length} file${files.length === 1 ? "" : "s"}) may carry unstated caller or boundary assumptions.`
    );
  }

  // 3. 1 thing to double-check before accepting
  let checkFile = primaryPath;
  if (suppressionAlerts.length > 0 && modifiedSet.has(suppressionAlerts[0].file_path)) {
    checkFile = suppressionAlerts[0].file_path;
  } else if (sensitiveFiles.length > 0) {
    checkFile = sensitiveFiles[0];
  }
  const checkHunk = summary.hunks.find((h) => h.file_path === checkFile) ?? summary.hunks[0];
  const lineStart = checkHunk?.start_line ?? 1;
  const lineEnd = checkHunk?.end_line ?? lineStart;
  const checkSym = symbols.find(
    (s) => s.file === checkFile && s.endLine >= lineStart && s.startLine <= lineEnd
  );
  const symNote = checkSym ? ` inside ${checkSym.kind} \`${checkSym.name}\`` : "";
  const oneThingToCheck = suppressionAlerts.length > 0
    ? `Inspect ${checkFile}:${lineStart} — remove ${suppressionAlerts[0].directives.join(", ")} and address the underlying compiler/test failure before accepting.`
    : `Inspect ${checkFile}:${lineStart}${symNote} and verify boundary inputs, error paths, and downstream callers before accepting.`;

  return {
    id: stableId("local_clarity", primaryPath, files.length, summary.totalChangedLines),
    title: `Diff Clarity Card: ${primaryPath}${files.length > 1 ? ` (+${files.length - 1} files)` : ""}`,
    filePath: checkFile,
    lineStart,
    lineEnd,
    changedLines: summary.totalChangedLines,
    filesCount: files.length,
    whatChanged,
    hiddenAssumptionsRisks: risks.slice(0, 3),
    oneThingToCheck,
    source: "local"
  };
}

/**
 * Synthesizes an opt-in 15-second Diff Spotter from the current unified patch when offline.
 * Picks an 8–12 line window around the highest-risk added line so developers can practice spotting risks.
 */
export function synthesizeLocalDiffSpotter(summary: WorkingTreeSummary): DiffSpotterProbe | null {
  if (!summary.patch) {
    return null;
  }
  const perFileAdded = new Map<string, DiffSpotterLine[]>();
  let currentFile: string | null = null;
  let currentLine = 0;

  for (const rawLine of summary.patch.split(/\r?\n/)) {
    if (rawLine.startsWith("diff --git ")) {
      currentFile = null;
      continue;
    }
    if (rawLine.startsWith("+++ ")) {
      const target = rawLine.slice(4).trim();
      currentFile = target === "/dev/null" ? null : target.replace(/^"|"$/g, "").replace(/^b\//, "");
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(rawLine);
      currentLine = m ? Number.parseInt(m[1], 10) : 1;
      continue;
    }
    if (!currentFile || rawLine.startsWith("\\")) {
      continue;
    }
    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      const code = rawLine.slice(1);
      if (code.trim()) {
        const list = perFileAdded.get(currentFile) ?? [];
        list.push({ line_no: currentLine, code: code.slice(0, 160) });
        perFileAdded.set(currentFile, list);
      }
      currentLine += 1;
    } else if (!rawLine.startsWith("-")) {
      currentLine += 1;
    }
  }

  let bestFile: string | null = null;
  let bestLines: DiffSpotterLine[] = [];
  let bestTargetIdx = -1;

  for (const [file, lines] of perFileAdded) {
    if (TEST_PATH_RE.test(file) || lines.length < 3) {
      continue;
    }
    const riskIdx = lines.findIndex((l) => HIGH_RISK_CODE_RE.test(l.code));
    if (riskIdx >= 0) {
      bestFile = file;
      bestLines = lines;
      bestTargetIdx = riskIdx;
      break;
    }
    if (!bestFile || lines.length > bestLines.length) {
      bestFile = file;
      bestLines = lines;
      bestTargetIdx = Math.floor(lines.length / 2);
    }
  }

  if (!bestFile || bestLines.length < 3 || bestTargetIdx < 0) {
    return null;
  }

  const windowSize = Math.min(12, Math.max(6, bestLines.length));
  const half = Math.floor(windowSize / 2);
  const start = Math.max(0, Math.min(bestTargetIdx - half, Math.max(0, bestLines.length - windowSize)));
  const snippet = bestLines.slice(start, start + windowSize);
  const target = bestLines[bestTargetIdx];

  return {
    id: stableId("local_spotter", bestFile, target.line_no),
    title: `15s Diff Spotter: ${bestFile}`,
    skillKey: SENSITIVE_PATH_RE.test(bestFile) ? "authn_authz_idor" : "fail_safe_errors",
    filePath: bestFile,
    lineStart: snippet[0].line_no,
    lineEnd: snippet[snippet.length - 1].line_no,
    estimatedSeconds: 15,
    prompt: `Click the line in ${bestFile} that carries the highest production risk or unverified assumption:`,
    lines: snippet,
    targetLineNo: target.line_no,
    acceptedLines: [target.line_no],
    explanation: `Line ${target.line_no} in ${bestFile} introduces a critical control/boundary operation that warrants explicit review.`,
    remediation: "Verify input bounds, error handling, and authorization scope at this line before merging.",
    source: "local"
  };
}

/** Deterministic zero-token grading for 15-second Diff Spotter probes. */
export function gradeLocalDiffSpotter(probe: DiffSpotterProbe, selectedLine: number): DiffSpotterGrade {
  const target = probe.targetLineNo ?? probe.acceptedLines?.[0] ?? probe.lineStart;
  const accepted = probe.acceptedLines && probe.acceptedLines.length > 0 ? probe.acceptedLines : [target];
  const passed = accepted.includes(selectedLine);
  const explanation = probe.explanation ?? "";
  const remediation = probe.remediation ?? "";
  return {
    probeId: probe.id,
    passed,
    selectedLine,
    targetLineNo: target,
    feedback: passed
      ? `Spot on — line ${selectedLine} is the exact risk anchor.`
      : `Good check — the key risk is on line ${target}. ${explanation}`.trim(),
    explanation,
    remediation
  };
}

function asObj(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Parses remote Clarity Card & Diff Spotter artifacts from `GET /api/v3/me/learning`
 * (`{clarity_cards, daily_micro_lesson, micro_probes, catches_log}`) or legacy artifact envelopes.
 */
export function parseLearningResponse(raw: unknown): {
  clarityCard: ClarityCardData | null;
  diffSpotter: DiffSpotterProbe | null;
} {
  const root = asObj(raw);
  if (!root) {
    return { clarityCard: null, diffSpotter: null };
  }

  const sources: Record<string, unknown>[] = [root];
  const nestedLearning = asObj(root.learning);
  if (nestedLearning) {
    sources.push(nestedLearning);
  }

  const artifacts: Record<string, unknown>[] = [];
  for (const src of sources) {
    for (const listKey of ["artifacts", "clarity_cards", "micro_probes", "probes", "items"]) {
      const candidate = src[listKey];
      if (Array.isArray(candidate)) {
        for (const item of candidate) {
          const obj = asObj(item);
          if (!obj) continue;
          if (listKey === "clarity_cards" && !obj.kind) {
            artifacts.push({ kind: "clarity_card", ...obj });
          } else {
            artifacts.push(obj);
          }
        }
      }
    }
    const singleCard = asObj(src.clarity_card) ?? asObj(src.clarityCard);
    if (singleCard) artifacts.push({ kind: "clarity_card", ...singleCard });
    const singleProbe = asObj(src.diff_spotter) ?? asObj(src.diffSpotter);
    if (singleProbe) artifacts.push({ kind: "diff_spotter", ...singleProbe });
  }

  // Filter out explicitly dismissed items and prefer unread/active items before completed ones.
  const activeArtifacts = artifacts.filter((item) => String(item.status ?? "").toLowerCase() !== "dismissed");
  const orderedArtifacts = [
    ...activeArtifacts.filter((item) => String(item.status ?? "").toLowerCase() !== "completed"),
    ...activeArtifacts.filter((item) => String(item.status ?? "").toLowerCase() === "completed")
  ];

  let clarityCard: ClarityCardData | null = null;
  let diffSpotter: DiffSpotterProbe | null = null;

  for (const item of orderedArtifacts) {
    const kind = String(item.kind ?? "");
    const payload = asObj(item.payload) ?? item;
    if (!clarityCard && (kind === "clarity_card" || "what_changed" in payload || "whatChanged" in payload)) {
      const risksRaw = payload.hidden_assumptions_risks ?? payload.hiddenAssumptionsRisks;
      const risks = Array.isArray(risksRaw)
        ? risksRaw.map((r) => String(r)).filter(Boolean)
        : typeof risksRaw === "string" && risksRaw.trim()
          ? [risksRaw.trim()]
          : [];
      const modFiles = payload.modified_source_files;
      clarityCard = {
        id: String(item.id ?? stableId("remote_clarity", String(item.file_path ?? "diff"))),
        title: String(item.title ?? "Diff Clarity Card"),
        filePath: String(item.file_path ?? payload.file_path ?? ""),
        lineStart: Number(item.line_start ?? payload.line_start ?? 1) || 1,
        lineEnd: Number(item.line_end ?? payload.line_end ?? 1) || 1,
        changedLines: Number(payload.changed_lines ?? payload.changedLines ?? 0) || 0,
        filesCount: Array.isArray(modFiles) ? modFiles.length : Number(payload.files_count ?? 1) || 1,
        whatChanged: String(payload.what_changed ?? payload.whatChanged ?? ""),
        hiddenAssumptionsRisks: risks,
        oneThingToCheck: String(payload.one_thing_to_check ?? payload.oneThingToCheck ?? ""),
        source: "remote"
      };
    } else if (!diffSpotter && (kind === "diff_spotter" || Array.isArray(payload.lines))) {
      const rawLines = Array.isArray(payload.lines) ? payload.lines : [];
      const lines: DiffSpotterLine[] = rawLines
        .map((entry) => {
          const obj = asObj(entry);
          if (!obj) return null;
          const lineNo = Number(obj.line_no ?? obj.lineNo ?? obj.line);
          const code = String(obj.code ?? obj.text ?? "");
          return Number.isFinite(lineNo) ? { line_no: lineNo, code } : null;
        })
        .filter((l): l is DiffSpotterLine => l !== null);
      if (lines.length > 0) {
        const targetLineNo = Number(payload.target_line_no ?? payload.targetLineNo);
        const acceptedRaw = payload.accepted_lines ?? payload.acceptedLines;
        diffSpotter = {
          id: String(item.id ?? stableId("remote_spotter", String(item.file_path ?? "diff"))),
          title: String(item.title ?? "15s Diff Spotter"),
          skillKey: String(item.skill_key ?? payload.skill_key ?? "active_comprehension"),
          filePath: String(item.file_path ?? payload.file_path ?? ""),
          lineStart: Number(item.line_start ?? lines[0].line_no) || lines[0].line_no,
          lineEnd: Number(item.line_end ?? lines[lines.length - 1].line_no) || lines[lines.length - 1].line_no,
          estimatedSeconds: Number(payload.estimated_seconds ?? 15) || 15,
          prompt: String(payload.prompt ?? "Click the line carrying the highest production risk:"),
          lines,
          targetLineNo: Number.isFinite(targetLineNo) ? targetLineNo : undefined,
          acceptedLines: Array.isArray(acceptedRaw)
            ? acceptedRaw.map((n) => Number(n)).filter((n) => Number.isFinite(n))
            : undefined,
          explanation: typeof payload.explanation === "string" ? payload.explanation : undefined,
          remediation: typeof payload.remediation === "string" ? payload.remediation : undefined,
          source: "remote"
        };
      }
    }
  }

  return { clarityCard, diffSpotter };
}

function safePolicySlug(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 56);
  return cleaned || "guardrails";
}

function resolveCanonicalPath(targetPath: string, depth = 0): string {
  if (depth > 32) {
    throw new Error(`Too many symlink levels while resolving ${targetPath}`);
  }
  const abs = path.resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    // Path does not exist yet or is a dangling symlink — walk up to the nearest existing ancestor.
  }
  const suffix: string[] = [];
  let cur = abs;
  while (true) {
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        const linkTarget = readlinkSync(cur);
        const nextAbs = path.resolve(path.dirname(cur), linkTarget);
        const resolvedLink = resolveCanonicalPath(nextAbs, depth + 1);
        return suffix.length > 0 ? path.join(resolvedLink, ...suffix.reverse()) : resolvedLink;
      }
      const realAncestor = realpathSync(cur);
      return suffix.length > 0 ? path.join(realAncestor, ...suffix.reverse()) : realAncestor;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return abs;
      }
      suffix.push(path.basename(cur));
      cur = parent;
    }
  }
}

function assertInsidePoliciesDir(workspaceRoot: string, policiesDir: string, fileName: string): string {
  const base = path.resolve(policiesDir);
  const resolved = path.resolve(base, fileName);
  if (!resolved.startsWith(`${base}${path.sep}`)) {
    throw new Error(`Refusing to write policy outside ${base}`);
  }
  const realWorkspace = resolveCanonicalPath(workspaceRoot);
  const expectedRealPoliciesDir = path.join(realWorkspace, ".promptyq", "policies");
  const realPoliciesDir = resolveCanonicalPath(base);
  if (realPoliciesDir !== expectedRealPoliciesDir) {
    throw new Error(`Refusing to write policy through symlink outside ${expectedRealPoliciesDir}`);
  }
  const realTarget = resolveCanonicalPath(resolved);
  if (!realTarget.startsWith(`${expectedRealPoliciesDir}${path.sep}`)) {
    throw new Error(`Refusing to write policy outside ${expectedRealPoliciesDir}`);
  }
  return resolved;
}

/**
 * Writes a zero-token local policy rule to `<workspaceRoot>/.promptyq/policies/<slug>.json`
 * matching the schema evaluated by `promptiq/pq_breakers.py:load_compiled_policies`.
 */
export async function writeLocalGuardrailPolicy(
  workspaceRoot: string,
  alerts: ReadonlyArray<SuppressionAlert> = []
): Promise<{ filePath: string; policyId: string; ruleCount: number }> {
  const policiesDir = path.join(workspaceRoot, ".promptyq", "policies");
  const hasSuppression = alerts.length > 0;
  const slug = hasSuppression ? "block-suppression-laundering" : "guardrails";
  const policyId = hasSuppression ? "block-suppression-laundering" : "promptyq-local-guardrails";
  const filePath = assertInsidePoliciesDir(workspaceRoot, policiesDir, `${safePolicySlug(slug)}.json`);
  await mkdir(policiesDir, { recursive: true });

  const rules = hasSuppression
    ? [
        {
          id: "block-suppression-laundering",
          name: "Block type/lint/test suppression laundering in agent diffs",
          enabled: true,
          scope: "diff",
          pattern: "(?:#\\s*type:\\s*ignore|@ts-(?:ignore|expect-error)|eslint-disable|#\\[allow\\(|@pytest\\.mark\\.skip|\\.skip\\s*\\(|\\.only\\s*\\()",
          action: "deny",
          message: `Fix the root diagnostic failure instead of suppressing it (${[...new Set(alerts.flatMap((a) => a.directives))].join(", ") || "suppression directive"}).`
        }
      ]
    : [
        {
          id: "no-eval-in-python",
          name: "Disallow dynamic eval() calls in Python diffs",
          enabled: true,
          scope: "ast",
          file_glob: "*.py",
          ast_pattern: "eval_call",
          action: "warn",
          message: "Avoid eval(); use ast.literal_eval() or explicit parsing instead."
        },
        {
          id: "warn-suppression-directives",
          name: "Warn on newly added type/lint/test suppression directives",
          enabled: true,
          scope: "diff",
          pattern: "(?:#\\s*type:\\s*ignore|@ts-(?:ignore|expect-error)|eslint-disable|@pytest\\.mark\\.skip)",
          action: "warn",
          message: "Resolve the underlying compiler, lint, or test failure instead of suppressing it."
        }
      ];

  const doc = {
    version: 1,
    description: "PromptyQ compiled local policy rules (evaluated in <15ms with 0 LLM tokens).",
    compiled_at: new Date().toISOString(),
    rules
  };
  await writeFile(filePath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  return { filePath, policyId, ruleCount: rules.length };
}

export interface CompileGuardrailOptions {
  workspaceRoot: string;
  serverUrl?: string;
  accessToken?: string;
  projectId?: string;
  projectName?: string;
  alerts?: ReadonlyArray<SuppressionAlert>;
  fetchImpl?: typeof fetch;
}

export interface CompileGuardrailResult {
  source: "remote" | "local";
  policyId: string;
  filePath: string;
  ruleCount: number;
  message: string;
}

/**
 * Triggers `POST /api/v3/policies/compile` when signed in; writes returned `.promptyq/policies/*.json`
 * files safely inside the workspace, or falls back to local deterministic policy compilation when offline.
 */
export async function compileGuardrailAction(options: CompileGuardrailOptions): Promise<CompileGuardrailResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const serverUrl = options.serverUrl?.trim() ?? "";

  if (serverUrl && options.accessToken && isSafeEndpoint(serverUrl)) {
    try {
      const response = await fetchImpl(`${serverUrl.replace(/\/+$/, "")}/api/v3/policies/compile`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${options.accessToken}`
        },
        body: JSON.stringify({
          project_id: options.projectId ?? "",
          project_name: options.projectName ?? "",
          triggers: (options.alerts ?? []).slice(0, 10)
        })
      });
      if (response.ok) {
        const body = asObj(await response.json().catch(() => null));
        if (body) {
          const written = await writeRemoteCompiledPolicies(options.workspaceRoot, body);
          if (written) {
            return {
              source: "remote",
              policyId: written.policyId,
              filePath: written.filePath,
              ruleCount: written.ruleCount,
              message: `Compiled ${written.ruleCount} guardrail rule(s) from server to ${path.relative(options.workspaceRoot, written.filePath)}`
            };
          }
        }
      }
    } catch {
      // Offline or endpoint unavailable: fall back cleanly to local policy file compilation.
    }
  }

  const local = await writeLocalGuardrailPolicy(options.workspaceRoot, options.alerts ?? []);
  return {
    source: "local",
    policyId: local.policyId,
    filePath: local.filePath,
    ruleCount: local.ruleCount,
    message: `Compiled ${local.ruleCount} local zero-token guardrail rule(s) to ${path.relative(options.workspaceRoot, local.filePath)}`
  };
}

function countRulesInPolicyJson(content: string): number {
  try {
    const parsed = JSON.parse(content) as unknown;
    if (Array.isArray(parsed)) {
      return Math.max(1, parsed.length);
    }
    const obj = asObj(parsed);
    if (obj && Array.isArray(obj.rules) && obj.rules.length > 0) {
      return obj.rules.length;
    }
  } catch {
    // Non-JSON or malformed content still counts as 1 written file.
  }
  return 1;
}

function extractStructuredPolicyDoc(entry: Record<string, unknown>): Record<string, unknown> | null {
  const patternObj = asObj(entry.pattern);
  if (patternObj && Array.isArray(patternObj.rules)) {
    return patternObj;
  }
  if (typeof entry.pattern_json === "string" && entry.pattern_json.trim()) {
    try {
      const parsed = asObj(JSON.parse(entry.pattern_json));
      if (parsed && Array.isArray(parsed.rules)) {
        return parsed;
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function writeRemoteCompiledPolicies(
  workspaceRoot: string,
  body: Record<string, unknown>
): Promise<{ filePath: string; policyId: string; ruleCount: number } | null> {
  const policiesDir = path.join(workspaceRoot, ".promptyq", "policies");
  const exportsObj = asObj(body.exports);
  const policyRulesArr = Array.isArray(body.policy_rules) ? body.policy_rules : null;
  const firstPolicyRuleObj = policyRulesArr ? asObj(policyRulesArr[0]) : null;
  const defaultPolicyId = String(
    body.policy_id ?? body.id ?? firstPolicyRuleObj?.rule_key ?? firstPolicyRuleObj?.id ?? "compiled-remote"
  );

  // 1. Prefer server-exported `.promptyq/policies/*.json` files from `body.exports.files` (v3.2 API)
  //    or legacy top-level `body.files`.
  const fileMaps = [asObj(exportsObj?.files), asObj(body.files)].filter(
    (m): m is Record<string, unknown> => m !== null
  );
  for (const filesMap of fileMaps) {
    let firstPath = "";
    let writtenFiles = 0;
    let totalRules = 0;
    for (const [relKey, content] of Object.entries(filesMap)) {
      if (typeof content !== "string") continue;
      const normalized = relKey.replace(/\\/g, "/").replace(/^\.\//, "");
      if (!normalized.startsWith(".promptyq/policies/") || !normalized.endsWith(".json")) {
        continue;
      }
      const fileName = path.basename(normalized);
      if (fileName !== normalized.slice(".promptyq/policies/".length)) {
        continue;
      }
      const target = assertInsidePoliciesDir(workspaceRoot, policiesDir, fileName);
      await mkdir(policiesDir, { recursive: true });
      await writeFile(target, content.endsWith("\n") ? content : `${content}\n`, "utf8");
      if (!firstPath) firstPath = target;
      writtenFiles += 1;
      totalRules += countRulesInPolicyJson(content);
    }
    if (writtenFiles > 0) {
      return {
        filePath: firstPath,
        policyId: defaultPolicyId,
        ruleCount: totalRules
      };
    }
  }

  // 2. Fallback to `body.policy_rules` (v3.2 API) or legacy `body.rules` / `body.policies`.
  const rules = policyRulesArr ?? (Array.isArray(body.rules) ? body.rules : Array.isArray(body.policies) ? body.policies : null);
  if (rules && rules.length > 0) {
    const structuredEntries: Array<{ slug: string; doc: Record<string, unknown> }> = [];
    for (const entry of rules) {
      const obj = asObj(entry);
      if (!obj) continue;
      const doc = extractStructuredPolicyDoc(obj);
      if (doc) {
        const slug = safePolicySlug(String(obj.rule_key ?? obj.id ?? "compiled"));
        structuredEntries.push({ slug, doc });
      }
    }
    if (structuredEntries.length > 0) {
      let firstPath = "";
      let totalRules = 0;
      for (const { slug, doc } of structuredEntries) {
        const target = assertInsidePoliciesDir(workspaceRoot, policiesDir, `${slug}.json`);
        await mkdir(policiesDir, { recursive: true });
        await writeFile(target, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
        if (!firstPath) firstPath = target;
        const innerRules = Array.isArray(doc.rules) ? doc.rules.length : 1;
        totalRules += Math.max(1, innerRules);
      }
      return {
        filePath: firstPath,
        policyId: safePolicySlug(String(body.policy_id ?? body.id ?? structuredEntries[0].slug)),
        ruleCount: totalRules
      };
    }

    const policyId = safePolicySlug(String(body.policy_id ?? body.id ?? "compiled"));
    const target = assertInsidePoliciesDir(workspaceRoot, policiesDir, `${policyId}.json`);
    await mkdir(policiesDir, { recursive: true });
    const doc = {
      version: 1,
      description: "PromptyQ server-compiled repository policy rules.",
      compiled_at: new Date().toISOString(),
      rules
    };
    await writeFile(target, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    return { filePath: target, policyId, ruleCount: rules.length };
  }
  return null;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlUriAttr(value: string): string {
  return escapeHtmlAttr(value.replace(/\s+/g, (ws) => encodeURIComponent(ws)));
}

/**
 * Generates the Passive Cockpit HUD HTML with a strict nonce-based CSP and zero inline scripts/handlers.
 * All UI scripting lives in `media/hud.js`; all theme-adaptive styles live in `media/hud.css`.
 */
export function hudHtml(cspSource: string, scriptUri: string, styleUri: string): string {
  const nonce = randomBytes(16).toString("base64");
  const safeCspSource = escapeHtmlAttr(cspSource).replace(/=/g, "&#61;");
  const safeStyleUri = escapeHtmlUriAttr(styleUri);
  const safeScriptUri = escapeHtmlUriAttr(scriptUri);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${safeCspSource}; img-src ${safeCspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>PromptyQ Cockpit HUD</title>
  <link rel="stylesheet" href="${safeStyleUri}">
</head>
<body>
  <div class="hud-shell">
    <header class="hud-header">
      <div class="hud-brand">
        <span class="brand-icon" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="16" height="16"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" d="M8 1.5l5.5 2.2v3.8c0 3.3-2.3 5.9-5.5 7-3.2-1.1-5.5-3.7-5.5-7V3.7z"/><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" d="M5.6 8.1l1.7 1.7 3.2-3.4"/></svg>
        </span>
        <div>
          <div class="brand-title">PromptyQ Cockpit</div>
          <div id="projectSubtitle" class="brand-sub">Passive IDE Bridge</div>
        </div>
      </div>
      <div class="hud-header-actions">
        <span id="modeBadge" class="pill pill-neutral">Passive</span>
        <button id="refreshBtn" type="button" class="btn btn-ghost" title="Refresh stats, diff analysis, and hooks">Refresh</button>
        <button id="compileGuardrailBtn" type="button" class="btn btn-primary" title="Compile repeated failures into a zero-token .promptyq/policies/ guardrail">Compile Guardrail</button>
      </div>
    </header>

    <div id="noticeBar" class="notice-bar" role="status" hidden></div>

    <section id="suppressionBanner" class="card card-alert" aria-live="polite" hidden>
      <div class="card-head">
        <div class="card-title-group">
          <span class="status-dot dot-warn" aria-hidden="true"></span>
          <h2 class="card-title">Suppression Laundering Detected</h2>
        </div>
        <div class="inline-actions">
          <button id="suppressionCompileBtn" type="button" class="btn btn-small btn-primary">Compile Guardrail</button>
          <button id="suppressionDismissBtn" type="button" class="btn btn-small btn-ghost">Dismiss</button>
        </div>
      </div>
      <div id="suppressionList" class="suppression-list"></div>
    </section>

    <section class="quota-strip" aria-label="Quota and Token Savings">
      <div class="kpi-tile">
        <div class="kpi-label">Quota Multiplier</div>
        <div id="kpiQuota" class="kpi-value">1.00×</div>
        <div id="kpiSource" class="kpi-meta">Ready</div>
      </div>
      <div class="kpi-tile">
        <div class="kpi-label">pq-run Saved</div>
        <div id="kpiTokens" class="kpi-value">0</div>
        <div id="kpiRuns" class="kpi-meta">0 distilled runs</div>
      </div>
      <div class="kpi-tile">
        <div class="kpi-label">Bucket-A Verified</div>
        <div id="kpiBytes" class="kpi-value">0 B</div>
        <div class="kpi-meta">Byte-verified receipts</div>
      </div>
      <div class="kpi-tile">
        <div class="kpi-label">Spin-Locks Halted</div>
        <div id="kpiSpinLocks" class="kpi-value">0</div>
        <div class="kpi-meta">Circuit breakers</div>
      </div>
    </section>

    <section id="claritySection" class="card" aria-label="Plain-English Clarity Card">
      <div class="card-head">
        <div class="card-title-group">
          <h2 id="clarityTitle" class="card-title">Plain-English Clarity Card</h2>
          <span id="clarityMeta" class="pill pill-neutral" hidden></span>
        </div>
        <button id="clarityJumpBtn" type="button" class="btn btn-small btn-ghost" hidden>Open file:line</button>
      </div>
      <div id="clarityEmpty" class="empty-state">
        Stays quiet on small edits. Triggers automatically on complex diffs (&gt;120 lines or ≥3 files) to summarize changes, hidden risks, and 1 concrete check.
      </div>
      <div id="clarityBody" class="clarity-body" hidden>
        <div class="clarity-block">
          <div class="clarity-label">1. What actually changed</div>
          <p id="clarityWhat" class="clarity-text"></p>
        </div>
        <div class="clarity-block">
          <div class="clarity-label">2. Hidden assumptions &amp; risks</div>
          <ul id="clarityRisks" class="clarity-list"></ul>
        </div>
        <div class="clarity-block clarity-check">
          <div class="clarity-label">3. 1 thing to double-check before accepting</div>
          <p id="clarityOneThing" class="clarity-text"></p>
        </div>
      </div>
    </section>

    <section id="spotterSection" class="card" aria-label="15-Second Diff Spotter" hidden>
      <div class="card-head">
        <div class="card-title-group">
          <span class="pill pill-accent">Opt-In · 15s</span>
          <h2 id="spotterTitle" class="card-title">Negative-Expertise Diff Spotter</h2>
        </div>
        <div class="inline-actions">
          <button id="spotterStartBtn" type="button" class="btn btn-small btn-primary">Start 15s Check</button>
          <button id="spotterDismissBtn" type="button" class="btn btn-small btn-ghost">Skip</button>
        </div>
      </div>
      <p id="spotterCollapsedNote" class="muted-copy">
        Natural boundary reached. Click “Start 15s Check” to pinpoint the riskiest line in your current diff — never interrupts typing.
      </p>
      <div id="spotterBody" hidden>
        <p id="spotterPrompt" class="spotter-prompt"></p>
        <div id="spotterCode" class="code-table" role="listbox" aria-label="Clickable diff lines"></div>
        <div id="spotterResult" class="spotter-result" hidden></div>
      </div>
    </section>

    <section class="card" aria-label="Agent Connection Status">
      <div class="card-head">
        <div class="card-title-group">
          <h2 class="card-title">Native CLI Agent Hooks</h2>
        </div>
        <button id="runPqInitBtn" type="button" class="btn btn-small btn-secondary">Run pq init</button>
      </div>
      <div id="agentHooksList" class="hooks-grid"></div>
    </section>

    <footer class="hud-footer">
      <div class="footer-left">
        <span id="accountStatus" class="muted-copy">Local passive mode</span>
      </div>
      <div class="footer-actions">
        <button id="signInBtn" type="button" class="btn btn-small btn-ghost" hidden>Sign In</button>
        <button id="enableCaptureBtn" type="button" class="btn btn-small btn-ghost" hidden>Enable Recording</button>
        <button id="copyReceiptBtn" type="button" class="btn btn-small btn-ghost">Copy Receipt</button>
        <button id="openDashboardBtn" type="button" class="btn btn-small btn-ghost">Web Dashboard</button>
      </div>
    </footer>
  </div>
  <script nonce="${nonce}" src="${safeScriptUri}"></script>
</body>
</html>`;
}

export interface WebviewLike {
  cspSource: string;
  html: string;
  postMessage(message: unknown): Thenable<boolean> | Promise<boolean> | void;
  onDidReceiveMessage(listener: (message: unknown) => void): { dispose(): void };
}

export interface WebviewPanelLike {
  webview: WebviewLike;
  reveal(viewColumn?: number, preserveFocus?: boolean): void;
  onDidDispose(listener: () => void): { dispose(): void };
  dispose(): void;
}

export interface HudHostPort {
  getMode(): PromptyQMode;
  getAuthState(): { signedIn: boolean; recording: boolean; email?: string; serverUrl: string; accessToken?: string };
  getProject(): { id: string; name: string } | undefined;
  getWorkspaceRoot(): string;
  getShowClarityCards(): boolean;
  getClarityCardMinLines(): number;
  getStats(): Promise<QuotaStatsSnapshot>;
  getWorkingTreeSummary(): Promise<WorkingTreeSummary | null>;
  getSymbolAnchors(): SymbolAnchor[];
  getCurrentDiagnostics(): RawDiagnostic[];
  getSuppressionAlerts(): SuppressionAlert[];
  dismissSuppressionAlert(filePath?: string): void;
  recordClarityCardShown(card: ClarityCardData): Promise<void>;
  recordMicroProbeAnswered(probe: DiffSpotterProbe, grade: DiffSpotterGrade): Promise<void>;
  recordPolicyApplied(result: CompileGuardrailResult): Promise<void>;
  runPqInit(): void;
  openDashboard(): void;
  copyQuotaReceipt(stats: QuotaStatsSnapshot): Promise<void>;
  openFileAtLine(filePath: string, line: number): Promise<void>;
  signIn(): void;
  enableCapture(): void;
  homeDir?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Pure TypeScript controller for the Passive Cockpit HUD webview.
 * Handles remote/local Clarity Cards, 15s Diff Spotter grading, 1-click Guardrail compilation,
 * and live Claude Code / Codex CLI / Gemini CLI hook status.
 */
export class HudController {
  private lastShownClarityCardId: string | undefined;
  private dismissedProbeIds = new Set<string>();
  private currentClarityCard: ClarityCardData | null = null;
  private currentDiffSpotter: DiffSpotterProbe | null = null;
  private currentProbeGrade: DiffSpotterGrade | null = null;
  private answeredProbeSnapshot: { probe: DiffSpotterProbe; grade: DiffSpotterGrade } | null = null;
  private currentNotice: HudState["notice"] = null;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly host: HudHostPort,
    private readonly post: (message: { type: "state"; state: HudState }) => void
  ) {
    this.fetchImpl = host.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  async refresh(): Promise<HudState> {
    const auth = this.host.getAuthState();
    const project = this.host.getProject();
    const [stats, summary, agentHooks] = await Promise.all([
      this.host.getStats(),
      this.host.getWorkingTreeSummary().catch(() => null),
      detectAgentHookStatus(this.host.homeDir)
    ]);

    const alerts = this.host.getSuppressionAlerts();
    const showClarity = this.host.getShowClarityCards();
    const minLines = this.host.getClarityCardMinLines();

    let clarityCard: ClarityCardData | null = null;
    let diffSpotter: DiffSpotterProbe | null = null;

    // Fetch remote learning artifacts (Clarity Card + Diff Spotter) when signed in.
    if (auth.signedIn && auth.accessToken && auth.serverUrl && isSafeEndpoint(auth.serverUrl)) {
      const remote = await this.fetchRemoteLearning(auth.serverUrl, auth.accessToken, project?.id);
      clarityCard = remote.clarityCard;
      diffSpotter = remote.diffSpotter;
    }

    // Complex diff threshold gate for Clarity Cards (>120 lines or >=3 files).
    if (!showClarity) {
      clarityCard = null;
    } else if (!clarityCard && summary) {
      if (shouldTriggerClarityCard({ totalChangedLines: summary.totalChangedLines, filesCount: summary.files.length }, minLines)) {
        clarityCard = synthesizeLocalClarityCard(
          summary,
          this.host.getSymbolAnchors(),
          this.host.getCurrentDiagnostics(),
          alerts
        );
      }
    }

    // Natural-boundary offline fallback for the opt-in 15s Diff Spotter when a complex diff exists.
    if (!diffSpotter && summary && shouldTriggerClarityCard({ totalChangedLines: summary.totalChangedLines, filesCount: summary.files.length }, minLines)) {
      diffSpotter = synthesizeLocalDiffSpotter(summary);
    }

    if (diffSpotter && this.dismissedProbeIds.has(diffSpotter.id)) {
      diffSpotter = null;
    }

    if (clarityCard && clarityCard.id !== this.lastShownClarityCardId) {
      this.lastShownClarityCardId = clarityCard.id;
      void this.host.recordClarityCardShown(clarityCard);
    }

    // Preserve the just-graded probe + feedback on screen even if the server removes it from unread probes.
    if (this.answeredProbeSnapshot && !this.dismissedProbeIds.has(this.answeredProbeSnapshot.probe.id)) {
      diffSpotter = this.answeredProbeSnapshot.probe;
      this.currentProbeGrade = this.answeredProbeSnapshot.grade;
    } else if (!diffSpotter || diffSpotter.id !== this.currentDiffSpotter?.id) {
      this.currentProbeGrade = null;
    }
    this.currentClarityCard = clarityCard;
    this.currentDiffSpotter = diffSpotter;

    const state: HudState = {
      mode: this.host.getMode(),
      signedIn: auth.signedIn,
      recording: auth.recording,
      email: auth.email,
      projectName: project?.name,
      projectId: project?.id,
      stats,
      clarityCard,
      diffSpotter,
      probeGrade: this.currentProbeGrade,
      suppressionAlerts: alerts,
      agentHooks,
      notice: this.currentNotice
    };
    this.post({ type: "state", state });
    return state;
  }

  async handleMessage(raw: unknown): Promise<void> {
    const msg = asObj(raw);
    if (!msg || typeof msg.type !== "string") {
      return;
    }
    switch (msg.type) {
      case "ready":
      case "refresh":
        this.currentNotice = null;
        if (msg.type === "refresh") {
          this.answeredProbeSnapshot = null;
        }
        await this.refresh();
        return;

      case "answerProbe": {
        const probe = this.currentDiffSpotter;
        const selectedLine = Number(msg.selectedLine);
        if (!probe || !Number.isFinite(selectedLine)) {
          return;
        }
        if (this.currentProbeGrade && this.currentProbeGrade.probeId === probe.id) {
          return;
        }
        const grade = await this.submitProbeAnswer(probe, selectedLine);
        this.currentProbeGrade = grade;
        this.answeredProbeSnapshot = { probe, grade };
        await this.host.recordMicroProbeAnswered(probe, grade);
        await this.refresh();
        return;
      }

      case "dismissProbe":
        if (this.currentDiffSpotter) {
          this.dismissedProbeIds.add(this.currentDiffSpotter.id);
          this.currentDiffSpotter = null;
          this.currentProbeGrade = null;
          this.answeredProbeSnapshot = null;
          await this.refresh();
        }
        return;

      case "compileGuardrail": {
        const auth = this.host.getAuthState();
        const project = this.host.getProject();
        try {
          const result = await compileGuardrailAction({
            workspaceRoot: this.host.getWorkspaceRoot(),
            serverUrl: auth.serverUrl,
            accessToken: auth.accessToken,
            projectId: project?.id,
            projectName: project?.name,
            alerts: this.host.getSuppressionAlerts(),
            fetchImpl: this.fetchImpl
          });
          await this.host.recordPolicyApplied(result);
          this.currentNotice = { tone: "success", text: result.message };
        } catch (error) {
          this.currentNotice = {
            tone: "error",
            text: `Guardrail compilation failed: ${error instanceof Error ? error.message : String(error)}`
          };
        }
        await this.refresh();
        return;
      }

      case "dismissSuppression":
        this.host.dismissSuppressionAlert(typeof msg.filePath === "string" ? msg.filePath : undefined);
        await this.refresh();
        return;

      case "runPqInit":
        this.host.runPqInit();
        this.currentNotice = { tone: "info", text: "Started `pq init` in terminal. Click Refresh once setup completes." };
        await this.refresh();
        return;

      case "openDashboard":
        this.host.openDashboard();
        return;

      case "copyReceipt": {
        const stats = await this.host.getStats();
        await this.host.copyQuotaReceipt(stats);
        this.currentNotice = { tone: "success", text: "Copied verified Quota Receipt to clipboard." };
        await this.refresh();
        return;
      }

      case "openFile":
        if (typeof msg.filePath === "string" && msg.filePath) {
          const line = Number(msg.line) || 1;
          await this.host.openFileAtLine(msg.filePath, line);
        }
        return;

      case "signIn":
        this.host.signIn();
        return;

      case "enableCapture":
        this.host.enableCapture();
        return;
    }
  }

  private async fetchRemoteLearning(
    serverUrl: string,
    accessToken: string,
    projectId?: string
  ): Promise<{ clarityCard: ClarityCardData | null; diffSpotter: DiffSpotterProbe | null }> {
    const base = serverUrl.replace(/\/+$/, "");
    const url = projectId
      ? `${base}/api/v3/me/learning?project_id=${encodeURIComponent(projectId)}`
      : `${base}/api/v3/me/learning`;
    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (!response.ok) {
        return { clarityCard: null, diffSpotter: null };
      }
      const json = await response.json().catch(() => null);
      return parseLearningResponse(json);
    } catch {
      return { clarityCard: null, diffSpotter: null };
    }
  }

  private async submitProbeAnswer(probe: DiffSpotterProbe, selectedLine: number): Promise<DiffSpotterGrade> {
    const auth = this.host.getAuthState();
    const project = this.host.getProject();
    if (
      probe.source === "remote" &&
      auth.signedIn &&
      auth.accessToken &&
      auth.serverUrl &&
      isSafeEndpoint(auth.serverUrl)
    ) {
      const url = `${auth.serverUrl.replace(/\/+$/, "")}/api/v3/me/probes/${encodeURIComponent(probe.id)}/answer`;
      try {
        const response = await this.fetchImpl(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${auth.accessToken}`
          },
          body: JSON.stringify({
            selected_line: selectedLine,
            kind: "diff_spotter",
            project_id: project?.id ?? ""
          })
        });
        if (response.ok) {
          const body = asObj(await response.json().catch(() => null));
          const nestedGrade = asObj(body?.grade) ?? asObj(body?.details);
          const gradeObj = body && nestedGrade ? { ...body, ...nestedGrade } : (nestedGrade ?? body);
          if (gradeObj && typeof gradeObj.passed === "boolean") {
            return {
              probeId: probe.id,
              passed: gradeObj.passed,
              selectedLine: Number(gradeObj.selected_line ?? selectedLine) || selectedLine,
              targetLineNo: Number(gradeObj.target_line_no ?? probe.targetLineNo ?? selectedLine) || selectedLine,
              feedback: String(gradeObj.feedback ?? (gradeObj.passed ? "Spot on!" : "Review the highlighted line.")),
              explanation: String(gradeObj.explanation ?? probe.explanation ?? ""),
              remediation: String(gradeObj.remediation ?? probe.remediation ?? "")
            };
          }
        }
      } catch {
        // Offline or transient network error -> deterministic zero-token local grading fallback.
      }
    }
    return gradeLocalDiffSpotter(probe, selectedLine);
  }
}

/**
 * Singleton manager for the Passive Cockpit HUD WebviewPanel.
 * Injects panel creation so tests can exercise lifecycle & state delivery without VS Code host binaries.
 */
export class HudPanelManager {
  private panel?: WebviewPanelLike;
  private controller?: HudController;
  private readonly disposables: Array<{ dispose(): void }> = [];

  constructor(
    private readonly host: HudHostPort,
    private readonly createPanel: () => { panel: WebviewPanelLike; scriptUri: string; styleUri: string }
  ) {}

  isOpen(): boolean {
    return this.panel !== undefined;
  }

  async open(preserveFocus = false): Promise<void> {
    if (this.panel) {
      this.panel.reveal(undefined, preserveFocus);
      await this.controller?.refresh();
      return;
    }
    const { panel, scriptUri, styleUri } = this.createPanel();
    this.panel = panel;
    panel.webview.html = hudHtml(panel.webview.cspSource, scriptUri, styleUri);
    const controller = new HudController(this.host, (message) => {
      void panel.webview.postMessage(message);
    });
    this.controller = controller;
    const msgDisp = panel.webview.onDidReceiveMessage((raw) => {
      void controller.handleMessage(raw);
    });
    const disposeDisp = panel.onDidDispose(() => {
      msgDisp.dispose();
      this.panel = undefined;
      this.controller = undefined;
    });
    this.disposables.push(msgDisp, disposeDisp);
    await controller.refresh();
  }

  /** Refreshes the HUD if (and only if) it is currently open — never forces focus or steals cursor. */
  async refreshIfOpen(): Promise<void> {
    if (this.controller) {
      await this.controller.refresh();
    }
  }

  dispose(): void {
    for (const d of this.disposables.splice(0)) {
      d.dispose();
    }
    this.panel?.dispose();
    this.panel = undefined;
    this.controller = undefined;
  }
}
