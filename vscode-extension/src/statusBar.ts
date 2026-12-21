import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import type { PromptyQMode, QuotaStatsSnapshot } from "./types";
import { isSafeEndpoint } from "./uploader";

export interface StatusBarItemLike {
  text: string;
  tooltip?: string | { value: string };
  command?: string | { title: string; command: string };
  show(): void;
  hide(): void;
  dispose(): void;
}

export type StatusBarQuickActionId =
  | "openHud"
  | "openDashboard"
  | "runPqInit"
  | "copyReceipt"
  | "compileGuardrail";

export interface StatusBarQuickPickOption {
  id: StatusBarQuickActionId;
  label: string;
  description: string;
  detail: string;
}

export const STATUS_BAR_QUICK_PICK_ITEMS: readonly StatusBarQuickPickOption[] = [
  {
    id: "openHud",
    label: "$(dashboard) Open Cockpit HUD",
    description: "Mastery & Savings",
    detail: "Open the non-intrusive Passive Cockpit HUD (quota savings, Clarity Card, 15s Diff Spotter, agent hooks)"
  },
  {
    id: "openDashboard",
    label: "$(globe) Open Web Dashboard",
    description: "Browser",
    detail: "Open your PromptyQ web dashboard in the browser"
  },
  {
    id: "runPqInit",
    label: "$(terminal) Run pq init in Terminal",
    description: "Setup Hooks",
    detail: "Install zero-friction PromptyQ hooks for Claude Code, Codex CLI, and Gemini CLI"
  },
  {
    id: "copyReceipt",
    label: "$(clippy) Copy Quota Receipt",
    description: "Clipboard",
    detail: "Copy verified Bucket-A token & quota multiplier receipt to clipboard"
  },
  {
    id: "compileGuardrail",
    label: "$(law) Compile Guardrail",
    description: "Policy Rule",
    detail: "Compile repeated failure or suppression patterns into a zero-token .promptyq/policies/ guardrail"
  }
] as const;

export function emptyQuotaStats(): QuotaStatsSnapshot {
  return {
    quotaMultiplier: 1.0,
    tokensSaved: 0,
    pqRunTokensSaved: 0,
    breakerTokensSaved: 0,
    bucketAVerifiedBytes: 0,
    pqRunCount: 0,
    spinLocksPrevented: 0,
    suppressionAlerts: 0,
    totalTokensUsed: 0,
    source: "idle",
    updatedAt: new Date().toISOString()
  };
}

/** Formats token counts compactly for the status bar (e.g. 64200 -> "64k", 1500 -> "1.5k", 1250000 -> "1.25M"). */
export function formatTokenCount(tokens: number): string {
  const n = Math.max(0, Math.round(Number.isFinite(tokens) ? tokens : 0));
  if (n < 1_000) {
    return `${n}`;
  }
  if (n < 10_000) {
    const k = n / 1_000;
    const rounded = Math.round(k * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}k`;
  }
  if (n < 1_000_000) {
    return `${Math.round(n / 1_000)}k`;
  }
  const m = Math.round((n / 1_000_000) * 100) / 100;
  return `${m}M`;
}

/** Formats byte counts into compact human-readable units (e.g. 254000 -> "248 KB"). */
export function formatBytes(bytes: number): string {
  const n = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (n < 1024) {
    return `${Math.round(n)} B`;
  }
  if (n < 1024 * 1024) {
    return `${Math.round(n / 1024)} KB`;
  }
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Formats the status bar label per PromptyQ v2.0 Passive HUD conventions. */
export function formatStatusBarText(
  stats: QuotaStatsSnapshot,
  options: { mode?: PromptyQMode; suppressionWarningCount?: number } = {}
): string {
  const alerts = Math.max(0, options.suppressionWarningCount ?? 0);
  const mode = options.mode ?? "passive";
  const hasSavings = stats.tokensSaved > 0 || stats.quotaMultiplier > 1.005;

  if (hasSavings) {
    const mult = Math.max(1.0, stats.quotaMultiplier).toFixed(2);
    const saved = formatTokenCount(stats.tokensSaved);
    const alertSuffix = alerts > 0 ? ` · $(warning) ${alerts}` : "";
    return `$(shield) PQ ${mult}× quota · ${saved} saved${alertSuffix}`;
  }
  if (alerts > 0) {
    return `$(warning) PQ Passive · ${alerts} suppression alert${alerts === 1 ? "" : "s"}`;
  }
  return mode === "full" ? "$(shield) PQ Active · Ready" : "$(shield) PQ Passive · Ready";
}

export function formatStatusBarTooltip(
  stats: QuotaStatsSnapshot,
  options: { mode?: PromptyQMode; projectName?: string; suppressionWarningCount?: number } = {}
): string {
  const modeLabel = options.mode === "full" ? "Full (Passive + Agent Chat)" : "Passive IDE Bridge";
  const lines = [
    `PromptyQ — ${modeLabel}${options.projectName ? ` (${options.projectName})` : ""}`,
    `Quota Multiplier: ${Math.max(1.0, stats.quotaMultiplier).toFixed(2)}×`,
    `Tokens Saved: ${formatTokenCount(stats.tokensSaved)} (pq-run: ${formatTokenCount(stats.pqRunTokensSaved)}, breakers: ${formatTokenCount(stats.breakerTokensSaved)})`,
    `Bucket-A Verified: ${formatBytes(stats.bucketAVerifiedBytes)} across ${stats.pqRunCount} pq-run(s)`,
    `Spin-Locks Prevented: ${stats.spinLocksPrevented}`
  ];
  if ((options.suppressionWarningCount ?? 0) > 0) {
    lines.push(`Suppression Laundering Alerts: ${options.suppressionWarningCount}`);
  }
  lines.push("Click to open PromptyQ Cockpit HUD & quick actions");
  return lines.join("\n");
}

/** Generates a concise plain-text Quota Receipt suitable for clipboard sharing. */
export function formatQuotaReceiptText(stats: QuotaStatsSnapshot, projectName?: string): string {
  const header = projectName ? `PromptyQ Quota Receipt — ${projectName}` : "PromptyQ Quota Receipt";
  return [
    header,
    `Quota Multiplier: ${Math.max(1.0, stats.quotaMultiplier).toFixed(2)}×`,
    `Tokens Saved: ${stats.tokensSaved.toLocaleString("en-US")} (${formatTokenCount(stats.tokensSaved)})`,
    `  - pq-run Distiller (Bucket A): ${stats.pqRunTokensSaved.toLocaleString("en-US")} tokens (${stats.pqRunCount} runs, ${formatBytes(stats.bucketAVerifiedBytes)} verified)`,
    `  - Circuit Breakers: ${stats.breakerTokensSaved.toLocaleString("en-US")} est. tokens (${stats.spinLocksPrevented} spin-locks prevented)`,
    `Generated: ${stats.updatedAt}`
  ].join("\n");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

function computeMultiplier(tokensUsed: number, distilledTokens: number, tokensSaved: number): number {
  if (tokensSaved <= 0) {
    return 1.0;
  }
  const baseline = Math.max(1, tokensUsed + distilledTokens);
  const mult = (baseline + tokensSaved) / baseline;
  return Math.round(Math.min(10.0, Math.max(1.0, mult)) * 100) / 100;
}

/**
 * Normalizes stats JSON from `~/.promptyq/stats-cache.json`, `pq stats --json`,
 * local spool queries, or `/api/v3/me/cockpit` into a unified `QuotaStatsSnapshot`.
 */
export function parseStatsPayload(
  raw: unknown,
  source: QuotaStatsSnapshot["source"]
): QuotaStatsSnapshot | null {
  const root = asRecord(raw);
  if (!root) {
    return null;
  }
  const quotaSavings = asRecord(root.quota_savings) ?? asRecord(root.quotaSavings);
  const savings = quotaSavings ?? asRecord(root.savings) ?? asRecord(root.quota) ?? asRecord(root.summary) ?? root;
  const pqRun = asRecord(root.pq_run) ?? asRecord(root.pqRun) ?? asRecord(root.receipts) ?? {};
  const breakers = asRecord(root.breakers) ?? {};
  const byType = asRecord(breakers.by_type) ?? {};
  const tokens = asRecord(root.tokens) ?? asRecord(root.usage) ?? {};

  const explicitPqRunSaved = asNumber(
    savings.pq_run_tokens_saved ??
      savings.pqRunTokensSaved ??
      pqRun.tokens_saved ??
      pqRun.tokensSaved ??
      root.pq_run_tokens_saved,
    -1
  );
  const breakerTokensSaved = Math.max(
    0,
    Math.round(
      asNumber(
        savings.breaker_tokens_estimated_saved ??
          savings.breaker_tokens_saved ??
          savings.breakerTokensSaved ??
          breakers.tokens_estimated_saved ??
          root.breaker_tokens_saved,
        0
      )
    )
  );
  const explicitTotalSaved = asNumber(
    savings.total_tokens_saved ??
      savings.tokens_saved ??
      savings.tokensSaved ??
      root.tokens_saved ??
      root.tokensSaved,
    -1
  );
  const pqRunTokensSaved = explicitPqRunSaved >= 0
    ? Math.max(0, Math.round(explicitPqRunSaved))
    : quotaSavings && breakerTokensSaved === 0 && explicitTotalSaved > 0
      ? Math.max(0, Math.round(explicitTotalSaved))
      : 0;
  const tokensSaved = explicitTotalSaved >= 0
    ? Math.max(0, Math.round(explicitTotalSaved))
    : pqRunTokensSaved + breakerTokensSaved;

  const rawBytes = Math.max(0, Math.round(asNumber(pqRun.raw_bytes ?? savings.raw_bytes ?? root.raw_bytes, 0)));
  const distilledBytes = Math.max(
    0,
    Math.round(asNumber(pqRun.distilled_bytes ?? savings.distilled_bytes ?? root.distilled_bytes, 0))
  );
  const explicitBytesSaved = asNumber(
    pqRun.bytes_saved ??
      savings.bytes_saved ??
      savings.bytesSaved ??
      savings.bucket_a_verified_bytes ??
      savings.bucketAVerifiedBytes ??
      root.bucket_a_verified_bytes ??
      root.bytes_saved,
    -1
  );
  const bucketAVerifiedBytes = explicitBytesSaved >= 0
    ? Math.round(explicitBytesSaved)
    : Math.max(0, rawBytes - distilledBytes);

  const pqRunCount = Math.max(
    0,
    Math.round(
      asNumber(
        pqRun.runs ??
          pqRun.count ??
          savings.receipt_count ??
          savings.receiptCount ??
          savings.pq_run_count ??
          savings.pqRunCount ??
          root.receipt_count ??
          root.pq_run_count ??
          root.pqRunCount,
        0
      )
    )
  );
  const spinLocksPrevented = Math.max(
    0,
    Math.round(
      asNumber(
        byType.spin_lock ??
          breakers.spin_locks_prevented ??
          savings.spin_locks_prevented ??
          savings.spinLocksPrevented ??
          root.spin_locks_prevented ??
          root.spinLocksPrevented,
        0
      )
    )
  );
  const suppressionAlerts = Math.max(
    0,
    Math.round(
      asNumber(
        byType.suppression_laundering ??
          breakers.suppression_laundering ??
          savings.suppression_blocks ??
          savings.suppressionBlocks ??
          savings.suppression_alerts ??
          root.suppression_blocks ??
          root.suppression_alerts,
        0
      )
    )
  );
  const rawAstCycles =
    byType.ast_cycle ??
    breakers.ast_cycles_prevented ??
    savings.ast_cycles_prevented ??
    savings.astCyclesPrevented ??
    root.ast_cycles_prevented;
  const astCyclesPrevented = rawAstCycles !== undefined
    ? Math.max(0, Math.round(asNumber(rawAstCycles, 0)))
    : undefined;

  const rawUsdSaved = savings.usd_saved ?? savings.usdSaved ?? root.usd_saved;
  const usdSaved = rawUsdSaved !== undefined
    ? Math.max(0, Math.round(asNumber(rawUsdSaved, 0) * 10_000) / 10_000)
    : undefined;

  const rawNetTokenRoi = savings.net_token_roi ?? savings.netTokenRoi ?? root.net_token_roi;
  const netTokenRoi = rawNetTokenRoi !== undefined
    ? Math.max(0, Math.round(asNumber(rawNetTokenRoi, 0) * 10) / 10)
    : undefined;

  const totalTokensUsed = Math.max(
    0,
    Math.round(asNumber(tokens.total_tokens ?? tokens.totalTokens ?? root.total_tokens_used ?? root.total_tokens, 0))
  );
  const pqDistilledTokens = Math.max(
    0,
    Math.round(asNumber(pqRun.tokens_distilled ?? savings.tokens_distilled ?? root.tokens_distilled, 0))
  );

  const explicitMult = asNumber(
    savings.quota_multiplier ??
      savings.quotaMultiplier ??
      root.quota_multiplier ??
      root.quotaMultiplier,
    0
  );
  const quotaMultiplier = explicitMult >= 1.0
    ? Math.round(Math.min(10.0, explicitMult) * 100) / 100
    : computeMultiplier(totalTokensUsed, pqDistilledTokens, tokensSaved);

  const updatedAt = typeof root.generated_at === "string"
    ? root.generated_at
    : typeof root.updated_at === "string"
      ? root.updated_at
      : new Date().toISOString();

  const active =
    tokensSaved > 0 ||
    pqRunCount > 0 ||
    spinLocksPrevented > 0 ||
    suppressionAlerts > 0 ||
    (astCyclesPrevented ?? 0) > 0 ||
    quotaMultiplier > 1.0;

  return {
    quotaMultiplier,
    tokensSaved,
    pqRunTokensSaved,
    breakerTokensSaved,
    bucketAVerifiedBytes,
    pqRunCount,
    spinLocksPrevented,
    suppressionAlerts,
    totalTokensUsed,
    ...(astCyclesPrevented !== undefined ? { astCyclesPrevented } : {}),
    ...(usdSaved !== undefined ? { usdSaved } : {}),
    ...(netTokenRoi !== undefined ? { netTokenRoi } : {}),
    source: active ? source : "idle",
    updatedAt
  };
}

const PYTHON_SPOOL_QUERY = [
  "import json, os, sqlite3, sys, urllib.parse",
  "spool, breakers, pid = sys.argv[1], sys.argv[2], sys.argv[3]",
  "out = {'pq_run': {}, 'tokens': {}, 'breakers': {'by_type': {}}}",
  "def q(db_path, fn):",
  "  if not db_path or not os.path.isfile(db_path): return",
  "  norm = db_path.replace(os.sep, '/') if os.sep != '/' else db_path",
  "  quoted = urllib.parse.quote(norm, safe='/:')",
  "  conn = sqlite3.connect(f'file:{quoted}?mode=ro', uri=True, timeout=1.5)",
  "  try: fn(conn)",
  "  finally: conn.close()",
  "def read_spool(conn):",
  "  where = ' WHERE project_id = ?' if pid else ''",
  "  args = (pid,) if pid else ()",
  "  row = conn.execute('SELECT COUNT(*), COALESCE(SUM(tokens_saved),0), COALESCE(SUM(tokens_distilled),0), COALESCE(SUM(raw_bytes),0), COALESCE(SUM(distilled_bytes),0) FROM pq_run_receipts' + where, args).fetchone()",
  "  if row and row[0] == 0 and pid:",
  "    row = conn.execute('SELECT COUNT(*), COALESCE(SUM(tokens_saved),0), COALESCE(SUM(tokens_distilled),0), COALESCE(SUM(raw_bytes),0), COALESCE(SUM(distilled_bytes),0) FROM pq_run_receipts').fetchone()",
  "    where, args = '', ()",
  "  if row:",
  "    out['pq_run'] = {'runs': row[0], 'tokens_saved': row[1], 'tokens_distilled': row[2], 'raw_bytes': row[3], 'distilled_bytes': row[4], 'bytes_saved': max(0, row[3] - row[4])}",
  "  urow = conn.execute('SELECT COALESCE(SUM(input_tokens + cache_read_tokens + cache_creation_tokens + output_tokens + reasoning_tokens + tool_tokens), 0) FROM usage_records' + where, args).fetchone()",
  "  if urow: out['tokens'] = {'total_tokens': urow[0]}",
  "def read_breakers(conn):",
  "  rows = conn.execute('SELECT breaker_type, COUNT(*), COALESCE(SUM(tokens_estimated_saved),0) FROM breaker_events GROUP BY breaker_type').fetchall()",
  "  total_est = 0",
  "  for btype, cnt, est in rows:",
  "    out['breakers']['by_type'][btype] = cnt",
  "    total_est += est",
  "  out['breakers']['tokens_estimated_saved'] = total_est",
  "try: q(spool, read_spool)",
  "except Exception: pass",
  "try: q(breakers, read_breakers)",
  "except Exception: pass",
  "print(json.dumps(out))"
].join("\n");

/** Zero-native-dep read-only query against local `~/.promptyq/spool.sqlite3` (falls back to `sqlite3` CLI). */
export async function queryLocalSpoolReadOnly(
  spoolPath: string,
  breakersPath?: string,
  projectId = ""
): Promise<QuotaStatsSnapshot | null> {
  const execText = (cmd: string, args: string[]): Promise<string | null> =>
    new Promise((resolve) => {
      execFile(cmd, args, { timeout: 2000, maxBuffer: 512 * 1024 }, (err, stdout) => {
        resolve(err ? null : stdout);
      });
    });

  const pyOut = await execText("python3", ["-c", PYTHON_SPOOL_QUERY, spoolPath, breakersPath ?? "", projectId]);
  if (pyOut) {
    try {
      return parseStatsPayload(JSON.parse(pyOut), "spool");
    } catch {
      // Fall through to sqlite3 CLI fallback.
    }
  }

  const sql =
    "SELECT COUNT(*) AS runs, COALESCE(SUM(tokens_saved),0) AS tokens_saved, " +
    "COALESCE(SUM(tokens_distilled),0) AS tokens_distilled, " +
    "COALESCE(SUM(raw_bytes),0) AS raw_bytes, COALESCE(SUM(distilled_bytes),0) AS distilled_bytes " +
    "FROM pq_run_receipts;";
  const cliOut = await execText("sqlite3", ["-readonly", "-json", spoolPath, sql]);
  if (cliOut) {
    try {
      const rows = JSON.parse(cliOut);
      if (Array.isArray(rows) && rows[0]) {
        return parseStatsPayload({ pq_run: rows[0] }, "spool");
      }
    } catch {
      return null;
    }
  }
  return null;
}

export interface StatsCollectorOptions {
  promptyqHomeDir?: string;
  getServerUrl?: () => string;
  getAccessToken?: () => string | undefined;
  getProjectId?: () => string | undefined;
  onUnauthorized?: () => void | Promise<void>;
  fetchImpl?: typeof fetch;
  readTextFile?: (filePath: string) => Promise<string>;
  statFile?: (filePath: string) => Promise<{ mtimeMs: number; size: number } | null>;
  querySpool?: (spoolPath: string, breakersPath: string, projectId: string) => Promise<QuotaStatsSnapshot | null>;
}

/**
 * Collects live quota & token-savings telemetry from:
 *   1. `~/.promptyq/stats-cache.json` (instant JSON read)
 *   2. `~/.promptyq/spool.sqlite3` (mtime-cached zero-native-dep read-only query)
 *   3. `GET /api/v3/me/cockpit` when signed in (HTTPS / localhost only)
 */
export class StatsCollector {
  private latest: QuotaStatsSnapshot = emptyQuotaStats();
  private lastSpoolStamp = "";
  private cachedSpoolStats: QuotaStatsSnapshot | null = null;
  private readonly homeDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly readTextFile: (filePath: string) => Promise<string>;
  private readonly statFile: (filePath: string) => Promise<{ mtimeMs: number; size: number } | null>;
  private readonly querySpool: (spoolPath: string, breakersPath: string, projectId: string) => Promise<QuotaStatsSnapshot | null>;

  constructor(private readonly options: StatsCollectorOptions = {}) {
    this.homeDir = options.promptyqHomeDir ?? path.join(homedir(), ".promptyq");
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.readTextFile = options.readTextFile ?? ((p) => readFile(p, "utf8"));
    this.statFile =
      options.statFile ??
      (async (p) => {
        try {
          const info = await stat(p);
          return info.isFile() ? { mtimeMs: info.mtimeMs, size: info.size } : null;
        } catch {
          return null;
        }
      });
    this.querySpool = options.querySpool ?? queryLocalSpoolReadOnly;
  }

  current(): QuotaStatsSnapshot {
    return { ...this.latest };
  }

  async refresh(): Promise<QuotaStatsSnapshot> {
    const cachePath = path.join(this.homeDir, "stats-cache.json");
    const spoolPath = path.join(this.homeDir, "spool.sqlite3");
    const breakersPath = path.join(this.homeDir, "breakers.sqlite3");

    const [cacheStats, spoolStats, remoteStats] = await Promise.all([
      this.readCacheStats(cachePath),
      this.readSpoolStats(spoolPath, breakersPath),
      this.fetchRemoteCockpit()
    ]);

    const merged = mergeStatsSnapshots(cacheStats, spoolStats, remoteStats);
    this.latest = merged;
    return this.current();
  }

  private async readCacheStats(cachePath: string): Promise<QuotaStatsSnapshot | null> {
    try {
      const raw = await this.readTextFile(cachePath);
      return parseStatsPayload(JSON.parse(raw), "cache");
    } catch {
      return null;
    }
  }

  private async readSpoolStats(spoolPath: string, breakersPath: string): Promise<QuotaStatsSnapshot | null> {
    const [spoolInfo, breakerInfo] = await Promise.all([
      this.statFile(spoolPath),
      this.statFile(breakersPath)
    ]);
    if (!spoolInfo && !breakerInfo) {
      return null;
    }
    const projectId = this.options.getProjectId?.() ?? "";
    const stamp = `${spoolInfo?.mtimeMs ?? 0}:${spoolInfo?.size ?? 0}|${breakerInfo?.mtimeMs ?? 0}:${breakerInfo?.size ?? 0}|${projectId}`;
    if (stamp === this.lastSpoolStamp && this.cachedSpoolStats) {
      return this.cachedSpoolStats;
    }
    const queried = await this.querySpool(spoolPath, breakersPath, projectId).catch(() => null);
    this.lastSpoolStamp = stamp;
    this.cachedSpoolStats = queried;
    return queried;
  }

  private async fetchRemoteCockpit(): Promise<QuotaStatsSnapshot | null> {
    const serverUrl = this.options.getServerUrl?.()?.trim() ?? "";
    const token = this.options.getAccessToken?.();
    if (!serverUrl || !token || !isSafeEndpoint(serverUrl)) {
      return null;
    }
    const projectId = this.options.getProjectId?.();
    const url = projectId
      ? `${serverUrl.replace(/\/+$/, "")}/api/v3/me/cockpit?project_id=${encodeURIComponent(projectId)}`
      : `${serverUrl.replace(/\/+$/, "")}/api/v3/me/cockpit`;
    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` }
      });
      if (response.status === 401) {
        await this.options.onUnauthorized?.();
        return null;
      }
      if (!response.ok) {
        return null;
      }
      const json = await response.json().catch(() => null);
      return parseStatsPayload(json, "remote");
    } catch {
      return null;
    }
  }
}

function mergeStatsSnapshots(
  cache: QuotaStatsSnapshot | null,
  spool: QuotaStatsSnapshot | null,
  remote: QuotaStatsSnapshot | null
): QuotaStatsSnapshot {
  const candidates = [remote, spool, cache].filter((s): s is QuotaStatsSnapshot => s !== null);
  if (candidates.length === 0) {
    return emptyQuotaStats();
  }
  const best = candidates.reduce((acc, cur) => {
    const accScore = acc.tokensSaved + acc.pqRunCount * 100 + acc.spinLocksPrevented * 500;
    const curScore = cur.tokensSaved + cur.pqRunCount * 100 + cur.spinLocksPrevented * 500;
    return curScore > accScore ? cur : acc;
  });

  const pqRunTokensSaved = Math.max(...candidates.map((c) => c.pqRunTokensSaved));
  const breakerTokensSaved = Math.max(...candidates.map((c) => c.breakerTokensSaved));
  const tokensSaved = Math.max(
    pqRunTokensSaved + breakerTokensSaved,
    ...candidates.map((c) => c.tokensSaved)
  );
  const bucketAVerifiedBytes = Math.max(...candidates.map((c) => c.bucketAVerifiedBytes));
  const pqRunCount = Math.max(...candidates.map((c) => c.pqRunCount));
  const spinLocksPrevented = Math.max(...candidates.map((c) => c.spinLocksPrevented));
  const suppressionAlerts = Math.max(...candidates.map((c) => c.suppressionAlerts));
  const totalTokensUsed = Math.max(...candidates.map((c) => c.totalTokensUsed));
  const quotaMultiplier = Math.max(...candidates.map((c) => c.quotaMultiplier));
  const astVals = candidates.map((c) => c.astCyclesPrevented).filter((v): v is number => v !== undefined);
  const usdVals = candidates.map((c) => c.usdSaved).filter((v): v is number => v !== undefined);
  const roiVals = candidates.map((c) => c.netTokenRoi).filter((v): v is number => v !== undefined);

  const active =
    tokensSaved > 0 ||
    pqRunCount > 0 ||
    spinLocksPrevented > 0 ||
    suppressionAlerts > 0 ||
    (astVals.length > 0 && Math.max(...astVals) > 0) ||
    quotaMultiplier > 1.0;
  return {
    quotaMultiplier,
    tokensSaved,
    pqRunTokensSaved,
    breakerTokensSaved,
    bucketAVerifiedBytes,
    pqRunCount,
    spinLocksPrevented,
    suppressionAlerts,
    totalTokensUsed,
    ...(astVals.length > 0 ? { astCyclesPrevented: Math.max(...astVals) } : {}),
    ...(usdVals.length > 0 ? { usdSaved: Math.max(...usdVals) } : {}),
    ...(roiVals.length > 0 ? { netTokenRoi: Math.max(...roiVals) } : {}),
    source: active ? best.source : "idle",
    updatedAt: best.updatedAt
  };
}

export interface StatusBarControllerOptions {
  item: StatusBarItemLike;
  collector: StatsCollector;
  commandId: string;
  getMode?: () => PromptyQMode;
  getProjectName?: () => string | undefined;
  pollIntervalMs?: number;
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
  onStatsUpdated?: (stats: QuotaStatsSnapshot) => void;
}

/**
 * Manages the VS Code status bar quota & token-burn indicator.
 * Kept free of runtime `vscode` imports so unit tests can exercise rendering and polling directly.
 */
export class StatusBarController {
  private pollHandle: unknown;
  private suppressionWarningCount = 0;
  private readonly setIntervalFn: (fn: () => void, ms: number) => unknown;
  private readonly clearIntervalFn: (handle: unknown) => void;
  private readonly pollIntervalMs: number;

  constructor(private readonly options: StatusBarControllerOptions) {
    this.pollIntervalMs = options.pollIntervalMs ?? 60_000;
    this.setIntervalFn = options.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = options.clearIntervalFn ?? ((h) => clearInterval(h as NodeJS.Timeout));
    this.options.item.command = this.options.commandId;
    this.render(this.options.collector.current());
    this.options.item.show();
  }

  start(): void {
    if (this.pollHandle !== undefined) {
      return;
    }
    void this.refresh();
    this.pollHandle = this.setIntervalFn(() => {
      void this.refresh();
    }, this.pollIntervalMs);
  }

  setSuppressionWarningCount(count: number): void {
    this.suppressionWarningCount = Math.max(0, Math.trunc(count));
    this.render(this.options.collector.current());
  }

  async refresh(): Promise<QuotaStatsSnapshot> {
    const stats = await this.options.collector.refresh();
    this.render(stats);
    this.options.onStatsUpdated?.(stats);
    return stats;
  }

  current(): QuotaStatsSnapshot {
    return this.options.collector.current();
  }

  render(stats: QuotaStatsSnapshot): void {
    const mode = this.options.getMode?.() ?? "passive";
    const projectName = this.options.getProjectName?.();
    this.options.item.text = formatStatusBarText(stats, {
      mode,
      suppressionWarningCount: this.suppressionWarningCount
    });
    this.options.item.tooltip = formatStatusBarTooltip(stats, {
      mode,
      projectName,
      suppressionWarningCount: this.suppressionWarningCount
    });
  }

  dispose(): void {
    if (this.pollHandle !== undefined) {
      this.clearIntervalFn(this.pollHandle);
      this.pollHandle = undefined;
    }
    this.options.item.dispose();
  }
}
