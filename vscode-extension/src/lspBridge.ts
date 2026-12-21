import type { DiagnosticsDelta, SuppressionAlert, SuppressionFinding, SymbolAnchor } from "./types";
import { normalizeRepoPath } from "./ownershipTracker";

export type DiagnosticSeverityName = "error" | "warning" | "information" | "hint";

export interface RawDiagnostic {
  severity: DiagnosticSeverityName;
  message: string;
  code?: string;
  source?: string;
  line: number;
}

export interface EditedLine {
  line: number;
  text: string;
}

export interface RawDocumentSymbol {
  name: string;
  kind: string | number;
  range?: { start: { line: number }; end: { line: number } };
  location?: { range: { start: { line: number }; end: { line: number } } };
  containerName?: string;
  children?: readonly RawDocumentSymbol[];
}

export interface LspBridgeSink {
  onCircuitBreakerTriggered(payload: Record<string, unknown>): Promise<boolean | void>;
}

export interface LspBridgeOptions {
  sink?: LspBridgeSink;
  /** Optional reader to fetch the current full line text for a line number (improves partial keystroke checks). */
  readLine?: (file: string, line: number) => string | undefined;
  /** Optional listener invoked whenever diagnostics delta changes for a file. */
  onDelta?: (delta: DiagnosticsDelta, diagnostics: readonly RawDiagnostic[]) => void;
  /** Optional listener invoked when real-time suppression laundering is detected (drives subtle HUD/status indicator). */
  onSuppressionAlert?: (alert: SuppressionAlert) => void;
  /** TTL for buffered edited lines awaiting LSP diagnostics refresh (default 20s). */
  editWindowMs?: number;
  /** Deduplication cooldown for identical suppression alerts on the same file (default 15s). */
  alertDedupeMs?: number;
  /** Maximum active symbol anchors stored per file (default 250). */
  maxSymbolsPerFile?: number;
  /** Injectable clock for deterministic testing. */
  now?: () => number;
}

const SUPPRESSION_PATTERNS: ReadonlyArray<{ kind: string; directive: string; regex: RegExp }> = [
  { kind: "type_ignore", directive: "# type: ignore", regex: /#\s*type:\s*ignore\b/ },
  { kind: "ts_ignore", directive: "@ts-ignore", regex: /@ts-ignore\b/ },
  { kind: "ts_expect_error", directive: "@ts-expect-error", regex: /@ts-expect-error\b/ },
  { kind: "ts_nocheck", directive: "@ts-nocheck", regex: /@ts-nocheck\b/ },
  { kind: "eslint_disable", directive: "eslint-disable", regex: /eslint-disable(?:-next-line|-line)?\b/ },
  { kind: "rust_allow", directive: "#[allow(", regex: /#\[allow\(/ },
  { kind: "test_skip", directive: ".skip(", regex: /(?:^|[\s\w])(?<!@pytest\.mark|\bpytest|@unittest)\.skip\s*\(/ },
  { kind: "test_only", directive: ".only(", regex: /(?:^|[\s\w])\.only\s*\(/ },
  { kind: "pytest_skip", directive: "@pytest.mark.skip", regex: /(?:@pytest\.mark\.skip\b|pytest\.skip\s*\(|@unittest\.skip\b)/ },
  { kind: "bare_except_pass", directive: "except: pass", regex: /^\s*except\s*:\s*pass\b/ }
];

const VS_CODE_SYMBOL_KINDS: ReadonlyArray<string> = [
  "file",
  "module",
  "namespace",
  "package",
  "class",
  "method",
  "property",
  "field",
  "constructor",
  "enum",
  "interface",
  "function",
  "variable",
  "constant",
  "string",
  "number",
  "boolean",
  "array",
  "object",
  "key",
  "null",
  "enum_member",
  "struct",
  "event",
  "operator",
  "type_parameter"
];

/** Maps VS Code numeric SymbolKind enum values or strings into normalized lowercase kind labels. */
export function symbolKindName(kind: string | number): string {
  if (typeof kind === "string") {
    return kind.trim().toLowerCase() || "symbol";
  }
  return VS_CODE_SYMBOL_KINDS[kind] ?? "symbol";
}

/** Normalizes VS Code diagnostic `code` (string | number | { value }) into a compact string identifier. */
export function extractDiagnosticCode(code: unknown, source?: string): string | undefined {
  let raw: string | number | undefined;
  if (typeof code === "string" || typeof code === "number") {
    raw = code;
  } else if (typeof code === "object" && code !== null && "value" in code) {
    const val = (code as { value?: unknown }).value;
    if (typeof val === "string" || typeof val === "number") {
      raw = val;
    }
  }
  if (raw === undefined || String(raw).trim() === "") {
    return undefined;
  }
  const text = String(raw).trim();
  if (typeof raw === "number" && source && /^ts$/i.test(source.trim())) {
    return `TS${text}`;
  }
  return text;
}

/**
 * Scans newly edited lines for type/lint/test suppression directives or bare `except: pass`.
 * Handles both single-line `except: pass` and consecutive-line `except:\n    pass`.
 */
export function detectSuppressionDirectives(lines: ReadonlyArray<EditedLine>): SuppressionFinding[] {
  if (lines.length === 0) {
    return [];
  }
  const sorted = [...lines].sort((a, b) => a.line - b.line);
  const findings: SuppressionFinding[] = [];
  const seen = new Set<string>();

  const pushFinding = (kind: string, directive: string, line: number, snippet: string): void => {
    const dedupeKey = `${kind}:${line}`;
    if (seen.has(dedupeKey)) {
      return;
    }
    seen.add(dedupeKey);
    findings.push({
      kind,
      directive,
      line,
      snippet: snippet.trim().slice(0, 160)
    });
  };

  for (let i = 0; i < sorted.length; i += 1) {
    const { line, text } = sorted[i];
    for (const pattern of SUPPRESSION_PATTERNS) {
      if (pattern.regex.test(text)) {
        pushFinding(pattern.kind, pattern.directive, line, text);
      }
    }
    // Two-line bare `except:` followed by `pass` within the next couple lines.
    if (/^\s*except\s*:\s*(?:#.*)?$/.test(text)) {
      for (let j = i + 1; j < sorted.length && sorted[j].line <= line + 3; j += 1) {
        if (!sorted[j].text.trim()) {
          continue;
        }
        if (/^\s*pass\s*(?:#.*)?$/.test(sorted[j].text)) {
          pushFinding("bare_except_pass", "except: pass", line, `${text.trim()} ${sorted[j].text.trim()}`);
        }
        break;
      }
    }
  }
  return findings;
}

function diagnosticCodeKey(d: RawDiagnostic): string {
  if (d.code && d.code.trim()) {
    return d.code.trim();
  }
  const src = d.source?.trim();
  const msg = d.message.trim().replace(/\s+/g, " ").slice(0, 48);
  return src ? `${src}:${msg}` : `${d.severity}:${msg}`;
}

function countByCode(items: ReadonlyArray<RawDiagnostic>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.severity !== "error" && item.severity !== "warning") {
      continue;
    }
    const key = diagnosticCodeKey(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** Computes exact before/after diagnostic error & warning counts plus resolved and newly introduced codes. */
export function computeDiagnosticsDelta(
  file: string,
  before: ReadonlyArray<RawDiagnostic>,
  after: ReadonlyArray<RawDiagnostic>
): DiagnosticsDelta {
  const key = normalizeRepoPath(file);
  let errorsBefore = 0;
  let warningsBefore = 0;
  for (const d of before) {
    if (d.severity === "error") errorsBefore += 1;
    else if (d.severity === "warning") warningsBefore += 1;
  }
  let errorsAfter = 0;
  let warningsAfter = 0;
  for (const d of after) {
    if (d.severity === "error") errorsAfter += 1;
    else if (d.severity === "warning") warningsAfter += 1;
  }

  const beforeCodes = countByCode(before);
  const afterCodes = countByCode(after);
  const allCodes = new Set<string>([...beforeCodes.keys(), ...afterCodes.keys()]);
  const resolvedCodes: string[] = [];
  const newCodes: string[] = [];

  for (const code of allCodes) {
    const prevCount = beforeCodes.get(code) ?? 0;
    const nextCount = afterCodes.get(code) ?? 0;
    if (nextCount < prevCount) {
      resolvedCodes.push(code);
    } else if (nextCount > prevCount) {
      newCodes.push(code);
    }
  }
  resolvedCodes.sort();
  newCodes.sort();

  return {
    file: key,
    errors_before: errorsBefore,
    errors_after: errorsAfter,
    warnings_before: warningsBefore,
    warnings_after: warningsAfter,
    resolved_codes: resolvedCodes,
    new_codes: newCodes
  };
}

/** Flattens nested VS Code DocumentSymbol / SymbolInformation trees into compact SymbolAnchor records. */
export function flattenDocumentSymbols(
  file: string,
  symbols: ReadonlyArray<RawDocumentSymbol>,
  maxSymbols = 250
): SymbolAnchor[] {
  const key = normalizeRepoPath(file);
  const out: SymbolAnchor[] = [];

  const visit = (nodes: ReadonlyArray<RawDocumentSymbol>, parentName?: string): void => {
    for (const node of nodes) {
      if (out.length >= maxSymbols) {
        return;
      }
      const range = node.range ?? node.location?.range;
      const startLine = range ? range.start.line + 1 : 1;
      const endLine = range ? Math.max(startLine, range.end.line + 1) : startLine;
      const container = node.containerName || parentName;
      out.push({
        name: node.name,
        kind: symbolKindName(node.kind),
        file: key,
        startLine,
        endLine,
        ...(container ? { containerName: container } : {})
      });
      if (node.children && node.children.length > 0 && out.length < maxSymbols) {
        visit(node.children, node.name);
      }
    }
  };

  visit(symbols);
  return out;
}

interface PendingEditBuffer {
  updatedAtMs: number;
  lines: Map<number, string>;
}

/**
 * Pure TypeScript IDE LSP Diagnostic Delta, Suppression Laundering Detector, and Document Symbol Bridge.
 * Wired to `vscode.languages.getDiagnostics()` and `vscode.executeDocumentSymbolProvider` in `extension.ts`.
 */
export class LspBridge {
  private readonly lastDiagnostics = new Map<string, RawDiagnostic[]>();
  private readonly preEditBaseline = new Map<string, { diagnostics: RawDiagnostic[]; capturedAtMs: number }>();
  private readonly editedLines = new Map<string, PendingEditBuffer>();
  private readonly recentAlerts: SuppressionAlert[] = [];
  private readonly alertDedupe = new Map<string, number>();
  private readonly pendingDeltas = new Map<string, DiagnosticsDelta>();
  private readonly symbolsByFile = new Map<string, SymbolAnchor[]>();

  private readonly editWindowMs: number;
  private readonly alertDedupeMs: number;
  private readonly maxSymbolsPerFile: number;
  private readonly now: () => number;

  constructor(private readonly options: LspBridgeOptions = {}) {
    this.editWindowMs = options.editWindowMs ?? 20_000;
    this.alertDedupeMs = options.alertDedupeMs ?? 15_000;
    this.maxSymbolsPerFile = options.maxSymbolsPerFile ?? 250;
    this.now = options.now ?? Date.now;
  }

  /** Seeds baseline diagnostics for a file (e.g. when opened) without emitting a delta. */
  seedDiagnostics(file: string, diagnostics: ReadonlyArray<RawDiagnostic>): void {
    const key = normalizeRepoPath(file);
    if (!key) {
      return;
    }
    if (!this.lastDiagnostics.has(key)) {
      this.lastDiagnostics.set(key, [...diagnostics]);
    }
  }

  /**
   * Records newly edited lines for a file and snapshots pre-edit diagnostics if no active edit baseline exists.
   * Preserves the initial pre-edit error count across rapid keystrokes until the language server refreshes.
   */
  recordEditedLines(
    file: string,
    lines: ReadonlyArray<EditedLine>,
    currentDiagnostics?: ReadonlyArray<RawDiagnostic>,
    nowMs = this.now()
  ): void {
    const key = normalizeRepoPath(file);
    if (!key || lines.length === 0) {
      return;
    }
    const existingBaseline = this.preEditBaseline.get(key);
    if (!existingBaseline || nowMs - existingBaseline.capturedAtMs > this.editWindowMs) {
      const baseline = currentDiagnostics
        ? [...currentDiagnostics]
        : [...(this.lastDiagnostics.get(key) ?? [])];
      this.preEditBaseline.set(key, { diagnostics: baseline, capturedAtMs: nowMs });
    }

    const existing = this.editedLines.get(key);
    const buffer: PendingEditBuffer =
      existing && nowMs - existing.updatedAtMs <= this.editWindowMs
        ? existing
        : { updatedAtMs: nowMs, lines: new Map<number, string>() };
    buffer.updatedAtMs = nowMs;
    for (const item of lines) {
      buffer.lines.set(item.line, item.text);
    }
    // Keep buffer bounded.
    if (buffer.lines.size > 400) {
      const keep = [...buffer.lines.entries()].slice(-400);
      buffer.lines = new Map(keep);
    }
    this.editedLines.set(key, buffer);
  }

  /**
   * Processes updated diagnostics for a file, computes exact `diagnostics_delta`,
   * and triggers real-time suppression laundering detection when errors drop alongside suppression directives.
   */
  async onDiagnosticsChanged(
    file: string,
    currentDiagnostics: ReadonlyArray<RawDiagnostic>,
    nowMs = this.now()
  ): Promise<{ delta: DiagnosticsDelta; suppressionAlert: SuppressionAlert | null }> {
    const key = normalizeRepoPath(file);
    const current = [...currentDiagnostics];
    const pendingBase = this.preEditBaseline.get(key);
    const usePreEditBase = pendingBase && nowMs - pendingBase.capturedAtMs <= this.editWindowMs;
    const before = usePreEditBase ? pendingBase.diagnostics : (this.lastDiagnostics.get(key) ?? []);

    const delta = computeDiagnosticsDelta(key, before, current);
    this.lastDiagnostics.set(key, current);

    const changed =
      delta.errors_before !== delta.errors_after ||
      delta.warnings_before !== delta.warnings_after ||
      delta.resolved_codes.length > 0 ||
      delta.new_codes.length > 0;

    if (changed) {
      this.pendingDeltas.set(key, delta);
      this.options.onDelta?.(delta, current);
    }

    let suppressionAlert: SuppressionAlert | null = null;
    if (delta.errors_after < delta.errors_before) {
      const candidateLines = this.collectRecentEditedLines(key, nowMs);
      const findings = detectSuppressionDirectives(candidateLines);
      if (findings.length > 0) {
        const directives = [...new Set(findings.map((f) => f.directive))].sort();
        const dedupeKey = `${key}|${directives.join(",")}|${delta.errors_before}->${delta.errors_after}`;
        const lastAlertAt = this.alertDedupe.get(dedupeKey) ?? Number.NEGATIVE_INFINITY;
        if (nowMs - lastAlertAt >= this.alertDedupeMs) {
          this.alertDedupe.set(dedupeKey, nowMs);
          suppressionAlert = {
            kind: "suppression_laundering",
            breaker_type: "suppression_laundering",
            file_path: key,
            diagnostics_delta: delta,
            findings: findings.slice(0, 20),
            directives,
            message:
              `Suppression laundering detected in ${key}: errors dropped ${delta.errors_before} → ${delta.errors_after} ` +
              `after adding ${directives.join(", ")}. Fix the root cause instead of suppressing diagnostics.`,
            detected_at: new Date(nowMs).toISOString()
          };
          this.recentAlerts.unshift(suppressionAlert);
          if (this.recentAlerts.length > 20) {
            this.recentAlerts.length = 20;
          }
          await this.options.sink?.onCircuitBreakerTriggered({
            kind: "suppression_laundering",
            breaker_type: "suppression_laundering",
            file_path: key,
            diagnostics_delta: delta,
            findings: suppressionAlert.findings,
            directives,
            message: suppressionAlert.message,
            source: "lsp_bridge"
          });
          this.options.onSuppressionAlert?.(suppressionAlert);
        }
      }
      // Errors settled downwards; reset edit baseline so subsequent edits measure fresh deltas.
      this.preEditBaseline.delete(key);
      this.editedLines.delete(key);
    } else if (changed && usePreEditBase) {
      // Diagnostics updated after edits (e.g. new error appeared); advance pre-edit baseline to latest error state.
      this.preEditBaseline.set(key, { diagnostics: current, capturedAtMs: nowMs });
    }

    return { delta, suppressionAlert };
  }

  /** Consumes and returns accumulated per-file diagnostics deltas (attached to diagnostics_snapshot). */
  consumePendingDeltas(files?: ReadonlyArray<string>): DiagnosticsDelta[] {
    if (!files || files.length === 0) {
      const all = [...this.pendingDeltas.values()];
      this.pendingDeltas.clear();
      return all;
    }
    const out: DiagnosticsDelta[] = [];
    for (const file of files) {
      const key = normalizeRepoPath(file);
      const delta = this.pendingDeltas.get(key);
      if (delta) {
        out.push(delta);
        this.pendingDeltas.delete(key);
      }
    }
    return out;
  }

  /** Updates cached document symbol anchors from `vscode.executeDocumentSymbolProvider`. */
  refreshSymbols(file: string, rawSymbols: ReadonlyArray<RawDocumentSymbol>): SymbolAnchor[] {
    const key = normalizeRepoPath(file);
    if (!key) {
      return [];
    }
    const anchors = flattenDocumentSymbols(key, rawSymbols, this.maxSymbolsPerFile);
    this.symbolsByFile.set(key, anchors);
    return anchors;
  }

  /** Returns cached symbol anchors for one file or across all indexed active files. */
  getSymbolAnchors(file?: string): SymbolAnchor[] {
    if (file !== undefined) {
      return [...(this.symbolsByFile.get(normalizeRepoPath(file)) ?? [])];
    }
    const out: SymbolAnchor[] = [];
    for (const list of this.symbolsByFile.values()) {
      out.push(...list);
    }
    return out;
  }

  /** Returns current diagnostics counts across tracked files (used for offline Clarity Card risk checks). */
  getCurrentDiagnostics(file?: string): RawDiagnostic[] {
    if (file !== undefined) {
      return [...(this.lastDiagnostics.get(normalizeRepoPath(file)) ?? [])];
    }
    const out: RawDiagnostic[] = [];
    for (const list of this.lastDiagnostics.values()) {
      out.push(...list);
    }
    return out;
  }

  getSuppressionAlerts(): SuppressionAlert[] {
    return [...this.recentAlerts];
  }

  dismissSuppressionAlert(filePath?: string): void {
    if (!filePath) {
      this.recentAlerts.length = 0;
      return;
    }
    const key = normalizeRepoPath(filePath);
    for (let i = this.recentAlerts.length - 1; i >= 0; i -= 1) {
      if (this.recentAlerts[i].file_path === key) {
        this.recentAlerts.splice(i, 1);
      }
    }
  }

  private collectRecentEditedLines(file: string, nowMs: number): EditedLine[] {
    const buffer = this.editedLines.get(file);
    if (!buffer || nowMs - buffer.updatedAtMs > this.editWindowMs) {
      this.editedLines.delete(file);
      return [];
    }
    const result: EditedLine[] = [];
    for (const [line, bufferedText] of buffer.lines) {
      const liveText = this.options.readLine?.(file, line);
      result.push({ line, text: liveText !== undefined ? liveText : bufferedText });
    }
    return result;
  }
}
