import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  StatsCollector,
  StatusBarController,
  emptyQuotaStats,
  formatBytes,
  formatQuotaReceiptText,
  formatStatusBarText,
  formatStatusBarTooltip,
  formatTokenCount,
  parseStatsPayload,
  queryLocalSpoolReadOnly,
  type StatusBarItemLike
} from "../src/statusBar";
import type { QuotaStatsSnapshot } from "../src/types";

const tempDirs: string[] = [];
function makeTempDir(prefix = "pq-status-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createSpoolAndBreakerDbs(homeDir: string): { spoolPath: string; breakersPath: string } {
  const spoolPath = path.join(homeDir, "spool.sqlite3");
  const breakersPath = path.join(homeDir, "breakers.sqlite3");
  const script = `
import sqlite3, sys
spool_path, breakers_path = sys.argv[1], sys.argv[2]

conn = sqlite3.connect(spool_path)
conn.executescript("""
CREATE TABLE pq_run_receipts (
  receipt_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  project_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  command TEXT NOT NULL,
  profile TEXT NOT NULL,
  exit_code INTEGER NOT NULL,
  raw_bytes INTEGER NOT NULL,
  distilled_bytes INTEGER NOT NULL,
  tokens_raw INTEGER NOT NULL,
  tokens_distilled INTEGER NOT NULL,
  tokens_saved INTEGER NOT NULL,
  raw_sha256 TEXT NOT NULL,
  distilled_sha256 TEXT NOT NULL,
  raw_log_path TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  signature_alg TEXT NOT NULL DEFAULT '',
  signature TEXT NOT NULL DEFAULT ''
);
CREATE TABLE usage_records (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  agent TEXT NOT NULL,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  tool_tokens INTEGER NOT NULL DEFAULT 0
);
INSERT INTO pq_run_receipts VALUES
  ('r1', '2026-12-19T10:00:00Z', 'proj-a', 'alpha', 'pytest', 'pytest', 0, 120000, 4000, 30000, 1000, 29000, 'a', 'b', '/tmp/r1', 120, '', ''),
  ('r2', '2026-12-19T10:05:00Z', 'proj-b', 'beta', 'vitest', 'vitest', 0, 80000, 2000, 20000, 500, 19500, 'c', 'd', '/tmp/r2', 80, '', '');
INSERT INTO usage_records VALUES
  ('u1', '2026-12-19T10:00:00Z', 'claude', 's1', 'proj-a', 'claude-sonnet', 15000, 10000, 1000, 4000, 0, 0),
  ('u2', '2026-12-19T10:05:00Z', 'codex', 's2', 'proj-b', 'gpt-5', 20000, 0, 0, 5000, 1000, 0);
""")
conn.commit()
conn.close()

bconn = sqlite3.connect(breakers_path)
bconn.executescript("""
CREATE TABLE breaker_events (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  breaker_type TEXT NOT NULL,
  severity TEXT NOT NULL,
  action TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  tokens_estimated_saved INTEGER NOT NULL DEFAULT 0
);
INSERT INTO breaker_events VALUES
  ('b1', '2026-12-19T10:01:00Z', 'proj-a', 'spin_lock', 'high', 'deny', '{}', 12000),
  ('b2', '2026-12-19T10:02:00Z', 'proj-a', 'spin_lock', 'high', 'deny', '{}', 8000),
  ('b3', '2026-12-19T10:03:00Z', 'proj-a', 'suppression_laundering', 'high', 'warn', '{}', 3000);
""")
bconn.commit()
bconn.close()
`;
  execFileSync("python3", ["-c", script, spoolPath, breakersPath]);
  return { spoolPath, breakersPath };
}

describe("formatters", () => {
  it("formats token counts cleanly across B, K, and M ranges plus edge inputs", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(-50)).toBe("0");
    expect(formatTokenCount(Number.NaN)).toBe("0");
    expect(formatTokenCount(Number.POSITIVE_INFINITY)).toBe("0");
    expect(formatTokenCount(999)).toBe("999");
    expect(formatTokenCount(1_000)).toBe("1k");
    expect(formatTokenCount(1_500)).toBe("1.5k");
    expect(formatTokenCount(9_949)).toBe("9.9k");
    expect(formatTokenCount(64_200)).toBe("64k");
    expect(formatTokenCount(1_250_000)).toBe("1.25M");
    expect(formatTokenCount(2_000_000)).toBe("2M");
  });

  it("formats byte counts into B, KB, and MB units", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(-10)).toBe("0 B");
    expect(formatBytes(Number.NaN)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1 KB");
    expect(formatBytes(254_000)).toBe("248 KB");
    expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatBytes(2.5 * 1024 * 1024)).toBe("2.5 MB");
  });

  it("formats status bar text for idle, active savings, full mode, and suppression warnings", () => {
    const idle = emptyQuotaStats();
    expect(formatStatusBarText(idle)).toBe("$(shield) PQ Passive · Ready");
    expect(formatStatusBarText(idle, { mode: "full" })).toBe("$(shield) PQ Active · Ready");
    expect(formatStatusBarText(idle, { suppressionWarningCount: 1 })).toBe("$(warning) PQ Passive · 1 suppression alert");
    expect(formatStatusBarText(idle, { suppressionWarningCount: 3 })).toBe("$(warning) PQ Passive · 3 suppression alerts");

    const active: QuotaStatsSnapshot = {
      ...idle,
      quotaMultiplier: 1.85,
      tokensSaved: 64_200,
      source: "spool"
    };
    expect(formatStatusBarText(active)).toBe("$(shield) PQ 1.85× quota · 64k saved");
    expect(formatStatusBarText(active, { suppressionWarningCount: 2 })).toBe(
      "$(shield) PQ 1.85× quota · 64k saved · $(warning) 2"
    );
  });

  it("formats status bar tooltip and clipboard Quota Receipt", () => {
    const stats: QuotaStatsSnapshot = {
      quotaMultiplier: 2.15,
      tokensSaved: 82_500,
      pqRunTokensSaved: 62_500,
      breakerTokensSaved: 20_000,
      bucketAVerifiedBytes: 256_000,
      pqRunCount: 7,
      spinLocksPrevented: 2,
      suppressionAlerts: 1,
      totalTokensUsed: 71_000,
      source: "remote",
      updatedAt: "2026-12-19T12:00:00Z"
    };

    const tooltip = formatStatusBarTooltip(stats, {
      mode: "passive",
      projectName: "shop-api",
      suppressionWarningCount: 1
    });
    expect(tooltip).toContain("PromptyQ — Passive IDE Bridge (shop-api)");
    expect(tooltip).toContain("Quota Multiplier: 2.15×");
    expect(tooltip).toContain("Tokens Saved: 83k (pq-run: 63k, breakers: 20k)");
    expect(tooltip).toContain("Bucket-A Verified: 250 KB across 7 pq-run(s)");
    expect(tooltip).toContain("Spin-Locks Prevented: 2");
    expect(tooltip).toContain("Suppression Laundering Alerts: 1");

    const receipt = formatQuotaReceiptText(stats, "shop-api");
    expect(receipt).toContain("PromptyQ Quota Receipt — shop-api");
    expect(receipt).toContain("Quota Multiplier: 2.15×");
    expect(receipt).toContain("82,500 (83k)");
    expect(receipt).toContain("pq-run Distiller (Bucket A): 62,500 tokens (7 runs, 250 KB verified)");
    expect(receipt).toContain("Circuit Breakers: 20,000 est. tokens (2 spin-locks prevented)");
    expect(receipt).toContain("Generated: 2026-12-19T12:00:00Z");
  });
});

describe("parseStatsPayload", () => {
  it("parses real /api/v3/me/cockpit JSON payloads into QuotaStatsSnapshot", () => {
    const cockpitJson = {
      generated_at: "2026-12-19T15:00:00Z",
      savings: {
        quota_multiplier: 1.92,
        pq_run_tokens_saved: 45_000,
        breaker_tokens_estimated_saved: 15_000,
        total_tokens_saved: 60_000,
        bucket_a_verified_bytes: 184_320
      },
      pq_run: {
        runs: 9,
        tokens_distilled: 3_200,
        raw_bytes: 200_000,
        distilled_bytes: 15_680
      },
      breakers: {
        by_type: {
          spin_lock: 3,
          suppression_laundering: 1
        }
      },
      tokens: {
        total_tokens: 65_000
      }
    };

    const parsed = parseStatsPayload(cockpitJson, "remote");
    expect(parsed).toEqual({
      quotaMultiplier: 1.92,
      tokensSaved: 60_000,
      pqRunTokensSaved: 45_000,
      breakerTokensSaved: 15_000,
      bucketAVerifiedBytes: 184_320,
      pqRunCount: 9,
      spinLocksPrevented: 3,
      suppressionAlerts: 1,
      totalTokensUsed: 65_000,
      source: "remote",
      updatedAt: "2026-12-19T15:00:00Z"
    });
  });

  it("parses exact v3.2 GET /api/v3/me/cockpit quota_savings schema fields", () => {
    const v3Cockpit = {
      generated_at: "2026-12-19T16:10:00Z",
      quota_savings: {
        tokens_saved: 75_000,
        quota_multiplier: 2.35,
        bytes_saved: 240_000,
        receipt_count: 11,
        spin_locks_prevented: 4,
        ast_cycles_prevented: 2,
        suppression_blocks: 1,
        usd_saved: 1.425,
        net_token_roi: 18.7
      }
    };

    const parsed = parseStatsPayload(v3Cockpit, "remote");
    expect(parsed).toEqual({
      quotaMultiplier: 2.35,
      tokensSaved: 75_000,
      pqRunTokensSaved: 75_000,
      breakerTokensSaved: 0,
      bucketAVerifiedBytes: 240_000,
      pqRunCount: 11,
      spinLocksPrevented: 4,
      suppressionAlerts: 1,
      totalTokensUsed: 0,
      astCyclesPrevented: 2,
      usdSaved: 1.425,
      netTokenRoi: 18.7,
      source: "remote",
      updatedAt: "2026-12-19T16:10:00Z"
    });
  });

  it("derives quotaMultiplier, totals, and bytes saved when omitted, and clamps multiplier to [1, 10]", () => {
    const derived = parseStatsPayload(
      {
        pq_run: { runs: 2, tokens_saved: 50_000, tokens_distilled: 2_000, raw_bytes: 100_000, distilled_bytes: 5_000 },
        breakers: { tokens_estimated_saved: 10_000, by_type: { spin_lock: 1 } },
        tokens: { total_tokens: 58_000 }
      },
      "spool"
    );
    expect(derived?.tokensSaved).toBe(60_000);
    expect(derived?.bucketAVerifiedBytes).toBe(95_000);
    // (60000 + 60000) / 60000 = 2.0
    expect(derived?.quotaMultiplier).toBe(2.0);
    expect(derived?.source).toBe("spool");

    const capped = parseStatsPayload({ quota_multiplier: 999, tokens_saved: 500 }, "cache");
    expect(capped?.quotaMultiplier).toBe(10.0);
  });

  it("handles malformed primitives/arrays and empty objects safely", () => {
    expect(parseStatsPayload(null, "cache")).toBeNull();
    expect(parseStatsPayload(undefined, "cache")).toBeNull();
    expect(parseStatsPayload("bad json", "cache")).toBeNull();
    expect(parseStatsPayload(42, "cache")).toBeNull();
    expect(parseStatsPayload([1, 2, 3], "cache")).toBeNull();

    const empty = parseStatsPayload({}, "cache");
    expect(empty).toMatchObject({
      quotaMultiplier: 1.0,
      tokensSaved: 0,
      pqRunTokensSaved: 0,
      breakerTokensSaved: 0,
      bucketAVerifiedBytes: 0,
      pqRunCount: 0,
      spinLocksPrevented: 0,
      suppressionAlerts: 0,
      totalTokensUsed: 0,
      source: "idle"
    });
  });
});

describe("StatsCollector & local SQLite spool", () => {
  it("reads stats-cache.json from a temp promptyq home directory", async () => {
    const homeDir = makeTempDir();
    writeFileSync(
      path.join(homeDir, "stats-cache.json"),
      JSON.stringify({
        quota_multiplier: 1.75,
        pq_run_tokens_saved: 30_000,
        breaker_tokens_saved: 5_000,
        bucket_a_verified_bytes: 120_000,
        pq_run_count: 4,
        spin_locks_prevented: 1,
        updated_at: "2026-12-19T14:00:00Z"
      })
    );

    const collector = new StatsCollector({ promptyqHomeDir: homeDir });
    const stats = await collector.refresh();
    expect(stats).toMatchObject({
      quotaMultiplier: 1.75,
      tokensSaved: 35_000,
      pqRunTokensSaved: 30_000,
      breakerTokensSaved: 5_000,
      bucketAVerifiedBytes: 120_000,
      pqRunCount: 4,
      spinLocksPrevented: 1,
      source: "cache",
      updatedAt: "2026-12-19T14:00:00Z"
    });
  });

  it("queries real read-only SQLite spool.sqlite3 + breakers.sqlite3 and filters by project_id with fallback", async () => {
    const homeDir = makeTempDir();
    const { spoolPath, breakersPath } = createSpoolAndBreakerDbs(homeDir);

    const projA = await queryLocalSpoolReadOnly(spoolPath, breakersPath, "proj-a");
    expect(projA).toMatchObject({
      pqRunCount: 1,
      pqRunTokensSaved: 29_000,
      breakerTokensSaved: 23_000,
      tokensSaved: 52_000,
      bucketAVerifiedBytes: 116_000,
      spinLocksPrevented: 2,
      suppressionAlerts: 1,
      totalTokensUsed: 30_000,
      source: "spool"
    });

    // Unknown project_id falls back to workspace-wide totals across all rows.
    const fallbackAll = await queryLocalSpoolReadOnly(spoolPath, breakersPath, "unknown-proj");
    expect(fallbackAll).toMatchObject({
      pqRunCount: 2,
      pqRunTokensSaved: 48_500,
      breakerTokensSaved: 23_000,
      tokensSaved: 71_500,
      bucketAVerifiedBytes: 194_000,
      totalTokensUsed: 56_000,
      source: "spool"
    });
  });

  it("queries SQLite spool and breakers safely when directory path contains '?' and '#' URI characters", async () => {
    const specialDir = makeTempDir("pq-spool?v=1#frag-");
    const { spoolPath, breakersPath } = createSpoolAndBreakerDbs(specialDir);

    const stats = await queryLocalSpoolReadOnly(spoolPath, breakersPath, "proj-a");
    expect(stats).toMatchObject({
      pqRunCount: 1,
      pqRunTokensSaved: 29_000,
      breakerTokensSaved: 23_000,
      tokensSaved: 52_000,
      bucketAVerifiedBytes: 116_000,
      spinLocksPrevented: 2,
      suppressionAlerts: 1,
      source: "spool"
    });
  });

  it("caches SQLite spool reads by file mtime/size and re-queries only when spool changes or project changes", async () => {
    const homeDir = makeTempDir();
    const spoolPath = path.join(homeDir, "spool.sqlite3");
    writeFileSync(spoolPath, "v1-db-placeholder");

    let projectId = "proj-1";
    const querySpool = vi.fn(async () => ({
      ...emptyQuotaStats(),
      tokensSaved: 10_000,
      pqRunTokensSaved: 10_000,
      pqRunCount: 2,
      quotaMultiplier: 1.5,
      source: "spool" as const
    }));

    const collector = new StatsCollector({
      promptyqHomeDir: homeDir,
      getProjectId: () => projectId,
      querySpool
    });

    await collector.refresh();
    await collector.refresh();
    expect(querySpool).toHaveBeenCalledTimes(1); // mtime+size cache hit!

    // Touch mtime + size -> must invalidate cache and re-query.
    writeFileSync(spoolPath, "v2-db-placeholder-larger-bytes");
    const future = new Date(Date.now() + 5_000);
    utimesSync(spoolPath, future, future);
    await collector.refresh();
    expect(querySpool).toHaveBeenCalledTimes(2);

    // Changing projectId also invalidates cache.
    projectId = "proj-2";
    await collector.refresh();
    expect(querySpool).toHaveBeenCalledTimes(3);
  });

  it("rejects non-localhost plain HTTP remote endpoints for security while allowing HTTPS and localhost", async () => {
    const homeDir = makeTempDir();
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ tokens_saved: 99_000 }), { status: 200 }));

    // Insecure remote HTTP must NEVER be fetched.
    for (const badUrl of ["http://evil.example.com", "http://203.0.113.10:8080", "ftp://example.com"]) {
      const collector = new StatsCollector({
        promptyqHomeDir: homeDir,
        getServerUrl: () => badUrl,
        getAccessToken: () => "secret-token",
        fetchImpl: fetchSpy as unknown as typeof fetch
      });
      const stats = await collector.refresh();
      expect(stats.source).toBe("idle");
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // HTTPS endpoint IS fetched with Bearer auth and project_id.
    const httpsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://api.promptyq.dev/api/v3/me/cockpit?project_id=proj%2F1");
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer tok-123");
      return new Response(
        JSON.stringify({
          savings: { quota_multiplier: 2.4, pq_run_tokens_saved: 80_000, bucket_a_verified_bytes: 300_000 },
          pq_run: { runs: 10 }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    const httpsCollector = new StatsCollector({
      promptyqHomeDir: homeDir,
      getServerUrl: () => "https://api.promptyq.dev/",
      getAccessToken: () => "tok-123",
      getProjectId: () => "proj/1",
      fetchImpl: httpsFetch as unknown as typeof fetch
    });
    const remoteStats = await httpsCollector.refresh();
    expect(httpsFetch).toHaveBeenCalledTimes(1);
    expect(remoteStats).toMatchObject({
      quotaMultiplier: 2.4,
      tokensSaved: 80_000,
      pqRunCount: 10,
      source: "remote"
    });

    // Localhost HTTP is permitted and 401 invokes onUnauthorized.
    const onUnauthorized = vi.fn();
    const local401 = new StatsCollector({
      promptyqHomeDir: homeDir,
      getServerUrl: () => "http://127.0.0.1:8787",
      getAccessToken: () => "expired-tok",
      onUnauthorized,
      fetchImpl: (async () => new Response("unauthorized", { status: 401 })) as unknown as typeof fetch
    });
    await local401.refresh();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});

describe("StatusBarController", () => {
  it("renders initial state, polls periodically, updates suppression badge, and disposes cleanly", async () => {
    const homeDir = makeTempDir();
    writeFileSync(
      path.join(homeDir, "stats-cache.json"),
      JSON.stringify({ quota_multiplier: 1.6, pq_run_tokens_saved: 12_000, pq_run_count: 3 })
    );
    const collector = new StatsCollector({ promptyqHomeDir: homeDir });

    const item: StatusBarItemLike & { shown: boolean; disposed: boolean } = {
      text: "",
      tooltip: "",
      command: undefined,
      shown: false,
      disposed: false,
      show() {
        this.shown = true;
      },
      hide() {
        this.shown = false;
      },
      dispose() {
        this.disposed = true;
      }
    };

    const intervals: Array<{ fn: () => void; cleared: boolean }> = [];
    const updates: QuotaStatsSnapshot[] = [];
    const controller = new StatusBarController({
      item,
      collector,
      commandId: "promptyq.statusBarMenu",
      getMode: () => "passive",
      getProjectName: () => "demo-app",
      setIntervalFn: (fn) => {
        const handle = { fn, cleared: false };
        intervals.push(handle);
        return handle;
      },
      clearIntervalFn: (h) => {
        (h as { cleared: boolean }).cleared = true;
      },
      onStatsUpdated: (s) => updates.push(s)
    });

    expect(item.shown).toBe(true);
    expect(item.command).toBe("promptyq.statusBarMenu");
    expect(item.text).toBe("$(shield) PQ Passive · Ready");

    controller.start();
    await controller.refresh();
    expect(item.text).toBe("$(shield) PQ 1.60× quota · 12k saved");
    expect(String(item.tooltip)).toContain("demo-app");
    expect(updates.length).toBeGreaterThanOrEqual(1);

    controller.setSuppressionWarningCount(2);
    expect(item.text).toBe("$(shield) PQ 1.60× quota · 12k saved · $(warning) 2");

    controller.dispose();
    expect(intervals[0]?.cleared).toBe(true);
    expect(item.disposed).toBe(true);
  });
});
